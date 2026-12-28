// Testnet run of the Mew Fund pledge contract (contracts/fund/pledge.es): ERG and token
// campaigns in every stage. A campaign's stages count from its end, so a campaign whose end is
// in the past starts out in the stage to test, and the run takes a few blocks, not days.
//
// - pledges as an app does, with the backer's fee next to each pledge
// - pays out as the creator, before the end and on the creator's day
// - pays out with no signature once anyone can, also 250 pledges at once
// - measures what a pledge costs in a payout, and that a mainnet node takes MAX_PLEDGES of them
// - gives pledges back after a failed campaign
// - has the node refuse everything else: early or unsigned payouts, a short fee, a skimmed
//   creator, foreign inputs, early refunds, other people's refunds, a pledge to an invalid key
// - checks both limits (720 and 2,160 blocks after the end) at the exact block
//
// Campaigns are built from contracts/fund/template.json, as the apps do. Wallet transactions
// are signed with sigma-rust 0.28 (what Nautilus 1.x and the ErgoPay relay use). The refused
// ones skip that signer, which would not sign them: they carry a valid signature of the key in
// question, or none, so it is the node that says no.
// Wallet: fresh keys in <state-dir>/keys.json, funded from the shared Mew Lock testnet faucet
// key (public seed); what is left goes back there. Testnet only.
//
//   node scripts/testnet-fund-pledge.mjs <state-dir> <dir-whose-node_modules-has-ergo-lib-wasm-nodejs-0.28>
import { ErgoAddress, ErgoBox, OutputBuilder, TransactionBuilder } from '@fleet-sdk/core';
import { blake2b256, hex, utf8 } from '@fleet-sdk/crypto';
import { serializeTransaction } from '@fleet-sdk/serializer';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { PAYOUT_BLOCKS, pledgeTree, SOLO_BLOCKS } from './fund-pledge-tree.mjs';
import { backerFee, backerFeeOutput, MAX_PLEDGES, payoutTx, pledgeOutput, refundTx } from './fund-pledge-tx.mjs';

const [DIR, libDir] = process.argv.slice(2);
if (!DIR || !libDir) throw new Error('usage: testnet-fund-pledge.mjs <state-dir> <dir-with-ergo-lib-0.28>');
const requireLib = createRequire(join(libDir, 'package.json'));
const libVersion = JSON.parse(fs.readFileSync(requireLib.resolve('ergo-lib-wasm-nodejs/package.json'), 'utf8')).version;
if (libVersion !== '0.28.0') throw new Error(`need ergo-lib-wasm-nodejs 0.28.0, found ${libVersion}`);
const lib = requireLib('ergo-lib-wasm-nodejs');

const NODE = process.env.TESTNET_NODE ?? 'http://176.9.15.237:9052';
const MINER_FEE = 1_100_000n;
const TX_FEE_ALLOWANCE = 5_000_000n; // _txFee in the contract
const ERG = 1_000_000_000n;
// A mainnet node: the most a transaction may cost in its mempool, and what an input costs there.
const MAINNET = { maxCost: 4_900_000, inputCost: 2_407 };

// --- log, json ----------------------------------------------------------------
fs.mkdirSync(DIR, { recursive: true });
const LOG = join(DIR, 'run.log');
const log = (s) => {
	const line = `[${new Date().toISOString().slice(11, 19)}] ${s}`;
	console.log(line);
	fs.appendFileSync(LOG, line + '\n');
};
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
	// A refusal can quote the whole transaction, with the reason at the end.
	if (!res.ok) throw new Error(`${res.status} ${path}: ${text.length > 900 ? `${text.slice(0, 500)} … ${text.slice(-400)}` : text}`);
	return JSON.parse(text, (_, v, ctx) => (typeof v === 'number' && !Number.isSafeInteger(v) ? ctx.source : v));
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
async function context() {
	const headers = (await req('/blocks/lastHeaders/10')).sort((a, b) => Number(b.height) - Number(a.height));
	const hs = lib.BlockHeaders.from_json(headers.map((h) => json(h)));
	return new lib.ErgoStateContext(lib.PreHeader.from_block_header(hs.get(0)), hs, lib.Parameters.default_parameters());
}

