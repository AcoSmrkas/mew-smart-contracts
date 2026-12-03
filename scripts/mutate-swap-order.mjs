// Mutation check for contracts/dex/swap-order.es: weakens one rule at a time, runs the swap
// order tests against the weakened script, and reports any change the tests did not catch.
// The source file is restored afterwards, also on failure.
//
//   node scripts/mutate-swap-order.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const path = `${root}contracts/dex/swap-order.es`;
const orig = readFileSync(path, 'utf8');
const N2T_HASH = 'f98a8e625ec8c5f8ca72a2be314c92134ddc9d6d0c1a6ccaa453787a3a5f877d';
const T2T_HASH = '20abab25b548fc8ff06c6ae206fd6799c86eff0e48120aa81ef9a5ec9746e210';

const mutations = [
	['no side check', 'side != 0 &&', 'true &&'],
	['no base > 0', '      base > 0L &&\n', ''],
	['no reward address check', '      reward.propositionBytes == redeemer.propBytes &&\n', ''],
	['no order id in the reward', '      reward.R4[Coll[Byte]].get == SELF.id &&\n', ''],
	['no ERG kept check', '      reward.value.toBigInt >= ergKept &&\n', ''],
	['no minOut', '      out >= minOut.toBigInt &&\n', ''],
	['no fair price', '&&\n      fair\n', '\n'],
	['fair price one unit loose (>=)', '10000.toBigInt >\n', '10000.toBigInt >=\n'],
	['ERG/token pool told by token count, not script', `poolHash == fromBase16("${N2T_HASH}")`, 'pool.tokens.size == 3'],
	['token/token pool told by token count, not script', `poolHash == fromBase16("${T2T_HASH}")`, 'pool.tokens.size == 4'],
	['token amount may differ from baseAmount', 'SELF.tokens.size == 1 && sold._2 == base', 'SELF.tokens.size == 1'],
	['more than one token allowed', 'SELF.tokens.size == 1 && sold._2 == base', 'sold._2 == base'],
	['ERG sold on any pool', 'if (n2t) 1 else 0', '1'],
	['any token sold on a token/token pool', 'if (sold._1 == token2._1) 1 else if (sold._1 == y._1) 2 else 0', 'if (sold._1 == token2._1) 1 else 2'],
	['any token sold on an ERG/token pool', 'if (sold._1 == y._1) 2 else 0', '2'],
	['any token in the reward', 'else if (got._1 == outId) got._2.toBigInt', 'else if (true) got._2.toBigInt'],
	['refund without the redeemer', '  } else {\n    redeemer\n  }', '  } else {\n    sigmaProp(true)\n  }'],
	['fees not taken from the ERG kept', 'exFee.toBigInt - maxMinerFee.toBigInt', '0.toBigInt'],
	['ERG sold not taken from the ERG kept', '(if (ergIn) base else 0L)', '0L'],
	['pool must be input 0', 'val pool  = pools.getOrElse(0, SELF)', 'val pool  = INPUTS(0)'],
	['pool NFT amount not checked', 'first._1 == poolNftId && first._2 == 1L', 'first._1 == poolNftId'],
	['token/token pool with X == Y allowed', 't2t && token2._1 != y._1', 't2t']
];

let missed = 0;
try {
	for (const [name, from, to] of mutations) {
		if (!orig.includes(from)) throw new Error(`mutation "${name}": text not found in the source`);
		writeFileSync(path, orig.replace(from, to));
		let caught = false;
		try {
			execFileSync(process.execPath, ['--test', 'test/dex-swap-order.test.mjs'], { cwd: root, stdio: 'pipe' });
		} catch {
			caught = true;
		}
		if (!caught) missed++;
		console.log(`${caught ? 'caught' : 'MISSED'}  ${name}`);
	}
} finally {
	writeFileSync(path, orig);
}
console.log(missed ? `\n${missed} mutation(s) not caught` : `\nAll ${mutations.length} mutations caught.`);
process.exit(missed ? 1 : 0);
