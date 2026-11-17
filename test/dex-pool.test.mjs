// Mock-chain tests for the Mew V2 full-range pools (contracts/dex/pool-n2t.es, pool-t2t.es).
// Every rejection is an honest transaction with one thing changed, value kept conserved (the
// mock chain does not check that), followed by the honest original passing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { compile } from '@fleet-sdk/compiler';
import {
	ErgoUnsignedInput,
	OutputBuilder,
	RECOMMENDED_MIN_FEE_VALUE,
	TransactionBuilder
} from '@fleet-sdk/core';
import { MockChain } from '@fleet-sdk/mock-chain';
import { SInt } from '@fleet-sdk/serializer';

const tree = (kind) =>
	compile(readFileSync(new URL(`../contracts/dex/pool-${kind}.es`, import.meta.url), 'utf8'), {
		version: 1,
		segregateConstants: true,
		includeSize: true,
		network: 'mainnet'
	}).toHex();
const TREE = { n2t: tree('n2t'), t2t: tree('t2t') };

const ERG = 1_000_000_000n;
const MAX = 9223372036854775807n;
const NOW = 1_000_000;
const FEE_NUM = 9970;
const id = (c) => c.repeat(64);
const [NFT_A, LP_A, NFT_B, LP_B, TOK_X, TOK_Y, TOK_Z] = ['a', 'b', 'c', 'd', 'e', 'f', '1'].map(id);

/** The most a constant-product pool pays for `dx` in, as the script's inequality allows. */
const maxOut = (rIn, rOut, dx, fee = BigInt(FEE_NUM)) => (rOut * dx * fee) / (rIn * 10000n + dx * fee);
const r4 = (fee = FEE_NUM) => ({ R4: SInt(fee).toHex() });

function setup() {
	const chain = new MockChain({ height: NOW });
	const alice = chain.newParty('alice');
	alice.addBalance({
		nanoergs: 100_000n * ERG,
		tokens: [TOK_X, TOK_Y, TOK_Z].map((tokenId) => ({ tokenId, amount: 10n ** 15n }))
	});
	return { chain, alice };
}

/** An ERG/token pool: x nanoERG and y of `yId`, `supply` LP issued. */
function n2tPool(c, { nft = NFT_A, lp = LP_A, yId = TOK_Y, x = 1000n * ERG, y = 1_000_000n, supply = 1_000_000n, fee } = {}) {
	const party = c.chain.addParty(TREE.n2t, `pool-${nft.slice(0, 4)}`);
	party.addBalance(
		{ nanoergs: x, tokens: [{ tokenId: nft, amount: 1n }, { tokenId: lp, amount: MAX - supply }, { tokenId: yId, amount: y }] },
		r4(fee)
	);
	return { box: party.utxos.toArray()[0], nft, lp, yId, x, y, supply };
}

/** A token/token pool. */
function t2tPool(c, { x = 1_000_000n, y = 2_000_000n, supply = 1_000_000n, value = 1n * ERG, fee } = {}) {
	const party = c.chain.addParty(TREE.t2t, 'pool-t2t');
	party.addBalance(
		{
			nanoergs: value,
			tokens: [
				{ tokenId: NFT_A, amount: 1n },
				{ tokenId: LP_A, amount: MAX - supply },
				{ tokenId: TOK_X, amount: x },
				{ tokenId: TOK_Y, amount: y }
			]
		},
		r4(fee)
	);
	return { box: party.utxos.toArray()[0], x, y, supply, value };
}

/** The pool box after a move, at a fresh height. */
const n2tSuccessor = (p, { x, y, lpInBox, tree = TREE.n2t, regs = r4(), height = NOW, extra = [] }) =>
	new OutputBuilder(x, tree)
		.addTokens([
			{ tokenId: p.nft, amount: 1n },
			{ tokenId: p.lp, amount: lpInBox ?? MAX - p.supply },
			{ tokenId: p.yId, amount: y },
			...extra
		])
		.setAdditionalRegisters(regs)
		.setCreationHeight(height);

const t2tSuccessor = (p, { x, y, lpInBox, value = p.value, height = NOW }) =>
	new OutputBuilder(value, TREE.t2t)
		.addTokens([
			{ tokenId: NFT_A, amount: 1n },
			{ tokenId: LP_A, amount: lpInBox ?? MAX - p.supply },
			{ tokenId: TOK_X, amount: x },
			{ tokenId: TOK_Y, amount: y }
		])
		.setAdditionalRegisters(r4())
		.setCreationHeight(height);

