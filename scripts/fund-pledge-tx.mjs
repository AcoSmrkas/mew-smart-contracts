// The transactions of a pledge campaign, as an app builds them (contracts/fund/pledge.es).
// Apps copy or port this file. Boxes are EIP-12 / node style (R4 as hex); amounts are bigints:
// nanoERG, or base units of the campaign's token.
import { OutputBuilder, TransactionBuilder } from '@fleet-sdk/core';
import { PAYOUT_BLOCKS } from './fund-pledge-tree.mjs';

const FEE_DIVISOR = 20n; // 5%, taken at payout. The contract holds the same number.
const MINER_FEE = 1_100_000n; // 0.0011 ERG
const FEE_BOX_ERG = 1_000_000n; // ERG in a fee box that holds a token
const BACKER_FEE_DIVISOR = 100n; // 1%, paid on top of a pledge
const MIN_FEE_ERG = 100_000n; // 0.0001 ERG; a node refuses a box with much less
/** ERG a token pledge carries, so that even one pledge can fund its payout or refund. */
export const TOKEN_PLEDGE_ERG = 5_000_000n; // 0.005 ERG
const MIN_SHARE = 400n; // a pledge counts from 1/400 of the goal
/**
 * Anyone can spend a box this many blocks old (about four years) as storage rent, and then its
 * script does not run. The sender dates a box, so one that old can turn up at a new campaign.
 */
export const RENT_BLOCKS = 1_051_200;
/**
 * The most pledges one payout spends: twice what any goal can need, so that every pledge can be
 * paid out once the goal is met (payoutGroups). A node's mempool takes this many with room to spare.
 */
export const MAX_PLEDGES = 800;

const sum = (xs) => xs.reduce((a, b) => a + b, 0n);
/** What a pledge adds to the goal. */
const pledged = (box, tokenId) => BigInt(tokenId ? box.assets[0].amount : box.value);

/** The output that makes a pledge. `backerKey` is the public key that can take it back. */
export function pledgeOutput({ ergoTree, tokenId, amount, backerKey }) {
	const output = new OutputBuilder(tokenId ? TOKEN_PLEDGE_ERG : amount, ergoTree);
	if (tokenId) output.addTokens({ tokenId, amount });
	return output.setAdditionalRegisters({ R4: '08cd' + backerKey });
}

/** What a backer pays Mew on top of a pledge: 1%, rounded up. */
export function backerFee({ tokenId, amount }) {
	const fee = (amount + BACKER_FEE_DIVISOR - 1n) / BACKER_FEE_DIVISOR;
	return tokenId || fee > MIN_FEE_ERG ? fee : MIN_FEE_ERG;
}

/**
 * The output that pays it, next to the pledge in the same transaction. The contract knows nothing
 * about it: it goes straight to Mew, and a backer who takes a pledge back doesn't get it back.
 */
export function backerFeeOutput({ tokenId, amount, feeAddress }) {
	const fee = backerFee({ tokenId, amount });
	const output = new OutputBuilder(tokenId ? FEE_BOX_ERG : fee, feeAddress);
	return tokenId ? output.addTokens({ tokenId, amount: fee }) : output;
}

/**
 * Whether a box at the campaign's address is a pledge as pledgeOutput makes it. Anyone can send
 * anything there. Its backer can take it back, whatever the amount.
 */
export function isPledge(box, tokenId) {
	if (!/^08cd0[23][0-9a-f]{64}$/.test(box.additionalRegisters?.R4 ?? '')) return false;
	if (!tokenId) return box.assets.length === 0;
	return box.assets.length === 1 && box.assets[0].tokenId === tokenId && BigInt(box.value) >= TOKEN_PLEDGE_ERG;
}

/** The least that counts as a pledge to a goal: 1/400 of it, rounded up. Apps take no less. */
export const leastPledge = (goal) => (goal + MIN_SHARE - 1n) / MIN_SHARE;

/**
 * Whether a box counts: for the amount raised, for a payout, and in an app's own log. Tiny pledges
 * don't, or thousands of them, which cost next to nothing, could get in the way of a payout. Nor
 * do pledges that reach RENT_BLOCKS by the last payout block: a payout can't have one as its first
 * input, and anyone could spend it before the payout. `end` is the campaign's last block.
 */
export const counts = (box, { tokenId, goal, end }) =>
	isPledge(box, tokenId) &&
	pledged(box, tokenId) >= leastPledge(goal) &&
	box.creationHeight > end + PAYOUT_BLOCKS - RENT_BLOCKS;

/**
 * Which pledges to pay out together: all that count, in as few groups of at most MAX_PLEDGES as
 * hold them, or [] while the goal is not met. Every group reaches the goal: one that didn't would
 * have fewer than 400 pledges and, being the poorest, would have kept the others to 400 at most,
 * and that many fit in fewer groups.
 */
export function payoutGroups(boxes, { tokenId, goal, end }) {
	const pledges = boxes
		.filter((box) => counts(box, { tokenId, goal, end }))
		.map((box) => ({ box, amount: pledged(box, tokenId) }))
		.sort((a, b) => (a.amount === b.amount ? 0 : a.amount < b.amount ? 1 : -1));
	const groups = Array.from({ length: Math.ceil(pledges.length / MAX_PLEDGES) }, () => ({ boxes: [], total: 0n }));
	// Largest first, each to the group that has the least so far.
	for (const { box, amount } of pledges) {
		const open = groups.filter((g) => g.boxes.length < MAX_PLEDGES);
		const group = open.reduce((a, b) => (b.total < a.total ? b : a));
		group.boxes.push(box);
		group.total += amount;
	}
	return groups.every((g) => g.total >= goal) ? groups.map((g) => g.boxes) : [];
}

/** One payout: the given pledges in, the creator's box first, the Mew fee second, nothing else. */
export function payoutTx({ boxes, tokenId, height, creatorAddress, feeAddress }) {
	const ergIn = sum(boxes.map((b) => BigInt(b.value)));
	const raised = sum(boxes.map((b) => pledged(b, tokenId)));
	const fee = raised / FEE_DIVISOR;
	const feeBoxErg = tokenId ? FEE_BOX_ERG : fee;
	const toCreator = new OutputBuilder(ergIn - feeBoxErg - MINER_FEE, creatorAddress);
	const toFee = new OutputBuilder(feeBoxErg, feeAddress);
	if (tokenId) {
		toCreator.addTokens({ tokenId, amount: raised - fee });
		if (fee > 0n) toFee.addTokens({ tokenId, amount: fee });
	}
	return new TransactionBuilder(height)
		.from(boxes)
		.configureSelector((s) => s.ensureInclusion(boxes.map((b) => b.boxId)))
		.to([toCreator, toFee])
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
}

/** A backer's own pledges back to their wallet. The pledges pay the miner fee themselves. */
export function refundTx({ boxes, height, address }) {
	return new TransactionBuilder(height)
		.from(boxes)
		.configureSelector((s) => s.ensureInclusion(boxes.map((b) => b.boxId)))
		.sendChangeTo(address)
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
}
