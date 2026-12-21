import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { buildCommitPrompt, commitMessageRequest, commitStaged, parseCommitMessage, planCommit, stripReviewTag, styleSamples, tagMessage } from '../core/commit';
import { focusFirst, focusSections, isApiSection } from '../core/focus';
import { DEFAULT_REVIEW_RULES } from '../core/guidance';
import { buildPrompt } from '../core/prompt';
import { applyFindings, applyReviewerOutcomes, assignFile, buildReviewerPrompt, compilePath, GENERAL_REVIEWER, loadReviewerConfig, planReviewers } from '../core/reviewers';
import { bySeverity, maxLevel, mergeUpdate, normalizeReview, Review, ReviewSection } from '../core/review';

// Reviewer configs are read from the repositories of each test, never from the user's home.
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-home-'));
// Submodule clones check their files out as they are, whatever the machine's line ending setting.
Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' });

function sh(cwd: string, ...args: string[]): string {
	return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function write(dir: string, name: string, content: string): void {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), content);
}

function identify(dir: string): void {
	sh(dir, 'config', 'user.email', 't@t');
	sh(dir, 'config', 'user.name', 't');
	sh(dir, 'config', 'core.autocrlf', 'false');
}

function makeRepo(files: Record<string, string>): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-'));
	sh(dir, 'init', '-q');
	identify(dir);
	for (const [name, content] of Object.entries(files)) {
		write(dir, name, content);
	}
	sh(dir, 'add', '-A');
	sh(dir, 'commit', '-q', '-m', 'Feature: First commit');
	return dir;
}

function addSubmodule(dir: string, source: string, at: string): void {
	sh(dir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, at);
}

function section(id: string, file: string, start: number, end: number, extra: Partial<ReviewSection> = {}): ReviewSection {
	return { id, file, title: id, summary: `Summary of ${id}.`, newRange: { start, end }, ...extra };
}

function review(sections: ReviewSection[]): Review {
	return {
		version: 1,
		generatedAt: '2026-01-01T00:00:00.000Z',
		head: null,
		source: { kind: 'fresh' },
		title: 'Title',
		overview: 'Overview.',
		categories: [{ id: 'c1', title: 'Category', oldBehavior: 'Old.', newBehavior: 'New.', sections }],
		fingerprints: {}
	};
}

type Changes = Parameters<typeof buildReviewerPrompt>[1];

test('findings carry a severity, and Read findings have their own level', async () => {
	const ctx = { head: null, source: { kind: 'fresh' as const }, lineCount: async () => 100 };
	const { review: r, errors } = await normalizeReview(
		{
			title: 'T',
			overview: 'O',
			categories: [
				{
					title: 'C',
					oldBehavior: 'a',
					newBehavior: 'b',
					concerns: [{ tag: 'Layering', severity: 'MEDIUM', text: 'x' }],
					sections: [
						{
							file: 'a.h',
							title: 'decl',
							summary: 's',
							api: true,
							newStart: 1,
							newEnd: 5,
							concerns: [
								{ tag: 'Docs', severity: 'low', text: 'd' },
								{ tag: 'read', severity: 'low', text: 'r', source: 'spoofed' }
							]
						},
						{ file: 'a.cpp', title: 'impl', summary: 's', api: false, newStart: 1, newEnd: 5, concerns: [{ tag: 'Bug', severity: 'nonsense', text: 'b' }] }
					]
				}
			]
		},
		ctx
	);
	assert.deepStrictEqual(errors, []);
	const [decl, impl] = r.categories[0].sections;
	assert.strictEqual(decl.api, true);
	assert.strictEqual(impl.api, false);
	// The agent's own findings never name a reviewer; an unknown severity is left out and reads as medium.
	assert.deepStrictEqual(decl.concerns, [
		{ tag: 'Docs', text: 'd', severity: 'low' },
		{ tag: 'read', text: 'r', severity: 'critical' }
	]);
	assert.deepStrictEqual(impl.concerns, [{ tag: 'Bug', text: 'b' }]);
	// A Read finding ranks above low findings and below medium ones, whatever severity it was given.
	assert.strictEqual(maxLevel(decl.concerns), 'read');
	assert.strictEqual(maxLevel(impl.concerns), 'medium');
	assert.strictEqual(maxLevel([...decl.concerns!, ...impl.concerns!]), 'medium');
	assert.strictEqual(maxLevel(undefined), undefined);
	assert.deepStrictEqual(bySeverity([...decl.concerns!, ...impl.concerns!]).map((c) => c.tag), ['Bug', 'read', 'Docs']);
	assert.deepStrictEqual(r.categories[0].concerns, [{ tag: 'Layering', text: 'x', severity: 'medium' }]);
});