/** Pools (each with the index of its successor) plus alice's boxes; successors first, in order. */
function tx(c, pools, successors) {
	const inputs = pools.map(({ box, out }) =>
		new ErgoUnsignedInput(box).setContextExtension({ 0: SInt(out) })
	);
	return new TransactionBuilder(c.chain.height)
		.from([...inputs, ...c.alice.utxos.toArray()], { ensureInclusion: true })
		.to(successors)
		.sendChangeTo(c.alice.address.encode())
		.payFee(RECOMMENDED_MIN_FEE_VALUE)
		.build()
		.toEIP12Object();
}

const run = (c, t) => c.chain.execute(structuredClone(t), { signers: [c.alice], throw: false });
const pass = (c, t) => assert.equal(run(c, t), true, 'the honest transaction must pass');
const fail = (c, t) => assert.equal(run(c, t), false, 'the edited transaction must be rejected');

describe('ERG/token pool', () => {
	it('swaps ERG in at the curve, not one unit past it', () => {
		const c = setup();
		const p = n2tPool(c);
		const dx = 10n * ERG;
		const out = maxOut(p.x, p.y, dx);
		fail(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x + dx, y: p.y - out - 1n })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x + dx, y: p.y - out })]));
	});

	it('swaps the token in at the curve, not one nanoERG past it', () => {
		const c = setup();
		const p = n2tPool(c);
		const dy = 5_000n;
		const out = maxOut(p.y, p.x, dy);
		fail(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x - out - 1n, y: p.y + dy })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x - out, y: p.y + dy })]));
	});

	it('needs no config box or protocol-fee output', () => {
		const c = setup();
		const p = n2tPool(c);
		const t = tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x + ERG, y: p.y - maxOut(p.x, p.y, ERG) })]);
		assert.equal(t.dataInputs.length, 0);
		pass(c, t);
	});

	it('trades two pools in one transaction, each finding its own successor', () => {
		const c = setup();
		const a = n2tPool(c);
		const b = n2tPool(c, { nft: NFT_B, lp: LP_B, yId: TOK_Z });
		const sa = n2tSuccessor(a, { x: a.x + ERG, y: a.y - maxOut(a.x, a.y, ERG) });
		const sb = n2tSuccessor(b, { x: b.x + 2n * ERG, y: b.y - maxOut(b.x, b.y, 2n * ERG) });
		// Pool B's successor first: the pools name their own outputs.
		pass(c, tx(c, [{ box: a.box, out: 1 }, { box: b.box, out: 0 }], [sb, sa]));
		// Both pointing at one output: it carries only one pool's NFT.
		fail(c, tx(c, [{ box: a.box, out: 0 }, { box: b.box, out: 0 }], [sa, sb]));
	});

	it('mints LP for a deposit up to its share, not one more', () => {
		const c = setup();
		const p = n2tPool(c);
		const dx = 100n * ERG; // 10% of the pool
		const dy = 100_000n;
		const lp = (dx * p.supply) / p.x;
		fail(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x + dx, y: p.y + dy, lpInBox: MAX - p.supply - lp - 1n })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x + dx, y: p.y + dy, lpInBox: MAX - p.supply - lp })]));
	});

	it('pays a redemption its share, not one unit more', () => {
		const c = setup();
		const p = n2tPool(c);
		c.alice.addBalance({ nanoergs: ERG, tokens: [{ tokenId: LP_A, amount: 100_000n }] });
		const burn = 100_000n; // 10% of the supply
		const dx = (burn * p.x) / p.supply;
		const dy = (burn * p.y) / p.supply;
		const back = MAX - p.supply + burn;
		fail(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x - dx - 1n, y: p.y - dy, lpInBox: back })]));
		fail(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x - dx, y: p.y - dy - 1n, lpInBox: back })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x - dx, y: p.y - dy, lpInBox: back })]));
	});

	it('keeps more than 0.01 ERG in the pool', () => {
		const c = setup();
		const p = n2tPool(c, { x: 1n * ERG, y: 1000n, supply: 1000n });
		c.alice.addBalance({ nanoergs: ERG, tokens: [{ tokenId: LP_A, amount: 1000n }] });
		// Burn 990 of 1000 LP: 0.99 ERG out leaves exactly 0.01 ERG, which is not more than the floor.
		const burn = 990n;
		fail(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x - (burn * p.x) / p.supply, y: p.y - burn, lpInBox: MAX - p.supply + burn })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [n2tSuccessor(p, { x: p.x - (980n * p.x) / p.supply, y: p.y - 980n, lpInBox: MAX - p.supply + 980n })]));
	});

	it('refuses a changed script, fee, NFT, extra token or stale height', () => {
		const c = setup();
		const p = n2tPool(c);
		const move = { x: p.x + ERG, y: p.y - maxOut(p.x, p.y, ERG) };
		const one = (s) => tx(c, [{ box: p.box, out: 0 }], [s]);
		fail(c, one(n2tSuccessor(p, { ...move, tree: TREE.t2t })));
		fail(c, one(n2tSuccessor(p, { ...move, regs: r4(9980) })));
		fail(c, one(n2tSuccessor(p, { ...move, extra: [{ tokenId: TOK_Z, amount: 1n }] })));
		fail(c, one(n2tSuccessor(p, { ...move, height: NOW + 1 - 721 })));
		pass(c, one(n2tSuccessor(p, { ...move, height: NOW + 1 - 720 })));
		pass(c, one(n2tSuccessor(p, move)));
	});

	it('takes a zero fee (R4 = 10000) and refuses R4 above it', () => {
		const c = setup();
		const free = n2tPool(c, { fee: 10000 });
		const out = maxOut(free.x, free.y, ERG, 10000n);
		pass(c, tx(c, [{ box: free.box, out: 0 }], [n2tSuccessor(free, { x: free.x + ERG, y: free.y - out, regs: r4(10000) })]));
		const c2 = setup();
		const bad = n2tPool(c2, { fee: 10001 });
		fail(c2, tx(c2, [{ box: bad.box, out: 0 }], [n2tSuccessor(bad, { x: bad.x + ERG, y: bad.y - 1n, regs: r4(10001) })]));
	});
});