// --- keys ---------------------------------------------------------------------
const NAMES = ['payer', 'creator', 'alice', 'bob', 'mewFee', 'stranger'];
const KEYS = join(DIR, 'keys.json');
if (!fs.existsSync(KEYS)) {
	fs.writeFileSync(KEYS, JSON.stringify(Object.fromEntries(NAMES.map((n) => [n, hex.encode(randomBytes(32))]))), { mode: 0o600 });
}
function party(...secrets) {
	const keys = new lib.SecretKeys();
	const sks = secrets.map((s) => lib.SecretKey.dlog_from_bytes(s));
	sks.forEach((sk) => keys.add(sk));
	const address = sks[0].get_address().to_base58(lib.NetworkPrefix.Testnet);
	const ergoTree = ErgoAddress.fromBase58(address).ergoTree;
	return { address, ergoTree, key: ergoTree.slice(6), wallet: lib.Wallet.from_secrets(keys) };
}
const secrets = JSON.parse(fs.readFileSync(KEYS, 'utf8'));
const { payer, creator, alice, bob, mewFee, stranger } = Object.fromEntries(NAMES.map((n) => [n, party(hex.decode(secrets[n]))]));
const everyone = party(...NAMES.map((n) => hex.decode(secrets[n])));
const faucet = party(blake2b256(utf8.decode('mewlock lithos testnet faucet v1')));

// --- sign, check, send --------------------------------------------------------
const forLib = ({ address, extension, ...box }) => box;
/** As a wallet or the ErgoPay relay signs. */
async function sign(tx, who) {
	const inputs = lib.ErgoBoxes.from_boxes_json(tx.inputs.map(forLib));
	const data = lib.ErgoBoxes.from_boxes_json([]);
	const ctx = await context();
	const unsigned = lib.UnsignedTransaction.from_json(json(tx));
	lib.ReducedTransaction.from_unsigned_tx(unsigned, inputs, data, ctx);
	return JSON.parse(who.wallet.sign_transaction(ctx, unsigned, inputs, data).to_json());
}
/** With given proofs, no signer asked. `signers[i]` signs input i; none = an empty proof. */
function withProofs(tx, signers = []) {
	const bytes = serializeTransaction({ inputs: tx.inputs.map((i) => ({ boxId: i.boxId, extension: {} })), dataInputs: [], outputs: tx.outputs }).toBytes();
	const id = hex.encode(blake2b256(bytes));
	const same = lib.UnsignedTransaction.from_json(json(tx)).id().to_str();
	if (id !== same) throw new Error(`message bytes are wrong: ${id} is not ${same}`);
	const proof = (who) => (who ? hex.encode(who.wallet.sign_message_using_p2pk(lib.Address.from_base58(who.address), bytes)) : '');
	return {
		id,
		inputs: tx.inputs.map((b, i) => ({ boxId: b.boxId, spendingProof: { proofBytes: proof(signers[i]), extension: {} } })),
		dataInputs: [],
		// Test amounts are far below 2^53, so plain numbers are exact.
		outputs: tx.outputs.map((o) => ({ ...o, value: Number(o.value), assets: o.assets.map((a) => ({ tokenId: a.tokenId, amount: Number(a.amount) })) }))
	};
}
const check = (signed) => req('/transactions/check', json(signed));

const sent = [];
let refused = 0;
let accepted = 0;
/** Has the node check, sends. Returns the outputs as boxes and a promise of the block. */
async function send(label, signed) {
	await check(signed).catch((e) => {
		throw new Error(`${label}: node rejects: ${e}`);
	});
	const id = String(await req('/transactions', json(signed)));
	log(`sent: ${label} · ${id}`);
	const entry = { label, id };
	sent.push(entry);
	const outputs = signed.outputs.map((o, index) => asBox({ ...o, transactionId: id, index, boxId: boxIdOf(o, id, index) }));
	return { id, outputs, block: confirmed(id).then((h) => ((entry.block = h), log(`in block ${h}: ${label}`), h)) };
}
const boxIdOf = (o, transactionId, index) =>
	new ErgoBox({ ...o, value: BigInt(o.value), assets: o.assets.map((a) => ({ tokenId: a.tokenId, amount: BigInt(a.amount) })) }, transactionId, index).boxId;

