// Mock-chain tests for the Mew Fund pledge contract (contracts/fund/pledge.es).
// Every attack is an honest transaction with one thing changed, and keeps value
// conserved (the mock chain does not check that). Each attack is followed by the
// honest original, to show the rejection comes from the contract. What the apps use
// (template, transactions, limits) is tested in fund-pledge-apps.test.mjs.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ErgoAddress, OutputBuilder, RECOMMENDED_MIN_FEE_VALUE, SAFE_MIN_BOX_VALUE, TransactionBuilder } from '@fleet-sdk/core';
import { MockChain } from '@fleet-sdk/mock-chain';
import { SGroupElement, SSigmaProp } from '@fleet-sdk/serializer';
import { PAYOUT_BLOCKS, SOLO_BLOCKS } from '../scripts/fund-pledge-tree.mjs';
import { compilePledge, TX_FEE_ALLOWANCE } from '../scripts/fund-pledge.mjs';

const ERG = 1_000_000_000n;
const TOKEN = 'cc'.repeat(32);
const OTHER_TOKEN = 'dd'.repeat(32);
const NOW = 2_000_000;
const END = NOW + 5_000; // the campaign's last block
const SOLO_END = END + SOLO_BLOCKS; // until then only the creator can pay out
const PAYOUT_END = END + PAYOUT_BLOCKS; // until then anyone can; refunds start after it
const MINER_FEE = RECOMMENDED_MIN_FEE_VALUE; // 0.0011 ERG
const MIN_BOX = SAFE_MIN_BOX_VALUE; // 0.001 ERG
const TOKEN_PLEDGE_ERG = 5_000_000n; // the ERG a token pledge carries
const RENT_BLOCKS = 1_051_200; // a box this old can be spent as storage rent (about 4 years)
// The script sees HEIGHT = chain.height + 1 (the block the transaction lands in).
const atHeight = (c, h) => c.chain.jumpTo(h - 1);

function setup({ tokenId = null, goal = 100n * ERG } = {}) {
	const chain = new MockChain({ height: NOW });
	const [creator, fee, alice, bob, mallory] = ['creator', 'fee', 'alice', 'bob', 'mallory'].map((n) =>
		chain.newParty(n)
	);
	for (const p of [creator, alice, bob, mallory]) {
		p.addBalance({ nanoergs: 10_000n * ERG, tokens: [{ tokenId: TOKEN, amount: 10n ** 15n }] });
	}
	const params = {
		creatorAddress: creator.address.encode(),
		feeAddress: fee.address.encode(),
		tokenId,
		goal,
		end: END
	};
	const campaign = chain.addParty(compilePledge(params), 'campaign');
	return { chain, creator, fee, alice, bob, mallory, campaign, params, tokenId };
}

const backerR4 = (who) => ({ R4: SSigmaProp(SGroupElement(who.key.publicKey)).toHex() });

/** A pledge as the dApp would make it: amount in ERG, or the token plus TOKEN_PLEDGE_ERG. */
function pledge(c, who, amount, party = c.campaign) {
	if (c.tokenId) {
		party.addBalance({ nanoergs: TOKEN_PLEDGE_ERG, tokens: [{ tokenId: c.tokenId, amount }] }, backerR4(who));
	} else party.addBalance({ nanoergs: amount }, backerR4(who));
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0n);
const tokenAmount = (box, id) => sum(box.assets.filter((t) => t.tokenId === id).map((t) => BigInt(t.amount)));
const balanceOf = (party, id) => party.balance.tokens.find((t) => t.tokenId === id)?.amount ?? 0n;