describe('token/token pool', () => {
	it('swaps X in at the curve, not one unit past it', () => {
		const c = setup();
		const p = t2tPool(c);
		const dx = 10_000n;
		const out = maxOut(p.x, p.y, dx);
		fail(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, { x: p.x + dx, y: p.y - out - 1n })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, { x: p.x + dx, y: p.y - out })]));
	});

	it('swaps Y in at the curve, not one unit past it', () => {
		const c = setup();
		const p = t2tPool(c);
		const dy = 10_000n;
		const out = maxOut(p.y, p.x, dy);
		fail(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, { x: p.x - out - 1n, y: p.y + dy })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, { x: p.x - out, y: p.y + dy })]));
	});

	it('deposits and redeems at their share', () => {
		const c = setup();
		const p = t2tPool(c);
		const lp = (100_000n * p.supply) / p.x;
		fail(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, { x: p.x + 100_000n, y: p.y + 200_000n, lpInBox: MAX - p.supply - lp - 1n })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, { x: p.x + 100_000n, y: p.y + 200_000n, lpInBox: MAX - p.supply - lp })]));

		const c2 = setup();
		const q = t2tPool(c2);
		c2.alice.addBalance({ nanoergs: ERG, tokens: [{ tokenId: LP_A, amount: 50_000n }] });
		const back = MAX - q.supply + 50_000n;
		fail(c2, tx(c2, [{ box: q.box, out: 0 }], [t2tSuccessor(q, { x: q.x - 50_000n - 1n, y: q.y - 100_000n, lpInBox: back })]));
		pass(c2, tx(c2, [{ box: q.box, out: 0 }], [t2tSuccessor(q, { x: q.x - 50_000n, y: q.y - 100_000n, lpInBox: back })]));
	});

	it('never lets the box ERG go down', () => {
		const c = setup();
		const p = t2tPool(c);
		const move = { x: p.x + 10_000n, y: p.y - maxOut(p.x, p.y, 10_000n) };
		fail(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, { ...move, value: p.value - 1n })]));
		pass(c, tx(c, [{ box: p.box, out: 0 }], [t2tSuccessor(p, move)]));
	});
});