// One loop waits for every transaction, so that the public node gets few requests.
const pending = new Map();
let watching = false;
function confirmed(id) {
	const block = new Promise((resolve) => pending.set(id, resolve));
	if (!watching) watch();
	return block;
}
async function watch() {
	watching = true;
	let seen = 0;
	while (pending.size) {
		const h = await req('/blockchain/indexedHeight').then((r) => Number(r.indexedHeight), () => 0);
		if (h > seen) {
			seen = h;
			for (const [id, resolve] of [...pending]) {
				const t = await req(`/blockchain/transaction/byId/${id}`).catch(() => ({}));
				if (t.inclusionHeight === undefined) continue;
				pending.delete(id);
				resolve(Number(t.inclusionHeight));
			}
		}
		await sleep(10_000);
	}
	watching = false;
}
/** The node must refuse, and because of the script, not because the transaction is malformed. */
async function refuse(label, tx, signers) {
	const why = await check(withProofs(tx, signers)).then(() => '', (e) => String(e));
	if (!why) throw new Error(`${label}: NOT refused`);
	if (!/should pass verification/.test(why)) throw new Error(`${label}: refused for another reason: ${why}`);
	refused++;
	log(`refused: ${label}`);
}
/** The node accepts it; not sent. */
async function accept(label, tx, signers) {
	await check(withProofs(tx, signers)).catch((e) => {
		throw new Error(`${label}: node rejects: ${e}`);
	});
	accepted++;
	log(`would be accepted: ${label}`);
}

// --- campaigns ----------------------------------------------------------------
const sum = (xs) => xs.reduce((a, b) => a + BigInt(b), 0n);
const campaign = (name, { end, goal, tokenId = null }) => ({
	name,
	tokenId,
	ergoTree: pledgeTree({ creatorKey: creator.key, feeTree: mewFee.ergoTree, tokenId, goal, end })
});
const outputOf = (c, who, amount) => pledgeOutput({ ergoTree: c.ergoTree, tokenId: c.tokenId, amount, backerKey: who.key });
const feeOf = ([c, , amount]) => backerFeeOutput({ tokenId: c.tokenId, amount, feeAddress: mewFee.address });
/** Pledges paid from the payer's box; returns the pledge boxes per campaign, the fee boxes and the change. */
async function pledge(label, from, plan, { fees = true } = {}) {
	const height = await tip();
	const tx = new TransactionBuilder(height)
		.from(from)
		.to([...plan.map(([c, who, amount]) => outputOf(c, who, amount)), ...(fees ? plan.map(feeOf) : [])])
		.sendChangeTo(payer.address)
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
	const { outputs, block } = await send(label, await sign(tx, payer));
	const boxes = new Map();
	plan.forEach(([c], i) => boxes.set(c.name, [...(boxes.get(c.name) ?? []), outputs[i]]));
	const to = (who) => outputs.filter((o) => o.ergoTree === who.ergoTree);
	return { boxes, fees: to(mewFee), change: to(payer), block };
}
const payout = async (c, boxes) =>
	payoutTx({ boxes, tokenId: c.tokenId, height: await tip(), creatorAddress: creator.address, feeAddress: mewFee.address });
/** The transaction with some outputs changed; ERG that is left over or missing goes to `last`. */
function edited(tx, change, last = 'miner') {
	const next = structuredClone(tx);
	change(next.outputs);
	const rest = sum(next.inputs.map((b) => b.value)) - sum(next.outputs.map((o) => o.value));
	if (rest !== 0n) {
		if (last === 'miner') next.outputs.at(-1).value = String(BigInt(next.outputs.at(-1).value) + rest);
		else next.outputs.push({ value: String(rest), ergoTree: last.ergoTree, creationHeight: next.outputs[0].creationHeight, assets: [], additionalRegisters: {} });
	}
	return next;
}
const add = (o, n) => (o.value = String(BigInt(o.value) + n));
const addToken = (o, n) => (o.assets[0].amount = String(BigInt(o.assets[0].amount) + n));

// --- run ----------------------------------------------------------------------
const info = await req('/info');
if (info.network !== 'testnet') throw new Error(`${NODE} is not a testnet node`);
log(`${NODE}, node ${info.appVersion}, tip ${info.fullHeight}`);

const height = await tip();
const faucetTx = new TransactionBuilder(height)
	.from(await unspent(faucet.address))
	.to(new OutputBuilder(12n * ERG, payer.address))
	.sendChangeTo(faucet.address)
	.payFee(MINER_FEE)
	.build()
	.toEIP12Object();
const funded = await send('12 tERG from the faucet', await sign(faucetTx, faucet));
const mintTx = new TransactionBuilder(height)
	.from([funded.outputs[0]])
	.to(new OutputBuilder(ERG / 10n, payer.address).mintToken({ amount: 1_000_000n, name: 'PLEDGE TEST', decimals: 2 }))
	.sendChangeTo(payer.address)
	.payFee(MINER_FEE)
	.build()
	.toEIP12Object();
