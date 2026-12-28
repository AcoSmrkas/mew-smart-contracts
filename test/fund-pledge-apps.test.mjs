// Tests for what an app needs to run a pledge campaign (contracts/fund/pledge.es): the tree
// built from the template, the pledge, payout and refund transactions, and their size limits.
// The contract's own rules are tested in fund-pledge.test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ErgoAddress, TransactionBuilder } from '@fleet-sdk/core';
import { hex } from '@fleet-sdk/crypto';
import { BLOCKCHAIN_PARAMETERS, MockChain } from '@fleet-sdk/mock-chain';
import { SGroupElement, SSigmaProp } from '@fleet-sdk/serializer';
import { MAX_END, PAYOUT_BLOCKS, pledgeTree, SOLO_BLOCKS } from '../scripts/fund-pledge-tree.mjs';
import {
	backerFee,
	backerFeeOutput,
	counts,
	isPledge,
	leastPledge,
	MAX_PLEDGES,
	payoutGroups,
	payoutTx,
	pledgeOutput,
	refundTx
} from '../scripts/fund-pledge-tx.mjs';
import { compilePledge } from '../scripts/fund-pledge.mjs';

const ERG = 1_000_000_000n;
const TOKEN = 'cc'.repeat(32);
const NOW = 2_000_000;
const END = NOW + 5_000;
const RENT_BLOCKS = 1_051_200; // a box this old can be spent as storage rent (about 4 years)
// What a mainnet node takes into its mempool: maxTransactionCost and maxTransactionSize.
const NODE_LIMITS = { ...BLOCKCHAIN_PARAMETERS, maxBlockCost: 4_900_000, outputCost: 298 };
const MAX_TX_SIZE = 98_304;

/** pledgeTree takes keys and trees, not addresses, so it needs no library. */
function treeParams({ creatorAddress, feeAddress, tokenId, goal, end }) {
	const treeOf = (address) => ErgoAddress.fromBase58(address).ergoTree;
	return { creatorKey: treeOf(creatorAddress).slice(6), feeTree: treeOf(feeAddress), tokenId, goal, end };
}

function setup({ tokenId = null, goal = 100n * ERG } = {}) {
	const chain = new MockChain({ height: NOW, parameters: NODE_LIMITS });
	const [creator, fee, alice, bob] = ['creator', 'fee', 'alice', 'bob'].map((n) => chain.newParty(n));
	for (const p of [alice, bob]) p.addBalance({ nanoergs: 1_000n * ERG, tokens: [{ tokenId: TOKEN, amount: 10n ** 12n }] });
	const params = {
		creatorAddress: creator.address.encode(),
		feeAddress: fee.address.encode(),
		tokenId,
		goal,
		end: END
	};
	const tree = pledgeTree(treeParams(params));
	const campaign = chain.addParty(tree, 'campaign');
	return { chain, creator, fee, alice, bob, campaign, params, tree, tokenId, goal };
}

const run = (c, tx, signers = []) => c.chain.execute(tx, { signers, throw: false });
const keyOf = (party) => hex.encode(party.key.publicKey);
const balanceOf = (party, id) => party.balance.tokens.find((t) => t.tokenId === id)?.amount ?? 0n;

/** A pledge as an app makes it: a normal wallet transaction with the pledge and the backer's fee. */
function pledgeFrom(c, who, amount) {
	const tx = new TransactionBuilder(c.chain.height)
		.from(who.utxos.toArray())
		.to([
			pledgeOutput({ ergoTree: c.tree, tokenId: c.tokenId, amount, backerKey: keyOf(who) }),
			backerFeeOutput({ tokenId: c.tokenId, amount, feeAddress: c.params.feeAddress })
		])
		.sendChangeTo(who.address.encode())
		.payFee(1_100_000n)
		.build()
		.toEIP12Object();
	assert.equal(run(c, tx, [who]), true, 'the pledge itself must pass');
}

const payout = (c, boxes = c.campaign.utxos.toArray()) =>
	payoutTx({
		boxes,
		tokenId: c.tokenId,
		height: c.chain.height,
		creatorAddress: c.params.creatorAddress,
		feeAddress: c.params.feeAddress
	});