/** The honest payout: every pledge in, creator first, fee second, nothing else. */
function payout(c, boxes = c.campaign.utxos.toArray()) {
	const ergIn = sum(boxes.map((b) => BigInt(b.value)));
	const raised = c.tokenId ? sum(boxes.map((b) => tokenAmount(b, c.tokenId))) : ergIn;
	const fee = raised / 20n;
	const toCreator = new OutputBuilder(
		c.tokenId ? ergIn - MINER_FEE - MIN_BOX : raised - fee - MINER_FEE,
		c.creator.address.encode()
	);
	const toFee = new OutputBuilder(c.tokenId ? MIN_BOX : fee, c.fee.address.encode());
	if (c.tokenId) {
		toCreator.addTokens({ tokenId: c.tokenId, amount: raised - fee });
		toFee.addTokens({ tokenId: c.tokenId, amount: fee });
	}
	// Anything else sent to a pledge goes to the creator too.
	const stray = boxes.flatMap((b) => b.assets).filter((t) => t.tokenId !== c.tokenId);
	if (stray.length) toCreator.addTokens(stray);
	return new TransactionBuilder(c.chain.height)
		.from(boxes)
		.configureSelector((s) => s.ensureInclusion(boxes.map((b) => b.boxId)))
		.to([toCreator, toFee])
		.sendChangeTo(c.creator.address.encode())
		.payFee(MINER_FEE)
		.build()
		.toEIP12Object();
}

const run = (c, tx, signers = []) => c.chain.execute(tx, { signers, throw: false });

function expectOnlyEditFails(c, tx, edit, signers) {
	const attack = structuredClone(tx);
	edit(attack);
	assert.equal(run(c, attack, signers), false, 'the edited transaction must be rejected');
	assert.equal(run(c, tx, signers), true, 'the honest transaction must pass');
}

const add = (amount, delta) => (BigInt(amount) + delta).toString();

/** Moves `delta` nanoERG from output i to a new output of `to` (value stays conserved). */
function divertErg(t, i, delta, to) {
	t.outputs[i].value = add(t.outputs[i].value, -delta);
	t.outputs.push({
		value: delta.toString(),
		ergoTree: to.ergoTree,
		assets: [],
		additionalRegisters: {},
		creationHeight: t.outputs[0].creationHeight
	});
}

describe('who can pay out, and when', () => {
	let c;
	beforeEach(() => {
		// 1,000 ERG pledged for a 100 ERG goal.
		c = setup();
		for (let i = 0; i < 10; i++) pledge(c, i % 2 ? c.alice : c.bob, 100n * ERG);
	});

	it('the creator can, as soon as the goal is met', () => {
		assert.equal(run(c, payout(c), [c.creator]), true);
		assert.equal(c.campaign.utxos.length, 0);
	});

	it('a stranger cannot close a campaign early by leaving pledges out', () => {
		const [one] = c.campaign.utxos.toArray();
		for (const h of [NOW + 1, END, SOLO_END]) {
			atHeight(c, h);
			assert.equal(run(c, payout(c, [one]), [c.mallory]), false, `at ${h}`);
		}
		assert.equal(run(c, payout(c), [c.creator]), true);
	});

	it("nobody but the creator can until the creator's day is over, even in full", () => {
		for (const h of [NOW + 1, END, SOLO_END]) {
			atHeight(c, h);
			assert.equal(run(c, payout(c)), false, `unsigned at ${h}`);
			assert.equal(run(c, payout(c), [c.alice, c.bob, c.fee, c.mallory]), false, `signed by the others at ${h}`);
		}
		assert.equal(run(c, payout(c), [c.creator]), true);
	});

	it('anyone can from the next block, with no signature', () => {
		atHeight(c, SOLO_END + 1);
		assert.equal(run(c, payout(c)), true);
	});

	it('works on the last payout block', () => {
		atHeight(c, PAYOUT_END);
		assert.equal(run(c, payout(c)), true);
	});

	it('nobody can after that, the creator included', () => {
		atHeight(c, PAYOUT_END + 1);
		assert.equal(run(c, payout(c)), false);
		assert.equal(run(c, payout(c), [c.creator]), false);
	});
});

// The outputs are checked the same way whoever pays out, so these run in both windows.
const WINDOWS = [
	{ name: 'signed by the creator', height: NOW + 1, signers: (c) => [c.creator] },
	{ name: "with no signature, after the creator's day", height: SOLO_END + 1, signers: () => [] }
];

