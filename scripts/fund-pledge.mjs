// Compiles the Mew Fund pledge contract for one campaign (contracts/fund/pledge.es).
// Apps don't compile: they fill in contracts/fund/template.json, see fund-pledge-tree.mjs.
import { readFileSync } from 'node:fs';
import { compile } from '@fleet-sdk/compiler';
import { ErgoAddress } from '@fleet-sdk/core';
import { hex } from '@fleet-sdk/crypto';
import { SByte, SColl, SGroupElement, SInt, SLong, SSigmaProp } from '@fleet-sdk/serializer';
import { checkSettings, PAYOUT_BLOCKS, SOLO_BLOCKS } from './fund-pledge-tree.mjs';

// scripts/mutate-fund-pledge.mjs sets FUND_PLEDGE_SOURCE to a weakened copy of the script
// in a temp directory, so the real source file is never changed.
const source = readFileSync(
	process.env.FUND_PLEDGE_SOURCE ?? new URL('../contracts/fund/pledge.es', import.meta.url),
	'utf8'
);

const FEE_DIVISOR = 100n; // 1%
export const TX_FEE_ALLOWANCE = 5_000_000n; // 0.005 ERG

const treeOf = (address) => ErgoAddress.fromBase58(address).ergoTree;

/**
 * @param {{
 *   creatorAddress: string,    // a plain wallet address (P2PK)
 *   feeAddress: string,
 *   tokenId?: string | null,   // null or omitted = ERG
 *   goal: bigint,              // nanoERG or token base units
 *   end: number,               // the campaign's last block; the app stops taking pledges after it
 *   network?: 'mainnet' | 'testnet'
 * }} p
 * @returns {string} ErgoTree hex
 */
export function compilePledge(p) {
	const creatorTree = treeOf(p.creatorAddress);
	if (!/^0008cd[0-9a-f]{66}$/.test(creatorTree)) throw new Error('creatorAddress must be a wallet address');
	const creatorKey = creatorTree.slice(6);
	const feeTree = treeOf(p.feeAddress);
	checkSettings({ creatorKey, feeTree, tokenId: p.tokenId, goal: p.goal, end: p.end });
	return compile(source, {
		version: 1,
		network: p.network ?? 'mainnet',
		map: {
			_creator: SSigmaProp(SGroupElement(hex.decode(creatorKey))),
			_feeTree: SColl(SByte, hex.decode(feeTree)),
			_tokenId: SColl(SByte, p.tokenId ? hex.decode(p.tokenId) : new Uint8Array()),
			_goal: SLong(p.goal),
			_soloEnd: SInt(p.end + SOLO_BLOCKS),
			_payoutEnd: SInt(p.end + PAYOUT_BLOCKS),
			_feeDivisor: SLong(FEE_DIVISOR),
			_txFee: SLong(TX_FEE_ALLOWANCE)
		}
	}).toHex();
}
