{
  // Ergo Name Registrar V6 — final-generation public issuer for Name Record V3.
  // In modes 0 and 1, INPUTS(0) is the registrant's wallet box, making its id
  // the new record NFT id, and SELF is the canonical registrar singleton at
  // INPUTS(1) or later. The singleton holds the registry NFT, whose id is
  // fixed in this script: the NFT is minted first and the script compiled
  // with its id, so a look-alike box with another token is not the registrar.
  //
  // Launch window: until OPEN_HEIGHT, modes 0 and 1 also need the operator's
  // signature, so names reserved in the pre-sale can be registered for their
  // buyers before anyone else can claim them. Every other rule still applies.
  // Refresh (mode 2) is never restricted.
  //
  // R5 holds an AVL+ tree (insert and update allowed) mapping
  // blake2b256(normalized-full-name) to the current record NFT id.
  //
  // Context variables:
  //   0: mode (Byte) — 0 registers a new name, 1 re-registers a released name,
  //      2 refreshes an old registrar box (see below)
  //   1: AVL insert proof (mode 0) or update proof (mode 1)
  //   2: AVL lookup proof of the name's current record NFT id (mode 1 only)
  // Data input 0 is always the ERG/USD oracle pool box. Mode 1 also needs the
  // released name's current record box as data input 1.
  //
  // Storage rent: a box untouched for 1,051,200 blocks (~4 years) whose value
  // does not cover the rent can be spent by anyone with no script check. The
  // singleton may therefore carry more than the minimum value, its successor
  // must be created at the current height, and anyone may refresh it once it is
  // about 3 years old, so it is never left that long.
  val treasuryTree: Coll[Byte] = fromBase16("0008cd037537248e07814ce5fb6a1fa9db91c7ee8b15d51295e2025367a78ab73da526f8")
  val standardCents: Long = 500L
  val premium4Cents: Long = 2000L
  val premium3Cents: Long = 5000L
  val premium2Cents: Long = 10000L
  val premium1Cents: Long = 25000L
  val oracleNft: Coll[Byte] = fromBase16("6a2b821b5727e85beb5e78b4efb9f0250d59cd48481d2ded2c23e91ba1d07c66")
  val maxOracleAge: Int = 60
  val minNanoErgPerUsd: Long = 100000000L
  val releaseGrace: Long = 64800L
  val recordTree: Coll[Byte] = fromBase16("09e30ad829d601e4e30002d602b2a5040000d603d0e4c672020408d604e4c6a70408d605d07204d606e4c672020605d607e4c6a70605d608e4c672020859d6098c720801d60a8c720802d60bc2a7d60c93b1b5a4d9010c6393c2720c720b0402d60ddb6308a7d60eb2720d040000d60f0e030008cdd610d0e4c6a70508d611e4c6a70859d6128c721101d6138c721102d614ed93721205009372130500d615ed927212058092f401ececececec93721305f02e93721305e02b93721305d02893721305c02593721305b02293721305a01fd6169683040193b1720d0402938c720e0205029683040193b17205044893b4720504000406720f93b17210044893b4721004000406720fec72147215d617c17202d6188cc7720201d6198cc7a701d61adb63087202d61bb2721a040000d61cd0e4c672020508d61de4c6a7070ed61ee4c67202090ed61fb1721ed62096830c0193b1b5a5d901206393c27220720b040293c27202720b927217c1a79272170580897a927218721992721899a304a00b93b1721a0402938c721b018c720e01938c721b0205029683040193b17203044893b4720304000406720f93b1721c044893b4721c04000406720f93e4c67202070e721d90721f048010d6217ea305d6228f72217207d62393721f0400d6240e240008cd037537248e07814ce5fb6a1fa9db91c7ee8b15d51295e2025367a78ab73da526f8d625b1721dd626b095ed917225040a93b4721d997225040a72250e052e6572676fb4721d0400997225040ab4721d040099722504080400d901264002d801d6288c72260195908c72260202bf72289a72280402d627afa4d9012763ec93c57227c5a7d801d629c27227ed93b17229044893b4722904000406720fd6289a720705c0f407d62993721ee4c6a7090e959372010201ea027204d196830901720c721672207222721493720372059372067207937209050093720a0500959372010202ea027204d196830b01720c7216722072227214947203720593721c720372239372067207937209050093720a0500959372010203d806d62ab2db6501fe040000d62bdb6308722ad62cb2722b040000d62de4c6722a0405d62e9972067207d62fb2a5040200ea027204d196830f01720c7216722072148f722172289683050191b1722b0400938c722c010e206a2b821b5727e85beb5e78b4efb9f0250d59cd48481d2ded2c23e91ba1d07c66938c722c02050291722d0500928cc7722a0199a30478937203720593721c7210722992722e05a08a20939e722e05a08a2005009072069a722105e09e60937209050093720a050096830301722793c2722f7224927ec1722f069d9c9c7e9d722e05a08a20067e95937226040205d0860395937226040405a09c0195937226040605904e95937226040805a01f05e807067e9591722d058084af5f722d058084af5f06060164959372010204ea027204d196830b01720c7216722072227214937203720593721c721072299372067207927209058092f401ececececec93720a05f02e93720a05e02b93720a05d02893720a05c02593720a05b02293720a05a01f959372010205d804d62ab2a5040200d62b7e721206d62c9d9c722b7e72130606030186a0d62db2a5040400d196830a017227720c721672207222721592b1a5040696830601947203720593721c720372239372067207937209050093720a05009683020193c2722a7205927ec1722a0699722b722c9683020193c2722d7224927ec1722d06722c959372010206ea027204d196830a01720c721672207215937203720593721c721072299372067207937209050093720a0500959372010207d196830b01720c7216722090721999a304c094409272217228937203720593721c721072299372067207937209721293720a7213d10100")
  val minBoxValue: Long = 1000000L
  val registrationPeriod: Long = 262800L
  // A wallet signs before the transaction is mined. Permit at most 720 blocks
  // of confirmation slack, rather than requiring an impossible exact HEIGHT.
  // The same slack bounds how far below HEIGHT a new box's creation height may be.
  val registrationExpiryGrace: Long = 720L
  val heightSlack: Int = 720
  // A valid V3 record never expires more than this many blocks after its box
  // was created: three renewal periods plus twice the slack (see Record V3).
  // A record beyond it can only come from a storage-rent spend.
  val maxExpiryAhead: Long = 789840L
  // Anyone may refresh a registrar box created at least ~3 years ago.
  val refreshAge: Int = 788400
  // Bound on the successor's serialized size: script, value, creation height,
  // one token, R4 and R5. Leaves no room for data in R6 to R9 beyond a few
  // unused bytes of the value and height encodings.
  val maxSuccessorOverhead: Int = 90
  val p2pkPrefix: Coll[Byte] = fromBase16("0008cd")
  val registryNft: Coll[Byte] = fromBase16("741b10bf6847e4272f11326466273ac974fb1d36473ed86e747836e4893a553e")
  val operatorPk: SigmaProp = proveDlog(decodePoint(fromBase16("031003d4674244b826545807c77219465fbbaeafb227c0617618d61aa70cef1b30")))
  val openHeight: Int = 1928720

  val mode: Byte = getVar[Byte](0).get
  val successor: Box = OUTPUTS(0)
  val tree: AvlTree = SELF.R5[AvlTree].get
  val metadata: Coll[Byte] = SELF.R4[Coll[Byte]].get

  // Script, registry NFT, metadata and size are kept; value may only grow. Only the
  // successor must hold the minimum, so a box a rent spend left below it is
  // never stuck.
  val singletonKept: Boolean = allOf(Coll(
    SELF.tokens.size == 1,
    SELF.tokens(0)._1 == registryNft,
    SELF.tokens(0)._2 == 1L,
    successor.propositionBytes == SELF.propositionBytes,
    successor.value >= SELF.value,
    successor.value >= minBoxValue,
    successor.tokens == SELF.tokens,
    successor.R4[Coll[Byte]].get == metadata,
    successor.creationInfo._1 >= HEIGHT - heightSlack,
    successor.bytesWithoutRef.size <= SELF.propositionBytes.size + metadata.size + maxSuccessorOverhead
  ))

  if (mode == 2.toByte) {
    // Refresh: the same tree in a new box, so storage rent never applies. No
    // other output may be a record box: off-chain readers must never mistake
    // a refresh for a registration.
    sigmaProp(allOf(Coll(
      SELF.creationInfo._1 <= HEIGHT - refreshAge,
      singletonKept,
      successor.R5[AvlTree].get == tree,
      OUTPUTS.forall { (output: Box) => output.propositionBytes != recordTree }
    )))
  } else {
    val proof: Coll[Byte] = getVar[Coll[Byte]](1).get
    val mintInput: Box = INPUTS(0)
    val record: Box = OUTPUTS(1)
    val payment: Box = OUTPUTS(2)
    val recordName: Coll[Byte] = record.R7[Coll[Byte]].get
    val nameHash: Coll[Byte] = blake2b256(recordName)
    val entry: (Coll[Byte], Coll[Byte]) = (nameHash, mintInput.id)
    val isNewName: Boolean = mode == 0.toByte

    // Mode 0 inserts, which only succeeds for a name never registered here.
    // Mode 1 replaces the record NFT id of a name whose current record has been
    // expired for longer than the release grace period.
    val updatedTree: AvlTree = if (isNewName) {
      tree.insert(Coll(entry), proof).get
    } else {
      tree.update(Coll(entry), proof).get
    }
    // Data input 1 is the box now holding the name's current NFT. The name is
    // released unless that box is a well-formed record of this name whose
    // owner may still renew it. A box that holds the NFT but is not such a
    // record (the NFT outside the record script, extra tokens, an expiry no
    // valid record can have) can only come from a storage-rent spend.
    // Exception: a record-script box with one token whose R7 (or, when R7 is
    // this name, R6) is missing or of another type makes this check throw, so
    // the release fails and the name stays locked.
    val validRelease: Boolean = if (isNewName) true else {
      val previousTokenId: Coll[Byte] = tree.get(nameHash, getVar[Coll[Byte]](2).get).get
      val previous: Box = CONTEXT.dataInputs(1)
      val holdsName: Boolean = previous.tokens.exists { (token: (Coll[Byte], Long)) => token._1 == previousTokenId }
      val stillOwned: Boolean = previous.propositionBytes == recordTree &&
        previous.tokens.size == 1 &&
        previous.R7[Coll[Byte]].get == recordName && {
          val previousExpiry: Long = previous.R6[Long].get
          previousExpiry <= previous.creationInfo._1.toLong + maxExpiryAhead &&
            HEIGHT.toLong < previousExpiry + releaseGrace
        }
      holdsName && !stillOwned
    }

    // A new record is unlisted and has no web records. Only its controller sets
    // them, with an update; the registrant may make someone else the controller.
    val recordListing: (Long, Long) = record.R8[(Long, Long)].get
    val recordWebRecords: Coll[Byte] = record.R9[Coll[Byte]].get
    val recordController: SigmaProp = record.R4[SigmaProp].get
    val recordResolution: SigmaProp = record.R5[SigmaProp].get
    val validP2pkRegisters: Boolean = allOf(Coll(
      recordController.propBytes.size == 36,
      recordController.propBytes.slice(0, 3) == p2pkPrefix,
      recordResolution.propBytes.size == 36,
      recordResolution.propBytes.slice(0, 3) == p2pkPrefix
    ))

    // Labels are 1-63 characters. A character is a-z, 0-9, an internal hyphen
    // or an emoji: a four-byte UTF-8 sequence F0 9F xx xx (U+1F000-U+1FFFF),
    // except two blocks of letter and digit look-alikes:
    // - U+1F100-U+1F16F (F0 9F 84 xx, and F0 9F 85 80-AF) and U+1F190
    //   (F0 9F 86 90): digits with stops, parenthesized, circled and squared
    //   letters, which NFKC maps to letters or digits;
    // - U+1FB00-U+1FBFF (F0 9F AC-AF xx, Symbols for Legacy Computing, whose
    //   segmented digits look like 0-9).
    // No other Unicode is accepted, so letters from other scripts that look
    // like a-z cannot occur. Bytes are signed: F0 is -16, 9F is -97, a
    // continuation byte (80-BF) is -128 to -65, 84 to 86 are -124 to -122,
    // 90 is -112, B0 is -80, and AC to AF are -84 to -81.
    val ergSuffix: Coll[Byte] = fromBase16("2e657267")
    val ergoSuffix: Coll[Byte] = fromBase16("2e6572676f")
    val isErgo: Boolean = recordName.size > 5 && recordName.slice(recordName.size - 5, recordName.size) == ergoSuffix
    val isErg: Boolean = recordName.size > 4 && recordName.slice(recordName.size - 4, recordName.size) == ergSuffix
    val label: Coll[Byte] = if (isErgo) recordName.slice(0, recordName.size - 5) else recordName.slice(0, recordName.size - 4)
    val characters: Int = label.fold(0, { (count: Int, byte: Byte) => if (byte <= -65.toByte) count else count + 1 })
    val validName: Boolean = (isErg || isErgo) &&
      label.size >= 1 && characters <= 63 &&
      label(0) != 45.toByte && label(label.size - 1) != 45.toByte &&
      label.indices.forall { (i: Int) =>
        val character: Byte = label(i)
        (character >= 48.toByte && character <= 57.toByte) ||
        (character >= 97.toByte && character <= 122.toByte) || character == 45.toByte ||
        // the first byte of an emoji, followed by the other three
        (character == -16.toByte && i + 3 < label.size && label(i + 1) == -97.toByte &&
          label(i + 2) <= -65.toByte && label(i + 3) <= -65.toByte &&
          (label(i + 2) < -84.toByte || label(i + 2) > -81.toByte) &&
          label(i + 2) != -124.toByte &&
          !(label(i + 2) == -123.toByte && label(i + 3) < -80.toByte) &&
          !(label(i + 2) == -122.toByte && label(i + 3) == -112.toByte)) ||
        // the second, third or fourth byte of an emoji
        (character == -97.toByte && i >= 1 && label(i - 1) == -16.toByte) ||
        (character <= -65.toByte && i >= 2 && label(i - 2) == -16.toByte && label(i - 1) == -97.toByte) ||
        (character <= -65.toByte && i >= 3 && label(i - 3) == -16.toByte && label(i - 2) == -97.toByte)
      }
    val cents: Long = if (characters == 1) premium1Cents else if (characters == 2) premium2Cents else
      if (characters == 3) premium3Cents else if (characters == 4) premium4Cents else standardCents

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
    val price: BigInt = (cents.toBigInt * rate) / 100L.toBigInt

    // Exactly one unit of the name NFT may exist: a second copy could sit in a
    // look-alike record box and be used to claim the name was released.
    val singleNft: Boolean = OUTPUTS.forall { (output: Box) =>
      output.id == record.id || output.tokens.forall { (token: (Coll[Byte], Long)) => token._1 != mintInput.id }
    }
    // One registration creates exactly one record box (OUTPUTS(1)), so
    // off-chain readers never meet a second record claiming a name.
    val singleRecord: Boolean = OUTPUTS.filter { (output: Box) => output.propositionBytes == recordTree }.size == 1
    val validNameRecord: Boolean = allOf(Coll(
      record.propositionBytes == recordTree,
      record.value >= minBoxValue,
      record.tokens.size == 1,
      record.tokens(0)._1 == mintInput.id,
      record.tokens(0)._2 == 1L,
      singleNft,
      singleRecord,
      mintInput.id != SELF.id,
      validP2pkRegisters,
      record.creationInfo._1 >= HEIGHT - heightSlack,
      record.R6[Long].get >= HEIGHT.toLong + registrationPeriod,
      record.R6[Long].get <= HEIGHT.toLong + registrationPeriod + registrationExpiryGrace,
      validName,
      recordListing._1 == 0L,
      recordListing._2 == 0L,
      recordWebRecords.size == 0
    ))
    // The payment is a fixed output and every other input is a wallet (P2PK)
    // box, so no other script in the transaction can count the same payment.
    val onlyWalletInputs: Boolean = INPUTS.forall { (input: Box) =>
      input.id == SELF.id || (
        input.propositionBytes.size == 36 &&
        input.propositionBytes.slice(0, 3) == p2pkPrefix
      )
    }
    val registrationPaid: Boolean = allOf(Coll(
      onlyWalletInputs,
      payment.propositionBytes == treasuryTree,
      payment.value.toBigInt >= price
    ))

    sigmaProp(allOf(Coll(
      mode == 0.toByte || mode == 1.toByte,
      validOracle,
      validRelease,
      singletonKept,
      successor.R5[AvlTree].get == updatedTree,
      validNameRecord,
      registrationPaid
    ))) && (sigmaProp(HEIGHT >= openHeight) || operatorPk)
  }
}
