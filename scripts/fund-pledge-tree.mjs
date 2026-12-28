// Builds a campaign's ErgoTree from contracts/fund/template.json, without a compiler.
// This is what an app needs: copy or port this file, take the template with it, and check
// the result against contracts/fund/vectors.json.
import { readFileSync } from 'node:fs';

const template = JSON.parse(readFileSync(new URL('../contracts/fund/template.json', import.meta.url), 'utf8'));

/** Blocks after a campaign's end in which only the creator can pay it out: about a day. */
export const SOLO_BLOCKS = 720;
/** Blocks after a campaign's end in which it can still be paid out: about three days. */
export const PAYOUT_BLOCKS = 2160;

/** The latest end this file encodes right: from 2^30 up, an Int is written differently. */
export const MAX_END = 2 ** 30 - 1 - PAYOUT_BLOCKS;
const MAX_LONG = (1n << 63n) - 1n;

function vlq(n) {
	let out = '';
	for (; n > 0x7fn; n >>= 7n) out += (Number(n & 0x7fn) | 0x80).toString(16);
	return out + Number(n).toString(16).padStart(2, '0');
}
const size = (hex) => vlq(BigInt(hex.length / 2));
const sInt = (n) => '04' + vlq(BigInt(n) * 2n); // zigzag, for n >= 0
const sLong = (n) => '05' + vlq(n * 2n);
const sBytes = (hex) => '0e' + size(hex) + hex;

/** Throws on settings no payout could ever meet. */
export function checkSettings({ creatorKey, feeTree, tokenId, goal, end }) {
	if (!/^0[23][0-9a-f]{64}$/.test(creatorKey)) throw new Error('creatorKey must be the public key of a wallet address');
	if (!/^([0-9a-f]{2})+$/.test(feeTree)) throw new Error('feeTree must be an ErgoTree in hex');
	if (tokenId != null && !/^[0-9a-f]{64}$/.test(tokenId)) throw new Error('tokenId must be 64 hex characters');
	if (typeof goal !== 'bigint' || goal < 1n || goal > MAX_LONG) throw new Error('goal must be between 1 and 2^63 - 1');
	if (!Number.isInteger(end) || end < 1 || end > MAX_END) throw new Error('end must be a block height');
}

/**
 * @param {{
 *   creatorKey: string,         // the creator's public key: a P2PK ErgoTree without its 0008cd
 *   feeTree: string,            // ErgoTree of the Mew fee address
 *   tokenId?: string | null,    // null = ERG
 *   goal: bigint,               // nanoERG or token base units
 *   end: number                 // the campaign's last block
 * }} settings
 * @returns {string} ErgoTree hex
 */
export function pledgeTree(settings) {
	checkSettings(settings);
	const { creatorKey, feeTree, tokenId, goal, end } = settings;
	const slots = {
		$creator: '08cd' + creatorKey,
		$feeTree: sBytes(feeTree),
		$tokenId: tokenId && sBytes(tokenId),
		$goal: sLong(goal),
		$soloEnd: sInt(end + SOLO_BLOCKS),
		$payoutEnd: sInt(end + PAYOUT_BLOCKS)
	};
	const { constants, body } = template[tokenId ? 'token' : 'erg'];
	const rest = vlq(BigInt(constants.length)) + constants.map((c) => slots[c] ?? c).join('') + body;
	return '19' + size(rest) + rest; // ErgoTree v1, with its size and segregated constants
}
