# Mew Fund pledge

All-or-nothing crowdfunding, used by [Mew Fund](https://fund.mewfinance.com).

Each contribution is its own box at the campaign's address. If the pledges reach
the goal, the creator is paid. If not, every backer takes their own boxes back.
**There are no admin keys.** Nobody, Mew included, can move a pledge except by
the rules below.

| blocks | what can happen |
|---|---|
| up to the campaign's end | the app takes pledges; the creator can pay out once the goal is met |
| the next 720 (about a day) | the creator can pay out |
| up to 2,160 after the end (about three days) | anyone can pay out, with no signature |
| after that | each backer can take their own pledges back |

| file | what |
|---|---|
| [`pledge.es`](pledge.es) | the contract |
| [`template.json`](template.json) | the compiled contract with a campaign's settings left out |
| [`vectors.json`](vectors.json) | example campaigns with their trees and addresses |
| [`fund-pledge-tree.mjs`](../../scripts/fund-pledge-tree.mjs) | `pledgeTree(settings)`: a campaign's ErgoTree from the template, no compiler needed |
| [`fund-pledge-tx.mjs`](../../scripts/fund-pledge-tx.mjs) | the pledge, payout and refund transactions |
| [`fund-pledge.mjs`](../../scripts/fund-pledge.mjs) | `compilePledge(settings)`: the same tree from the compiler |
| [`fund-pledge-template.mjs`](../../scripts/fund-pledge-template.mjs) | rewrites the two JSON files after a change to the contract |

Compiled as ErgoTree v1 with constants segregated. Every campaign has its own
address; ERG campaigns share one template and token campaigns share another.

## Campaign settings

| constant | meaning |
|---|---|
| `_creator` | the creator's key, from a plain wallet address: gets the money when the goal is met |
| `_feeTree` | the Mew fee address |
| `_tokenId` | the funding token; empty means ERG |
| `_goal` | in nanoERG or token base units |
| `_soloEnd` | the campaign's end + 720: until then only the creator can pay out |
| `_payoutEnd` | the campaign's end + 2,160: the last block for a payout |
| `_feeDivisor` | fee = raised / divisor (20 = 5%) |
| `_txFee` | most nanoERG a payout may leave for the miner (0.005 ERG) |

Two campaigns with the same settings have the same address, so an app must keep
them apart (one block between their ends is enough).

## Fees

- **5% at payout**, in the contract: `OUTPUTS(1)`, taken from what was raised.
- **1% on top of each pledge**, added by our apps: a box to the fee address in the
  same transaction (`backerFeeOutput`). The contract doesn't know about it, and
  a backer who takes a pledge back doesn't get it back.

## Pledge box

- R4: the backer's public key (SigmaProp).
- ERG campaign: the pledged ERG.
- Token campaign: the pledged token plus 0.005 ERG, so a payout can fund its
  outputs and the miner fee. The backer gets that ERG back on a refund.

## Spending

**Payout**, up to and including `_payoutEnd`:

- Every input is a pledge of this campaign; no wallet or other boxes.
- The pledges add up to at least `_goal`.
- `OUTPUTS(0)` pays the creator everything raised minus the fee, and all the ERG
  except the fee box and at most `_txFee`.
- `OUTPUTS(1)` pays the fee address the fee.
- Up to and including `_soloEnd` the creator signs. A payout may leave pledges
  out, so without this anyone could close a campaign the moment it reaches the
  goal, and the creator would lose the rest.
- Only `INPUTS(0)` runs the full check. Every other pledge checks that
  `INPUTS(0)` is a pledge of the same campaign, so the cost grows linearly:
  about 3,000 per pledge, and a mainnet node's mempool takes up to 4,900,000.
- `INPUTS(0)` must be less than 1,051,200 blocks old (about four years), going by
  its creation height. From then on anyone can spend a box as storage rent, and its
  script does not run, so the other pledges can't rely on it. Whoever makes a box
  picks its creation height, down to that of the newest coin they make it from, so one
  that old can turn up at a new campaign.

**Refund**, after `_payoutEnd`: the backer whose key is in R4.

## Known limits

- **The goal does not protect backers from the creator.** A creator who is short can
  pledge the rest themselves, pay out at once and get it back, for a fee of 5% of
  the goal. The contract can't tell a creator from a backer.
- A pledge is locked until `_payoutEnd`, even when the campaign has clearly failed.
- After the creator's day, whoever pays out chooses the pledges. Ones left out
  can be paid out only if they reach the goal again; otherwise they are refunded.
  A creator who pays out in time decides this themselves.
- The contract takes a pledge of any size. Our apps count one from 1/400 of the goal
  (`counts`): thousands of tiny ones, which cost next to nothing, could otherwise get
  in the way of a payout. They put up to 800 pledges in one payout, so once the goal
  is met every pledge that counts can be paid out. Smaller ones go back to their backers.
- They don't count a pledge either that will be old enough for storage rent by
  `_payoutEnd`. Wallets date a box the block it is made, so only one made by hand can be.
  Its backer can take it back after `_payoutEnd`, less the rent if someone has collected it.
- The contract can't tell when a pledge was made. One sent after the end still
  counts until `_payoutEnd`.
- One funding asset per campaign. The contract does not protect other tokens in
  a pledge box, and a box without a valid R4 can be paid out but never refunded.
  Our apps never make such boxes, and ignore them (`isPledge`).

## Checks

```
npm test                              # the contract's rules, and what the apps use
node scripts/mutate-fund-pledge.mjs   # weakens each rule, expects a test to fail
```

[`testnet-fund-pledge.mjs`](../../scripts/testnet-fund-pledge.mjs) runs whole
campaigns on testnet, in ERG and in a token: payouts by the creator and by anyone,
refunds, both limits at the exact block, and 58 transactions the node has to
refuse. It also measures what a pledge costs a node in a payout: 800 of them cost
about 2.5 million on mainnet, half of what a mempool takes. Last run on
2026-12-28 (from block 705098), for example
[`b8451433`](https://testnet.ergoplatform.com/en/transactions/b845143343a13d4ae230e9726f4fcf89655bee1be75b0874de3d940bd2858c0a)
(the creator's payout),
[`5a4ef7f8`](https://testnet.ergoplatform.com/en/transactions/5a4ef7f84a492904b9a1040939d74479fd03fdac87fc4f34ba4dee0e2f86125c)
(250 pledges paid out with no signature) and
[`b391966e`](https://testnet.ergoplatform.com/en/transactions/b391966e47ee34995c11e2030d7ea0dd60e17f859258b37b0645034bb41a3c0a)
(a refund). Testnet has fewer than 1,051,200 blocks, so the rule about the age of
`INPUTS(0)` is tested on the mock chain only.
