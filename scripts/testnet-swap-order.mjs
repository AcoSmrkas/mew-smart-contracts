// Testnet run of the Mew V2 swap order (contracts/dex/swap-order.es) against the Mew V2 pools
// left on testnet by the DEX's pool run (ERG/A and A/B). It creates orders at the compiled
// address, fills them the way a batcher does (no signature: pool and order in; the pool's next
// box, the reward and the filler's takings out), fills two orders on two pools in one
// transaction, refunds one order with the trader's key, and checks that one-change attacks
// are refused by sigma-rust or by the node.
//
// Every transaction is signed with sigma-rust 0.28 (what Nautilus 1.x, the ErgoPay relay and
// the batcher sign with), checked by a public testnet node, sent, and waited for.
// Wallet: a fresh trader key kept in <state-dir>/keys.json, funded from the shared Mew Lock
// testnet faucet key (public seed). The filler's takings go back to the faucet. Testnet only.
//
//   node scripts/testnet-swap-order.mjs <state-dir> <dir-whose-node_modules-has-ergo-lib-wasm-nodejs-0.28>
import { compile } from '@fleet-sdk/compiler';
import { ErgoAddress, ErgoUnsignedInput, OutputBuilder, TransactionBuilder } from '@fleet-sdk/core';
import { blake2b256, hex, utf8 } from '@fleet-sdk/crypto';
import { SByte, SColl, SGroupElement, SInt, SLong, SSigmaProp, parse as parseConstant } from '@fleet-sdk/serializer';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [DIR, libDir] = process.argv.slice(2);
if (!DIR || !libDir) throw new Error('usage: testnet-swap-order.mjs <state-dir> <dir-with-ergo-lib-0.28>');
const requireLib = createRequire(join(libDir, 'package.json'));
const libVersion = JSON.parse(fs.readFileSync(requireLib.resolve('ergo-lib-wasm-nodejs/package.json'), 'utf8')).version;
if (libVersion !== '0.28.0') throw new Error(`need ergo-lib-wasm-nodejs 0.28.0, found ${libVersion}`);
const lib = requireLib('ergo-lib-wasm-nodejs');

const NODE = 'http://176.9.15.237:9052';
const ERG = 'ERG';
const POOL_ERG_A = '9b332c04ab8cbd2a2d73e6398ad998b3fe92f29b665fd5a140642c50567ed273';
const POOL_A_B = '2ed1c0672c9e680c4117dbee90c64ba9fb912f9ff766c8881072cb99a513543e';
const TOKEN_A = '855d3f1dac1637bbb970c68554ec5475a480f86909676eb953c6371cb3729f99';
const TOKEN_B = '799334793c63350aebdb0f0e0a60d67f0e1fd5fa6b9b639e96968d95819e2199';
const EX_FEE = 1_000_000n;
const MAX_MINER_FEE = 1_100_000n;
const MINER_FEE = 1_100_000n;
const REWARD_ERG = 1_000_000n;

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const tree = (p) => compile(read(p), { version: 1, segregateConstants: true, includeSize: true }).toHex();
const ORDER_TREE = tree('contracts/dex/swap-order.es');
const POOL_TREES = [tree('contracts/dex/pool-n2t.es'), tree('contracts/dex/pool-t2t.es')];

