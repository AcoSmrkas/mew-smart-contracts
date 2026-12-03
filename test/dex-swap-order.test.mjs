// Mock-chain tests for the Mew V2 swap order (contracts/dex/swap-order.es), filled against the
// real Mew V2 pool scripts. Every attack is an honest fill with one thing changed, value kept
// conserved (the mock chain does not check that; the filler's change output takes whatever the
// attack moves), followed by the honest original passing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { compile } from '@fleet-sdk/compiler';
import { ErgoAddress, ErgoUnsignedInput, OutputBuilder, TransactionBuilder } from '@fleet-sdk/core';
import { blake2b256, hex } from '@fleet-sdk/crypto';
import { MockChain } from '@fleet-sdk/mock-chain';
import { SByte, SColl, SGroupElement, SInt, SLong, SSigmaProp } from '@fleet-sdk/serializer';

const source = (path) => readFileSync(new URL(`../contracts/dex/${path}`, import.meta.url), 'utf8');
const build = (src) =>
	compile(src, { version: 1, segregateConstants: true, includeSize: true, network: 'mainnet' }).toHex();
// scripts/mutate-swap-order.mjs sets SWAP_ORDER_SOURCE to a weakened copy of the order script
// in a temp directory, so the real source file is never changed.
const ORDER_SOURCE = process.env.SWAP_ORDER_SOURCE
	? readFileSync(process.env.SWAP_ORDER_SOURCE, 'utf8')
	: source('swap-order.es');
const ORDER = build(ORDER_SOURCE);
const POOL = { n2t: build(source('pool-n2t.es')), t2t: build(source('pool-t2t.es')) };
// Each pool with one number changed: the same rules, a different script.
const LOOKALIKE = {
	n2t: build(source('pool-n2t.es').replace('HEIGHT - 720', 'HEIGHT - 721')),
	t2t: build(source('pool-t2t.es').replace('HEIGHT - 720', 'HEIGHT - 721')),
	// The same template with fee denominator 1: it lets almost the whole reserve out for any input.
	n2tFee1: build(source('pool-n2t.es').replace('val feeDenom = 10000.toBigInt', 'val feeDenom = 1.toBigInt'))
};

const ERG = 1_000_000_000n;
const MAX = 9223372036854775807n;
const NOW = 1_000_000;
const FEE_NUM = 9970;
const EX_FEE = 1_000_000n; // spec defaults
const MAX_MINER_FEE = 1_100_000n;
const MINER_FEE = 1_100_000n;
const REWARD_ERG = 1_000_000n;
const id = (c) => c.repeat(64);
const [NFT_A, LP_A, NFT_B, LP_B, TOK_X, TOK_Y, TOK_Z] = ['a', 'b', 'c', 'd', 'e', 'f', '1'].map(id);

/** The most a Mew V2 pool pays for `dx` in: floor(rOut·dx·fee / (rIn·10000 + dx·fee)). */
const quote = (rIn, rOut, dx, fee = BigInt(FEE_NUM)) => (rOut * dx * fee) / (rIn * 10000n + dx * fee);

function setup() {
	const chain = new MockChain({ height: NOW });
	const alice = chain.newParty('alice'); // trader
	const bob = chain.newParty('bob'); // filler / attacker
	const tokens = [TOK_X, TOK_Y, TOK_Z].map((tokenId) => ({ tokenId, amount: 10n ** 15n }));
	bob.addBalance({ nanoergs: 1000n * ERG, tokens });
	return { chain, alice, bob };
}

// --- pools -------------------------------------------------------------------

function n2tPool(c, { nft = NFT_A, nftAmount = 1n, lp = LP_A, yId = TOK_Y, x = 1000n * ERG, y = 1_000_000n, fee = FEE_NUM, tree = POOL.n2t } = {}) {
	const party = c.chain.addParty(tree, `pool-${nft.slice(0, 4)}`);
	const tokens = [
		{ tokenId: nft, amount: nftAmount },
		{ tokenId: lp, amount: MAX - 1_000_000n },
		{ tokenId: yId, amount: y }
	];
	party.addBalance({ nanoergs: x, tokens }, { R4: SInt(fee).toHex() });
	return { kind: 'n2t', box: party.utxos.toArray()[0], nft, nftAmount, lp, yId, x, y, fee: BigInt(fee), tree };
}

