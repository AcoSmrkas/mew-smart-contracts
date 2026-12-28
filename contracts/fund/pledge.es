{
  // Mew Fund pledge, v1. One box per contribution, all-or-nothing.
  //
  // Every campaign compiles this source with its own constants, so each
  // campaign has its own address. ERG campaigns share one template and token
  // campaigns share another.
  //
  //   _creator      SigmaProp   the creator's key: gets the money when the goal is met
  //   _feeTree      Coll[Byte]  Mew fee address
  //   _tokenId      Coll[Byte]  the funding token; empty = ERG
  //   _goal         Long        nanoERG, or token base units
  //   _soloEnd      Int         last height at which only the creator can pay out
  //   _payoutEnd    Int         last height at which the campaign can be paid out
  //   _feeDivisor   Long        fee = raised / _feeDivisor (20 = 5%)
  //   _txFee        Long        most nanoERG a payout may leave for the miner
  //
  // Pledge box: R4 = the backer's SigmaProp. For a token campaign the box
  // holds the token plus a little ERG.
  //
  // Up to and including _payoutEnd: a payout, if the goal is met. Every input
  // must be a pledge of this campaign and the outputs are fixed:
  //   OUTPUTS(0)  the creator gets everything raised minus the fee, and all
  //               the ERG except the fee box and at most _txFee
  //   OUTPUTS(1)  the fee address gets the fee
  // A payout may leave pledges out, so while pledges still come in only the
  // creator can make one: anyone else could close the campaign the moment it
  // reaches the goal, and keep the rest from the creator. After _soloEnd
  // anyone can, with no signature.
  // Only INPUTS(0) runs the full check; every other pledge checks that
  // INPUTS(0) is a pledge of the same campaign whose script has to run, which
  // keeps the cost linear.
  //
  // After _payoutEnd: each backer can take their own box back.

  val isErg = _tokenId.size == 0

  val amountOf = { (b: Box) =>
    if (isErg) b.value
    else b.tokens.fold(0L, { (a: Long, t: (Coll[Byte], Long)) =>
      if (t._1 == _tokenId) a + t._2 else a
    })
  }

  if (HEIGHT <= _payoutEnd) {
    if (SELF.id == INPUTS(0).id) {
      val onlyPledges = INPUTS.forall({ (b: Box) => b.propositionBytes == SELF.propositionBytes })
      val raised      = INPUTS.fold(0L, { (a: Long, b: Box) => a + amountOf(b) })
      val ergIn       = INPUTS.fold(0L, { (a: Long, b: Box) => a + b.value })
      val fee         = raised / _feeDivisor
      val toCreator   = OUTPUTS(0)
      val toFee       = OUTPUTS(1)
      // ERG the fee box may hold: the fee itself, or the minimum box value
      // when the fee is paid in a token.
      val feeBoxErg   = if (isErg) fee else 1000000L

      val paysOut =
        onlyPledges &&
        raised >= _goal &&
        toCreator.propositionBytes == _creator.propBytes &&
        toFee.propositionBytes == _feeTree &&
        amountOf(toFee) >= fee &&
        amountOf(toCreator) >= raised - fee - (if (isErg) _txFee else 0L) &&
        toCreator.value >= ergIn - _txFee - feeBoxErg

      sigmaProp(paysOut) && (sigmaProp(HEIGHT > _soloEnd) || _creator)
    } else {
      // From 1,051,200 blocks on (about four years) anyone can spend a box as
      // storage rent, and its script does not run. The sender dates a box, so
      // one that old can turn up at a new campaign: never follow it.
      val first = INPUTS(0)
      sigmaProp(
        first.propositionBytes == SELF.propositionBytes &&
        first.creationInfo._1 > HEIGHT - 1051200
      )
    }
  } else {
    SELF.R4[SigmaProp].get
  }
}