// --- log, json ----------------------------------------------------------------
fs.mkdirSync(DIR, { recursive: true });
const LOG = join(DIR, 'run.log');
const log = (s) => {
	const line = `[${new Date().toISOString().slice(11, 19)}] ${s}`;
	console.log(line);
	fs.appendFileSync(LOG, line + '\n');
};
/** JSON with integers past 2^53 kept as strings (LP amounts sit near 2^63). */
const parseJson = (text) => JSON.parse(text, (_, v, ctx) => (typeof v === 'number' && !Number.isSafeInteger(v) ? ctx.source : v));
const json = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- node ---------------------------------------------------------------------
async function req(path, body) {
	const res = await fetch(NODE + path, {
		method: body === undefined ? 'GET' : 'POST',
		headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
		body,
		signal: AbortSignal.timeout(30_000)
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${res.status} ${path}: ${text.slice(0, 600)}`);
	return parseJson(text);
}
const tip = async () => Number((await req('/info')).fullHeight);
const asBox = (b) => ({
	boxId: b.boxId,
	transactionId: b.transactionId,
	index: Number(b.index),
	value: String(b.value),
	ergoTree: b.ergoTree,
	creationHeight: Number(b.creationHeight),
	assets: (b.assets ?? []).map((a) => ({ tokenId: a.tokenId, amount: String(a.amount) })),
	additionalRegisters: b.additionalRegisters ?? {}
});
const unspent = async (address) =>
	(await req('/blockchain/box/unspent/byAddress?offset=0&limit=200&includeUnconfirmed=false&excludeMempoolSpent=true', JSON.stringify(address))).map(asBox);
/** The pool's newest confirmed box that no mempool transaction spends. Other people trade on
 *  these testnet pools too, so wait while one of their swaps is pending. */
async function poolBox(nft) {
	for (let i = 0; i < 120; i++) {
		for (const t of POOL_TREES) {
			const boxes = await req('/blockchain/box/unspent/byErgoTree?offset=0&limit=50&includeUnconfirmed=false&excludeMempoolSpent=true', JSON.stringify(t));
			const box = boxes.find((b) => b.assets[0]?.tokenId === nft);
			if (box) return asBox(box);
		}
		if (i === 0) log(`pool ${nft.slice(0, 8)} is being spent by someone else's pending transaction; waiting`);
		await sleep(5000);
	}
	throw new Error(`no unspent Mew V2 pool with NFT ${nft.slice(0, 8)}`);
}
async function context() {
	const headers = (await req('/blocks/lastHeaders/10')).sort((a, b) => Number(b.height) - Number(a.height));
	const hs = lib.BlockHeaders.from_json(headers.map((h) => json(h)));
	return new lib.ErgoStateContext(lib.PreHeader.from_block_header(hs.get(0)), hs, lib.Parameters.default_parameters());
}

// --- keys ---------------------------------------------------------------------
const KEYS = join(DIR, 'keys.json');
if (!fs.existsSync(KEYS)) fs.writeFileSync(KEYS, JSON.stringify({ trader: hex.encode(randomBytes(32)) }), { mode: 0o600 });
function party(bytes) {
	const sk = lib.SecretKey.dlog_from_bytes(bytes);
	const keys = new lib.SecretKeys();
	keys.add(sk);
	const address = sk.get_address().to_base58(lib.NetworkPrefix.Testnet);
	return { address, wallet: lib.Wallet.from_secrets(keys), pk: ErgoAddress.fromBase58(address).ergoTree.slice(6) };
}
const trader = party(hex.decode(JSON.parse(fs.readFileSync(KEYS, 'utf8')).trader));
const faucet = party(blake2b256(utf8.decode('mewlock lithos testnet faucet v1')));
const stranger = party(randomBytes(32));
const filler = { wallet: lib.Wallet.from_secrets(new lib.SecretKeys()) }; // holds no key at all

// --- sign, check, send --------------------------------------------------------
const forLib = ({ address, extension, ...box }) => box;
async function sign(tx, who) {
	const inputs = lib.ErgoBoxes.from_boxes_json(tx.inputs.map(forLib));
	const data = lib.ErgoBoxes.from_boxes_json([]);
	const ctx = await context();
	const unsigned = lib.UnsignedTransaction.from_json(json(tx));
	lib.ReducedTransaction.from_unsigned_tx(unsigned, inputs, data, ctx); // as the ErgoPay relay does
	return who.wallet.sign_transaction(ctx, unsigned, inputs, data);
}
const outputsOf = (signed) => parseJson(signed.to_json()).outputs.map(asBox);
async function confirmed(id) {
	for (let i = 0; i < 720; i++) {
		try {
			const t = await req(`/blockchain/transaction/byId/${id}`);
			if (t.inclusionHeight !== undefined) {
				const h = Number(t.inclusionHeight);
				while (Number((await req('/blockchain/indexedHeight')).indexedHeight) < h) await sleep(3000);
				return h;
			}
		} catch (e) {
			if (!String(e).startsWith('Error: 404')) throw e;
		}
		await sleep(5000);
	}
	throw new Error(`${id} not confirmed`);
}
const sent = [];
let refused = 0;
/** Signs, has the node check, sends; returns the signed outputs and a promise of its block. */
async function send(label, tx, who) {
	const signed = await sign(tx, who);
	const body = signed.to_json();
	await req('/transactions/check', body).catch((e) => {
		throw new Error(`${label}: node rejects: ${e}`);
	});
	const id = String(await req('/transactions', body));
	log(`${label}: sent ${id}`);
	sent.push({ label, id });
	return { outputs: outputsOf(signed), block: confirmed(id).then((h) => (log(`${label}: in block ${h}`), h)) };
}
async function refuse(label, tx, who = filler) {
	let signed;
	try {
		signed = await sign(tx, who);
	} catch (e) {
		refused++;
		log(`refused: ${label} · by the sigma-rust signer (${String(e.message ?? e).slice(0, 80)})`);
		return;
	}
	const why = await req('/transactions/check', signed.to_json()).then(() => '', (e) => String(e));
	if (!why) throw new Error(`${label}: NOT refused (signer and node accepted it)`);
	refused++;
	log(`refused: ${label} · by the node (${why.slice(0, 160)})`);
}

// --- pools, orders, fills -----------------------------------------------------
function poolState(box) {
	const t = box.assets;
	const n2t = box.ergoTree === POOL_TREES[0];
	return {
		box,
		n2t,
		nft: t[0].tokenId,
		xId: n2t ? ERG : t[2].tokenId,
		yId: n2t ? t[2].tokenId : t[3].tokenId,
		x: n2t ? BigInt(box.value) : BigInt(t[2].amount),
		y: BigInt((n2t ? t[2] : t[3]).amount),
		fee: BigInt(parseConstant(box.additionalRegisters.R4))
	};
}
const quote = (rIn, rOut, dx, fee) => (rOut * dx * fee) / (rIn * 10000n + dx * fee);

/** What the pool pays for `base` of `sell`, and its next box. */
function trade(p, sell, base, height) {
	const sellsX = sell === p.xId;
	if (!sellsX && sell !== p.yId) throw new Error('pool does not trade that');
	const out = sellsX ? quote(p.x, p.y, base, p.fee) : quote(p.y, p.x, base, p.fee);
	const [dx, dy] = sellsX ? [base, -out] : [-out, base];
	const t = p.box.assets;
	const next = p.n2t
		? new OutputBuilder(BigInt(p.box.value) + dx, p.box.ergoTree).addTokens([
				{ tokenId: t[0].tokenId, amount: t[0].amount },
				{ tokenId: t[1].tokenId, amount: t[1].amount },
				{ tokenId: p.yId, amount: p.y + dy }
			])
		: new OutputBuilder(p.box.value, p.box.ergoTree).addTokens([
				{ tokenId: t[0].tokenId, amount: t[0].amount },
				{ tokenId: t[1].tokenId, amount: t[1].amount },
				{ tokenId: p.xId, amount: p.x + dx },
				{ tokenId: p.yId, amount: p.y + dy }
			]);
	next.setAdditionalRegisters(p.box.additionalRegisters).setCreationHeight(height);
	return { out, buys: sellsX ? p.yId : p.xId, next };
}

function orderOutput({ pool, sell, base, minOut, height }) {
	const box = new OutputBuilder((sell === ERG ? base : 0n) + EX_FEE + MAX_MINER_FEE + REWARD_ERG, ORDER_TREE);
	if (sell !== ERG) box.addTokens([{ tokenId: sell, amount: base }]);
	return box
		.setAdditionalRegisters({
			R4: SSigmaProp(SGroupElement(hex.decode(trader.pk))).toHex(),
			R5: SColl(SByte, pool.nft).toHex(),
			R6: SLong(base).toHex(),
			R7: SLong(minOut).toHex(),
			R8: SColl(SLong, [EX_FEE, MAX_MINER_FEE]).toHex()
		})
		.setCreationHeight(height);
}
async function createOrders(label, specs) {
	const height = await tip();
	const tx = new TransactionBuilder(height)
		.from(await unspent(trader.address))
		.to(specs.map((s) => orderOutput({ ...s, height })))
		.sendChangeTo(trader.address)
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
	const { outputs, block } = await send(label, tx, trader);
	await block;
	return specs.map((s, i) => ({ ...s, box: outputs[i] }));
}

function rewardOutput(order, { out, buys }, edit = {}) {
	const box = new OutputBuilder(edit.value ?? REWARD_ERG + (buys === ERG ? out : 0n), edit.to ?? trader.address);
	if (buys !== ERG) box.addTokens([{ tokenId: buys, amount: out }]);
	return box.setAdditionalRegisters({ R4: SColl(SByte, edit.orderId ?? order.box.boxId).toHex() });
}

/** Pools first (each pointing at its next box), then orders (each at its reward). */
function fillTx(fills, height, edit = {}) {
	const n = fills.length;
	const inputs = [
		...fills.map((f, i) => new ErgoUnsignedInput(f.pool.box).setContextExtension({ 0: SInt(i) })),
		...fills.map((f, i) => new ErgoUnsignedInput(f.order.box).setContextExtension({ 0: SInt(edit.rewardIndex?.[i] ?? n + i) }))
	];
	return new TransactionBuilder(height)
		.from(inputs, { ensureInclusion: true })
		.to([...fills.map((f) => f.next), ...fills.map((f, i) => edit.rewards?.[i] ?? rewardOutput(f.order, f))])
		.sendChangeTo(faucet.address)
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
}
/** Builds the fill on the pools' newest boxes and sends it; rebuilds if someone else's swap
 *  spends a pool first. */
async function sendFill(label, orders) {
	for (let attempt = 1; ; attempt++) {
		const fills = await Promise.all(orders.map(prepare));
		const h = Math.max(...fills.map((f) => f.height));
		try {
			return { fills, ...(await send(label(fills), fillTx(fills, h), filler)) };
		} catch (e) {
			if (attempt >= 6) throw e;
			log(`fill not accepted (${String(e.message ?? e).slice(0, 160)}); rebuilding on the newest pool boxes`);
			await sleep(15000);
		}
	}
}
async function prepare(order) {
	const pool = poolState(await poolBox(order.pool.nft));
	const height = await tip();
	const t = trade(pool, order.sell, order.base, height);
	if (t.out < order.minOut) throw new Error(`pool moved: ${t.out} < minOut ${order.minOut}`);
	return { pool, order, height, ...t };
}

// --- run ----------------------------------------------------------------------
const info = await req('/info');
if (info.network !== 'testnet') throw new Error(`${NODE} is not a testnet node`);
log(`trader ${trader.address.slice(0, 12)}…, faucet ${faucet.address.slice(0, 12)}…, tip ${info.fullHeight}`);
log(`order tree ${ORDER_TREE.length / 2} bytes, testnet address ${ErgoAddress.fromErgoTree(ORDER_TREE).encode(16).slice(0, 16)}…`);

const balance = async () => (await unspent(trader.address)).reduce((s, b) => s + BigInt(b.value), 0n);
if ((await balance()) < 3_000_000_000n) {
	const fund = new TransactionBuilder(await tip())
		.from(await unspent(faucet.address))
		.to(new OutputBuilder(5_000_000_000n, trader.address))
		.sendChangeTo(faucet.address)
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
	await (await send('fund the trader with 5 tERG from the faucet', fund, faucet)).block;
}

const minOutFor = async (nft, sell, base) => {
	const p = poolState(await poolBox(nft));
	const out = sell === p.xId ? quote(p.x, p.y, base, p.fee) : quote(p.y, p.x, base, p.fee);
	return (out * 97n) / 100n; // 3% slippage: others trade on these pools too
};
const ergA = { nft: POOL_ERG_A };
const aB = { nft: POOL_A_B };

// 1. ERG → A on ERG/A, and an order to refund.
const [o1, oRefund] = await createOrders('create two orders (0.5 tERG → A; 0.1 tERG → A, to refund)', [
	{ pool: ergA, sell: ERG, base: 500_000_000n, minOut: await minOutFor(POOL_ERG_A, ERG, 500_000_000n) },
	{ pool: ergA, sell: ERG, base: 100_000_000n, minOut: 1n }
]);
{
	const f = await prepare(o1);
	const skim = rewardOutput(o1, { ...f, out: f.out - 1n });
	await refuse('fill paying one A less than the pool quote', fillTx([f], f.height, { rewards: [skim] }));
	await refuse('fill paying the reward to the filler', fillTx([f], f.height, { rewards: [rewardOutput(o1, f, { to: faucet.address })] }));
	await refuse('fill whose reward names the other order', fillTx([f], f.height, { rewards: [rewardOutput(o1, f, { orderId: oRefund.box.boxId })] }));
	await refuse("fill keeping 1 nanoERG of the trader's ERG", fillTx([f], f.height, { rewards: [rewardOutput(o1, f, { value: REWARD_ERG - 1n })] }));
	await refuse('fill with var 0 at the pool next box', fillTx([f], f.height, { rewardIndex: [0] }));
	const fill = await sendFill((xs) => `fill 0.5 tERG → ${xs[0].out} A on ERG/A`, [o1]);

	const height = await tip();
	const back = (to) =>
		new TransactionBuilder(height)
			.from([oRefund.box])
			.to(new OutputBuilder(BigInt(oRefund.box.value) - MINER_FEE, to))
			.payFee(MINER_FEE)
			.build()
			.toEIP12Object();
	await refuse('refund signed by another key', back(stranger.address), stranger);
	await refuse('refund with no signature', back(faucet.address), filler);
	const refund = await send('refund the 0.1 tERG order (trader signs)', back(trader.address), trader);
	await Promise.all([fill.block, refund.block]);
}

// 2. A → ERG on ERG/A and A → B on A/B, filled in one transaction.
const [o2, o3] = await createOrders('create two orders (1,000,000 A → tERG; 1,000,000 A → B)', [
	{ pool: ergA, sell: TOKEN_A, base: 1_000_000n, minOut: await minOutFor(POOL_ERG_A, TOKEN_A, 1_000_000n) },
	{ pool: aB, sell: TOKEN_A, base: 1_000_000n, minOut: await minOutFor(POOL_A_B, TOKEN_A, 1_000_000n) }
]);
{
	const f2 = await prepare(o2);
	const f3 = await prepare(o3);
	const h = Math.max(f2.height, f3.height);
	await refuse('two-pool fill paying one nanoERG less on A → ERG', fillTx([f2, f3], h, { rewards: [rewardOutput(o2, { ...f2, out: f2.out - 1n }), undefined] }));
	await refuse('two-pool fill paying one B less on A → B', fillTx([f2, f3], h, { rewards: [undefined, rewardOutput(o3, { ...f3, out: f3.out - 1n })] }));
	await refuse("two-pool fill with each order at the other's reward", fillTx([f2, f3], h, { rewardIndex: [3, 2] }));
	await (await sendFill((xs) => `fill both in one tx: 1,000,000 A → ${xs[0].out} nanoERG on ERG/A, 1,000,000 A → ${xs[1].out} B on A/B`, [o2, o3])).block;
}

// 3. B → A on A/B.
const [o4] = await createOrders('create an order (100,000 B → A)', [
	{ pool: aB, sell: TOKEN_B, base: 100_000n, minOut: await minOutFor(POOL_A_B, TOKEN_B, 100_000n) }
]);
{
	const f = await prepare(o4);
	await refuse('fill paying one A less than the pool quote', fillTx([f], f.height, { rewards: [rewardOutput(o4, { ...f, out: f.out - 1n })] }));
	await (await sendFill((xs) => `fill 100,000 B → ${xs[0].out} A on A/B`, [o4])).block;
}

log(`done: ${sent.length} transactions confirmed, ${refused} refused as expected`);
fs.writeFileSync(join(DIR, 'txs.json'), JSON.stringify({ orderTree: ORDER_TREE, sent }, null, '\t'));
for (const s of sent) log(`  ${s.id}  ${s.label}`);
