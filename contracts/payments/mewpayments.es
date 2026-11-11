{
  // MewPayments v2: a payment request. The payee (R4) asks for a price that the app locks,
  // when the request is made, as an exact amount of each accepted asset (R7). Anyone may pay
  // it once before it expires (R8): the payee receives the amount minus a 3% fee at
  // OUTPUTS(1), dev receives the fee at OUTPUTS(2), and the request is recreated unchanged at
  // OUTPUTS(0) with the payer added to R9, as a permanent record. The payer signs, so the
  // record names the real payer. Only the payee can take the box back, paid or not.
  //
  // Replaces the first MewPayments contract (3Xucx…, no source in any repo), which no request
  // could ever be paid on: it compared the dev box's script with the dev ADDRESS bytes, which
  // are never equal, and it read R4 from INPUTS(1), which a wallet box doesn't have. It also
  // never checked the amount paid, and it hardcoded the dev key that was rotated in June 2026.
  //
  // R4 SigmaProp                  payee
  // R5 Long                       price in USD cents, display only (R7 holds the locked amounts)
  // R6 Coll[Byte]                 description, display only
  // R7 Coll[(Coll[Byte], Long)]   accepted assets as (token id, amount); an empty id is ERG in nanoERG
  // R8 Long                       last height at which the request can be paid
  // R9 Coll[Byte]                 payment id while open; (Coll[Byte], SigmaProp) = (id, payer) once paid
  //
  // Context: var 0 Byte = action (1 pay, 2 withdraw); var 1 Int = index into R7 of the asset paid.
  val payee: SigmaProp = SELF.R4[SigmaProp].get
  val action: Byte     = getVar[Byte](0).get

  if (action == 1.toByte) {
    // Reading R9 as Coll[Byte] fails on a paid record, whose R9 is a pair: a request is paid once.
    val paymentId: Coll[Byte]                = SELF.R9[Coll[Byte]].get
    val accepted: Coll[(Coll[Byte], Long)]   = SELF.R7[Coll[(Coll[Byte], Long)]].get
    val asset: (Coll[Byte], Long)            = accepted(getVar[Int](1).get)
    val payToken: Coll[Byte]                 = asset._1
    val amount: BigInt                       = asset._2.toBigInt
    val fee: BigInt                          = (amount * 3.toBigInt) / 100.toBigInt
    val payout: BigInt                       = amount - fee
    val isErgPayment: Boolean                = payToken.size == 0
    val devSigmaProp: SigmaProp              = PK("9hMRoSfXZJs83S2hLqxZZ8ivw1L8FFgSk7RJB7eq2qXyxU2paED")

    val record: Box = OUTPUTS(0)
    val paid: Box   = OUTPUTS(1)
    val dev: Box    = OUTPUTS(2)
    val paidBy: (Coll[Byte], SigmaProp) = record.R9[(Coll[Byte], SigmaProp)].get

    // A P2PK ErgoTree is exactly 0x00 0x08 0xcd followed by a 33-byte public key. With only
    // wallet boxes beside it, no other request or contract can count these outputs as its own.
    val p2pkPrefix: Coll[Byte] = fromBase16("0008cd")
    val onlyWalletInputs: Boolean = INPUTS.forall { (input: Box) =>
      input.id == SELF.id || (
        input.propositionBytes.size == 36 &&
        input.propositionBytes.slice(0, 3) == p2pkPrefix
      )
    }
    val oneRecord: Boolean = OUTPUTS.filter { (output: Box) =>
      output.propositionBytes == SELF.propositionBytes
    }.size == 1

    val recordKept: Boolean = allOf(Coll(
      record.propositionBytes == SELF.propositionBytes,
      record.value == SELF.value,
      record.tokens == SELF.tokens,
      record.R4[SigmaProp].get == payee,
      record.R5[Long].get == SELF.R5[Long].get,
      record.R6[Coll[Byte]].get == SELF.R6[Coll[Byte]].get,
      record.R7[Coll[(Coll[Byte], Long)]].get == accepted,
      record.R8[Long].get == SELF.R8[Long].get,
      paidBy._1 == paymentId
    ))

    val payeePaid: Boolean = paid.propositionBytes == payee.propBytes && (
      if (isErgPayment) paid.value.toBigInt >= payout
      else paid.tokens.exists { (t: (Coll[Byte], Long)) =>
        t._1 == payToken && t._2.toBigInt >= payout
      }
    )
    val devPaid: Boolean = dev.propositionBytes == devSigmaProp.propBytes && (
      if (isErgPayment) dev.value.toBigInt >= fee
      else fee == 0.toBigInt || dev.tokens.exists { (t: (Coll[Byte], Long)) =>
        t._1 == payToken && t._2.toBigInt >= fee
      }
    )

    sigmaProp(allOf(Coll(
      HEIGHT <= SELF.R8[Long].get,
      amount > 0.toBigInt,
      onlyWalletInputs,
      oneRecord,
      recordKept,
      payeePaid,
      devPaid
    ))) && paidBy._2
  } else if (action == 2.toByte) {
    // Withdraw: the payee cancels an open request or clears a paid record.
    payee
  } else {
    sigmaProp(false)
  }
}