function t2tPool(c, { nft = NFT_A, lp = LP_A, xId = TOK_X, yId = TOK_Y, x = 1_000_000n, y = 2_000_000n, fee = FEE_NUM, tree = POOL.t2t } = {}) {
	const party = c.chain.addParty(tree, `pool-${nft.slice(0, 4)}`);
	const tokens = [
		{ tokenId: nft, amount: 1n },
		{ tokenId: lp, amount: MAX - 1_000_000n },
		{ tokenId: xId, amount: x },
		{ tokenId: yId, amount: y }
	];
	party.addBalance({ nanoergs: ERG, tokens }, { R4: SInt(fee).toHex() });
	return { kind: 't2t', box: party.utxos.toArray()[0], nft, nftAmount: 1n, lp, xId, yId, x, y, fee: BigInt(fee), tree };
}

/** The pool's next box after `dx` X and `dy` Y move in (negative = out). */
function successor(p, dx, dy) {
	const lp = { tokenId: p.lp, amount: MAX - 1_000_000n };
	const nft = { tokenId: p.nft, amount: p.nftAmount };
	// sum: false keeps a token/token pool whose X and Y are one token as two entries.
	const out =
		p.kind === 'n2t'
			? new OutputBuilder(p.x + dx, p.tree).addTokens([nft, lp, { tokenId: p.yId, amount: p.y + dy }])
			: new OutputBuilder(ERG, p.tree).addTokens(
					[nft, lp, { tokenId: p.xId, amount: p.x + dx }, { tokenId: p.yId, amount: p.y + dy }],
					{ sum: false }
				);
	return out.setAdditionalRegisters({ R4: SInt(Number(p.fee)).toHex() }).setCreationHeight(NOW);
}

// --- orders ------------------------------------------------------------------

const ERG_ID = 'ERG';

/**
 * An order box. `sell` is ERG_ID or a token id; the box carries base of it (plus `extraTokens`).
 * `held` overrides how much of the sold token the box really holds.
 */
function order(c, { pool, sell, base, minOut = 1n, owner = c.alice, held = base, extraTokens = [], fees = [EX_FEE, MAX_MINER_FEE], regs = {} }) {
	const party = c.chain.addParty(ORDER, 'order');
	const ergIn = sell === ERG_ID;
	const value = (ergIn ? held : 0n) + fees[0] + fees[1] + REWARD_ERG;
	const tokens = [...(ergIn ? [] : [{ tokenId: sell, amount: held }]), ...extraTokens];
	party.addBalance(
		{ nanoergs: value, tokens },
		{
			R4: SSigmaProp(SGroupElement(owner.key.publicKey)).toHex(),
			R5: SColl(SByte, pool.nft).toHex(),
			R6: SLong(base).toHex(),
			R7: SLong(minOut).toHex(),
			R8: SColl(SLong, fees).toHex(),
			...regs
		}
	);
	return { box: party.utxos.toArray()[0], pool, sell, base, value };
}

/** The honest fill of order `o`: what the pool pays, and the pool's next box. */
function honest(o) {
	const p = o.pool;
	if (p.kind === 'n2t' && o.sell === ERG_ID) {
		const out = quote(p.x, p.y, o.base, p.fee);
		return { out, buys: p.yId, next: successor(p, o.base, -out) };
	}
	if (p.kind === 'n2t') {
		const out = quote(p.y, p.x, o.base, p.fee);
		return { out, buys: ERG_ID, next: successor(p, -out, o.base) };
	}
	if (o.sell === p.xId) {
		const out = quote(p.x, p.y, o.base, p.fee);
		return { out, buys: p.yId, next: successor(p, o.base, -out) };
	}
	const out = quote(p.y, p.x, o.base, p.fee);
	return { out, buys: p.xId, next: successor(p, -out, o.base) };
}

/** The trader's box for order `o`, receiving `out` of `buys`. */
function reward(c, o, { out, buys, value, to = c.alice.address, orderId = o.box.boxId, regs, tokens } = {}) {
	const ergOut = buys === ERG_ID;
	const box = new OutputBuilder(value ?? REWARD_ERG + (ergOut ? out : 0n), to);
	const assets = tokens ?? (ergOut ? [] : [{ tokenId: buys, amount: out }]);
	if (assets.length) box.addTokens(assets);
	return box.setAdditionalRegisters(regs ?? { R4: SColl(SByte, orderId).toHex() });
}

/** Inputs with their context var 0 (omit `out` for none); every output after them, then change to bob. */
function tx(c, inputs, outputs, { fee = MINER_FEE } = {}) {
	const unsigned = inputs.map(({ box, out }) => {
		const input = new ErgoUnsignedInput(box);
		return out === undefined ? input : input.setContextExtension({ 0: SInt(out) });
	});
	return new TransactionBuilder(c.chain.height)
		.from(unsigned, { ensureInclusion: true })
		.to(outputs)
		.sendChangeTo(c.bob.address)
		.payFee(fee)
		.build()
		.toEIP12Object();
}