describe('pledgeTree', () => {
	const vectors = JSON.parse(readFileSync(new URL('../contracts/fund/vectors.json', import.meta.url), 'utf8'));
	for (const v of vectors) {
		it(`${v.name}: the compiler and the template both give the published tree`, () => {
			const params = { ...v.params, goal: BigInt(v.params.goal) };
			assert.equal(compilePledge(params), v.ergoTree);
			assert.equal(pledgeTree(treeParams(params)), v.ergoTree);
			assert.equal(ErgoAddress.fromErgoTree(v.ergoTree).encode(), v.address);
		});
	}

	it('matches the compiler for any settings', () => {
		// Around every size step of a goal and a height, plus random ones.
		const goals = [1n, 63n, 64n, 8191n, 8192n, (1n << 31n) - 1n, 1n << 31n, 1n << 53n, (1n << 62n) - 1n, 1n << 62n, (1n << 63n) - 1n];
		const ends = [1, 8191, 8192, 1_048_575 - PAYOUT_BLOCKS, 1_048_576 - SOLO_BLOCKS, 134_217_728, MAX_END];
		const random = Array.from({ length: 10 }, () => BigInt(Math.floor(Math.random() * 2 ** 52)) + 1n);
		const { params, alice } = setup();
		const cases = [
			...goals.map((goal, i) => ({ goal, end: ends[i % ends.length] })),
			...random.map((goal) => ({ goal, end: 1_900_000 + Number(goal % 300_000n) }))
		];
		cases.forEach((x, i) => {
			const tokenId = i % 3 ? null : hex.encode(crypto.getRandomValues(new Uint8Array(32)));
			const creatorAddress = i % 2 ? params.creatorAddress : alice.address.encode();
			const p = { ...params, ...x, tokenId, creatorAddress };
			assert.equal(pledgeTree(treeParams(p)), compilePledge(p), `goal ${p.goal}, end ${p.end}, token ${tokenId}`);
		});
	});

	it('refuses settings no payout could meet, and heights it would encode wrongly', () => {
		const ok = treeParams(setup().params);
		assert.throws(() => pledgeTree({ ...ok, goal: 0n }), /goal/);
		assert.throws(() => pledgeTree({ ...ok, goal: 1n << 63n }), /goal/);
		assert.throws(() => pledgeTree({ ...ok, goal: 100 }), /goal/);
		assert.throws(() => pledgeTree({ ...ok, end: 0 }), /end/);
		assert.throws(() => pledgeTree({ ...ok, end: 1.5 }), /end/);
		assert.throws(() => pledgeTree({ ...ok, end: MAX_END + 1 }), /end/);
		assert.throws(() => pledgeTree({ ...ok, tokenId: 'CC'.repeat(32) }), /tokenId/);
		assert.throws(() => pledgeTree({ ...ok, tokenId: '' }), /tokenId/);
		assert.throws(() => pledgeTree({ ...ok, creatorKey: ok.creatorKey.slice(2) }), /creatorKey/);
	});
});