const TOKEN = mintTx.inputs[0].boxId;
const minted = await send('mint a test token', await sign(mintTx, payer));
let coins = minted.outputs.filter((o) => o.ergoTree === payer.ergoTree);

// Each stage as an ERG and as a token campaign. The heights hold while the run takes < 400 blocks.
const goal = ERG / 2n;
const stages = { open: 500, day: -10, anyone: -SOLO_BLOCKS - 10, failed: -PAYOUT_BLOCKS - 10 };
const all = {};
for (const [stage, offset] of Object.entries(stages)) {
	all[stage] = campaign(stage, { end: height + offset, goal });
	all[`${stage}Token`] = campaign(`${stage}Token`, { end: height + offset, goal: 10_000n, tokenId: TOKEN });
}
const pledges = await pledge(
	'pledges to eight campaigns',
	coins,
	Object.values(all).flatMap((c) =>
		c.tokenId
			? [[c, alice, 7_000n], [c, bob, 4_000n], [c, alice, 500n]]
			: [[c, alice, (goal * 6n) / 10n], [c, bob, (goal * 5n) / 10n], [c, alice, goal / 10n]]
	)
);
coins = pledges.change;
{
	const paid = sum(pledges.fees.flatMap((o) => o.assets.map((a) => a.amount)));
	const due = sum([7_000n, 4_000n, 500n].map((amount) => backerFee({ tokenId: TOKEN, amount }))) * 4n;
	if (pledges.fees.length !== 24 || paid !== due) throw new Error(`the backers' fees are off: ${paid} of ${due}`);
	log(`the fee address got the backers' 1%: ${pledges.fees.length} boxes, ${paid} token units`);
}
const waits = [funded.block, minted.block, pledges.block];
const boxesOf = (c) => pledges.boxes.get(c.name);

for (const suffix of ['', 'Token']) {
	const unit = suffix ? 'token' : 'ERG';

	// Goal reached, still open: only the creator.
	for (const stage of ['open', 'day']) {
		const c = all[stage + suffix];
		const when = `${unit} · ${stage === 'open' ? 'before the end' : "on the creator's day"}`;
		const tx = await payout(c, boxesOf(c));
		await refuse(`${when}: payout with no signature`, tx);
		await refuse(`${when}: payout signed by a stranger`, tx, [stranger]);
		await refuse(`${when}: payout signed by a backer`, tx, [alice]);
		await refuse(`${when}: refund to the backer`, refundTx({ boxes: [boxesOf(c)[1]], height, address: bob.address }), [bob]);
		const short = edited(tx, (o) => (suffix ? (addToken(o[1], -1n), addToken(o[0], 1n)) : add(o[1], -1n)));
		await refuse(`${when}: the creator signs, fee short by one`, short, [creator]);
		await refuse(`${when}: the creator signs, goal not met`, await payout(c, boxesOf(c).slice(1)), [creator]);
		await accept(`${when}: the creator signs`, tx, [creator]);
		waits.push((await send(`${when}: the creator pays out`, await sign(tx, creator))).block);
	}

	// Anyone, with no signature.
	{
		const c = all[`anyone${suffix}`];
		const boxes = boxesOf(c);
		const tx = await payout(c, boxes);
		const when = `${unit} · anyone's payout`;
		await refuse(`${when}: the money to a stranger`, edited(tx, (o) => (o[0].ergoTree = stranger.ergoTree)));
		await refuse(`${when}: the fee to a stranger`, edited(tx, (o) => (o[1].ergoTree = stranger.ergoTree)));
		await refuse(`${when}: goal not met`, await payout(c, boxes.slice(1)));
		await refuse(`${when}: refund to the backer`, refundTx({ boxes: [boxes[0]], height, address: alice.address }), [alice]);
		if (suffix) {
			await refuse(`${when}: fee short by one token unit`, edited(tx, (o) => (addToken(o[1], -1n), addToken(o[0], 1n))));
			await refuse(`${when}: one token unit burned`, edited(tx, (o) => addToken(o[0], -1n)));
		} else {
			await refuse(`${when}: fee short by one nanoERG`, edited(tx, (o) => add(o[1], -1n)));
		}
		// The creator's ERG may be short by the miner's allowance, not by one nanoERG more.
		const spare = TX_FEE_ALLOWANCE - MINER_FEE;
		await accept(`${when}: the whole miner allowance used`, edited(tx, (o) => add(o[0], -spare)));
		await refuse(`${when}: one nanoERG more than the miner allowance`, edited(tx, (o) => add(o[0], -spare - 1n)));
		await refuse(`${when}: the same taken by a stranger`, edited(tx, (o) => add(o[0], -spare - 1n), stranger));

		// A wallet's box among the inputs: last, where the first pledge must refuse it, and first,
		// where the pledges themselves must.
		const wallet = { ...coins[0], extension: {} };
		const change = { value: wallet.value, ergoTree: payer.ergoTree, creationHeight: tx.outputs[0].creationHeight, assets: wallet.assets, additionalRegisters: {} };
		const after = { ...tx, inputs: [...tx.inputs, wallet], outputs: [...tx.outputs, change] };
		await refuse(`${when}: a wallet's box after the pledges`, after, [...boxes.map(() => undefined), payer]);
		const before = structuredClone({ ...tx, inputs: [wallet, ...tx.inputs], outputs: [...tx.outputs, change] });
		before.outputs[0].ergoTree = stranger.ergoTree;
		await refuse(`${when}: a wallet's box first, the money to a stranger`, before, [payer]);

		await accept(`${when}: no signature`, tx);
		waits.push((await send(`${when}: paid out with no signature`, withProofs(tx))).block);
	}

	// Failed: every backer takes their own back.
	{
		const c = all[`failed${suffix}`];
		const [a1, b, a2] = boxesOf(c);
		const when = `${unit} · after the payout days`;
		const tx = await payout(c, [a1, b, a2]);
		await refuse(`${when}: payout with no signature`, tx);
		await refuse(`${when}: payout signed by the creator`, tx, [creator, creator, creator]);
		const back = refundTx({ boxes: [a1, a2], height, address: alice.address });
		await refuse(`${when}: refund with no signature`, back);
		await refuse(`${when}: refund signed by another backer`, back, [bob, bob]);
		await refuse(`${when}: refund signed by the creator`, back, [creator, creator]);
		waits.push((await send(`${when}: Alice takes two pledges back`, await sign(back, alice))).block);
		waits.push((await send(`${when}: Bob takes his back`, await sign(refundTx({ boxes: [b], height, address: bob.address }), bob))).block);
	}
}