/** Pool at input 0 (next box at output 0), order at input 1 (reward at output 1). */
function fillOne(c, o, edit = {}) {
	const h = honest(o);
	const next = edit.next ?? h.next;
	const pay = edit.reward ?? reward(c, o, { ...h, ...edit.rewardOpts });
	const extra = edit.extraInputs ?? [];
	return tx(c, [{ box: edit.poolBox ?? o.pool.box, out: 0 }, { box: o.box, out: edit.var0 ?? 1 }, ...extra], [next, pay], edit);
}

const run = (c, t, signers = []) => c.chain.execute(structuredClone(t), { signers, throw: false, log: !!process.env.LOG });
const pass = (c, t, signers) => assert.equal(run(c, t, signers), true, 'the honest transaction must pass');
const fail = (c, t, signers) => assert.equal(run(c, t, signers), false, 'the edited transaction must be rejected');

// --- tests -------------------------------------------------------------------

describe('swap order: honest fills', () => {
	it('sells ERG for the token on an ERG/token pool, at the full pool quote and not one unit less', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		const h = honest(o);
		assert.ok(h.out > 0n);
		fail(c, fillOne(c, o, { rewardOpts: { out: h.out - 1n } }));
		pass(c, fillOne(c, o));
	});

	it('finds the pool at any input index', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		const h = honest(o);
		// Order first, pool second; reward first, pool's next box second.
		pass(c, tx(c, [{ box: o.box, out: 0 }, { box: p.box, out: 1 }], [reward(c, o, h), h.next]));
	});

	it('sells the token for ERG on an ERG/token pool, not one nanoERG short', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: TOK_Y, base: 5_000n });
		const h = honest(o);
		assert.equal(h.buys, ERG_ID);
		fail(c, fillOne(c, o, { rewardOpts: { out: h.out - 1n } }));
		pass(c, fillOne(c, o));
	});

	it('sells X for Y on a token/token pool, not one unit short', () => {
		const c = setup();
		const p = t2tPool(c);
		const o = order(c, { pool: p, sell: TOK_X, base: 10_000n });
		const h = honest(o);
		assert.equal(h.buys, TOK_Y);
		fail(c, fillOne(c, o, { rewardOpts: { out: h.out - 1n } }));
		pass(c, fillOne(c, o));
	});

	it('sells Y for X on a token/token pool, not one unit short', () => {
		const c = setup();
		const p = t2tPool(c);
		const o = order(c, { pool: p, sell: TOK_Y, base: 10_000n });
		const h = honest(o);
		assert.equal(h.buys, TOK_X);
		fail(c, fillOne(c, o, { rewardOpts: { out: h.out - 1n } }));
		pass(c, fillOne(c, o));
	});

	it('fills two orders on two different pools in one transaction', () => {
		const c = setup();
		const a = n2tPool(c);
		const b = t2tPool(c, { nft: NFT_B, lp: LP_B });
		const oa = order(c, { pool: a, sell: ERG_ID, base: 10n * ERG });
		const ob = order(c, { pool: b, sell: TOK_X, base: 10_000n });
		const ha = honest(oa);
		const hb = honest(ob);
		const inputs = (ra, rb) => [
			{ box: a.box, out: 0 },
			{ box: b.box, out: 1 },
			{ box: oa.box, out: ra },
			{ box: ob.box, out: rb }
		];
		const outputs = [ha.next, hb.next, reward(c, oa, ha), reward(c, ob, hb)];
		// Each order pointing at the other's reward.
		fail(c, tx(c, inputs(3, 2), outputs));
		pass(c, tx(c, inputs(2, 3), outputs));
	});

	it('lets the filler keep the exFee and the miner budget it does not spend', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		const t = fillOne(c, o, { fee: 1_000_000n });
		const change = t.outputs.filter((b) => b.ergoTree === c.bob.address.ergoTree);
		assert.equal(change.length, 1);
		assert.equal(BigInt(change[0].value), EX_FEE + MAX_MINER_FEE - 1_000_000n);
		pass(c, t);
	});
});

