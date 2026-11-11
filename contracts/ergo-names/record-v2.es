{
  // Ergo Name Record V2 — canonical name state with an atomic ERG sale path.
  //
  // V1 records cannot gain this feature: every V1 transition requires the
  // successor to retain V1's exact ErgoTree. V2 is therefore issued only by
  // the separate V5 registrar.
  //
  // Registers
  // R4 controller P2PK SigmaProp
  // R5 resolution P2PK SigmaProp
  // R6 expiry height (Long)
  // R7 normalized fully-qualified name (Coll[Byte])
  // R8 listed price in nanoERG (Long; zero means not listed)
  // R9 sale fee in Mart fee units (Long; zero when not listed)
  //
  // The original issue height is obtained from the record NFT's minting
  // transaction. This leaves two registers for an unambiguous listing state.
  // Context variable 0: 1 update, 2 direct transfer, 3 renew, 4 list,
  // 5 buy, 6 cancel listing.
  val action: Byte = getVar[Byte](0).get
  val owner: SigmaProp = SELF.R4[SigmaProp].get
  val resolvedAddress: SigmaProp = SELF.R5[SigmaProp].get
  val expiryHeight: Long = SELF.R6[Long].get
  val label: Coll[Byte] = SELF.R7[Coll[Byte]].get
  val listedPrice: Long = SELF.R8[Long].get
  val listedFee: Long = SELF.R9[Long].get

  val treasury: SigmaProp = PK("9hLnUZzGy6bSgB6Q8Xj8tFBj6qEsVXTsahkKoUZ7m6sdnhdsenP")
  val feeRecipient: SigmaProp = PK("9hMRoSfXZJs83S2hLqxZZ8ivw1L8FFgSk7RJB7eq2qXyxU2paED")
  val renewalPrice: Long = 5000000000L
  val renewalPeriod: Long = 262800L
  val minBoxValue: Long = 1000000L
  // This leaves enough value for the seller's mandatory output at every
  // supported fee tier. The buyer funds any extra minimum-box value needed by
  // the fee output, and the widget must show that network requirement.
  val minListingPrice: Long = 2000000L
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
  val nextPrice: Long = next.R8[Long].get
  val nextFee: Long = next.R9[Long].get
  val nextIsP2pk: Boolean = allOf(Coll(
    nextOwner.propBytes.size == 36,
    nextOwner.propBytes.slice(0, 3) == p2pkPrefix,
    nextResolved.propBytes.size == 36,
    nextResolved.propBytes.slice(0, 3) == p2pkPrefix
  ))

  val validSelf: Boolean = allOf(Coll(
    SELF.value == minBoxValue,
    SELF.tokens.size == 1,
    SELF.tokens(0)._2 == 1L,
    validCurrentP2pk,
    (unlisted || listed)
  ))
  val validSuccessorBase: Boolean = allOf(Coll(
    recordOutputs.size == 1,
    next.propositionBytes == SELF.propositionBytes,
    next.value == SELF.value,
    next.tokens.size == 1,
    next.tokens(0)._1 == SELF.tokens(0)._1,
    next.tokens(0)._2 == 1L,
    nextIsP2pk,
    next.R7[Coll[Byte]].get == label
  ))
  val renewalBase: Long = if (expiryHeight > currentHeight) expiryHeight else currentHeight

  if (action == 1.toByte) {
    // Resolution changes are unavailable while listed, so a buyer receives the
    // exact state advertised at purchase time.
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, active, unlisted,
      nextOwner.propBytes == owner.propBytes,
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    )))
  } else if (action == 2.toByte) {
    // A direct transfer resets resolution to the recipient's P2PK address.
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, active, unlisted,
      nextOwner.propBytes != owner.propBytes,
      nextResolved.propBytes == nextOwner.propBytes,
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    )))
  } else if (action == 3.toByte) {
    val extension: Long = nextExpiry - renewalBase
    val renewalPeriods: Long = extension / renewalPeriod
    val paidRenewal: Boolean = OUTPUTS.exists { (output: Box) =>
      output.propositionBytes == treasury.propBytes &&
      output.value >= renewalPeriods * renewalPrice
    }
    owner && sigmaProp(allOf(Coll(
      onlyRecordInput, validSelf, validSuccessorBase, unlisted,
      nextOwner.propBytes == owner.propBytes,
      nextResolved.propBytes == resolvedAddress.propBytes,
      extension >= renewalPeriod,
      extension % renewalPeriod == 0L,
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
    // The purchased name resolves to the buyer until they make their own
    // update. This prevents the seller retaining a stale resolution target.
    val validPurchasedRecord: Boolean = allOf(Coll(
      nextOwner.propBytes != owner.propBytes,
      nextResolved.propBytes == nextOwner.propBytes,
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    ))
    val sellerPaid: Boolean = allOf(Coll(
      seller.propositionBytes == owner.propBytes,
      seller.value.toBigInt >= sellerAmount
    ))
    val feePaid: Boolean = allOf(Coll(
      fee.propositionBytes == feeRecipient.propBytes,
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
      nextExpiry == expiryHeight,
      nextPrice == 0L,
      nextFee == 0L
    )))
  } else {
    sigmaProp(false)
  }
}
