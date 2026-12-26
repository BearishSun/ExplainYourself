import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { buildChangeSet } from '../core/changes';
import { finishReview, finishUpdate, GenerateResult, reviewDelta, withHistory } from '../core/generate';
import { closeReview, HistoryEntry } from '../core/history';
import { loadReview, Review, saveReview } from '../core/review';
import { applyFindings } from '../core/reviewers';
import { sessionModel } from '../core/sessions';
import { planUpdate } from '../core/update';
import { Workspace } from '../core/workspace';

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-history-'));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });

/** A repository with two committed files, both changed since. */
function changedRepo(): string {
	const dir = folder();
	git(dir, 'init', '-q', '-b', 'main');
	fs.writeFileSync(path.join(dir, 'a.ts'), 'one\ntwo\nthree\n');
	fs.writeFileSync(path.join(dir, 'b.ts'), 'one\n');
	git(dir, 'add', '.');
	git(dir, 'commit', '-q', '-m', 'first');
	fs.writeFileSync(path.join(dir, 'a.ts'), 'one\nTWO\nthree\n');
	fs.writeFileSync(path.join(dir, 'b.ts'), 'ONE\n');
	return dir;
}

const finding = (text: string, more: object = {}) => ({ tag: 'Bug', severity: 'medium', text, ...more });

const output = {
	title: 'T',
	overview: 'O',
	categories: [
		{
			title: 'C',
			oldBehavior: 'o',
			newBehavior: 'n',
			concerns: [finding('wide')],
			sections: [
				{ file: 'a.ts', title: 'A', summary: 's', api: false, newStart: 2, newEnd: 2, concerns: [finding('crash'), finding('false alarm'), finding('vague'), finding('forgotten')] },
				{ file: 'b.ts', title: 'B', summary: 's', api: false, newStart: 1, newEnd: 1, concerns: [finding('in b')] }
			]
		}
	]
};

const write = async (repo: Workspace, dir: string) => withHistory(repo, dir, { kind: 'review' }, async () => finishReview(repo, await buildChangeSet(repo), output, { kind: 'fresh', agent: 'claude', model: 'm' }));

const update = (repo: Workspace, dir: string, raw: unknown, message?: string): Promise<GenerateResult> =>
	withHistory(repo, dir, { kind: 'update', message }, async () => {
		const changes = await buildChangeSet(repo);
		const previous = (await loadReview(repo.gitDir))!;
		const plan = await planUpdate(repo, previous, (await reviewDelta(repo, previous, changes))!, changes);
		return finishUpdate(repo, changes, plan, raw, previous.source);
	});

const entries = (dir: string) =>
	fs
		.readdirSync(dir)
		.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as HistoryEntry)
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
const statuses = (e: HistoryEntry) => Object.fromEntries(e.findings.map((f) => [f.text, f.status]));

test('history: findings keep their identity through an update, which says what became of the others', async () => {
	const root = changedRepo();
	const dir = folder();
	const repo = await Workspace.open(root);
	assert.deepStrictEqual((await write(repo, dir)).warnings, []);
	const [first] = entries(dir);
	assert.deepStrictEqual([first.branch, path.basename(first.repository), first.runs.length, first.runs[0].model], ['main', path.basename(root), 1, 'm']);
	const crash = first.findings.find((f) => f.text === 'crash')!;
	assert.deepStrictEqual([crash.status, crash.file, crash.section, crash.lines, crash.code], ['open', 'a.ts', 'A', { start: 2, end: 2 }, 'TWO']);

	fs.writeFileSync(path.join(root, 'a.ts'), 'one\nTWO fixed\nthree\n');
	// Findings: c1.1 wide, c1s1.1 crash, .2 false alarm, .3 vague, .4 forgotten, c1s2.1 in b.
	const raw = {
		categories: [{ id: 'c1', sections: [{ id: 'c1s1', concerns: [finding('precise', { id: 'c1s1.3', severity: 'low' }), finding('new one')] }] }],
		resolved: [
			{ id: 'c1s1.1', outcome: 'fixed', reason: 'The edit checks for null.' },
			{ id: 'c1s1.2', outcome: 'rejected', reason: 'The caller holds the lock.' },
			'c1.1'
		]
	};
	const updated = await update(repo, dir, raw, 'left the false alarm');
	assert.deepStrictEqual(updated.warnings, []);
	const [e] = entries(dir);
	assert.strictEqual(entries(dir).length, 1);
	assert.deepStrictEqual(statuses(e), { wide: 'dropped', crash: 'fixed', 'false alarm': 'rejected', precise: 'open', forgotten: 'dropped', 'in b': 'open', 'new one': 'open' });
	assert.deepStrictEqual(e.findings.filter((f) => f.reason).map((f) => f.reason), ['The edit checks for null.', 'The caller holds the lock.']);
	const precise = e.findings.find((f) => f.text === 'precise')!;
	assert.deepStrictEqual([precise.id, precise.severity, precise.code], [first.findings.find((f) => f.text === 'vague')!.id, 'low', 'TWO']);
	assert.deepStrictEqual(precise.earlier!.map((x) => [x.text, x.severity]), [['vague', 'medium']]);
	assert.deepStrictEqual(e.runs.map((r) => [r.kind, r.message]), [['review', undefined], ['update', 'left the false alarm']]);

	// The keys are in the saved review, also those of category findings, which are parsed again when it loads.
	const saved = (await loadReview(repo.gitDir))!;
	assert.ok(saved.categories[0].sections.every((s) => s.concerns!.every((c) => !!c.key)));
});