// A creator key that is no point of the curve: a node takes no box at such an address, so nobody
// can lose a pledge there.
{
	const ergoTree = pledgeTree({ creatorKey: '02' + '5'.padStart(64, '0'), feeTree: mewFee.ergoTree, tokenId: null, goal, end: height + 500 });
	const tx = new TransactionBuilder(await tip())
		.from(coins)
		.to(pledgeOutput({ ergoTree, tokenId: null, amount: goal, backerKey: alice.key }))
		.sendChangeTo(payer.address)
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
	const why = await check(withProofs(tx, tx.inputs.map(() => payer))).then(() => 'NOT refused', String);
	if (!/malformed/.test(why)) throw new Error(`a pledge to an invalid creator key: ${why}`);
	refused++;
	log('refused: a pledge to a campaign whose creator key is invalid');
}

// Many pledges in one payout. Their number is a matter of cost: here a transaction may cost as much
// as a block, 1,000,000, which is too little for MAX_PLEDGES but enough to measure one pledge.
for (const tokenId of [null, TOKEN]) {
	const unit = tokenId ? 'token' : 'ERG';
	const amount = tokenId ? 10n : ERG / 500n;
	const c = campaign(`big ${unit}`, { end: height + stages.anyone, goal: 25n * amount, tokenId });
	const boxes = [];
	for (let left = 400; left > 0; left -= 125) {
		const n = Math.min(left, 125);
		const p = await pledge(`${n} small ${unit} pledges`, coins, Array.from({ length: n }, () => [c, alice, amount]), { fees: false });
		boxes.push(...p.boxes.get(c.name));
		coins = p.change;
		waits.push(p.block);
	}
	let most = 1;
	for (let over = boxes.length + 1; over - most > 1; ) {
		const n = (most + over) >> 1;
		const why = await check(withProofs(await payout(c, boxes.slice(0, n)))).then(() => '', String);
		if (why && !/cost/i.test(why)) throw new Error(`${n} ${unit} pledges: ${why}`);
		if (why) over = n;
		else most = n;
	}
	const each = Math.ceil(info.parameters.maxBlockCost / most) + MAINNET.inputCost - info.parameters.inputCost;
	log(`${unit}: a cost of ${info.parameters.maxBlockCost} takes ${most} pledges here; on mainnet ${MAX_PLEDGES} cost at most ${each * MAX_PLEDGES} of ${MAINNET.maxCost}`);
	if (each * MAX_PLEDGES > MAINNET.maxCost) throw new Error('MAX_PLEDGES is too many');
	while (boxes.length) {
		const some = boxes.splice(0, Math.min(most, 250));
		waits.push((await send(`${some.length} ${unit} pledges paid out at once, with no signature`, withProofs(await payout(c, some)))).block);
	}
}

