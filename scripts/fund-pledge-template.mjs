// Writes contracts/fund/template.json (the compiled contract with a campaign's settings left
// out) and contracts/fund/vectors.json (example campaigns and their trees). Run it after any
// change to pledge.es, then take both files to the apps. The tests fail while they are stale.
//
//   node scripts/fund-pledge-template.mjs
import { existsSync, writeFileSync } from 'node:fs';
import { ErgoAddress } from '@fleet-sdk/core';

const file = (name) => new URL(`../contracts/fund/${name}`, import.meta.url);
// fund-pledge-tree.mjs reads the template when it loads.
if (!existsSync(file('template.json'))) writeFileSync(file('template.json'), '{}\n');
const { compilePledge } = await import('./fund-pledge.mjs');
const { PAYOUT_BLOCKS, SOLO_BLOCKS } = await import('./fund-pledge-tree.mjs');

const FEE_ADDRESS = '9hMRoSfXZJs83S2hLqxZZ8ivw1L8FFgSk7RJB7eq2qXyxU2paED';
// The key of secret 1: a real curve point that is nobody's wallet.
const CREATOR_KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const TOKEN_ID = '0cd8c9f416e5b1ca9f986a7f10a84191dfb85941619e49e53c0dc30ebf83324b';
const creatorAddress = ErgoAddress.fromPublicKey(CREATOR_KEY).encode();
const feeTree = ErgoAddress.fromBase58(FEE_ADDRESS).ergoTree;

/** Splits a v1 tree with segregated constants into its constants and its body, all in hex. */
function split(tree) {
	let at = 0;
	const take = (bytes) => tree.slice(at, (at += bytes * 2));
	const vlq = () => {
		let n = 0n;
		for (let shift = 0n; ; shift += 7n) {
			const byte = parseInt(take(1), 16);
			n |= BigInt(byte & 0x7f) << shift;
			if (byte < 0x80) return Number(n);
		}
	};
	if (take(1) !== '19') throw new Error('expected an ErgoTree v1 with size and segregated constants');
	if (vlq() * 2 !== tree.length - at) throw new Error('size mismatch');
	const constants = Array.from({ length: vlq() }, () => {
		const start = at;
		const type = take(1);
		if (type === '01') take(1); // Boolean
		else if (type === '04' || type === '05') vlq(); // Int, Long
		else if (type === '0e') take(vlq()); // Coll[Byte]
		else if (type === '08' && take(1) === 'cd') take(33); // SigmaProp: a public key
		else throw new Error(`unexpected constant type ${type}`);
		return tree.slice(start, at);
	});
	return { constants, body: tree.slice(at) };
}

/** The constants that differ between two campaigns are the settings; each is named by its value. */
function templateOf(tokenId) {
	const end = 1_234_567;
	const goal = 987_654_321_012_345n;
	const { constants, body } = split(compilePledge({ creatorAddress, feeAddress: FEE_ADDRESS, tokenId, goal, end }));
	const vlqOf = (n) => {
		let out = '';
		for (; n > 0x7fn; n >>= 7n) out += (Number(n & 0x7fn) | 0x80).toString(16);
		return out + Number(n).toString(16).padStart(2, '0');
	};
	const names = new Map([
		['08cd' + CREATOR_KEY, '$creator'],
		['0e24' + feeTree, '$feeTree'],
		['05' + vlqOf(goal * 2n), '$goal'],
		['04' + vlqOf(BigInt(end + SOLO_BLOCKS) * 2n), '$soloEnd'],
		['04' + vlqOf(BigInt(end + PAYOUT_BLOCKS) * 2n), '$payoutEnd'],
		...(tokenId ? [['0e20' + tokenId, '$tokenId']] : [])
	]);
	const named = constants.map((c) => names.get(c) ?? c);
	for (const name of names.values()) if (!named.includes(name)) throw new Error(`${name} is not in the tree`);
	return { constants: named, body };
}

const write = (name, value) => writeFileSync(file(name), JSON.stringify(value, null, '\t') + '\n');
write('template.json', { erg: templateOf(null), token: templateOf(TOKEN_ID) });

const campaigns = [
	{ name: 'ERG', tokenId: null, goal: 100_000_000_000n, end: 2_000_000 },
	{ name: 'token', tokenId: TOKEN_ID, goal: 1_000_000n, end: 2_000_000 },
	{ name: 'token, largest goal', tokenId: TOKEN_ID, goal: (1n << 63n) - 1n, end: 2_097_151 }
];
write(
	'vectors.json',
	campaigns.map(({ name, tokenId, goal, end }) => {
		const params = { creatorAddress, feeAddress: FEE_ADDRESS, tokenId, goal, end };
		const ergoTree = compilePledge(params);
		return {
			name,
			params: { ...params, goal: goal.toString() },
			ergoTree,
			address: ErgoAddress.fromErgoTree(ergoTree).encode()
		};
	})
);
console.log('Wrote contracts/fund/template.json and contracts/fund/vectors.json');
