import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { agentEnv, callingSession } from '../core/agent';
import { describeFindings, openFindings, refreshChecks, removeFindings, renderFindings } from '../core/findings';
import { messageNote } from '../core/prompt';
import { mergeUpdate, Review } from '../core/review';
import { beginRun, currentRun, requestCancel, RUN_FILE } from '../core/runs';
import { skillContent } from '../core/skill';

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-runs-'));

function sample(): Review {
	const section = (id: string, file: string, concerns: Review['categories'][0]['concerns']) => ({ id, file, title: id, summary: 'S', newRange: { start: 1, end: 5 }, concerns });
	return {
		version: 1,
		generatedAt: '',
		head: null,
		source: { kind: 'fresh' },
		overview: 'O',
		fingerprints: {},
		categories: [
			{
				id: 'c1',
				title: 'C',
				oldBehavior: 'o',
				newBehavior: 'n',
				concerns: [{ tag: 'Smell', text: 'category wide', severity: 'low' }],
				sections: [
					section('c1s1', 'a.ts', [
						{ tag: 'Bug', text: 'crash', severity: 'critical', source: 'pass:correctness' },
						{ tag: 'Risk', text: 'race', severity: 'medium', source: 'gpu' }
					]),
					section('c1s2', 'b.ts', [{ tag: 'Bug', text: 'caller', severity: 'medium', source: 'pass:correctness' }])
				]
			}
		],
		passes: [
			{ id: 'correctness', name: 'Correctness', findings: 2, level: 'critical', summary: 'Two bugs.' },
			{ id: 'old', name: 'Old', findings: 0, summary: 'Nothing.' }
		],
		reviewers: [{ id: 'gpu', name: 'GPU', files: ['a.ts'], agent: 'claude', findings: 1, level: 'medium', summary: 'A race.' }]
	} as unknown as Review;
}

test('findings have ids, resolved ones leave whoever reported them, and the checks follow', () => {
	const review = sample();
	assert.deepStrictEqual(openFindings(review).map((f) => f.id), ['c1.1', 'c1s1.1', 'c1s1.2', 'c1s2.1']);
	const text = renderFindings(review);
	assert.ok(text.includes('- pass:correctness (Correctness pass): Two bugs.') && text.includes('- c1s1.2 [Risk, medium, gpu] a.ts:1-5: race'));
	assert.ok(describeFindings(review).indexOf('[critical] c1s1.1') < describeFindings(review).indexOf('[low] c1.1'));

	removeFindings(review, new Set(['c1s1.1', 'c1s1.2', 'c1.1', 'nope.1']));
	assert.deepStrictEqual(openFindings(review).map((f) => f.concern.text), ['caller']);
	refreshChecks(review, new Map([['pass:correctness', 'One bug.']]), new Set(['correctness']));
	assert.deepStrictEqual(review.passes, [{ id: 'correctness', name: 'Correctness', findings: 1, level: 'medium', summary: 'One bug.' }]);
	assert.deepStrictEqual([review.reviewers![0].findings, review.reviewers![0].level], [0, undefined]);
});

test('an update keeps which pass a finding belongs to, by its check or by its text', async () => {
	const raw = {
		categories: [
			{
				id: 'c1',
				sections: [
					{
						id: 'c1s1',
						concerns: [
							{ tag: 'Bug', severity: 'critical', text: 'crash' },
							{ tag: 'Bug', severity: 'low', text: 'reworded', check: 'pass:correctness' },
							{ tag: 'Bug', severity: 'low', text: 'forged', check: 'gpu' }
						]
					}
				]
			}
		]
	};
	const { review } = await mergeUpdate(sample(), raw, new Set(), { head: null, source: { kind: 'fresh' }, lineCount: async () => 100 });
	const sources = Object.fromEntries(review.categories[0].sections[0].concerns!.map((c) => [c.text, c.source]));
	assert.deepStrictEqual(sources, { crash: 'pass:correctness', reworded: 'pass:correctness', forged: undefined, race: 'gpu' });
});

test('one run at a time: another is refused, can be cancelled from outside, and a dead one does not block', async () => {
	const dir = folder();
	let cancelled = 0;
	const run = await beginRun(dir, () => cancelled++);
	run.progress({ kind: 'status', message: 'Working' });
	assert.strictEqual(currentRun(dir)?.pid, process.pid);
	await assert.rejects(beginRun(dir, () => undefined), /being written already/);
	requestCancel(dir);
	const until = Date.now() + 5000;
	while ((!cancelled || currentRun(dir)?.log.length !== 1) && Date.now() < until) {
		// The timer of the run does not keep the process alive; this one does.
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.strictEqual(cancelled, 1);
	assert.strictEqual(currentRun(dir)?.log[0].message, 'Working');
	run.end();
	assert.strictEqual(currentRun(dir), undefined);

	const file = path.join(dir, 'explainyourself', RUN_FILE);
	const gone = Number(execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }));
	for (const stale of [{ pid: gone, at: Date.now() }, { pid: process.pid, at: Date.now() - 120000 }]) {
		fs.writeFileSync(file, JSON.stringify({ ...stale, followUp: false, log: [] }));
		assert.strictEqual(currentRun(dir), undefined);
	}
	(await beginRun(dir, () => undefined)).end();
});

test('a review started from a session is told the message, not that it is part of the session', () => {
	const env = { PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'abc', CLAUDE_CODE_OAUTH_TOKEN: 't' };
	assert.strictEqual(callingSession(env), 'abc');
	assert.strictEqual(callingSession({ CODEX_THREAD_ID: 'x' }), 'x');
	// Codex started from a Claude Code session has the ids of both.
	const both = { CLAUDE_CODE_SESSION_ID: 'abc', CODEX_THREAD_ID: 'x' };
	assert.deepStrictEqual([callingSession(both, 'codex'), callingSession(both, 'claude')], ['x', 'abc']);
	assert.deepStrictEqual(agentEnv({ A: 'b' }, env), { PATH: 'p', CLAUDE_CODE_OAUTH_TOKEN: 't', A: 'b' });
	assert.strictEqual(messageNote({ rules: '', instructions: [] }), '');
	assert.ok(messageNote({ rules: '', instructions: [], message: 'one\ntwo' }).includes('> one\n> two'));
	assert.ok(skillContent('claude', 'C:\\x y\\cli.js').includes('allowed-tools: Bash(node "C:/x y/cli.js" *)'));
	assert.ok(skillContent('codex', '/x/cli.js').includes('outside it'));
	assert.ok(skillContent('claude', '/x/cli.js').includes('edit only `settings.json`'));
});