describe('swap order: price', () => {
	it('pays the exact pool quote even when the division has no remainder', () => {
		const c = setup();
		// Zero fee, 1000/1000 reserves, 1000 in: the pool pays exactly 500.
		const p = t2tPool(c, { x: 1000n, y: 1000n, fee: 10000 });
		const o = order(c, { pool: p, sell: TOK_X, base: 1000n });
		const h = honest(o);
		assert.equal(h.out, 500n);
		fail(c, fillOne(c, o, { next: successor(p, 1000n, -499n), rewardOpts: { out: 499n } }));
		pass(c, fillOne(c, o));
	});

	it('takes a zero-fee pool (R4 = 10000) at its quote, not one unit less', () => {
		const c = setup();
		const p = n2tPool(c, { fee: 10000 });
		const o = order(c, { pool: p, sell: ERG_ID, base: 7n * ERG });
		const h = honest(o);
		fail(c, fillOne(c, o, { next: successor(p, o.base, -(h.out - 1n)), rewardOpts: { out: h.out - 1n } }));
		pass(c, fillOne(c, o));
	});

	it('refuses a pool whose fee is 0, negative or above 10000', () => {
		for (const fee of [0, -9970, 10001]) {
			const c = setup();
			const p = n2tPool(c, { fee });
			const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG, minOut: 1n });
			// Such a pool cannot swap, but its redeem rule takes 1 LP back with 1 nanoERG and 1 Y
			// added. Bob pays the trader 1 Y (fee 0 or below, where any amount meets the quote) or
			// the quote at fee 10001, from his own tokens.
			c.bob.addBalance({ nanoergs: ERG, tokens: [{ tokenId: p.lp, amount: 10n }] });
			const next = new OutputBuilder(p.x + 1n, p.tree)
				.addTokens([
					{ tokenId: p.nft, amount: 1n },
					{ tokenId: p.lp, amount: MAX - 1_000_000n + 1n },
					{ tokenId: p.yId, amount: p.y + 1n }
				])
				.setAdditionalRegisters({ R4: SInt(fee).toHex() })
				.setCreationHeight(NOW);
			const out = fee > 0 ? quote(p.x, p.y, o.base, BigInt(fee)) : 1n;
			const bobBoxes = c.bob.utxos.toArray().map((box) => ({ box }));
			fail(c, tx(c, [{ box: p.box, out: 0 }, { box: o.box, out: 1 }, ...bobBoxes], [next, reward(c, o, { out, buys: TOK_Y })]), [c.bob]);
		}
		const c = setup();
		pass(c, fillOne(c, order(c, { pool: n2tPool(c), sell: ERG_ID, base: 10n * ERG })));
	});

	it('refuses minOut 0, which would let a zero quote take what is sold for nothing', () => {
		const c = setup();
		// 0.02 ERG against 10^12 Y: 5 Y is worth less than a nanoERG.
		const p = n2tPool(c, { x: 20_000_000n, y: 10n ** 12n });
		assert.equal(quote(p.y, p.x, 5n), 0n);
		const zero = order(c, { pool: p, sell: TOK_Y, base: 5n, minOut: 0n });
		fail(c, fillOne(c, zero, { next: successor(p, 0n, 5n), rewardOpts: { value: REWARD_ERG } }));
		const negative = order(c, { pool: p, sell: TOK_Y, base: 5n, minOut: -1n });
		fail(c, fillOne(c, negative, { next: successor(p, 0n, 5n), rewardOpts: { value: REWARD_ERG } }));
		// With minOut 1 it waits for a pool that pays at least 1.
		pass(c, fillOne(c, order(c, { pool: n2tPool(c, { nft: NFT_B, lp: LP_B }), sell: TOK_Y, base: 5_000n })));
	});

	it('refuses a fill below minOut even at the pool quote', () => {
		const c = setup();
		const p = n2tPool(c);
		const out = quote(p.x, p.y, 10n * ERG);
		fail(c, fillOne(c, order(c, { pool: p, sell: ERG_ID, base: 10n * ERG, minOut: out + 1n })));
		pass(c, fillOne(c, order(c, { pool: p, sell: ERG_ID, base: 10n * ERG, minOut: out })));
	});

	it('handles amounts near 2^63', () => {
		const c = setup();
		const big = 1n << 62n;
		c.alice.addBalance({ nanoergs: ERG, tokens: [{ tokenId: TOK_X, amount: big }] });
		const p = t2tPool(c, { x: big, y: big + (big - 1n) }); // y = 2^63 - 1
		const o = order(c, { pool: p, sell: TOK_X, base: big >> 1n, minOut: 1n << 60n });
		const h = honest(o);
		assert.ok(h.out > 1n << 60n);
		fail(c, fillOne(c, o, { rewardOpts: { out: h.out - 1n } }));
		pass(c, fillOne(c, o));
		// minOut = Long.MaxValue can never be met.
		fail(c, fillOne(c, order(c, { pool: p, sell: TOK_X, base: big >> 1n, minOut: MAX })));
	});
});

