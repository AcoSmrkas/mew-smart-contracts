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
  // R7 Long:        minOut, the least the trader accepts (at least 1), in units of what is bought.
  // R8 Coll[Long]:  (exFee, maxMinerFee) in nanoERG. The filler keeps the exFee and whatever
  //                 of maxMinerFee it does not pay the miner.
  //
  // Fill: context var 0 Int of this input = index of the reward output. No signature.
  // Refund: no var 0, signed by the redeemer.
  //
  // The refund must not depend on R5-R8 or on any other box: reading a register of another
  // type than expected fails the script. The compiler moves values that a lazy expression
  // (an `if` branch, the right side of `&&` or `||`) shares with the rest of the fill branch
  // above the `if` below, where the refund runs them too. So the fill branch has no lazy
  // expression: it picks values from collections and combines conditions with allOf / anyOf,
  // every value in it is defined for any transaction, and the tests refund orders with each
  // of R5-R8 missing or of the wrong type.
  val redeemer    = SELF.R4[SigmaProp].get
  val rewardIndex = getVar[Int](0)

  if (rewardIndex.isDefined) {
    val none        = (Coll[Byte](), 0L)
    val poolNftId   = SELF.R5[Coll[Byte]].getOrElse(Coll[Byte]())
    val base        = SELF.R6[Long].getOrElse(0L)
    val minOut      = SELF.R7[Long].getOrElse(0L)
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
      allOf(Coll(first._1 == poolNftId, first._2 == 1L))
    })
    val pool     = pools.getOrElse(0, SELF)
    val poolHash = blake2b256(pool.propositionBytes)
    val n2t      = poolHash == fromBase16("f98a8e625ec8c5f8ca72a2be314c92134ddc9d6d0c1a6ccaa453787a3a5f877d")
    val t2t      = poolHash == fromBase16("20abab25b548fc8ff06c6ae206fd6799c86eff0e48120aa81ef9a5ec9746e210")

    // Pool sides, by position: ERG/token tokens [NFT, LP, Y] with X = the box value;
    // token/token tokens [NFT, LP, X, Y]. The pool box must hold exactly those tokens (its
    // script fixes the count of its next box, not of itself).
    val token2  = pool.tokens.getOrElse(2, none)
    val token3  = pool.tokens.getOrElse(3, none)
    val isN2t   = if (n2t) 1 else 0
    val y       = Coll(token3, token2)(isN2t)
    val xAmount = Coll(token2._2, pool.value)(isN2t)

    // The order sells X for Y, or Y for X; anything else cannot be filled (refund only),
    // including a token/token pool whose X and Y are the same token.
    val ergIn   = SELF.tokens.size == 0
    val sold    = SELF.tokens.getOrElse(0, none)
    val tokenIn = allOf(Coll(SELF.tokens.size == 1, sold._2 == base))
    val t2tOk   = allOf(Coll(t2t, token2._1 != y._1))
    val sellsX  = anyOf(Coll(
      allOf(Coll(n2t, ergIn)),
      allOf(Coll(t2tOk, tokenIn, sold._1 == token2._1))
    ))
    val sellsY  = allOf(Coll(anyOf(Coll(n2t, t2tOk)), tokenIn, sold._1 == y._1))
    val ergOut  = allOf(Coll(n2t, sellsY))

    val x1         = if (sellsX) 1 else 0
    val outId      = Coll(token2._1, y._1)(x1)
    val reserveIn  = Coll(y._2, xAmount)(x1).toBigInt
    val reserveOut = Coll(xAmount, y._2)(x1).toBigInt
    val fee        = pool.R4[Int].getOrElse(0)

    // ERG that stays the trader's: everything but the ERG sold and the two fees.
    val ergKept = SELF.value.toBigInt - Coll(0L, base)(if (ergIn) 1 else 0).toBigInt -
      exFee.toBigInt - maxMinerFee.toBigInt

    // What the trader receives; -1 (never enough) when the reward does not carry it first.
    val got      = reward.tokens.getOrElse(0, none)
    val tokenOut = Coll(-1L, got._2)(if (got._1 == outId) 1 else 0).toBigInt
    val out      = Coll(tokenOut, reward.value.toBigInt - ergKept)(if (ergOut) 1 else 0)

    // At least what the pool pays for baseAmount at its input reserves and fee. The pool lets
    // out go up to floor(reserveOut * base * fee / (reserveIn * 10000 + base * fee)); out is at
    // least that floor exactly when (out + 1) * (reserveIn * 10000 + base * fee) exceeds
    // reserveOut * base * fee, which is the check below.
    val one  = 1.toBigInt
    val fair = (out + one) * reserveIn * 10000.toBigInt >
      base.toBigInt * fee.toBigInt * (reserveOut - out - one)

    sigmaProp(allOf(Coll(
      anyOf(Coll(sellsX, sellsY)),
      pool.tokens.size == Coll(4, 3)(isN2t),
      base > 0L,
      minOut > 0L,
      fee > 0,
      fee <= 10000,
      reward.propositionBytes == redeemer.propBytes,
      reward.R4[Coll[Byte]].getOrElse(Coll[Byte]()) == SELF.id,
      reward.value.toBigInt >= ergKept,
      out >= minOut.toBigInt,
      fair
    )))
  } else {
    redeemer
  }
}