test('history: findings in files that were committed, and in a review that a new one replaces', async () => {
	const root = changedRepo();
	const dir = folder();
	const repo = await Workspace.open(root);
	await write(repo, dir);
	git(root, 'commit', '-q', '-m', 'b', '--', 'b.ts');
	await repo.refresh();
	await update(repo, dir, { categories: [] });
	assert.deepStrictEqual([statuses(entries(dir)[0])['in b'], statuses(entries(dir)[0]).crash], ['committed', 'open']);

	// A new review of the same changes takes the place of the old one.
	fs.writeFileSync(path.join(root, 'b.ts'), 'two\n');
	await write(repo, dir);
	const [old, current] = entries(dir);
	assert.deepStrictEqual([old.ended!.how, statuses(old).crash, current.ended, statuses(current).crash], ['replaced', 'replaced', undefined, 'open']);

	// Everything is committed outside the panel before the next review.
	git(root, 'commit', '-q', '-a', '-m', 'all');
	fs.writeFileSync(path.join(root, 'a.ts'), 'one\nagain\nthree\n');
	fs.writeFileSync(path.join(root, 'b.ts'), 'again\n');
	await repo.refresh();
	await write(repo, dir);
	const committed = entries(dir)[1];
	assert.deepStrictEqual([committed.ended!.how, [...new Set(committed.findings.map((f) => f.status))]], ['committed', ['committed']]);

	// Committed from the panel, which knows the commits.
	const last = (await loadReview(repo.gitDir))!;
	await closeReview(dir, last, () => true, [{ path: '', commit: 'abc' }]);
	assert.deepStrictEqual(entries(dir)[2].ended!.commits, [{ path: '', commit: 'abc' }]);
});

test('history: takes in reviews from before it existed, survives worktrees, and never fails a review', async () => {
	const root = changedRepo();
	const dir = folder();
	const tree = path.join(folder(), 'tree');
	git(root, 'worktree', 'add', '-q', '-b', 'side', tree);
	fs.writeFileSync(path.join(tree, 'a.ts'), 'one\nTWO\nthree\n');
	fs.writeFileSync(path.join(tree, 'b.ts'), 'ONE\n');
	const repo = await Workspace.open(tree);
	const { review } = await finishReview(repo, await buildChangeSet(repo), output, { kind: 'fresh' });
	// As earlier versions saved it.
	const old = JSON.parse(JSON.stringify(review)) as Review;
	delete old.id;
	old.categories.flatMap((c) => [c, ...c.sections]).forEach((x) => x.concerns?.forEach((c) => delete c.key));
	fs.writeFileSync(path.join(repo.gitDir, 'explainyourself', 'review.json'), JSON.stringify(old));

	fs.writeFileSync(path.join(tree, 'a.ts'), 'one\nTWO fixed\nthree\n');
	await update(repo, dir, { categories: [], resolved: [{ id: 'c1s1.1', outcome: 'fixed', reason: 'r' }] });
	const [e] = entries(dir);
	assert.deepStrictEqual([e.runs.map((r) => r.kind), statuses(e).crash, e.branch], [['review', 'update'], 'fixed', 'side']);
	assert.strictEqual(path.basename(e.repository), path.basename(root));
	assert.notStrictEqual(e.repository, e.root);

	// A damaged entry is left alone, and the review is written all the same.
	const [name] = fs.readdirSync(dir);
	fs.writeFileSync(path.join(dir, name), '{ damaged');
	fs.writeFileSync(path.join(tree, 'a.ts'), 'one\nTWO fixed again\nthree\n');
	const { warnings } = await update(repo, dir, { categories: [] });
	assert.ok(warnings.length > 0 && warnings.every((w) => w.startsWith('The review history could not be written')));
	assert.strictEqual(fs.readFileSync(path.join(dir, name), 'utf8'), '{ damaged');
});

test('a check that runs again keeps the findings it reports in the same words', async () => {
	const root = changedRepo();
	const repo = await Workspace.open(root);
	const { review } = await finishReview(repo, await buildChangeSet(repo), output, { kind: 'fresh' });
	const report = (...texts: string[]) => applyFindings(review, root, { id: 'pass:x' }, ['a.ts'], { findings: texts.map((t) => ({ ...finding(t), file: 'a.ts', line: 2 })) });
	const keys = () => new Map(review.categories[0].sections[0].concerns!.filter((c) => c.source).map((c) => [c.text, c.key]));
	report('same', 'gone');
	await saveReview(repo.gitDir, review);
	const before = keys();
	report('same', 'other');
	await saveReview(repo.gitDir, review);
	assert.ok(before.get('same') && keys().get('same') === before.get('same'));
	assert.ok(keys().get('other') && ![...before.values()].includes(keys().get('other')));
});

test('sessionModel: the last model of a transcript, not one that a tool call names', async () => {
	const file = path.join(folder(), 't.jsonl');
	const say = (model: string, input = {}) => JSON.stringify({ type: 'assistant', message: { model, content: [{ type: 'tool_use', input }] } });
	fs.writeFileSync(file, [say('claude-a'), say('claude-b', { model: 'haiku' }), say('<synthetic>'), JSON.stringify({ type: 'user', message: { content: '"model":"x"' } })].join('\n'));
	assert.strictEqual(await sessionModel(file), 'claude-b');
	fs.writeFileSync(file, `${JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-a' } })}\n`);
	assert.strictEqual(await sessionModel(file), 'gpt-a');
	assert.strictEqual(await sessionModel(path.join(folder(), 'missing')), undefined);
});