for (const { name, height, signers } of WINDOWS) {
	describe(`ERG payout ${name}`, () => {
		const campaignWith = (...amounts) => {
			const c = setup();
			amounts.forEach((a, i) => pledge(c, i % 2 ? c.bob : c.alice, a));
			atHeight(c, height);
			return c;
		};
		let c;
		beforeEach(() => {
			c = campaignWith(60n * ERG, 45n * ERG);
		});

		it('pays the creator everything but 5%, which goes to the fee address', () => {
			const tx = payout(c);
			assert.equal(tx.outputs.length, 3); // creator, fee, miner
			assert.equal(run(c, tx, signers(c)), true);
			assert.equal(c.creator.balance.nanoergs, 10_000n * ERG + 105n * ERG - (105n * ERG) / 20n - MINER_FEE);
			assert.equal(c.fee.balance.nanoergs, (105n * ERG) / 20n);
			assert.equal(c.campaign.utxos.length, 0);
		});

		it('passes at exactly the goal and not below it', () => {
			const exact = campaignWith(60n * ERG, 40n * ERG);
			assert.equal(run(exact, payout(exact), signers(exact)), true);
			const below = campaignWith(60n * ERG, 40n * ERG - 1n);
			assert.equal(run(below, payout(below), signers(below)), false);
		});

		it('rejects a payout that leaves a pledge out and is then below the goal', () => {
			const [first] = c.campaign.utxos.toArray();
			assert.equal(run(c, payout(c, [first]), signers(c)), false);
			assert.equal(run(c, payout(c), signers(c)), true);
		});

		it('rejects the creator reaching the goal with their own wallet box', () => {
			// Below the goal on pledges alone; the creator's wallet box makes up the rest
			// and its whole value goes to the creator output, so only onlyPledges stops it.
			// (A creator can still pledge to their own campaign; that is a real pledge.)
			const d = campaignWith(10n * ERG);
			const boxes = [...d.campaign.utxos.toArray(), d.creator.utxos.toArray()[0]];
			assert.equal(run(d, payout(d, boxes), [d.creator]), false);
			pledge(d, d.bob, 90n * ERG);
			assert.equal(run(d, payout(d), signers(d)), true);
		});

		it('rejects a payout whose first input is not a pledge', () => {
			// No pledge would run the full check; the others must notice.
			const boxes = [c.mallory.utxos.toArray()[0], ...c.campaign.utxos.toArray()];
			const tx = new TransactionBuilder(c.chain.height)
				.from(boxes)
				.configureSelector((s) => s.ensureInclusion(boxes.map((b) => b.boxId)))
				.sendChangeTo(c.mallory.address.encode())
				.payFee(MINER_FEE)
				.build()
				.toEIP12Object();
			assert.equal(tx.inputs[0].boxId, boxes[0].boxId);
			assert.equal(run(c, tx, [c.mallory, ...signers(c)]), false);
			assert.equal(run(c, payout(c), signers(c)), true);
		});

		it('rejects sending the fee to someone else', () => {
			const edit = (t) => (t.outputs[1].ergoTree = c.mallory.ergoTree);
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it('rejects a short fee', () => {
			const edit = (t) => divertErg(t, 1, 1n, c.mallory);
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it('rejects taking from the creator, beyond the miner allowance', () => {
			// Up to _txFee may leave the creator box: the honest tx already uses MINER_FEE of it.
			const edit = (t) => divertErg(t, 0, TX_FEE_ALLOWANCE - MINER_FEE + 1n, c.mallory);
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it('rejects an inflated fee box that comes out of the creator', () => {
			const edit = (t) => {
				t.outputs[0].value = add(t.outputs[0].value, -TX_FEE_ALLOWANCE);
				t.outputs[1].value = add(t.outputs[1].value, TX_FEE_ALLOWANCE);
			};
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it('rejects swapping the creator and fee outputs', () => {
			const edit = (t) => {
				[t.outputs[0].ergoTree, t.outputs[1].ergoTree] = [t.outputs[1].ergoTree, t.outputs[0].ergoTree];
			};
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it('rejects paying the creator share to someone else', () => {
			const edit = (t) => (t.outputs[0].ergoTree = c.mallory.ergoTree);
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it('still pays out a pledge with no R4 (only the refund path reads it)', () => {
			c.campaign.addBalance({ nanoergs: 5n * ERG });
			assert.equal(run(c, payout(c), signers(c)), true);
		});

		it('rejects paying out two campaigns of one creator together', () => {
			const d = campaignWith(100n * ERG);
			const other = d.chain.addParty(compilePledge({ ...d.params, end: END + 1 }), 'campaign 2');
			atHeight(d, height + 1); // inside the same window for both
			pledge(d, d.bob, 100n * ERG, other);
			const boxes = [...d.campaign.utxos.toArray(), ...other.utxos.toArray()];
			// Pays the creator only one campaign's share and keeps the other.
			const tx = new TransactionBuilder(d.chain.height)
				.from(boxes)
				.configureSelector((s) => s.ensureInclusion(boxes.map((b) => b.boxId)))
				.to([new OutputBuilder(99n * ERG, d.creator.address.encode()), new OutputBuilder(ERG, d.fee.address.encode())])
				.sendChangeTo(d.mallory.address.encode())
				.payFee(MINER_FEE)
				.build()
				.toEIP12Object();
			assert.equal(run(d, tx, signers(d)), false);
			// Each one alone pays out fine.
			assert.equal(run(d, payout(d), signers(d)), true);
			assert.equal(run(d, payout(d, other.utxos.toArray()), signers(d)), true);
		});
	});

	describe(`token payout ${name}`, () => {
		const campaignWith = (...amounts) => {
			const c = setup({ tokenId: TOKEN, goal: 1_000_000n });
			amounts.forEach((a, i) => pledge(c, i % 2 ? c.bob : c.alice, a));
			atHeight(c, height);
			return c;
		};
		let c;
		beforeEach(() => {
			c = campaignWith(700_000n, 400_000n);
		});

		it('pays the token to the creator and 5% to the fee address', () => {
			assert.equal(run(c, payout(c), signers(c)), true);
			assert.equal(balanceOf(c.creator, TOKEN), 10n ** 15n + 1_045_000n);
			assert.equal(balanceOf(c.fee, TOKEN), 55_000n);
			assert.equal(c.fee.balance.nanoergs, MIN_BOX);
		});

		it('counts only the campaign token toward the goal', () => {
			const d = campaignWith(900_000n);
			d.campaign.addBalance(
				{ nanoergs: 1000n * ERG, tokens: [{ tokenId: OTHER_TOKEN, amount: 10n ** 9n }] },
				backerR4(d.bob)
			);
			assert.equal(run(d, payout(d), signers(d)), false);
			// The same payout with the campaign token at the goal passes.
			pledge(d, d.bob, 100_000n);
			assert.equal(run(d, payout(d), signers(d)), true);
		});

		it('rejects a short token fee', () => {
			const edit = (t) => {
				t.outputs[1].assets[0].amount = add(t.outputs[1].assets[0].amount, -1n);
				t.outputs[0].assets[0].amount = add(t.outputs[0].assets[0].amount, 1n);
			};
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it('rejects taking tokens from the creator', () => {
			// The new box's ERG comes from the miner fee, so only the token share is short.
			const edit = (t) => {
				t.outputs[0].assets[0].amount = add(t.outputs[0].assets[0].amount, -1n);
				divertErg(t, 2, 100_000n, c.mallory);
				t.outputs.at(-1).assets = [{ tokenId: TOKEN, amount: '1' }];
			};
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});

		it("rejects taking the pledges' ERG beyond the allowance", () => {
			const edit = (t) => divertErg(t, 0, TX_FEE_ALLOWANCE - MINER_FEE + 1n, c.mallory);
			expectOnlyEditFails(c, payout(c), edit, signers(c));
		});
	});
}

// A node lets anyone spend a box that is RENT_BLOCKS old as storage rent, and then its script does
// not run. The sender dates a box, so one that old can turn up at a new campaign. The first pledge
// checks the payout for all of them, so the others must not follow one that may have checked nothing.
// The mock chain has no storage rent: here the old pledge does check the payout, and agrees.
for (const { name, height, signers } of WINDOWS) {
	describe(`the age of the first pledge, ${name}`, () => {
		/** Pledges of 60 ERG for a goal of 100, each `age` blocks old in the block of the payout. */
		const campaignWith = (...ages) => {
			const c = setup();
			atHeight(c, height);
			for (const age of ages) {
				c.campaign.addUTxOs({
					value: 60n * ERG,
					assets: [],
					ergoTree: c.campaign.ergoTree,
					creationHeight: height - age,
					additionalRegisters: backerR4(c.alice)
				});
			}
			return c;
		};
		/** The pledges, the oldest first. */
		const oldestFirst = (c) => c.campaign.utxos.toArray().sort((a, b) => a.creationHeight - b.creationHeight);

		it('no pledge follows one that is old enough for storage rent', () => {
			const c = campaignWith(RENT_BLOCKS, 10);
			const [old, young] = oldestFirst(c);
			const tx = payout(c, [old, young]);
			assert.equal(tx.inputs[0].boxId, old.boxId);
			assert.equal(run(c, tx, signers(c)), false);
			// The same two pay out with the young one first.
			assert.equal(run(c, payout(c, [young, old]), signers(c)), true);
		});

		it('one block younger can go first', () => {
			const c = campaignWith(RENT_BLOCKS - 1, 10);
			const tx = payout(c, oldestFirst(c));
			assert.equal(tx.inputs[0].creationHeight, height - RENT_BLOCKS + 1);
			assert.equal(run(c, tx, signers(c)), true);
		});
	});
}

describe('refunds', () => {
	let c;
	beforeEach(() => {
		c = setup();
		pledge(c, c.alice, 30n * ERG);
		pledge(c, c.bob, 20n * ERG);
	});

	const refund = (who, boxes) =>
		new TransactionBuilder(c.chain.height)
			.from([...boxes, ...who.utxos.toArray()])
			.configureSelector((s) => s.ensureInclusion(boxes.map((b) => b.boxId)))
			.sendChangeTo(who.address.encode())
			.payFee(MINER_FEE)
			.build()
			.toEIP12Object();

	const boxesOf = (who) => c.campaign.utxos.toArray().filter((b) => b.additionalRegisters.R4 === backerR4(who).R4);

	it('are not possible while the campaign can still be paid out', () => {
		for (const h of [NOW + 1, END + 1, SOLO_END + 1, PAYOUT_END]) {
			atHeight(c, h);
			assert.equal(run(c, refund(c.alice, boxesOf(c.alice)), [c.alice]), false, `at ${h}`);
		}
	});

	it('let each backer take their own box back after that', () => {
		atHeight(c, PAYOUT_END + 1);
		const before = c.alice.balance.nanoergs;
		assert.equal(run(c, refund(c.alice, boxesOf(c.alice)), [c.alice]), true);
		assert.equal(c.alice.balance.nanoergs, before + 30n * ERG - MINER_FEE);
	});

	it("cover all of a backer's pledges in one transaction", () => {
		pledge(c, c.alice, 7n * ERG);
		atHeight(c, PAYOUT_END + 1);
		assert.equal(boxesOf(c.alice).length, 2);
		assert.equal(run(c, refund(c.alice, boxesOf(c.alice)), [c.alice]), true);
		assert.equal(boxesOf(c.alice).length, 0);
	});

	it('also work when the goal was met but nobody paid out', () => {
		pledge(c, c.mallory, 100n * ERG);
		atHeight(c, PAYOUT_END + 1);
		assert.equal(run(c, refund(c.alice, boxesOf(c.alice)), [c.alice]), true);
	});

	it("cannot take someone else's box", () => {
		c.fee.addBalance({ nanoergs: ERG });
		atHeight(c, PAYOUT_END + 1);
		for (const thief of [c.mallory, c.creator, c.fee, c.bob]) {
			assert.equal(run(c, refund(thief, boxesOf(c.alice)), [thief]), false, thief.name);
		}
		assert.equal(run(c, refund(c.alice, boxesOf(c.alice)), [c.alice]), true);
	});

	it('give a token pledge back with its ERG', () => {
		c = setup({ tokenId: TOKEN, goal: 1_000_000n });
		pledge(c, c.alice, 700_000n);
		atHeight(c, PAYOUT_END + 1);
		const before = c.alice.balance.nanoergs;
		assert.equal(run(c, refund(c.alice, boxesOf(c.alice)), [c.alice]), true);
		assert.equal(c.alice.balance.nanoergs, before + TOKEN_PLEDGE_ERG - MINER_FEE);
		assert.equal(balanceOf(c.alice, TOKEN), 10n ** 15n + 700_000n);
	});
});

describe('compilePledge', () => {
	const { params } = setup();

	it('takes only a plain wallet address as the creator', () => {
		const contract = ErgoAddress.fromErgoTree(compilePledge(params)).encode();
		assert.throws(() => compilePledge({ ...params, creatorAddress: contract }), /wallet address/);
	});
});
