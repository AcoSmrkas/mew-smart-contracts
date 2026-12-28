// Mutation check for contracts/fund/pledge.es: weakens one rule at a time, runs the contract's
// tests against the weakened script, and reports any change the tests did not catch. Each
// weakened script is written to a temp directory and handed to the tests through
// FUND_PLEDGE_SOURCE; the source file in the repo is only read, never written.
//
//   node scripts/mutate-fund-pledge.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const orig = readFileSync(`${root}contracts/fund/pledge.es`, 'utf8');
const WORKERS = 4;

const WHO = 'sigmaProp(paysOut) && (sigmaProp(HEIGHT > _soloEnd) || _creator)';
const mutations = [
	['other inputs allowed', 'onlyPledges &&\n        ', ''],
	['no goal', 'raised >= _goal &&\n        ', ''],
	['goal one unit loose', 'raised >= _goal', 'raised + 1L >= _goal'],
	['goal one unit strict', 'raised >= _goal', 'raised > _goal'],
	['no creator address', 'toCreator.propositionBytes == _creator.propBytes &&\n        ', ''],
	['no fee address', 'toFee.propositionBytes == _feeTree &&\n        ', ''],
	['no fee amount', 'amountOf(toFee) >= fee &&\n        ', ''],
	['no creator amount', 'amountOf(toCreator) >= raised - fee - (if (isErg) _txFee else 0L) &&\n        ', ''],
	['no creator ERG', ' &&\n        toCreator.value >= ergIn - _txFee - feeBoxErg', ''],
	['creator ERG one unit loose', 'else 1000000L', 'else 1000001L'],
	['any token counts', 'if (t._1 == _tokenId) a + t._2 else a', 'a + t._2'],
	['anyone can pay out at once', WHO, 'sigmaProp(paysOut)'],
	['only the creator, ever', WHO, 'sigmaProp(paysOut) && _creator'],
	['the creator skips the payout rules', WHO, '(sigmaProp(paysOut) && sigmaProp(HEIGHT > _soloEnd)) || _creator'],
	["creator's day one block short", 'HEIGHT > _soloEnd', 'HEIGHT >= _soloEnd'],
	["creator's day one block long", 'HEIGHT > _soloEnd', 'HEIGHT > _soloEnd + 1'],
	['payout one block short', 'HEIGHT <= _payoutEnd', 'HEIGHT < _payoutEnd'],
	['payout one block long', 'HEIGHT <= _payoutEnd', 'HEIGHT <= _payoutEnd + 1'],
	['pledges do not check the first input', 'first.propositionBytes == SELF.propositionBytes &&\n        ', ''],
	['pledges follow one old enough for storage rent', ' &&\n        first.creationInfo._1 > HEIGHT - 1051200', ''],
	['its age one block loose', '> HEIGHT - 1051200', '>= HEIGHT - 1051200'],
	['its age one block strict', '> HEIGHT - 1051200', '> HEIGHT - 1051199'],
	['anyone can take a refund', 'SELF.R4[SigmaProp].get', 'sigmaProp(true)'],
	['the creator can take a refund', 'SELF.R4[SigmaProp].get', 'SELF.R4[SigmaProp].get || _creator']
];

const dir = mkdtempSync(join(tmpdir(), 'fund-pledge-mutant-'));
/** Whether the tests pass on a script. Stops at the first one that fails. */
function passes(src, i) {
	const mutant = join(dir, `${i}.es`);
	writeFileSync(mutant, src);
	const env = { ...process.env, FUND_PLEDGE_SOURCE: mutant };
	const node = (...args) => spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'] });
	return new Promise((resolve, reject) => {
		// A script that does not compile fails every test, which would prove nothing.
		node('-e', COMPILE).on('close', (code) => {
			if (code) return reject(new Error(`mutation ${i} does not compile`));
			const tests = node('--test', '--test-reporter=tap', 'test/fund-pledge.test.mjs');
			let out = '';
			tests.stdout.on('data', (chunk) => {
				out += chunk;
				if (/^ *not ok /m.test(out)) tests.kill();
			});
			tests.on('close', () => resolve(!/^ *not ok /m.test(out) && /^# pass [1-9]/m.test(out)));
		});
	});
}
const COMPILE = `
	const { compilePledge } = await import('./scripts/fund-pledge.mjs');
	const wallet = '9hMRoSfXZJs83S2hLqxZZ8ivw1L8FFgSk7RJB7eq2qXyxU2paED';
	const settings = { creatorAddress: wallet, feeAddress: wallet, goal: 1n, end: 1 };
	for (const tokenId of [null, 'cc'.repeat(32)]) compilePledge({ ...settings, tokenId });
`;

let missed = 0;
try {
	// The unchanged copy must pass, or every mutation would look caught.
	if (!(await passes(orig, 'orig'))) throw new Error('the tests fail on the unchanged script');
	const queue = mutations.entries();
	const worker = async () => {
		for (const [i, [name, from, to]] of queue) {
			if (!orig.includes(from)) throw new Error(`mutation "${name}": text not found in the source`);
			const caught = !(await passes(orig.replace(from, () => to), i));
			if (!caught) missed++;
			console.log(`${caught ? 'caught' : 'MISSED'}  ${name}`);
		}
	};
	await Promise.all(Array.from({ length: WORKERS }, worker));
} finally {
	rmSync(dir, { recursive: true, force: true });
}
console.log(missed ? `\n${missed} mutation(s) not caught` : `\nAll ${mutations.length} mutations caught.`);
process.exit(missed ? 1 : 0);