test('an update replaces the findings of the review agent and keeps those of reviewers', async () => {
	const base = review([
		section('c1s1', 'a.cpp', 1, 10, {
			api: false,
			concerns: [
				{ tag: 'Docs', text: 'old own', severity: 'low' },
				{ tag: 'Race', text: 'from reviewer', severity: 'critical', source: 'gpu' }
			]
		}),
		section('c1s2', 'a.cpp', 20, 30, { api: true, concerns: [{ tag: 'Smell', text: 'kept', severity: 'low' }] })
	]);
	base.categories[0].concerns = [
		{ tag: 'Risk', text: 'category own', severity: 'medium' },
		{ tag: 'Bug', text: 'category reviewer', severity: 'critical', source: 'gpu' }
	];
	const ctx = { head: null, source: base.source, lineCount: async () => 100 };
	const { review: merged, errors } = await mergeUpdate(
		base,
		{ categories: [{ id: 'c1', concerns: [], sections: [{ id: 'c1s1', summary: 'new summary', concerns: [{ tag: 'Hack', severity: 'medium', text: 'new own' }] }] }] },
		new Set(),
		ctx
	);
	assert.deepStrictEqual(errors, []);
	const [s1, s2] = merged.categories[0].sections;
	assert.strictEqual(s1.summary, 'new summary');
	assert.strictEqual(s1.api, false, 'fields the update leaves out keep their value');
	assert.deepStrictEqual(s1.concerns, [
		{ tag: 'Race', text: 'from reviewer', severity: 'critical', source: 'gpu' },
		{ tag: 'Hack', text: 'new own', severity: 'medium' }
	]);
	assert.deepStrictEqual(s2.concerns, [{ tag: 'Smell', text: 'kept', severity: 'low' }]);
	assert.strictEqual(s2.api, true);
	assert.deepStrictEqual(merged.categories[0].concerns, [{ tag: 'Bug', text: 'category reviewer', severity: 'critical', source: 'gpu' }]);
});

test('reviewer areas match folders, files and wildcards', () => {
	const matches = (pattern: string, file: string, prefix = '') => compilePath(prefix, pattern).test(file);
	assert.ok(matches('Source/Core', 'Source/Core/a.cpp'));
	assert.ok(matches('Source/Core/', 'Source/Core'));
	assert.ok(!matches('Source/Core', 'Source/CoreExtra/a.cpp'));
	assert.ok(matches('Source/*/Private', 'Source/Core/Private/a.cpp'));
	assert.ok(!matches('Source/*/Private', 'Source/Core/Sub/Private/a.cpp'));
	assert.ok(matches('**/CMakeLists.txt', 'CMakeLists.txt'));
	assert.ok(matches('**/CMakeLists.txt', 'a/b/CMakeLists.txt'));
	assert.ok(matches('**/ThirdParty', 'Source/Core/ThirdParty/x/y.h'));
	assert.ok(matches('Source/**/*.bsl', 'Source/a/b/c.bsl'));
	assert.ok(matches('source/core', 'Source/Core/a.cpp'), 'case does not matter');
	assert.ok(matches('Source', 'Framework/Source/a.cpp', 'Framework/'));
	assert.ok(!matches('Source', 'Source/a.cpp', 'Framework/'));
	assert.ok(matches('.', 'Framework/anything', 'Framework/'));
});

