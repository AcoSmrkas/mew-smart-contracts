{
  // Ergo Name Record V3 — final-generation name state, issued only by the
  // Registrar V6. Changes from V2:
  // - yearly renewal price is set in US cents by label length (1 to 4
  //   characters cost a premium) and paid in ERG at the ERG/USD oracle pool
  //   rate; renewal needs the oracle box as data input 0;
  // - the owner may renew for a grace period after expiry; afterwards the
  //   record is frozen (only a listing cancel and keep, action 7, remain)
  //   and the registrar may issue the name again;
  // - renewal always extends from the previous expiry, to at most three
  //   renewal periods after the current height;
  // - treasury and sale-fee recipients are ErgoTrees, so multisigs work;
  // - the record carries web records (DNS data for the name), set by the
  //   controller and cleared when the name changes hands.
  //
  // Storage rent: a box untouched for 1,051,200 blocks (~4 years) whose value
  // does not cover the rent can be spent by anyone with no script check.
  // Because expiry is at most three periods ahead, a name in use is renewed,
  // and so recreated, before its box is that old. The box may also carry more
  // than the minimum value, which makes a rent spend keep its registers. Every
  // successor is created at or near the current height, so a valid record
  // always satisfies R6 <= creation height + 3 periods + 1,440; Registrar V6
  // treats a record outside that bound as released.
  //
  // Registers
  // R4 controller P2PK SigmaProp
  // R5 resolution P2PK SigmaProp
  // R6 expiry height (Long)
  // R7 normalized fully-qualified name (Coll[Byte])
  // R8 listing (Long, Long): price in nanoERG and sale fee in Mart fee units;
  //    (0, 0) means not listed
  // R9 web records (Coll[Byte], at most 1,024 bytes; empty means none). The
  //    contract treats them as opaque bytes; their format is defined off-chain
  //    (version byte first), so new record types never need a new contract.
  //
  // The original issue height is obtained from the record NFT's minting
  // transaction.
  // Context variable 0: 1 update, 2 direct transfer, 3 renew, 4 list,
  // 5 buy, 6 cancel listing, 7 keep (anyone recreates a released record
  // box at least ~2 years old unchanged, so storage rent cannot sweep its NFT
  // before someone registers the name again).
  val action: Byte = getVar[Byte](0).get
  val owner: SigmaProp = SELF.R4[SigmaProp].get
  val resolvedAddress: SigmaProp = SELF.R5[SigmaProp].get
  val expiryHeight: Long = SELF.R6[Long].get
  val label: Coll[Byte] = SELF.R7[Coll[Byte]].get
  val listing: (Long, Long) = SELF.R8[(Long, Long)].get
  val listedPrice: Long = listing._1
  val listedFee: Long = listing._2
  val webRecords: Coll[Byte] = SELF.R9[Coll[Byte]].get

  val treasuryTree: Coll[Byte] = fromBase16("0008cd037537248e07814ce5fb6a1fa9db91c7ee8b15d51295e2025367a78ab73da526f8")
  val feeRecipientTree: Coll[Byte] = fromBase16("0008cd037537248e07814ce5fb6a1fa9db91c7ee8b15d51295e2025367a78ab73da526f8")
  val standardCents: Long = 500L
  val premium4Cents: Long = 2000L
  val premium3Cents: Long = 5000L
  val premium2Cents: Long = 10000L
  val premium1Cents: Long = 25000L
  val oracleNft: Coll[Byte] = fromBase16("6a2b821b5727e85beb5e78b4efb9f0250d59cd48481d2ded2c23e91ba1d07c66")
  val maxOracleAge: Int = 60
  val minNanoErgPerUsd: Long = 100000000L
  val releaseGrace: Long = 64800L
  val renewalPeriod: Long = 262800L
  val maxPeriodsAhead: Long = 3L
  val heightSlack: Int = 720
  // Keep needs the box to be this old (~2 years): enough to beat storage rent
  // (~4 years), while nobody can respend a released record every block to
  // block its re-registration.
  val keepAge: Int = 525600
  val minBoxValue: Long = 1000000L
  // This leaves enough value for the seller's mandatory output at every
  // supported fee tier. The buyer funds any extra minimum-box value needed by
  // the fee output, and the widget must show that network requirement.
  val minListingPrice: Long = 2000000L
  // Keeps the record box small: a full 1,024 bytes of web records with a
  // 63-emoji label make a box of about 2,800 bytes, just over 0.001 ERG at
  // 360 nanoERG per byte, so the builders give records 0.002 ERG.
  val maxWebRecords: Int = 1024
  // Mart's fee units are hundred-thousandths: 3000 = 3.0% and 2000 = 2.0%.
  val feeDenominator: BigInt = 100000L.toBigInt
  val p2pkPrefix: Coll[Byte] = fromBase16("0008cd")

  val validCurrentP2pk: Boolean = allOf(Coll(
    owner.propBytes.size == 36,
    owner.propBytes.slice(0, 3) == p2pkPrefix,
    resolvedAddress.propBytes.size == 36,
    resolvedAddress.propBytes.slice(0, 3) == p2pkPrefix
  ))
  val currentHeight: Long = HEIGHT.toLong
  val active: Boolean = currentHeight < expiryHeight
  val renewable: Boolean = currentHeight < expiryHeight + releaseGrace
  // R7 always ends in ".erg" or ".ergo" (enforced by the registrar).
  val ergoSuffix: Coll[Byte] = fromBase16("2e6572676f")
  val isErgo: Boolean = label.size > 5 && label.slice(label.size - 5, label.size) == ergoSuffix
  // Length in characters: an emoji is four bytes, of which three are
  // continuation bytes (80-BF, signed -128 to -65), so those are not counted.
  val labelBytes: Coll[Byte] = if (isErgo) label.slice(0, label.size - 5) else label.slice(0, label.size - 4)
  val labelLength: Int = labelBytes.fold(0, { (count: Int, byte: Byte) => if (byte <= -65.toByte) count else count + 1 })
  val yearlyCents: Long = if (labelLength == 1) premium1Cents else if (labelLength == 2) premium2Cents else
    if (labelLength == 3) premium3Cents else if (labelLength == 4) premium4Cents else standardCents
  val unlisted: Boolean = listedPrice == 0L && listedFee == 0L
  val allowedListingFee: Boolean = listedFee == 3000L ||
    listedFee == 2800L ||
    listedFee == 2600L ||
    listedFee == 2400L ||
    listedFee == 2200L ||
    listedFee == 2000L
  val listed: Boolean = listedPrice >= minListingPrice && allowedListingFee

  // A purchase must be the only script input. Otherwise one seller/fee output
  // could incorrectly satisfy two listings in the same transaction.
  val onlyWalletInputs: Boolean = INPUTS.forall { (input: Box) =>
    input.id == SELF.id || (
      input.propositionBytes.size == 36 &&
      input.propositionBytes.slice(0, 3) == p2pkPrefix
    )
  }
  val onlyRecordInput: Boolean = INPUTS.filter { (input: Box) =>
    input.propositionBytes == SELF.propositionBytes
  }.size == 1
  val recordOutputs: Coll[Box] = OUTPUTS.filter { (output: Box) =>
    output.propositionBytes == SELF.propositionBytes
  }
  val next: Box = OUTPUTS(0)
  val nextOwner: SigmaProp = next.R4[SigmaProp].get
  val nextResolved: SigmaProp = next.R5[SigmaProp].get
  val nextExpiry: Long = next.R6[Long].get
  val nextListing: (Long, Long) = next.R8[(Long, Long)].get
  val nextPrice: Long = nextListing._1
  val nextFee: Long = nextListing._2
  val nextWebRecords: Coll[Byte] = next.R9[Coll[Byte]].get
  val webRecordsKept: Boolean = nextWebRecords == webRecords
  val webRecordsCleared: Boolean = nextWebRecords.size == 0
  val nextIsP2pk: Boolean = allOf(Coll(
    nextOwner.propBytes.size == 36,
    nextOwner.propBytes.slice(0, 3) == p2pkPrefix,
    nextResolved.propBytes.size == 36,
    nextResolved.propBytes.slice(0, 3) == p2pkPrefix
  ))

  val validSelf: Boolean = allOf(Coll(
    SELF.tokens.size == 1,
    SELF.tokens(0)._2 == 1L,
    validCurrentP2pk,
    (unlisted || listed)
  ))
  val validSuccessorBase: Boolean = allOf(Coll(
    recordOutputs.size == 1,
    next.propositionBytes == SELF.propositionBytes,
    next.value >= SELF.value,
    next.value >= minBoxValue,
    next.creationInfo._1 >= SELF.creationInfo._1,
    next.creationInfo._1 >= HEIGHT - heightSlack,
    next.tokens.size == 1,
    next.tokens(0)._1 == SELF.tokens(0)._1,
    next.tokens(0)._2 == 1L,
    nextIsP2pk,
    next.R7[Coll[Byte]].get == label,
    nextWebRecords.size <= maxWebRecords
  ))

  if (action == 1.toByte) {
    // Resolution and web record changes are unavailable while listed, so a
    // buyer receives the exact state advertised at purchase time.
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, active, unlisted,
      nextOwner.propBytes == owner.propBytes,
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    )))
  } else if (action == 2.toByte) {
    // A direct transfer resets resolution to the recipient's P2PK address and
    // clears the web records, so the sender's site never stays on the name.
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, active, unlisted,
      nextOwner.propBytes != owner.propBytes,
      nextResolved.propBytes == nextOwner.propBytes,
      webRecordsCleared,
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    )))
  } else if (action == 3.toByte) {
    // Renewal extends from the previous expiry, also during the grace period,
    // so a lapse is never free time.
    // Only renewal is priced, so only renewal reads the oracle.
    // ERG/USD oracle pool box, data input 0. R4 is nanoERG per USD. The rate
    // used is floored, so a broken oracle cannot make names nearly free.
    val oracle: Box = CONTEXT.dataInputs(0)
    val nanoErgPerUsd: Long = oracle.R4[Long].get
    val validOracle: Boolean = allOf(Coll(
      oracle.tokens.size > 0,
      oracle.tokens(0)._1 == oracleNft,
      oracle.tokens(0)._2 == 1L,
      nanoErgPerUsd > 0L,
      oracle.creationInfo._1 >= HEIGHT - maxOracleAge
    ))
    val rate: BigInt = (if (nanoErgPerUsd > minNanoErgPerUsd) nanoErgPerUsd else minNanoErgPerUsd).toBigInt
    val extension: Long = nextExpiry - expiryHeight
    val renewalPeriods: Long = extension / renewalPeriod
    val renewalPrice: BigInt = (renewalPeriods.toBigInt * yearlyCents.toBigInt * rate) / 100L.toBigInt
    // The payment is a fixed output and every other input is a wallet (P2PK)
    // box, so no other script in the transaction can count the same payment.
    val payment: Box = OUTPUTS(1)
    val paidRenewal: Boolean = allOf(Coll(
      onlyWalletInputs,
      payment.propositionBytes == treasuryTree,
      payment.value.toBigInt >= renewalPrice
    ))
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, unlisted, renewable, validOracle,
      nextOwner.propBytes == owner.propBytes,
      nextResolved.propBytes == resolvedAddress.propBytes,
      webRecordsKept,
      extension >= renewalPeriod,
      extension % renewalPeriod == 0L,
      nextExpiry <= currentHeight + maxPeriodsAhead * renewalPeriod,
      nextPrice == 0L,
      nextFee == 0L,
      paidRenewal
    )))
  } else if (action == 4.toByte) {
    // The user interface chooses the current Mart tier rate. V2 deliberately
    // mirrors Mart's existing model: the rate must be an exact tier rate but
    // is not an authenticated on-chain membership claim.
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, active, unlisted,
      nextOwner.propBytes == owner.propBytes,
      nextResolved.propBytes == resolvedAddress.propBytes,
      webRecordsKept,
      nextExpiry == expiryHeight,
      nextPrice >= minListingPrice,
      (nextFee == 3000L || nextFee == 2800L ||
        nextFee == 2600L || nextFee == 2400L ||
        nextFee == 2200L || nextFee == 2000L)
    )))
  } else if (action == 5.toByte) {
    val seller: Box = OUTPUTS(1)
    val fee: Box = OUTPUTS(2)
    val feeAmount: BigInt = (listedPrice.toBigInt * listedFee.toBigInt) / feeDenominator
    val sellerAmount: BigInt = listedPrice.toBigInt - feeAmount
    // The purchased name resolves to the buyer, with no web records, until
    // they make their own update. This prevents the seller retaining a stale
    // resolution target or site.
    val validPurchasedRecord: Boolean = allOf(Coll(
      nextOwner.propBytes != owner.propBytes,
      nextResolved.propBytes == nextOwner.propBytes,
      webRecordsCleared,
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    ))
    val sellerPaid: Boolean = allOf(Coll(
      seller.propositionBytes == owner.propBytes,
      seller.value.toBigInt >= sellerAmount
    ))
    val feePaid: Boolean = allOf(Coll(
      fee.propositionBytes == feeRecipientTree,
      fee.value.toBigInt >= feeAmount
    ))
    sigmaProp(allOf(Coll(
      onlyWalletInputs, onlyRecordInput, validSelf, validSuccessorBase,
      active, listed, OUTPUTS.size >= 3,
      validPurchasedRecord, sellerPaid, feePaid
    )))
  } else if (action == 6.toByte) {
    // Cancellation intentionally remains available after expiry, so an old
    // listing never traps the record. Only its controller can cancel it.
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, listed,
      nextOwner.propBytes == owner.propBytes,
      nextResolved.propBytes == resolvedAddress.propBytes,
      webRecordsKept,
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    )))
  } else if (action == 7.toByte) {
    // Keep: once the name is released, anyone may recreate the record exactly
    // as it is. Registrar V6 can then still read it when releasing the name.
    sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase,
      SELF.creationInfo._1 <= HEIGHT - keepAge,
      currentHeight >= expiryHeight + releaseGrace,
      nextOwner.propBytes == owner.propBytes,
      nextResolved.propBytes == resolvedAddress.propBytes,
      webRecordsKept,
      nextExpiry == expiryHeight,
      nextPrice == listedPrice,
      nextFee == listedFee
    )))
  } else {
    sigmaProp(false)
  }
}