describe('swap order: attacks on a fill', () => {
	it('refuses a different pool than the one in R5', () => {
		const c = setup();
		const a = n2tPool(c);
		// Pool B trades the same token at a price far better for whoever fills against it.
		const b = n2tPool(c, { nft: NFT_B, lp: LP_B, x: 10_000n * ERG, y: 100_000n });
		const o = order(c, { pool: a, sell: ERG_ID, base: 10n * ERG });
		const hb = honest({ ...o, pool: b });
		fail(c, tx(c, [{ box: b.box, out: 0 }, { box: o.box, out: 1 }], [hb.next, reward(c, o, hb)]));
		pass(c, fillOne(c, o));
	});

	it('refuses a look-alike pool box holding the NFT id at a non-pool script', () => {
		const c = setup();
		const real = n2tPool(c);
		const o = order(c, { pool: real, sell: ERG_ID, base: 10n * ERG });
		// The same pool rules with one constant changed, and worse reserves for the trader.
		const fake = n2tPool(c, { tree: LOOKALIKE.n2t, x: 10_000n * ERG, y: 100_000n });
		const hf = honest({ ...o, pool: fake });
		fail(c, tx(c, [{ box: fake.box, out: 0 }, { box: o.box, out: 1 }], [hf.next, reward(c, o, hf)]));

		// The same for a token/token pool.
		const realT = t2tPool(c, { nft: NFT_B, lp: LP_B });
		const ot = order(c, { pool: realT, sell: TOK_X, base: 10_000n });
		const fakeT = t2tPool(c, { nft: NFT_B, lp: LP_B, tree: LOOKALIKE.t2t, y: 20_000n });
		const ht = honest({ ...ot, pool: fakeT });
		fail(c, tx(c, [{ box: fakeT.box, out: 0 }, { box: ot.box, out: 1 }], [ht.next, reward(c, ot, ht)]));
		pass(c, fillOne(c, ot));

		// At bob's own address, priced to give the trader almost nothing.
		const bobFake = c.chain.newParty('fake');
		bobFake.addBalance(
			{
				nanoergs: 10_000n * ERG,
				tokens: [
					{ tokenId: NFT_A, amount: 1n },
					{ tokenId: LP_A, amount: MAX - 1_000_000n },
					{ tokenId: TOK_Y, amount: 1000n }
				]
			},
			{ R4: SInt(FEE_NUM).toHex() }
		);
		const box = bobFake.utxos.toArray()[0];
		const out = quote(10_000n * ERG, 1000n, o.base);
		fail(c, tx(c, [{ box }, { box: o.box, out: 1 }], [new OutputBuilder(10_000n * ERG + o.base, bobFake.address).addTokens([
			{ tokenId: NFT_A, amount: 1n },
			{ tokenId: LP_A, amount: MAX - 1_000_000n },
			{ tokenId: TOK_Y, amount: 1000n - out }
		]), reward(c, o, { out, buys: TOK_Y })]), [bobFake]);

		// The real pool plus a second box carrying its NFT id (the pool script refuses this too).
		const h = honest(o);
		fail(c, tx(c, [{ box: real.box, out: 0 }, { box: o.box, out: 1 }, { box }], [h.next, reward(c, o, h)]), [bobFake]);
		pass(c, fillOne(c, o));
	});

	it('refuses the same pool template with another constant (fee denominator 1), holding the real NFT', () => {
		const c = setup();
		const real = n2tPool(c);
		const o = order(c, { pool: real, sell: ERG_ID, base: 10n * ERG });
		// Same reserves and the same honest quote: only the script differs.
		const fake = n2tPool(c, { tree: LOOKALIKE.n2tFee1 });
		const hf = honest({ ...o, pool: fake });
		fail(c, tx(c, [{ box: fake.box, out: 0 }, { box: o.box, out: 1 }], [hf.next, reward(c, o, hf)]));
		pass(c, fillOne(c, o));
	});

	it('refuses a pool holding its NFT id with an amount other than 1', () => {
		const c = setup();
		const two = n2tPool(c, { nftAmount: 2n });
		fail(c, fillOne(c, order(c, { pool: two, sell: ERG_ID, base: 10n * ERG })));
		const one = n2tPool(c, { nft: NFT_B, lp: LP_B });
		pass(c, fillOne(c, order(c, { pool: one, sell: ERG_ID, base: 10n * ERG })));
	});

	it('refuses a pool box holding a token after its own, priced by it or not', () => {
		// A real pool script with an extra token at the end: [NFT, LP, Y, Z] or [NFT, LP, X, Y, Z].
		// Its script lets it be spent unchanged, leaving Z out of the next box.
		const fat = (c, kind) => {
			const p = kind === 'n2t' ? n2tPool(c) : t2tPool(c);
			const party = c.chain.addParty(p.tree, `fat-${kind}`);
			party.addBalance({ nanoergs: p.box.value, tokens: [...p.box.assets, { tokenId: TOK_Z, amount: 1n }] }, p.box.additionalRegisters);
			return { ...p, box: party.utxos.toArray()[0] };
		};
		for (const [kind, sell, base] of [['n2t', ERG_ID, 10n * ERG], ['t2t', TOK_X, 1000n]]) {
			const c = setup();
			const p = fat(c, kind);
			const h = honest({ pool: p, sell, base });
			const o = order(c, { pool: p, sell, base, minOut: h.out });
			// The trader paid minOut units of Z, which the pool holds one of.
			const bobBoxes = c.bob.utxos.toArray().map((box) => ({ box }));
			fail(c, tx(c, [{ box: p.box, out: 0 }, { box: o.box, out: 1 }, ...bobBoxes], [successor(p, 0n, 0n), reward(c, o, { out: h.out, buys: TOK_Z })]), [c.bob]);
			// Even a fill at the pool's real quote waits for its next, well-formed box.
			fail(c, fillOne(c, o));
		}
		const c = setup();
		pass(c, fillOne(c, order(c, { pool: t2tPool(c), sell: TOK_X, base: 1000n })));
	});

	it('refuses a token/token pool whose X and Y are the same token', () => {
		const c = setup();
		const same = t2tPool(c, { xId: TOK_Y, yId: TOK_Y });
		assert.equal(same.box.assets.length, 4);
		const o = order(c, { pool: same, sell: TOK_Y, base: 10_000n });
		const h = honest(o);
		// The pool script itself takes this swap.
		assert.equal(h.buys, TOK_Y);
		fail(c, fillOne(c, o));
		pass(c, fillOne(c, order(c, { pool: t2tPool(c, { nft: NFT_B, lp: LP_B }), sell: TOK_X, base: 10_000n })));
	});

	it('pins the scripts of the live pools in deployed.json', () => {
		const deployed = JSON.parse(readFileSync(new URL('../deployed.json', import.meta.url), 'utf8')).contracts;
		const src = ORDER_SOURCE;
		for (const file of ['contracts/dex/pool-n2t.es', 'contracts/dex/pool-t2t.es']) {
			const entry = deployed.find((e) => e.source === file && e.status === 'live');
			const tree = ErgoAddress.fromBase58(entry.address).ergoTree;
			assert.ok(src.includes(`fromBase16("${hex.encode(blake2b256(hex.decode(tree)))}")`), file);
		}
	});

	it('refuses a reward to any other address', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		fail(c, fillOne(c, o, { rewardOpts: { to: c.bob.address } }));
		// var 0 pointing at the pool's next box instead.
		fail(c, fillOne(c, o, { var0: 0 }));
		pass(c, fillOne(c, o));
	});

	it('refuses a reward without this order id in R4', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		const other = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		fail(c, fillOne(c, o, { rewardOpts: { regs: {} } }));
		fail(c, fillOne(c, o, { rewardOpts: { orderId: other.box.boxId } }));
		fail(c, fillOne(c, o, { rewardOpts: { regs: { R4: SInt(1).toHex() } } }));
		pass(c, fillOne(c, o));
	});

	it('refuses one reward paying two orders', () => {
		const c = setup();
		// Two pools for the same token: one trader, two orders, each fillable on its own.
		const a = n2tPool(c);
		const b = n2tPool(c, { nft: NFT_B, lp: LP_B });
		const oa = order(c, { pool: a, sell: ERG_ID, base: 10n * ERG });
		const ob = order(c, { pool: b, sell: ERG_ID, base: 10n * ERG });
		const ha = honest(oa);
		const hb = honest(ob);
		const inputs = (ra, rb) => [
			{ box: a.box, out: 0 },
			{ box: b.box, out: 1 },
			{ box: oa.box, out: ra },
			{ box: ob.box, out: rb }
		];
		// One box that satisfies either order on its own, pointed at by both.
		fail(c, tx(c, inputs(2, 2), [ha.next, hb.next, reward(c, oa, ha)]));
		pass(c, tx(c, inputs(2, 3), [ha.next, hb.next, reward(c, oa, ha), reward(c, ob, hb)]));
	});

	it("refuses taking the trader's ERG", () => {
		const c = setup();
		const p = n2tPool(c);
		const ergIn = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		const h = honest(ergIn);
		fail(c, fillOne(c, ergIn, { rewardOpts: { value: REWARD_ERG - 1n } }));
		// A miner fee above maxMinerFee, paid out of the trader's ERG.
		fail(c, fillOne(c, ergIn, { rewardOpts: { value: REWARD_ERG - 1n }, fee: MAX_MINER_FEE + 1n }));
		pass(c, fillOne(c, ergIn));

		const tokenIn = order(c, { pool: p, sell: TOK_Y, base: 5_000n });
		const ht = honest(tokenIn);
		fail(c, fillOne(c, tokenIn, { rewardOpts: { value: REWARD_ERG + ht.out - 1n } }));
		pass(c, fillOne(c, tokenIn));

		const t2t = t2tPool(c, { nft: NFT_B, lp: LP_B });
		const tt = order(c, { pool: t2t, sell: TOK_X, base: 10_000n });
		fail(c, fillOne(c, tt, { rewardOpts: { value: REWARD_ERG - 1n } }));
		pass(c, fillOne(c, tt));
		assert.ok(h.out > 0n);
	});

	it('refuses paying the trader in another token', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		const h = honest(o);
		const bobBox = { box: c.bob.utxos.toArray()[0] };
		// Z from bob's wallet in place of Y; the Y goes to bob.
		fail(c, fillOne(c, o, { extraInputs: [bobBox], rewardOpts: { tokens: [{ tokenId: TOK_Z, amount: h.out }] } }), [c.bob]);
		// On a token/token pool: X (what was sold) back in place of Y.
		const t = t2tPool(c, { nft: NFT_B, lp: LP_B });
		const ot = order(c, { pool: t, sell: TOK_X, base: 10_000n });
		const ht = honest(ot);
		fail(c, fillOne(c, ot, { extraInputs: [bobBox], rewardOpts: { tokens: [{ tokenId: TOK_X, amount: ht.out }] } }), [c.bob]);
		pass(c, fillOne(c, o));
		pass(c, fillOne(c, ot));
	});

	it('refuses an order holding a second token or more than baseAmount', () => {
		const c = setup();
		const p = n2tPool(c);
		const extra = order(c, { pool: p, sell: TOK_Y, base: 5_000n, extraTokens: [{ tokenId: TOK_Z, amount: 5n }] });
		// The Z goes to the filler's change...
		fail(c, fillOne(c, extra));
		// ...or even to the trader: an order with two tokens is refund-only.
		const h = honest(extra);
		fail(c, fillOne(c, extra, { rewardOpts: { tokens: [{ tokenId: TOK_Z, amount: 5n }], value: REWARD_ERG + h.out } }));
		const more = order(c, { pool: p, sell: TOK_Y, base: 5_000n, held: 5_001n });
		fail(c, fillOne(c, more));
		pass(c, fillOne(c, order(c, { pool: p, sell: TOK_Y, base: 5_000n })));
	});

	it('refuses an order selling something its pool does not trade, however much the reward pays', () => {
		const c = setup();
		const n2t = n2tPool(c);
		const t2t = t2tPool(c, { nft: NFT_B, lp: LP_B });
		const bobBox = { box: c.bob.utxos.toArray()[0] };
		// The pool is spent unchanged; bob keeps what was sold and pays the trader, out of his
		// own box, 10^14 of a token the pool trades plus 10 ERG.
		const generous = (o, p, buys) =>
			fillOne(c, o, {
				extraInputs: [bobBox],
				next: successor(p, 0n, 0n),
				reward: reward(c, o, { value: REWARD_ERG + 10n * ERG, tokens: [{ tokenId: buys, amount: 10n ** 14n }] })
			});
		const z = order(c, { pool: n2t, sell: TOK_Z, base: 5_000n });
		fail(c, generous(z, n2t, TOK_Y), [c.bob]);
		const zt = order(c, { pool: t2t, sell: TOK_Z, base: 5_000n });
		fail(c, generous(zt, t2t, TOK_X), [c.bob]);
		fail(c, generous(zt, t2t, TOK_Y), [c.bob]);
		// ERG on a token/token pool.
		const erg = order(c, { pool: t2t, sell: ERG_ID, base: ERG });
		fail(c, generous(erg, t2t, TOK_X), [c.bob]);
		fail(c, generous(erg, t2t, TOK_Y), [c.bob]);
		// The pool's own LP token.
		const lp = order(c, { pool: n2t, sell: LP_A, base: 10_000n });
		fail(c, generous(lp, n2t, TOK_Y), [c.bob]);
		pass(c, fillOne(c, order(c, { pool: n2t, sell: TOK_Y, base: 5_000n })));
		pass(c, fillOne(c, order(c, { pool: t2t, sell: TOK_X, base: 5_000n })));
	});

	it('refuses an order with a baseAmount of zero or less', () => {
		const c = setup();
		const p = n2tPool(c);
		const bobBox = { box: c.bob.utxos.toArray()[0] };
		for (const base of [0n, -1n]) {
			// All its ERG back (less the fees) and a token from bob: still refused.
			const o = order(c, { pool: p, sell: ERG_ID, base, held: 0n });
			fail(c, fillOne(c, o, { extraInputs: [bobBox], next: successor(p, 0n, 0n), reward: reward(c, o, { out: 1n, buys: TOK_Y }) }), [c.bob]);
		}
		pass(c, fillOne(c, order(c, { pool: p, sell: ERG_ID, base: 1n * ERG })));
	});

	it('refuses a reward index out of range', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: ERG_ID, base: 10n * ERG });
		const t = fillOne(c, o);
		fail(c, fillOne(c, o, { var0: t.outputs.length }));
		fail(c, fillOne(c, o, { var0: -1 }));
		pass(c, t);
	});
});

