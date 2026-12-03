// Mutation check for contracts/dex/swap-order.es: weakens one rule at a time, runs the swap
// order tests against the weakened script, and reports any change the tests did not catch.
// Each weakened script is written to a temp directory and handed to the tests through
// SWAP_ORDER_SOURCE; the source file in the repo is only read, never written.
//
//   node scripts/mutate-swap-order.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const orig = readFileSync(`${root}contracts/dex/swap-order.es`, 'utf8');
const N2T_HASH = 'f98a8e625ec8c5f8ca72a2be314c92134ddc9d6d0c1a6ccaa453787a3a5f877d';
const T2T_HASH = '20abab25b548fc8ff06c6ae206fd6799c86eff0e48120aa81ef9a5ec9746e210';

const mutations = [
	['no direction check', 'anyOf(Coll(sellsX, sellsY)),', 'true,'],
	['no base > 0', '      base > 0L,\n', ''],
	['no minOut > 0', '      minOut > 0L,\n', ''],
	['no fee > 0', '      fee > 0,\n', ''],
	['no fee <= 10000', '      fee <= 10000,\n', ''],
	['no reward address check', '      reward.propositionBytes == redeemer.propBytes,\n', ''],
	['no order id in the reward', '      reward.R4[Coll[Byte]].getOrElse(Coll[Byte]()) == SELF.id,\n', ''],
	['no ERG kept check', '      reward.value.toBigInt >= ergKept,\n', ''],
	['no minOut', '      out >= minOut.toBigInt,\n', ''],
	['no fair price', ',\n      fair\n', '\n'],
	['fair price one unit loose (>=)', '10000.toBigInt >\n', '10000.toBigInt >=\n'],
	['ERG/token pool told by token count, not script', `poolHash == fromBase16("${N2T_HASH}")`, 'pool.tokens.size == 3'],
	['token/token pool told by token count, not script', `poolHash == fromBase16("${T2T_HASH}")`, 'pool.tokens.size == 4'],
	['pool NFT amount not checked', 'allOf(Coll(first._1 == poolNftId, first._2 == 1L))', 'first._1 == poolNftId'],
	['pool must be input 0', 'val pool     = pools.getOrElse(0, SELF)', 'val pool     = INPUTS(0)'],
	['token amount may differ from baseAmount', 'allOf(Coll(SELF.tokens.size == 1, sold._2 == base))', 'SELF.tokens.size == 1'],
	['more than one token allowed', 'allOf(Coll(SELF.tokens.size == 1, sold._2 == base))', 'sold._2 == base'],
	['ERG sold on any pool', 'allOf(Coll(n2t, ergIn))', 'ergIn'],
	['X sold on a token/token pool not checked', 'allOf(Coll(t2tOk, tokenIn, sold._1 == token2._1))', 'allOf(Coll(t2tOk, tokenIn))'],
	['Y sold not checked', 'tokenIn, sold._1 == y._1))', 'tokenIn))'],
	['token/token pool with X == Y allowed', 'allOf(Coll(t2t, token2._1 != y._1))', 't2t'],
	['ERG out on a token/token pool', 'val ergOut  = allOf(Coll(n2t, sellsY))', 'val ergOut  = sellsY'],
	['reserves swapped', 'val reserveIn  = Coll(y._2, xAmount)(x1)', 'val reserveIn  = Coll(xAmount, y._2)(x1)'],
	['any token in the reward', '(if (got._1 == outId) 1 else 0)', '(1)'],
	['fees not taken from the ERG kept', 'exFee.toBigInt - maxMinerFee.toBigInt', '0.toBigInt'],
	['ERG sold not taken from the ERG kept', 'Coll(0L, base)(if (ergIn) 1 else 0)', '0L'],
	['refund without the redeemer', '  } else {\n    redeemer\n  }', '  } else {\n    sigmaProp(true)\n  }'],
	['no pool token count check', '      pool.tokens.size == Coll(4, 3)(isN2t),\n', ''],
	[
		'Y as the pool box last token, no token count check',
		'      pool.tokens.size == Coll(4, 3)(isN2t),\n',
		'',
		'val y       = Coll(token3, token2)(isN2t)',
		'val y       = pool.tokens.getOrElse(pool.tokens.size - 1, none)'
	],
	// Same logic with a lazy &&: the compiler then moves the R5 read above the refund.
	['lazy && in the fill branch', 'val t2tOk   = allOf(Coll(t2t, token2._1 != y._1))', 'val t2tOk   = t2t && token2._1 != y._1']
];

let missed = 0;
const dir = mkdtempSync(join(tmpdir(), 'swap-order-mutant-'));
const mutant = join(dir, 'swap-order.es');
const passes = (src) => {
	writeFileSync(mutant, src);
	try {
		execFileSync(process.execPath, ['--test', 'test/dex-swap-order.test.mjs'], {
			cwd: root,
			stdio: 'pipe',
			env: { ...process.env, SWAP_ORDER_SOURCE: mutant }
		});
		return true;
	} catch {
		return false;
	}
};
try {
	// The unchanged copy must pass, or every mutation would look caught.
	if (!passes(orig)) throw new Error('the tests fail on the unchanged script');
	for (const [name, ...edits] of mutations) {
		let src = orig;
		for (let i = 0; i < edits.length; i += 2) {
			if (!src.includes(edits[i])) throw new Error(`mutation "${name}": text not found in the source`);
			src = src.replace(edits[i], edits[i + 1]);
		}
		const caught = !passes(src);
		if (!caught) missed++;
		console.log(`${caught ? 'caught' : 'MISSED'}  ${name}`);
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
console.log(missed ? `\n${missed} mutation(s) not caught` : `\nAll ${mutations.length} mutations caught.`);
process.exit(missed ? 1 : 0);