// Both limits at the exact block. A transaction checked now is checked for block tip + 1.
{
	const solo = 'the creator alone until end + 720';
	const last = 'payouts until end + 2,160';
	for (let round = 1; ; round++) {
		const at = (await tip()) + 4; // the limit
		const cSolo = campaign('solo', { end: at - SOLO_BLOCKS, goal });
		const cLast = campaign('last', { end: at - PAYOUT_BLOCKS, goal });
		const p = await pledge(`pledges for the limits at block ${at}`, coins, [[cSolo, alice, goal], [cLast, alice, goal]]);
		coins = p.change;
		waits.push(p.block);
		const [soloBox] = p.boxes.get('solo');
		const [lastBox] = p.boxes.get('last');
		const soloTx = await payout(cSolo, [soloBox]);
		const lastTx = await payout(cLast, [lastBox]);
		const back = refundTx({ boxes: [lastBox], height: soloTx.outputs[0].creationHeight, address: alice.address });
		const atHeight = async (h, run) => {
			let now;
			while ((now = await tip()) < h) await sleep(2000);
			if (now > h) return false;
			await run();
			return (await tip()) === h; // else the last checks may have been for the next block
		};
		const onLimit = await atHeight(at - 1, async () => {
			await refuse(`block ${at} · ${solo}: payout with no signature`, soloTx);
			await accept(`block ${at} · ${solo}: the creator signs`, soloTx, [creator]);
			await accept(`block ${at} · ${last}: payout with no signature`, lastTx);
			await refuse(`block ${at} · ${last}: refund to the backer`, back, [alice]);
		}).catch((e) => (log(`the limit moved during the checks (${String(e).slice(0, 120)})`), false));
		const after =
			onLimit &&
			(await atHeight(at, async () => {
				await accept(`block ${at + 1} · ${solo}: payout with no signature`, soloTx);
				await refuse(`block ${at + 1} · ${last}: payout with no signature`, lastTx);
				await refuse(`block ${at + 1} · ${last}: payout signed by the creator`, lastTx, [creator]);
				await accept(`block ${at + 1} · ${last}: refund to the backer`, back, [alice]);
			}).catch((e) => (log(`the limit moved during the checks (${String(e).slice(0, 120)})`), false)));
		while ((await tip()) <= at) await sleep(3000);
		waits.push((await send(`limits: paid out with no signature after block ${at}`, withProofs(soloTx))).block);
		waits.push((await send(`limits: refunded after block ${at}`, await sign(back, alice))).block);
		if (after) break;
		if (round === 4) throw new Error('blocks came too fast to check the limits');
		log('a block came during the checks; again with new limits');
	}
}

await Promise.all(waits);
log(`done: ${sent.length} transactions confirmed, ${refused} refused, ${accepted} more checked as valid`);
fs.writeFileSync(join(DIR, 'txs.json'), JSON.stringify({ node: info.appVersion, sent }, null, '\t'));

// What is left goes back to the faucet; the test token is burned.
{
	const boxes = (await Promise.all([payer, creator, alice, bob, mewFee, stranger].map((p) => unspent(p.address)))).flat();
	const tokens = sum(boxes.flatMap((b) => b.assets.filter((a) => a.tokenId === TOKEN).map((a) => a.amount)));
	const back = new TransactionBuilder(await tip())
		.from(boxes)
		.configureSelector((s) => s.ensureInclusion(boxes.map((b) => b.boxId)))
		.burnTokens(tokens ? [{ tokenId: TOKEN, amount: tokens }] : [])
		.sendChangeTo(faucet.address)
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
	await (await send('the rest back to the faucet', await sign(back, everyone))).block;
}
