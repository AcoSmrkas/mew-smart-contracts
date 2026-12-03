{
  // Mew V2 swap order. A trader locks what they sell here; anyone may fill the order against
  // the Mew V2 pool it names, paying the trader everything that pool gives for it. The trader
  // (R4) can take the box back at any time. One fixed address for every order and pool.
  //
  // Tokens: none (selling ERG) or exactly [token sold, baseAmount].
  // Value: (ERG sold) + exFee + maxMinerFee + the ERG the trader's new box keeps.
  // R4 SigmaProp:   redeemer; the reward goes to its address, and only it can refund.
  // R5 Coll[Byte]:  NFT id of the Mew V2 pool to trade with.
  // R6 Long:        baseAmount, in units of what is sold (nanoERG when selling ERG).
  // R7 Long:        minOut, the least the trader accepts, in units of what is bought.
  // R8 Coll[Long]:  (exFee, maxMinerFee) in nanoERG. The filler keeps the exFee and whatever
  //                 of maxMinerFee it does not pay the miner.
  //
  // Fill: context var 0 Int of this input = index of the reward output. No signature.
  // Refund: no var 0, signed by the redeemer.
  //
  // The compiler moves any expression used twice to the top of the script, where it runs on
  // the refund path too. So every such expression below reads with a default instead of
  // failing, and counts ERG in BigInt; only the two register reads of other boxes (the
  // pool's R4, the reward's R4) can fail, and each is used once, inside the fill branch.
  val redeemer    = SELF.R4[SigmaProp].get
  val rewardIndex = getVar[Int](0)

  if (rewardIndex.isDefined) {
    val none        = (Coll[Byte](), 0L)
    val poolNftId   = SELF.R5[Coll[Byte]].getOrElse(Coll[Byte]())
    val base        = SELF.R6[Long].getOrElse(0L)
    val minOut      = SELF.R7[Long].getOrElse(9223372036854775807L)
    val fees        = SELF.R8[Coll[Long]].getOrElse(Coll[Long]())
    val exFee       = fees.getOrElse(0, 0L)
    val maxMinerFee = fees.getOrElse(1, 0L)
    val reward      = OUTPUTS.getOrElse(rewardIndex.getOrElse(-1), SELF)

    // The pool is whichever input holds exactly one of its NFT first, and it must run one of
    // the two Mew V2 pool scripts byte for byte (the same template with another constant is
    // another script), so a box that only looks like the pool cannot set the price. That
    // script refuses a second input holding its NFT.
    val pools = INPUTS.filter({ (b: Box) =>
      val first = b.tokens.getOrElse(0, none)
      first._1 == poolNftId && first._2 == 1L
    })
    val pool  = pools.getOrElse(0, SELF)
    val poolHash = blake2b256(pool.propositionBytes)
    val n2t   = poolHash == fromBase16("f98a8e625ec8c5f8ca72a2be314c92134ddc9d6d0c1a6ccaa453787a3a5f877d")
    val t2t   = poolHash == fromBase16("20abab25b548fc8ff06c6ae206fd6799c86eff0e48120aa81ef9a5ec9746e210")

    // Pool sides. ERG/token: tokens [NFT, LP, Y], X = the box value.
    // token/token: tokens [NFT, LP, X, Y].
    val token2  = pool.tokens.getOrElse(2, none)
    val token3  = pool.tokens.getOrElse(3, none)
    val y       = if (n2t) token2 else token3
    val xAmount = if (n2t) pool.value else token2._2

    // 1: the order sells X for Y. 2: it sells Y for X. 0: it cannot be filled (refund only),
    // which includes a token/token pool whose X and Y are the same token.
    val ergIn = SELF.tokens.size == 0
    val sold  = SELF.tokens.getOrElse(0, none)
    val side =
      if (ergIn) {
        if (n2t) 1 else 0
      } else if (SELF.tokens.size == 1 && sold._2 == base) {
        if (n2t) {
          if (sold._1 == y._1) 2 else 0
        } else if (t2t && token2._1 != y._1) {
          if (sold._1 == token2._1) 1 else if (sold._1 == y._1) 2 else 0
        } else 0
      } else 0

    val ergOut     = n2t && side == 2
    val outId      = if (side == 1) y._1 else token2._1
    val reserveIn  = (if (side == 1) xAmount else y._2).toBigInt
    val reserveOut = (if (side == 1) y._2 else xAmount).toBigInt

    // ERG that stays the trader's: everything but the ERG sold and the two fees.
    val ergKept = SELF.value.toBigInt - (if (ergIn) base else 0L).toBigInt -
      exFee.toBigInt - maxMinerFee.toBigInt

    // What the trader receives; -1 (never enough) when the reward does not carry it first.
    val got = reward.tokens.getOrElse(0, none)
    val out =
      if (ergOut) reward.value.toBigInt - ergKept
      else if (got._1 == outId) got._2.toBigInt
      else (-1).toBigInt

    // At least what the pool pays for baseAmount at its input reserves and fee. The pool lets
    // out go up to floor(reserveOut * base * fee / (reserveIn * 10000 + base * fee)); out is at
    // least that floor exactly when (out + 1) * (reserveIn * 10000 + base * fee) exceeds
    // reserveOut * base * fee, written here with the fee once.
    val one  = 1.toBigInt
    val fair = (out + one) * reserveIn * 10000.toBigInt >
      base.toBigInt * pool.R4[Int].get.toBigInt * (reserveOut - out - one)

    sigmaProp(
      side != 0 &&
      base > 0L &&
      reward.propositionBytes == redeemer.propBytes &&
      reward.R4[Coll[Byte]].get == SELF.id &&
      reward.value.toBigInt >= ergKept &&
      out >= minOut.toBigInt &&
      fair
    )
  } else {
    redeemer
  }
}
