{
  // Mew V2 full-range pool, token/token. A constant-product pool like Spectrum's, except that
  // its successor can sit at any output, so several pools can trade in one transaction.
  // No protocol fee: LPs keep the whole fee, and nothing outside the pool can change its terms.
  //
  // Tokens: [pool NFT, LP, X, Y]; the box's ERG only pays for the box and never decreases.
  // R4 Int: fee numerator of 10000 (9970 = 0.3%, all of it to LPs).
  // The LP token is minted at Long.MaxValue; whatever is outside the box is the supply.
  //
  // Context: var 0 Int = index of the successor output.
  //
  // Derived from Crux Finance's full-range pool (ErgoDex "V2", read from chain; no source is
  // published): the same swap, deposit and redeem rules, with its config box check and
  // protocol fee removed, and Spectrum's rule (ERG never decreases) in place of a 2.6 ERG floor.
  val successor = OUTPUTS(getVar[Int](0).get)
  val feeNum    = SELF.R4[Int].get

  val poolNft = SELF.tokens(0)
  val lp0     = SELF.tokens(1)
  val x0Token = SELF.tokens(2)
  val y0Token = SELF.tokens(3)
  val lp1     = successor.tokens(1)
  val x1Token = successor.tokens(2)
  val y1Token = successor.tokens(3)

  val supply0     = 9223372036854775807L - lp0._2
  val deltaSupply = (9223372036854775807L - lp1._2) - supply0
  val deltaX      = x1Token._2 - x0Token._2
  val deltaY      = y1Token._2 - y0Token._2

  val x0       = x0Token._2.toBigInt
  val y0       = y0Token._2.toBigInt
  val dx       = deltaX.toBigInt
  val dy       = deltaY.toBigInt
  val s0       = supply0.toBigInt
  val ds       = deltaSupply.toBigInt
  val feeDenom = 10000.toBigInt

  val validSwap = feeNum > 0 && feeNum <= 10000 && {
    val fee = feeNum.toBigInt
    if (deltaX > 0L) y0 * dx * fee >= -dy * (x0 * feeDenom + dx * fee)
    else x0 * dy * fee >= -dx * (y0 * feeDenom + dy * fee)
  }
  // LP minted is at most the smaller share the deposit buys.
  val validDeposit = ds <= min(dx * s0 / x0, dy * s0 / y0)
  // LP burned (ds < 0) pays out at most its share of each side (dx, dy < 0).
  val validRedeem = dx * s0 >= ds * x0 && dy * s0 >= ds * y0

  val validAction =
    if (deltaSupply == 0L) validSwap
    else if (deltaX > 0L && deltaY > 0L) validDeposit
    else validRedeem

  sigmaProp(
    successor.propositionBytes == SELF.propositionBytes &&
    successor.R4[Int].get == feeNum &&
    successor.tokens(0) == poolNft &&
    lp1._1 == lp0._1 &&
    x1Token._1 == x0Token._1 &&
    y1Token._1 == y0Token._1 &&
    successor.tokens.size == 4 &&
    validAction &&
    successor.value >= SELF.value &&
    // A fresh creation height on every spend: an active pool never ages into storage rent.
    successor.creationInfo._1 >= HEIGHT - 720 &&
    INPUTS.filter({ (b: Box) => b.tokens.size > 0 && b.tokens(0)._1 == poolNft._1 }).size == 1
  )
}