describe('swap order: refund', () => {
	const refund = (c, o) => tx(c, [{ box: o.box }], [new OutputBuilder(o.value - MINER_FEE, c.alice.address).addTokens(o.box.assets)]);

	it('lets the redeemer take the box back, and nobody else', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: TOK_Y, base: 5_000n });
		const t = refund(c, o);
		fail(c, t, [c.bob]);
		fail(c, t, []);
		pass(c, t, [c.alice]);
		// Bob, sending it all to himself, with or without a var 0.
		const steal = (out) =>
			tx(c, [{ box: o.box, out }], [new OutputBuilder(o.value - MINER_FEE, c.bob.address).addTokens(o.box.assets)]);
		fail(c, steal(undefined), [c.bob]);
		fail(c, steal(0), [c.bob]);
	});

	it('refunds an order whatever R5-R8 hold, and never fills one they do not describe', () => {
		const cases = {
			'R5 to R8 missing': { R5: undefined },
			'R5 an Int': { R5: SInt(1).toHex() },
			'R6 an Int': { R6: SInt(1).toHex() },
			'R7 a Coll[Byte]': { R7: SColl(SByte, 'aa').toHex() },
			'R8 a Long': { R8: SLong(1n).toHex() },
			'R8 empty': { R8: SColl(SLong, []).toHex() },
			'R5 a Long': { R5: SLong(1n).toHex() },
			'R5 a SigmaProp': { R5: 'R4' },
			'R5 a Coll[Long]': { R5: SColl(SLong, [1n]).toHex() },
			'R6 a Coll[Byte]': { R6: SColl(SByte, 'aa').toHex() },
			'R6 a Coll[Long]': { R6: SColl(SLong, [1n]).toHex() },
			'R7 an Int': { R7: SInt(1).toHex() },
			'R7 a Coll[Long]': { R7: SColl(SLong, [1n]).toHex() },
			'R8 a Coll[Byte]': { R8: SColl(SByte, 'aabb').toHex() },
			'R8 an Int': { R8: SInt(5).toHex() },
			'R6 to R8 missing': { R6: undefined },
			'R7 and R8 missing': { R7: undefined },
			'R8 missing': { R8: undefined },
			'R8 one element': { R8: SColl(SLong, [1n]).toHex() }
		};
		for (const [name, edit] of Object.entries(cases)) {
			const c = setup();
			const p = n2tPool(c);
			const base = 10n * ERG;
			const all = {
				R4: SSigmaProp(SGroupElement(c.alice.key.publicKey)).toHex(),
				R5: SColl(SByte, p.nft).toHex(),
				R6: SLong(base).toHex(),
				R7: SLong(1n).toHex(),
				R8: SColl(SLong, [EX_FEE, MAX_MINER_FEE]).toHex(),
				...edit
			};
			if (all.R5 === 'R4') all.R5 = all.R4;
			// Registers are dense: everything after a missing one is missing too.
			const regs = {};
			for (const k of ['R4', 'R5', 'R6', 'R7', 'R8']) {
				if (all[k] === undefined) break;
				regs[k] = all[k];
			}
			const party = c.chain.addParty(ORDER, 'odd-order');
			party.addBalance({ nanoergs: base + EX_FEE + MAX_MINER_FEE + REWARD_ERG }, regs);
			const o = { box: party.utxos.toArray()[0], pool: p, sell: ERG_ID, base, value: base + EX_FEE + MAX_MINER_FEE + REWARD_ERG };
			assert.equal(run(c, refund(c, o), [c.alice]), true, `refund with ${name}`);
			assert.equal(run(c, refund(c, o), [c.bob]), false, `refund by bob with ${name}`);
			// A fill paying the usual reward is refused too (without R8 the fees count as 0, so the
			// trader keeps that ERG).
			assert.equal(run(c, fillOne(c, o)), false, `fill with ${name}`);
		}
	});

	it('refunds an order that can never be filled', () => {
		const c = setup();
		const p = n2tPool(c);
		const o = order(c, { pool: p, sell: TOK_Y, base: 5_000n, extraTokens: [{ tokenId: TOK_Z, amount: 5n }] });
		pass(c, refund(c, o), [c.alice]);
		const e = order(c, { pool: p, sell: ERG_ID, base: ERG });
		pass(c, refund(c, e), [c.alice]);
	});
});
