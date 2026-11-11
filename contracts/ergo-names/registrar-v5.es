{
  // Ergo Name Registrar V5 — public AVL-backed issuer for Name Record V2.
  // INPUTS(0) is the registrant's wallet box, making its id the new record NFT
  // id. SELF is the canonical registrar singleton at INPUTS(1) or later.
  val treasury: SigmaProp = PK("9hLnUZzGy6bSgB6Q8Xj8tFBj6qEsVXTsahkKoUZ7m6sdnhdsenP")
  val registrationPrice: Long = 5000000000L
  val recordTree: Coll[Byte] = fromBase16("09db07d81bd601e4e30002d602b2a5040000d603d0e4c672020408d604e4c6a70408d605d07204d606e4c672020605d607e4c6a70605d608e4c672020805d609e4c672020905d60ac2a7d60b93b1b5a4d9010b6393c2720b720a0402d60cc1a7d60ddb6308a7d60eb2720d040000d60f0e030008cdd610d0e4c6a70508d611e4c6a70805d612e4c6a70905d613ed93721105009372120500d614ed927211058092f401ececececec93721205f02e93721205e02b93721205d02893721205c02593721205b02293721205a01fd6159683050193720c0580897a93b1720d0402938c720e0205029683040193b17205044893b4720504000406720f93b17210044893b4721004000406720fec72137214d616db63087202d617b27216040000d618d0e4c672020508d6199683080193b1b5a5d901196393c27219720a040293c27202720a93c17202720c93b172160402938c7217018c720e01938c72170205029683040193b17203044893b4720304000406720f93b17218044893b4721804000406720f93e4c67202070ee4c6a7070ed61a7ea305d61b8f721a7207959372010201ea027204d196830901720b72157219721b72139372037205937206720793720805009372090500959372010202ea027204d196830a01720b72157219721b721394720372059372187203937206720793720805009372090500959372010203d801d61c99720695917207721a7207721aea027204d196830b01720b7215721972139372037205937218721092721c05a08a20939e721c05a08a20050093720805009372090500aea5d9011d63ed93c2721dd008cd0373c110be6f32148553221aa5cfba3c3d66cae609bbdca6fa48228396556c437992c1721d9c9d721c05a08a200580c8afa025959372010204ea027204d196830a01720b72157219721b7213937203720593721872109372067207927208058092f401ececececec93720905f02e93720905e02b93720905d02893720905c02593720905b02293720905a01f959372010205d804d61cb2a5040200d61d7e721106d61e9d9c721d7e72120606030186a0d61fb2a5040400d196830a01afa4d9012063ec93c57220c5a7d801d622c27220ed93b17222044893b4722204000406720f720b72157219721b721492b1a5040696830501947203720593721872039372067207937208050093720905009683020193c2721c7205927ec1721c0699721d721e9683020193c2721fd008cd037537248e07814ce5fb6a1fa9db91c7ee8b15d51295e2025367a78ab73da526f8927ec1721f06721e959372010206ea027204d196830901720b72157219721493720372059372187210937206720793720805009372090500d10100")
  val minBoxValue: Long = 1000000L
  val registrationPeriod: Long = 262800L
  // A wallet signs before the transaction is mined. Permit at most 720 blocks
  // of confirmation slack, rather than requiring an impossible exact HEIGHT.
  val registrationExpiryGrace: Long = 720L
  val p2pkPrefix: Coll[Byte] = fromBase16("0008cd")

  val mintInput: Box = INPUTS(0)
  val proof: Coll[Byte] = getVar[Coll[Byte]](1).get
  val successor: Box = OUTPUTS(0)
  val record: Box = OUTPUTS(1)
  val tree: AvlTree = SELF.R5[AvlTree].get
  val recordName: Coll[Byte] = record.R7[Coll[Byte]].get
  val nameHash: Coll[Byte] = blake2b256(recordName)
  val updatedTree: AvlTree = tree.insert(Coll((nameHash, mintInput.id)), proof).get
  val recordController: SigmaProp = record.R4[SigmaProp].get
  val recordResolution: SigmaProp = record.R5[SigmaProp].get
  val ergSuffix: Coll[Byte] = fromBase16("2e657267")
  val ergoSuffix: Coll[Byte] = fromBase16("2e6572676f")

  val validP2pkRegisters: Boolean = allOf(Coll(
    recordController.propBytes.size == 36,
    recordController.propBytes.slice(0, 3) == p2pkPrefix,
    recordResolution.propBytes.size == 36,
    recordResolution.propBytes.slice(0, 3) == p2pkPrefix
  ))
  val validErgName: Boolean = if (recordName.size >= 5 && recordName.size <= 68 &&
    recordName.slice(recordName.size - 4, recordName.size) == ergSuffix) {
    val label = recordName.slice(0, recordName.size - 4)
    label.size > 0 && label(0) != 45.toByte && label(label.size - 1) != 45.toByte &&
      label.forall { (character: Byte) =>
        (character >= 48.toByte && character <= 57.toByte) ||
        (character >= 97.toByte && character <= 122.toByte) || character == 45.toByte
      }
  } else false
  val validErgoName: Boolean = if (recordName.size >= 6 && recordName.size <= 69 &&
    recordName.slice(recordName.size - 5, recordName.size) == ergoSuffix) {
    val label = recordName.slice(0, recordName.size - 5)
    label.size > 0 && label(0) != 45.toByte && label(label.size - 1) != 45.toByte &&
      label.forall { (character: Byte) =>
        (character >= 48.toByte && character <= 57.toByte) ||
        (character >= 97.toByte && character <= 122.toByte) || character == 45.toByte
      }
  } else false
  val singletonPreserved: Boolean = allOf(Coll(
    SELF.value == minBoxValue,
    SELF.tokens.size == 1,
    SELF.tokens(0)._2 == 1L,
    successor.propositionBytes == SELF.propositionBytes,
    successor.value == SELF.value,
    successor.tokens == SELF.tokens,
    successor.R4[Coll[Byte]].get == SELF.R4[Coll[Byte]].get,
    successor.R5[AvlTree].get == updatedTree
  ))
  val validNameRecord: Boolean = /* verifier isolation */ allOf(Coll(
    record.propositionBytes == recordTree,
    record.value == minBoxValue,
    record.tokens.size == 1,
    record.tokens(0)._1 == mintInput.id,
    record.tokens(0)._2 == 1L,
    mintInput.id != SELF.id,
    validP2pkRegisters,
    record.R6[Long].get >= HEIGHT.toLong + registrationPeriod,
    record.R6[Long].get <= HEIGHT.toLong + registrationPeriod + registrationExpiryGrace,
    validErgName || validErgoName,
    record.R8[Long].get == 0L,
    record.R9[Long].get == 0L
  ))
  val registrationPaid: Boolean = OUTPUTS.exists { (output: Box) =>
    output.propositionBytes == treasury.propBytes && output.value >= registrationPrice
  }

  sigmaProp(singletonPreserved && validNameRecord && registrationPaid)
}