describe('a campaign run by an app', () => {
	for (const tokenId of [null, TOKEN]) {
		const kind = tokenId ? 'token' : 'ERG';
		const unit = tokenId ? 1n : ERG;

		it(`${kind}: pledges, then a payout signed by the creator`, () => {
			const c = setup({ tokenId, goal: 100n * unit });
			pledgeFrom(c, c.alice, 60n * unit);
			pledgeFrom(c, c.bob, 45n * unit);
			assert.ok(c.campaign.utxos.toArray().every((b) => isPledge(b, tokenId)));
			// The campaign holds the whole pledges; Mew has 1% on top of each.
			assert.equal(tokenId ? balanceOf(c.campaign, TOKEN) : c.campaign.balance.nanoergs, 105n * unit);
			assert.equal(tokenId ? balanceOf(c.fee, TOKEN) : c.fee.balance.nanoergs, tokenId ? 2n : (105n * ERG) / 100n);
			assert.equal(run(c, payout(c), [c.creator]), true);
			assert.equal(c.campaign.utxos.length, 0);
			if (tokenId) {
				assert.equal(balanceOf(c.creator, TOKEN), 100n); // 105 less 5%, rounded down
				assert.equal(balanceOf(c.fee, TOKEN), 2n + 5n);
			} else {
				assert.equal(c.creator.balance.nanoergs, 105n * ERG - (105n * ERG) / 20n - 1_100_000n);
				assert.equal(c.fee.balance.nanoergs, (105n * ERG) / 100n + (105n * ERG) / 20n);
			}
		});

		it(`${kind}: pledges, then each backer takes their own back, without the 1%`, () => {
			const c = setup({ tokenId, goal: 1_000n * unit });
			const before = [c.alice.balance.nanoergs, balanceOf(c.alice, TOKEN)];
			pledgeFrom(c, c.alice, 30n * unit);
			pledgeFrom(c, c.alice, 12n * unit);
			pledgeFrom(c, c.bob, 20n * unit);
			c.chain.jumpTo(END + PAYOUT_BLOCKS);
			const mine = c.campaign.utxos.toArray().filter((b) => b.additionalRegisters.R4 === '08cd' + keyOf(c.alice));
			assert.equal(mine.length, 2);
			const tx = refundTx({ boxes: mine, height: c.chain.height, address: c.alice.address.encode() });
			assert.equal(run(c, tx, [c.alice]), true);
			const paid = tokenId ? [2n * 1_000_000n, 2n] : [(42n * ERG) / 100n, 0n]; // to Mew, in ERG and token
			assert.deepEqual(
				[c.alice.balance.nanoergs, balanceOf(c.alice, TOKEN)],
				[before[0] - 3n * 1_100_000n - paid[0], before[1] - paid[1]]
			);
			assert.equal(c.campaign.utxos.length, 1);
		});
	}
});

describe('a pledge dated long ago', () => {
	it('is left out of the payout, which it would block as the first input', () => {
		const c = setup();
		pledgeFrom(c, c.alice, 60n * ERG);
		pledgeFrom(c, c.bob, 45n * ERG);
		// The largest, so it would go first.
		const R4 = '08cd' + keyOf(c.alice);
		c.campaign.addUTxOs({ value: 90n * ERG, assets: [], ergoTree: c.tree, creationHeight: NOW - RENT_BLOCKS, additionalRegisters: { R4 } });
		const all = c.campaign.utxos.toArray().sort((a, b) => a.creationHeight - b.creationHeight);
		assert.equal(run(c, payout(c, all), [c.creator]), false);

		const groups = payoutGroups(all, { tokenId: null, goal: c.goal, end: END });
		assert.deepEqual(groups.map((g) => g.map((b) => b.value)), [[60n * ERG, 45n * ERG]]);
		assert.equal(run(c, payout(c, groups[0]), [c.creator]), true);
	});
});

describe("the backer's fee", () => {
	it('is 1% on top of the pledge, rounded up', () => {
		assert.equal(backerFee({ amount: 60n * ERG }), (60n * ERG) / 100n);
		assert.equal(backerFee({ amount: 1_234_567_801n }), 12_345_679n);
		assert.equal(backerFee({ tokenId: TOKEN, amount: 100n }), 1n);
		assert.equal(backerFee({ tokenId: TOKEN, amount: 101n }), 2n);
	});

	it('is never less ERG than a node lets a box hold', () => {
		const amount = 2_500_000n; // the smallest pledge there can be: 1/400 of the smallest goal
		const fee = backerFee({ amount });
		assert.equal(fee, 100_000n);
		const output = backerFeeOutput({ amount, feeAddress: setup().params.feeAddress }).setCreationHeight(NOW);
		assert.equal(output.value, fee);
		assert.ok(fee >= 360n * BigInt(output.estimateSize(fee)), '360 nanoERG per byte');
	});
});