test('reviewer config: the last matching area decides, per repository, and the general reviewer takes the rest', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-reviewers-'));
	const sub = path.join(root, 'Framework');
	write(
		root,
		'.explainyourself/reviewers.json',
		JSON.stringify({
			reviewers: { editor: { name: 'Editor', instructions: 'reviewers/editor.md' }, missing: { instructions: 'reviewers/none.md' } },
			areas: [
				{ paths: ['Source/Editor'], scrutiny: 'medium', reviewer: 'editor' },
				{ paths: ['Source/Editor/Generated'], scrutiny: 'low', reviewer: 'none' },
				{ paths: ['Source/Missing'], reviewer: 'missing' },
				{ paths: ['Framework/Source/Tests', 'Framework/Source/Samples'], scrutiny: 'high' },
				{ paths: ['Source/Odd'], scrutiny: 'extreme' }
			]
		})
	);
	write(root, '.explainyourself/reviewers/editor.md', '---\nname: ignored\ndescription: "x"\n---\n# Editor reviewer\nCheck undo.');
	write(
		sub,
		'.explainyourself/reviewers.json',
		JSON.stringify({
			reviewers: { gpu: { instructions: 'reviewers/gpu.md' }, general: { prompt: 'Framework conventions.' } },
			areas: [
				{ paths: ['Source/Core'], scrutiny: 'medium' },
				{ paths: ['Source/Core/GpuBackend', 'Source/Plugins/*GpuBackend'], scrutiny: 'high', reviewer: 'gpu' },
				{ paths: ['Source/Tests', '**/ThirdParty'], scrutiny: 'low' },
				{ paths: ['Source/Core/GpuBackend/Docs'], scrutiny: 'low' },
				{ paths: ['**/CMakeLists.txt'], scrutiny: 'low', reviewer: 'general' }
			]
		})
	);
	write(sub, '.explainyourself/reviewers/gpu.md', '---\nname: GPU backends\n---\nKnow the frame graph.');

	const config = await loadReviewerConfig([
		{ prefix: '', root },
		{ prefix: 'Framework/', root: sub }
	]);
	assert.strictEqual(config.files.length, 2);
	assert.deepStrictEqual([...config.reviewers.keys()].sort(), ['Framework/gpu', 'editor', 'general']);
	assert.strictEqual(config.reviewers.get('editor')!.instructions, '# Editor reviewer\nCheck undo.');
	assert.strictEqual(config.reviewers.get('editor')!.name, 'Editor');
	assert.strictEqual(config.reviewers.get('Framework/gpu')!.name, 'GPU backends', 'the name comes from the front matter when the config gives none');
	assert.strictEqual(config.reviewers.get(GENERAL_REVIEWER)!.instructions, 'Framework conventions.');
	assert.strictEqual(config.warnings.length, 3, config.warnings.join('\n'));

	const of = (file: string) => assignFile(config, file);
	assert.deepStrictEqual(of('Source/Editor/Window.cpp'), { scrutiny: 'medium', reviewer: 'editor' });
	assert.deepStrictEqual(of('Source/Editor/Generated/Bindings.cpp'), { scrutiny: 'low', reviewer: null });
	assert.deepStrictEqual(of('Source/Missing/a.cpp'), { scrutiny: 'medium', reviewer: GENERAL_REVIEWER });
	assert.deepStrictEqual(of('Source/Other/a.cpp'), { scrutiny: 'medium', reviewer: GENERAL_REVIEWER });
	assert.deepStrictEqual(of('Framework/Source/Core/GpuBackend/Device.cpp'), { scrutiny: 'high', reviewer: 'Framework/gpu' });
	assert.deepStrictEqual(of('Framework/Source/Plugins/bsfVulkanGpuBackend/a.cpp'), { scrutiny: 'high', reviewer: 'Framework/gpu' });
	// A later area that sets only the scrutiny keeps the reviewer of the area before it.
	assert.deepStrictEqual(of('Framework/Source/Core/GpuBackend/Docs/a.md'), { scrutiny: 'low', reviewer: 'Framework/gpu' });
	// A file name pattern at the end overrides the folders before it.
	assert.deepStrictEqual(of('Framework/Source/Core/GpuBackend/CMakeLists.txt'), { scrutiny: 'low', reviewer: GENERAL_REVIEWER });
	// A submodule's own areas come after those of the root: they decide, and the root's apply to the rest.
	assert.deepStrictEqual(of('Framework/Source/Tests/a.cpp'), { scrutiny: 'low', reviewer: GENERAL_REVIEWER });
	assert.deepStrictEqual(of('Framework/Source/Samples/a.cpp'), { scrutiny: 'high', reviewer: GENERAL_REVIEWER });
	assert.deepStrictEqual(of('Framework/Source/Core/ThirdParty/x.h'), { scrutiny: 'low', reviewer: GENERAL_REVIEWER });

	const tasks = planReviewers(config, [
		'Source/Editor/Window.cpp',
		'Source/Editor/Generated/Bindings.cpp',
		'Source/Other/a.cpp',
		'Framework/Source/Core/GpuBackend/Device.cpp',
		'Framework/Source/Core/GpuBackend/Device.h'
	]);
	assert.deepStrictEqual(
		tasks.map((t) => [t.reviewer.id, t.files.map((f) => f.path)]),
		[
			['editor', ['Source/Editor/Window.cpp']],
			['Framework/gpu', ['Framework/Source/Core/GpuBackend/Device.cpp', 'Framework/Source/Core/GpuBackend/Device.h']],
			['general', ['Source/Other/a.cpp']]
		]
	);

	// Without any config, everything goes to the general reviewer at medium scrutiny.
	const none = await loadReviewerConfig([{ prefix: '', root: fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-empty-')) }]);
	assert.deepStrictEqual(none.files, []);
	assert.deepStrictEqual(assignFile(none, 'a.cpp'), { scrutiny: 'medium', reviewer: GENERAL_REVIEWER });

	const changes = { annotatedPath: 'changes.txt', files: [{ path: 'Framework/Source/Core/GpuBackend/Device.cpp', status: 'modified', added: 4, removed: 1 }], submodules: [] } as unknown as Changes;
	const reviewed = review([section('c1s1', 'Framework/Source/Core/GpuBackend/Device.cpp', 5, 9, { api: false, concerns: [{ tag: 'Docs', text: 'known', severity: 'low' }] })]);
	const prompt = buildReviewerPrompt(root, changes, reviewed, tasks[1], { rules: DEFAULT_REVIEW_RULES, instructions: ['CLAUDE.md'] }, { kind: 'new' });
	assert.ok(prompt.includes('## Your area: GPU backends\nKnow the frame graph.'));
	assert.ok(prompt.includes('Framework/Source/Core/GpuBackend/Device.cpp (scrutiny: high, modified, +4 -1)'));
	assert.ok(prompt.includes('- c1s1 (c1), lines 5-9, implementation: "c1s1". Summary of c1s1.'));
	assert.ok(prompt.includes('already reported (low, Docs): known'));
	assert.ok(prompt.includes('- CLAUDE.md'));
	const resumed = buildReviewerPrompt(root, changes, reviewed, tasks[1], { rules: '', instructions: [] }, { kind: 'resumed', updateFile: 'update.md' });
	assert.ok(resumed.startsWith('The code changed since you reviewed it.'));
	assert.ok(resumed.includes('update.md'));
	assert.ok(!resumed.includes('Know the frame graph'), 'a continued session knows its area already');
});

test('the review prompt marks files by scrutiny and asks for API sections and severities', () => {
	const changes = {
		annotatedPath: 'changes.txt',
		files: [
			{ path: 'a.cpp', status: 'modified', added: 1, removed: 0 },
			{ path: 'b.cpp', status: 'modified', added: 1, removed: 0 }
		],
		submodules: []
	} as unknown as Parameters<typeof buildPrompt>[1];
	const prompt = buildPrompt('/r', changes, { kind: 'fresh', sessions: [] }, { rules: DEFAULT_REVIEW_RULES, instructions: [], scrutiny: new Map([['a.cpp', 'high' as const]]) });
	assert.ok(prompt.includes('- a.cpp (modified, +1 -0; scrutiny: high)'));
	assert.ok(prompt.includes('- b.cpp (modified, +1 -0)'));
	assert.ok(prompt.includes('### Scrutiny'));
	assert.ok(prompt.includes('- api: true when the section shows public API or architecture'));
	assert.ok(prompt.includes('- severity: how serious the finding is.'));
	assert.ok(prompt.includes('A finding with the tag `Read`'));
	const plain = buildPrompt('/r', changes, { kind: 'fresh', sessions: [] }, { rules: DEFAULT_REVIEW_RULES, instructions: [] });
	assert.ok(!plain.includes('### Scrutiny'));
});

test('reviewer findings go to the section that holds their line, and a second pass replaces the first', () => {
	const r = review([
		section('c1s1', 'a.cpp', 1, 100, { concerns: [{ tag: 'Docs', text: 'own', severity: 'low' }] }),
		section('c1s2', 'a.cpp', 40, 60),
		section('c1s3', 'b.cpp', 10, 20),
		{ id: 'c1s4', file: 'gone.cpp', title: 'removed', summary: '', oldRange: { start: 1, end: 9 } }
	]);
	const gpu = { id: 'gpu', name: 'GPU', instructions: 'x' };
	const first = applyFindings(r, 'D:\\repo', gpu, ['a.cpp', 'b.cpp', 'gone.cpp'], {
		summary: ' Mostly fine. ',
		findings: [
			{ file: 'a.cpp', line: 50, severity: 'critical', tag: 'Race', text: 'in the inner section' },
			{ file: 'D:/repo/a.cpp', line: 5, severity: 'low', tag: 'Docs', text: 'absolute path' },
			{ file: 'b.cpp', line: 500, severity: 'medium', tag: 'Performance', text: 'nearest section of the file' },
			{ file: 'gone.cpp', line: 3, severity: 'medium', tag: 'Risk', text: 'removed code' },
			{ file: 'caller.cpp', line: 7, section: 'c1s3', severity: 'critical', tag: 'Bug', text: 'caller not updated' },
			{ file: 'elsewhere.cpp', line: 9, severity: 'low', tag: 'Read', text: 'no section at all' },
			{ file: 'a.cpp', line: 50, severity: 'critical', tag: 'Race', text: 'in the inner section' },
			{ file: 'a.cpp', line: 1, severity: 'low', tag: 'Empty', text: '  ' }
		]
	});
	assert.strictEqual(first.summary, 'Mostly fine.');
	assert.strictEqual(first.added, 6, 'the repeated and the empty finding are left out');
	const [s1, s2, s3, s4] = r.categories[0].sections;
	assert.deepStrictEqual(s2.concerns, [{ tag: 'Race', text: 'in the inner section', severity: 'critical', source: 'gpu' }]);
	assert.deepStrictEqual(s1.concerns!.map((c) => c.text), ['own', 'absolute path']);
	assert.deepStrictEqual(
		s3.concerns!.map((c) => [c.text, c.severity]),
		[
			['caller not updated', 'critical'],
			['nearest section of the file', 'medium']
		]
	);
	assert.deepStrictEqual(s4.concerns!.map((c) => c.text), ['removed code']);
	assert.deepStrictEqual(r.categories[0].concerns, [{ tag: 'Read', text: '`elsewhere.cpp:9`: no section at all', severity: 'critical', source: 'gpu' }]);

	// A second pass over a.cpp only: its findings there are replaced, the ones in b.cpp stay.
	const warnings = applyReviewerOutcomes(r, 'D:\\repo', [
		{
			task: { reviewer: gpu, files: [{ path: 'a.cpp', scrutiny: 'high' }] },
			run: { id: 'gpu', name: 'GPU', files: ['a.cpp'], agent: 'claude', sessionId: 's2' },
			output: { summary: 'Fixed.', findings: [{ file: 'a.cpp', line: 45, severity: 'low', tag: 'Docs', text: 'new' }] },
			costUsd: 0.5
		},
		{ task: { reviewer: { id: 'general', name: 'General', instructions: '' }, files: [] }, run: { id: 'general', name: 'General', files: ['c.cpp'], agent: 'claude', error: 'boom' } }
	]);
	assert.deepStrictEqual(warnings, ['The General reviewer failed: boom']);
	assert.deepStrictEqual(s2.concerns!.map((c) => c.text), ['new']);
	assert.deepStrictEqual(s1.concerns!.map((c) => c.text), ['own']);
	assert.strictEqual(s3.concerns!.length, 2);
	assert.strictEqual(r.source.costUsd, 0.5);
	assert.deepStrictEqual(r.reviewers, [
		// One in a.cpp now, and the three it reported in the other files before.
		{ id: 'gpu', name: 'GPU', files: ['a.cpp'], agent: 'claude', sessionId: 's2', summary: 'Fixed.', findings: 4, level: 'critical' },
		{ id: 'general', name: 'General', files: ['c.cpp'], agent: 'claude', error: 'boom' }
	]);
});

test('sections of high importance are API sections, critical and medium findings and a sample of the implementation, and come first', () => {
	const sections = [
		section('api', 'Mesh.h', 1, 20, { api: true }),
		section('apiContext', 'Types.h', 1, 5, { api: true }),
		section('critical', 'Mesh.cpp', 1, 40, { api: false, concerns: [{ tag: 'Bug', text: 'b', severity: 'critical' }] }),
		section('read', 'Mesh.cpp', 50, 90, {
			api: false,
			concerns: [
				{ tag: 'Read', text: 'r', severity: 'critical' },
				{ tag: 'Bug', text: 'b', severity: 'critical' }
			]
		}),
		section('medium', 'Mesh.cpp', 100, 140, { api: false, concerns: [{ tag: 'Performance', text: 'p', severity: 'medium' }] }),
		section('low', 'Mesh.cpp', 150, 190, { api: false, concerns: [{ tag: 'Docs', text: 'd', severity: 'low' }] }),
		...Array.from({ length: 20 }, (_, i) => section(`impl${i}`, `Impl${i}.cpp`, 1, 10, { api: false }))
	];
	const r = review(sections);
	const changed = (s: ReviewSection) => (s.id === 'apiContext' ? 0 : s.newRange!.end - s.newRange!.start + 1);
	const sampleOf = (found: Map<string, string[]>) => [...found].filter(([, why]) => why.includes('sample')).map(([id]) => id);
	const none = focusSections(r, changed, 0);
	assert.deepStrictEqual(
		[...none],
		[
			['api', ['api']],
			['critical', ['critical']],
			['read', ['read', 'critical']],
			['medium', ['medium']]
		]
	);

	// 40 + 41 + 41 + 41 + 200 implementation lines; 10% of them is 36.3 lines.
	const ten = focusSections(r, changed, 10);
	const sampled = sampleOf(ten);
	const lines = sampled.reduce((n, id) => n + changed(sections.find((s) => s.id === id)!), 0);
	assert.ok(lines >= 36.3 && lines < 36.3 + 41, `sampled ${lines} lines`);
	assert.deepStrictEqual([...focusSections(r, changed, 10).keys()], [...ten.keys()], 'the sample is the same every time');
	// A larger sample adds to the smaller one.
	const twenty = sampleOf(focusSections(r, changed, 20));
	assert.ok(sampled.every((id) => twenty.includes(id)) && twenty.length > sampled.length);
	assert.strictEqual(focusSections(r, changed, 100).size, sections.length - 1, 'everything with changes');
	// Another review samples other sections.
	assert.notDeepStrictEqual(sampleOf(focusSections({ ...r, generatedAt: '2026-02-02T00:00:00.000Z' }, changed, 10)), sampled);

	// A category lists its focus sections first; both groups keep the order of the review.
	assert.deepStrictEqual(
		focusFirst(sections, none)
			.map((s) => s.id)
			.slice(0, 6),
		['api', 'critical', 'read', 'medium', 'apiContext', 'low']
	);
	assert.deepStrictEqual(
		focusFirst([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], new Map([['d', 1], ['b', 1]])).map((s) => s.id),
		['b', 'd', 'a', 'c']
	);

	// Reviews written before sections were marked go by the file type.
	assert.ok(isApiSection(section('x', 'a/Mesh.hpp', 1, 2)));
	assert.ok(isApiSection(section('x', 'docs/guide.md', 1, 2)));
	assert.ok(!isApiSection(section('x', 'a/Mesh.cpp', 1, 2)));
	assert.ok(!isApiSection(section('x', 'a/Mesh.h', 1, 2, { api: false })));
});

test('commit messages take the review level at the end of their first line', () => {
	assert.strictEqual(tagMessage('Feature: X', 'arch'), 'Feature: X [review: arch]');
	assert.strictEqual(tagMessage('Feature: X, and:\r\n - a\r\n - b\r\n', 'full'), 'Feature: X, and: [review: full]\n - a\n - b');
	assert.strictEqual(tagMessage('Feature: X [review: none]\n\nBody [review: kept]', 'partial'), 'Feature: X [review: partial]\n\nBody [review: kept]');
	assert.strictEqual(stripReviewTag('Fixed: Y  [Review: ARCH] '), 'Fixed: Y');
	assert.strictEqual(parseCommitMessage({ message: '```\nFeature: Z [review: full]\n - a\n```' }), 'Feature: Z\n - a');
	assert.throws(() => parseCommitMessage({ message: '  ' }), /no commit message/);
});

test('a commit covers every submodule with staged changes and records their new commits', async () => {
	const lib = makeRepo({ 'lib.cpp': 'one\n', 'other.cpp': 'x\n' });
	const inner = makeRepo({ 'inner.cpp': 'one\n' });
	const untouched = makeRepo({ 'u.cpp': 'one\n' });
	addSubmodule(lib, inner, 'deps/inner');
	sh(lib, 'commit', '-q', '-m', 'Build: Added inner');
	const root = makeRepo({ 'main.cpp': 'one\n', 'notes.txt': 'n\n' });
	addSubmodule(root, lib, 'ext/lib');
	addSubmodule(root, untouched, 'ext/untouched');
	sh(root, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init', '--recursive');
	sh(root, 'commit', '-q', '-m', 'Build: Added submodules');
	const at = (dir: string) => path.join(root, dir);
	['ext/lib', 'ext/lib/deps/inner', 'ext/untouched'].forEach((dir) => identify(at(dir)));

	// Nothing staged: nothing commits.
	const idle = await planCommit(root);
	assert.deepStrictEqual(
		idle.repos.map((r) => [r.path, r.commits]),
		[
			['', false],
			['ext/lib', false],
			['ext/lib/deps/inner', false],
			['ext/untouched', false]
		]
	);
	assert.deepStrictEqual(await commitStaged(root, 'Nothing'), []);

	// Staged in the innermost submodule and in the root; unstaged leftovers in the middle one and in the root.
	write(root, 'ext/lib/deps/inner/inner.cpp', 'two\n');
	sh(at('ext/lib/deps/inner'), 'add', 'inner.cpp');
	write(root, 'ext/lib/other.cpp', 'not staged\n');
	write(root, 'main.cpp', 'two\n');
	sh(root, 'add', 'main.cpp');
	write(root, 'notes.txt', 'not staged\n');
	write(root, 'new.txt', 'untracked\n');

	const plan = await planCommit(root);
	const [main, mid, deep, idleSub] = plan.repos;
	assert.deepStrictEqual(deep.staged, [{ path: 'inner.cpp', status: 'M' }]);
	assert.ok(deep.commits);
	assert.deepStrictEqual(mid.staged, []);
	assert.deepStrictEqual(mid.unstaged, [{ path: 'other.cpp', status: 'M' }]);
	assert.deepStrictEqual(mid.pins, [{ path: 'deps/inner', reason: 'commit' }]);
	assert.ok(mid.commits, 'a repository above a commit records it');
	assert.deepStrictEqual(main.staged, [{ path: 'main.cpp', status: 'M' }]);
	assert.deepStrictEqual([...main.unstaged].sort((a, b) => a.path.localeCompare(b.path)), [
		{ path: 'new.txt', status: '?' },
		{ path: 'notes.txt', status: 'M' }
	]);
	assert.deepStrictEqual(main.pins, [{ path: 'ext/lib', reason: 'commit' }]);
	assert.ok(!idleSub.commits);

	const request = await commitMessageRequest(plan);
	assert.deepStrictEqual(
		request.repos.map((r) => [r.path, r.files, r.pins]),
		[
			['', ['+1 -1 main.cpp'], ['ext/lib']],
			['ext/lib', [], ['deps/inner']],
			['ext/lib/deps/inner', ['+1 -1 inner.cpp'], []]
		]
	);
	assert.ok(request.partial);
	assert.ok(request.samples.includes('Build: Added submodules') && request.samples.includes('Feature: First commit'));
	const prompt = buildCommitPrompt(request, true);
	assert.ok(prompt.includes('Only part of the changes is staged'));
	assert.ok(prompt.includes('Also records the new commit of the submodule `ext/lib`.'));
	assert.ok(prompt.includes('Build: Added submodules\n---\n'));

	const results = await commitStaged(root, tagMessage('Feature: Second, and:\n - detail', 'arch'));
	assert.deepStrictEqual(
		results.map((r) => [r.path, !!r.commit, r.error]),
		[
			['ext/lib/deps/inner', true, undefined],
			['ext/lib', true, undefined],
			['', true, undefined]
		]
	);
	for (const dir of ['', 'ext/lib', 'ext/lib/deps/inner']) {
		assert.strictEqual(sh(at(dir), 'log', '-1', '--format=%B').trim(), 'Feature: Second, and: [review: arch]\n - detail', dir);
	}
	assert.strictEqual(sh(at('ext/untouched'), 'log', '-1', '--format=%s').trim(), 'Feature: First commit');
	// Each parent records the commit its submodule is at now; the unstaged files stayed behind.
	assert.strictEqual(sh(root, 'ls-tree', 'HEAD', 'ext/lib').split(/\s+/)[2], sh(at('ext/lib'), 'rev-parse', 'HEAD').trim());
	assert.strictEqual(sh(at('ext/lib'), 'ls-tree', 'HEAD', 'deps/inner').split(/\s+/)[2], sh(at('ext/lib/deps/inner'), 'rev-parse', 'HEAD').trim());
	assert.strictEqual(sh(root, 'show', 'HEAD:notes.txt'), 'n\n');
	const after = await planCommit(root);
	assert.deepStrictEqual(
		after.repos.map((r) => [r.path, r.commits, r.unstaged.length]),
		[
			['', false, 2],
			['ext/lib', false, 1],
			['ext/lib/deps/inner', false, 0],
			['ext/untouched', false, 0]
		]
	);

	// A submodule that moved to another commit on its own is recorded too, without being staged.
	write(root, 'ext/untouched/u.cpp', 'two\n');
	sh(at('ext/untouched'), 'commit', '-q', '-am', 'Fixed: Elsewhere');
	const moved = await planCommit(root);
	assert.deepStrictEqual(moved.repos[0].pins, [{ path: 'ext/untouched', reason: 'moved' }]);
	assert.deepStrictEqual((await commitStaged(root, 'Build: Updated submodules')).map((r) => r.path), ['']);
	assert.strictEqual(sh(root, 'ls-tree', 'HEAD', 'ext/untouched').split(/\s+/)[2], sh(at('ext/untouched'), 'rev-parse', 'HEAD').trim());

	// The style samples are the user's own messages, newest first, without review tags.
	const samples = await styleSamples([root]);
	assert.deepStrictEqual(samples.slice(0, 2), ['Build: Updated submodules', 'Feature: Second, and:\n - detail']);
});

test('a commit that fails in a submodule stops before its parents', async () => {
	const lib = makeRepo({ 'lib.cpp': 'one\n' });
	const root = makeRepo({ 'main.cpp': 'one\n' });
	addSubmodule(root, lib, 'lib');
	sh(root, 'commit', '-q', '-m', 'Build: Added lib');
	const sub = path.join(root, 'lib');
	identify(sub);
	const hooks = path.resolve(sub, sh(sub, 'rev-parse', '--git-path', 'hooks').trim());
	fs.mkdirSync(hooks, { recursive: true });
	fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
	write(root, 'lib/lib.cpp', 'two\n');
	sh(sub, 'add', 'lib.cpp');
	write(root, 'main.cpp', 'two\n');
	sh(root, 'add', 'main.cpp');

	const before = sh(root, 'rev-parse', 'HEAD');
	const results = await commitStaged(root, 'Feature: Blocked');
	assert.strictEqual(results.length, 1);
	assert.strictEqual(results[0].path, 'lib');
	assert.match(results[0].error ?? '', /hook says no/);
	assert.strictEqual(sh(root, 'rev-parse', 'HEAD'), before, 'the root was not committed');
});