describe('isPledge', () => {
	const R4 = SSigmaProp(SGroupElement(setup().alice.key.publicKey)).toHex();
	const box = (value, assets = [], r4 = R4) => ({ value, assets, additionalRegisters: r4 ? { R4: r4 } : {} });
	const token = { tokenId: TOKEN, amount: 5n };

	it('takes only boxes made the way an app makes them', () => {
		assert.equal(isPledge(box(ERG), null), true);
		assert.equal(isPledge(box(ERG, [token]), null), false, 'a token in an ERG pledge');
		assert.equal(isPledge(box(ERG, [], null), null), false, 'nobody could take it back');
		assert.equal(isPledge(box(ERG, [], '0e0101'), null), false, 'R4 is not a key');
		assert.equal(isPledge(box(5_000_000n, [token]), TOKEN), true);
		assert.equal(isPledge(box('5000000', [{ ...token, amount: '5' }]), TOKEN), true, 'amounts as strings');
		assert.equal(isPledge(box(4_999_999n, [token]), TOKEN), false, 'too little ERG for the payout');
		assert.equal(isPledge(box(ERG), TOKEN), false, 'no token');
		assert.equal(isPledge(box(ERG, [{ ...token, tokenId: 'dd'.repeat(32) }]), TOKEN), false, 'another token');
		assert.equal(isPledge(box(ERG, [token, { ...token, tokenId: 'dd'.repeat(32) }]), TOKEN), false, 'an extra token');
	});
});

describe('counts', () => {
	const R4 = '08cd' + '02'.repeat(33);
	const erg = (value, creationHeight = NOW) => ({ value, assets: [], creationHeight, additionalRegisters: { R4 } });
	const token = (amount) => ({ value: 5_000_000n, assets: [{ tokenId: TOKEN, amount }], creationHeight: NOW, additionalRegisters: { R4 } });

	it('takes a pledge from 1/400 of the goal, rounded up', () => {
		assert.equal(leastPledge(100n * ERG), ERG / 4n);
		assert.equal(leastPledge(799n), 2n);
		assert.equal(leastPledge(1n), 1n);
		assert.equal(counts(erg(ERG / 4n), { tokenId: null, goal: 100n * ERG, end: END }), true);
		assert.equal(counts(erg(ERG / 4n - 1n), { tokenId: null, goal: 100n * ERG, end: END }), false);
		assert.equal(counts(token(2n), { tokenId: TOKEN, goal: 799n, end: END }), true);
		assert.equal(counts(token('2'), { tokenId: TOKEN, goal: 799n, end: END }), true, 'amounts as strings');
		assert.equal(counts(token(1n), { tokenId: TOKEN, goal: 799n, end: END }), false);
	});

	it('takes only pledges that stay too young for storage rent until the last payout block', () => {
		const rule = { tokenId: null, goal: ERG, end: END };
		const tooOld = END + PAYOUT_BLOCKS - RENT_BLOCKS; // RENT_BLOCKS old in that block
		assert.equal(counts(erg(ERG, tooOld), rule), false);
		assert.equal(counts(erg(ERG, tooOld + 1), rule), true);
		assert.equal(counts({ ...erg(ERG), creationHeight: undefined }, rule), false, 'no height');
		assert.equal(counts(erg(ERG), { tokenId: null, goal: ERG }), false, 'no end');
	});

	it('takes only pledges', () => {
		assert.equal(counts({ ...erg(ERG), additionalRegisters: {} }, { tokenId: null, goal: ERG, end: END }), false);
		assert.equal(counts(erg(ERG), { tokenId: TOKEN, goal: 100n, end: END }), false);
	});
});

describe('payoutGroups', () => {
	const R4 = '08cd' + '02'.repeat(33);
	const boxes = (n, value) => Array.from({ length: n }, (_, i) => ({ boxId: String(i), value, assets: [], creationHeight: NOW, additionalRegisters: { R4 } }));
	const total = (g) => g.reduce((a, b) => a + b.value, 0n);

	it('is empty below the goal', () => {
		assert.deepEqual(payoutGroups(boxes(9, ERG), { tokenId: null, goal: 10n * ERG, end: END }), []);
		assert.deepEqual(payoutGroups([], { tokenId: null, goal: 1n, end: END }), []);
	});

	it('is one payout of everything up to the limit', () => {
		const all = boxes(MAX_PLEDGES, ERG);
		const groups = payoutGroups(all, { tokenId: null, goal: 10n * ERG, end: END });
		assert.equal(groups.length, 1);
		assert.equal(groups[0].length, MAX_PLEDGES);
	});

	it('splits more pledges into payouts that each reach the goal', () => {
		const all = [...boxes(MAX_PLEDGES, ERG), { ...boxes(1, 50n * ERG)[0], boxId: 'big' }];
		const groups = payoutGroups(all, { tokenId: null, goal: 100n * ERG, end: END });
		assert.equal(groups.length, 2);
		assert.equal(new Set(groups.flat().map((b) => b.boxId)).size, MAX_PLEDGES + 1);
		for (const g of groups) assert.ok(total(g) >= 100n * ERG && g.length <= MAX_PLEDGES);
	});

	it('pays out 799 of the smallest pledges at once', () => {
		// Almost two goals: the pledges past the first 400 can't reach it again on their own.
		const groups = payoutGroups(boxes(799, ERG / 4n), { tokenId: null, goal: 100n * ERG, end: END });
		assert.deepEqual(groups.map((g) => g.length), [799]);
	});

	it('leaves no pledge behind once the goal is met', () => {
		const goal = 100n * ERG;
		const least = leastPledge(goal);
		let seed = 1;
		const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
		const sizes = [
			() => least, // all the smallest there are
			() => least + BigInt(Math.floor(random() * 1e9)),
			(i) => (i % 400 ? least : 1_000n * ERG), // a few large ones
			(i) => (i === 0 ? 50_000n * ERG : least)
		];
		for (const size of sizes) {
			for (const n of [400, 401, 799, 800, 801, 1_000, 1_600, 1_601, 2_399, 5_000]) {
				const all = Array.from({ length: n }, (_, i) => ({ ...boxes(1, size(i))[0], boxId: String(i) }));
				const groups = payoutGroups(all, { tokenId: null, goal, end: END });
				assert.equal(new Set(groups.flat().map((b) => b.boxId)).size, n, `${n} pledges`);
				for (const g of groups) assert.ok(total(g) >= goal && g.length <= MAX_PLEDGES);
			}
		}
	});

	it('is not put off by thousands of tiny pledges', () => {
		const tiny = boxes(3_000, 200_000n).map((b) => ({ ...b, boxId: 'tiny' + b.boxId }));
		const real = boxes(10, 11n * ERG);
		const groups = payoutGroups([...tiny, ...real], { tokenId: null, goal: 100n * ERG, end: END });
		assert.deepEqual(groups.map((g) => g.map((b) => b.boxId).sort()), [real.map((b) => b.boxId)]);
		assert.deepEqual(payoutGroups(tiny, { tokenId: null, goal: 100n * ERG, end: END }), []);
	});

	it('leaves out boxes that are not pledges', () => {
		const odd = { ...boxes(1, 1_000n * ERG)[0], boxId: 'odd', assets: [{ tokenId: TOKEN, amount: 1n }] };
		assert.deepEqual(payoutGroups([odd], { tokenId: null, goal: ERG, end: END }), []);
		const groups = payoutGroups([odd, ...boxes(2, ERG)], { tokenId: null, goal: ERG, end: END });
		assert.deepEqual(groups.map((g) => g.map((b) => b.boxId)), [['0', '1']]);
	});
});

describe('scale', () => {
	for (const tokenId of [null, TOKEN]) {
		it(`a node's mempool takes a payout of ${MAX_PLEDGES} ${tokenId ? 'token' : 'ERG'} pledges`, () => {
			const c = setup({ tokenId, goal: BigInt(MAX_PLEDGES) });
			const R4 = '08cd' + keyOf(c.alice);
			for (let i = 0; i < MAX_PLEDGES; i++) {
				const amount = ERG + BigInt(i);
				c.campaign.addBalance(
					tokenId ? { nanoergs: 5_000_000n, tokens: [{ tokenId, amount }] } : { nanoergs: amount },
					{ R4 }
				);
			}
			const tx = payout(c);
			assert.equal(tx.inputs.length, MAX_PLEDGES);
			assert.ok(MAX_PLEDGES * 40 + 2_000 < MAX_TX_SIZE); // 32 id bytes and an empty proof per input
			assert.equal(run(c, tx, [c.creator]), true);
		});
	}
});
