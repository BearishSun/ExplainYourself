import * as assert from 'assert';
import { AgentModels } from '../core/agent';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { execFileSync } from 'child_process';
import { generateReview, GenerateSource } from '../core/generate';
import { DEFAULT_REVIEW_RULES, loadGuidance } from '../core/guidance';
import { promptPart, SECTION_LINES } from '../core/parts';
import { BUILTIN_PASSES, buildPassPrompt, loadPasses, passChecks, passesToFollow, passSource } from '../core/passes';
import { buildPrompt, buildRepairPrompt, buildUpdatePrompt } from '../core/prompt';
import { applyFindings, areaNotes, loadReviewerConfig, reviewersFile } from '../core/reviewers';
import { findingSources, mergeUpdate, Review, ReviewSection } from '../core/review';
import { deletePass, deleteReviewer, formatConfig, loadReviewerSetup, loadSetup, saveAreas, savePass, saveReviewer, saveRules } from '../core/setup';
import { GIT_TERMS, P4_TERMS } from '../core/vcs';
import { Workspace } from '../core/workspace';

// Configs are read from the folders of each test, never from the user's home.
process.env.USERPROFILE = process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-home-'));

function folder(files: Record<string, string> = {}): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-setup-'));
	for (const [name, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
		fs.writeFileSync(path.join(dir, name), content);
	}
	return dir;
}

const read = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
const exists = (dir: string, name: string) => fs.existsSync(path.join(dir, name));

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

type Changes = Parameters<typeof buildPrompt>[1];
const changes = {
	annotatedPath: 'changes.txt',
	files: [
		{ path: 'Source/Gpu/Device.cpp', status: 'modified', added: 4, removed: 1 },
		{ path: 'Source/Other/a.cpp', status: 'modified', added: 1, removed: 0 },
		{ path: 'Tests/t.cpp', status: 'added', added: 9, removed: 0 }
	],
	submodules: []
} as unknown as Changes;

test('the prompt is built from the files of the extension, with their placeholders filled', () => {
	const sections = promptPart('sections', GIT_TERMS, 3);
	assert.ok(sections.startsWith('   - A section is a region of code'));
	assert.ok(sections.includes(`at most ${SECTION_LINES} lines`));
	assert.ok(sections.includes('lines in the working tree version (the "new" column)'));
	assert.ok(sections.includes('\n     - Never mix the two in one section.'), 'nested items keep their indent');
	assert.ok(promptPart('sections', P4_TERMS).includes('lines in the workspace version'));

	const plain = buildPrompt('/r', changes, { kind: 'fresh', sessions: [] }, { rules: DEFAULT_REVIEW_RULES, instructions: ['CLAUDE.md'], areaNotes: 'The project has notes.\n- GPU: gpu.md' });
	assert.ok(!plain.includes('{{'), 'no placeholder is left in the prompt');
	for (const text of ['Assume the reviewer is a competent engineer', '   - title: a short noun phrase.', '## Reading order\nOrder the categories', '- severity: how serious the finding is.', '### Area notes\nThe project has notes.\n- GPU: gpu.md']) {
		assert.ok(plain.includes(text), text);
	}
	// The review reads the project instructions; the code style pass is the one that holds the code to them.
	assert.ok(plain.includes('- CLAUDE.md\nRead them: they state the conventions of the code base.'));
	assert.ok(!plain.includes('"Convention"'));
	assert.ok(buildRepairPrompt('repair.md', { gaps: true, long: true }, GIT_TERMS).includes(`at most ${SECTION_LINES} lines`));
});

test('the review rules cover correctness and what applies to all code; the rest is left to the passes', async () => {
	assert.ok(DEFAULT_REVIEW_RULES.includes('### Correctness\n- **Bug**') && DEFAULT_REVIEW_RULES.includes('- **Risk**'));
	assert.ok(DEFAULT_REVIEW_RULES.includes('### General\n- **Hack**') && DEFAULT_REVIEW_RULES.includes('- **Duplication**'));
	for (const moved of ['- Concurrency:', '**Performance**', '**Layering**', '**Black box**', '**Docs**']) {
		assert.ok(!DEFAULT_REVIEW_RULES.includes(moved), moved);
	}
	const { passes } = await loadPasses(folder());
	const text = (id: string) => passes.find((p) => p.id === id)!.instructions;
	// The review reports the bugs it notices; the thorough search, with what to look for, is the correctness pass.
	assert.ok(text('correctness').includes('- Concurrency:') && text('correctness').includes('Go through the changed code function by function'));
	assert.ok(text('architecture').includes('**Layering**') && text('architecture').includes('**Bolted on**'));
	assert.ok(text('performance').includes('**Complexity**'));
	assert.ok(text('documentation').includes('**Black box**') && text('documentation').includes('**Wrong or stale**'));
	assert.ok(text('code-style').includes('**Convention**') && text('code-style').includes('**Naming**'));

	// With passes to follow, the review leaves their kinds of problems alone. Without, it checks for them itself.
	const guidance = { rules: DEFAULT_REVIEW_RULES, instructions: [] };
	const followed = buildPrompt('/r', changes, { kind: 'fresh', sessions: [] }, guidance, passesToFollow(passes));
	assert.ok(followed.includes('each for one kind of problem: Correctness, Architecture and API design, Performance, Documentation, Code style. The passes do the thorough search'));
	assert.ok(followed.includes('Report what the rules above ask for, and what you notice while you explain the code.'));
	assert.ok(!followed.includes('**Layering**'));
	const alone = buildPrompt('/r', changes, { kind: 'fresh', sessions: [] }, guidance, passChecks(passes, new Set(), true));
	assert.ok(alone.includes('Check the changes for these as well') && alone.includes('#### Correctness\nLook for code the change adds or edits that is wrong') && alone.includes('#### Architecture and API design\nJudge the design') && alone.includes('#### Code style\n'));
	assert.ok(alone.indexOf('### Passes') < alone.indexOf('### Reporting findings'));
	assert.strictEqual(passesToFollow(passes.map((p) => ({ ...p, enabled: false }))), '');
});

test('passes: five built-in ones; a repository turns them off, rewords them and adds its own', async () => {
	const none = await loadPasses(folder());
	assert.deepStrictEqual(none.passes.map((p) => [p.id, p.enabled, p.builtin]), [['correctness', true, true], ['architecture', true, true], ['performance', true, true], ['documentation', true, true], ['code-style', true, true]]);

	const dir = folder({
		'.explainyourself/reviewers.json': JSON.stringify({
			passes: {
				security: { name: 'Security', instructions: 'passes/security.md' },
				performance: { enabled: false },
				documentation: { instructions: 'passes/docs.md' },
				'Bad Id': { instructions: 'passes/security.md' },
				empty: {},
				gone: { instructions: 'passes/gone.md' }
			}
		}),
		'.explainyourself/passes/security.md': 'Look for injection.\n',
		'.explainyourself/passes/docs.md': 'Check the doxygen comments.\n'
	});
	const { passes, warnings } = await loadPasses(dir);
	assert.deepStrictEqual(passes.map((p) => [p.id, p.name, p.enabled]), [['correctness', 'Correctness', true], ['architecture', 'Architecture and API design', true], ['performance', 'Performance', false], ['documentation', 'Documentation', true], ['code-style', 'Code style', true], ['security', 'Security', true]]);
	assert.strictEqual(passes[3].instructions, 'Check the doxygen comments.');
	assert.strictEqual(passes[5].instructions, 'Look for injection.');
	assert.strictEqual(warnings.length, 3, warnings.join('\n'));
});

test('a pass prompt works from the session, names the project instructions, the area notes and the scrutiny; a new agent reads the review first', async () => {
	const dir = folder({
		'.explainyourself/reviewers.json': JSON.stringify({
			reviewers: { gpu: { name: 'GPU backends', instructions: 'reviewers/gpu.md' }, inline: { prompt: 'Mind the units.' } },
			areas: [
				{ paths: ['Source/Gpu'], scrutiny: 'high', reviewer: 'gpu' },
				{ paths: ['Source/Other'], reviewer: 'inline' },
				{ paths: ['Tests'], scrutiny: 'low', reviewer: 'none' }
			]
		}),
		'.explainyourself/reviewers/gpu.md': 'Know the frame graph.\n'
	});
	const reviewers = await loadReviewerConfig([{ prefix: '', root: dir }]);
	// A reviewer's file is named for the agent to read; instructions written into the config are quoted.
	const notes = areaNotes(reviewers, changes.files.map((f) => f.path));
	assert.ok(notes.includes(`- GPU backends: ${path.join(dir, '.explainyourself', 'reviewers', 'gpu.md')}\n  For: Source/Gpu/Device.cpp`));
	assert.ok(notes.includes('- inline, for: Source/Other/a.cpp\n  > Mind the units.'));
	assert.ok(!notes.includes('Know the frame graph') && !notes.includes('Tests/t.cpp'));
	assert.strictEqual(areaNotes(reviewers, ['Tests/t.cpp']), '');

	const guidance = { rules: DEFAULT_REVIEW_RULES, instructions: ['CLAUDE.md'], areaNotes: notes, scrutiny: new Map([['Source/Gpu/Device.cpp', 'high' as const], ['Tests/t.cpp', 'low' as const]]) };
	const pass = (await loadPasses(dir)).passes.find((p) => p.id === 'code-style')!;
	const r = review([section('c1s1', 'Source/Gpu/Device.cpp', 5, 9)]);

	const resumed = buildPassPrompt(pass, changes, r, guidance, { kind: 'resumed' });
	assert.ok(resumed.startsWith('The review is written and the human reviewer is reading it.'));
	assert.ok(resumed.includes('## Code style\nCheck the changed code against the conventions of this code base.'));
	assert.ok(resumed.includes('## Project instructions\n') && resumed.includes('\n- CLAUDE.md\n'));
	assert.ok(resumed.includes('- High, where a mistake is costly: Source/Gpu/Device.cpp'));
	assert.ok(resumed.includes('- Low, code that matters little, such as tests and generated code: Tests/t.cpp'));
	assert.ok(resumed.includes('## Area notes\nThe project has notes on parts of its code'));
	assert.ok(resumed.includes('Work from what you have read in this session'));
	assert.ok(resumed.includes('- severity: how serious the finding is.'));

	assert.ok(!resumed.includes('## Review rules'), 'the session that wrote the review has its rules');

	// Passes are told to leave generated files alone when the change set has some.
	const generated = { ...changes, files: [...changes.files, { path: 'Scripts/Mesh.generated.cs', status: 'modified' as const, added: 1, removed: 0 }] };
	assert.ok(!resumed.includes('Do not check generated files'));
	assert.ok(buildPassPrompt(pass, generated, r, guidance, { kind: 'resumed' }).includes('- Do not check generated files, those with ".generated." in their name'));
	const whole = buildPrompt('/r', generated, { kind: 'fresh', sessions: [] }, guidance);
	assert.ok(whole.includes('- Scripts/Mesh.generated.cs (modified, +1 -0; generated, not reviewed)') && whole.includes('- Generated files: a file with ".generated." in its name'));

	// A new agent for the passes reads the review, the diff and the rules of the review first. Its later passes go on from there.
	const started = buildPassPrompt(pass, changes, r, guidance, { kind: 'fresh', root: '/r', reviewFile: 'review.json' });
	assert.ok(started.includes('You wrote neither the code nor the review'));
	assert.ok(started.includes('## Review rules\nThe review checked the changes against these rules') && started.includes('- **Hack**'));
	const next = buildPassPrompt(pass, changes, r, guidance, { kind: 'continued' });
	assert.ok(next.startsWith('Check the change set once more, in another pass that looks for one kind of problem only: Code style.'));
	assert.ok(next.includes('Work from what you have read in this session') && next.includes('and what you reported in earlier passes'));
	assert.ok(!next.includes('## Review rules') && !next.includes('## Inputs'));

	const fresh = buildPassPrompt(pass, changes, r, { rules: '', instructions: [] }, { kind: 'fresh', root: '/r', reviewFile: 'review.json' });
	assert.ok(fresh.startsWith('You are preparing a guided code review.'));
	assert.ok(fresh.includes('review.json') && fresh.includes('Read the review file and the annotated diff completely'));
	assert.ok(!fresh.includes('## Area notes') && !fresh.includes('## Scrutiny') && !fresh.includes('## Project instructions') && !fresh.includes('## Review rules'));
});

test('an update is told the passes: by name when its session ran them, in full otherwise', async () => {
	const { passes } = await loadPasses(folder({ '.explainyourself/reviewers.json': JSON.stringify({ passes: { performance: { enabled: false } } }) }));
	const known = passChecks(passes, new Set(['architecture']));
	assert.ok(known.includes('As in your passes earlier in this session: Architecture and API design.'));
	assert.ok(known.includes('#### Documentation\nRead the documentation and comments'));
	assert.ok(!known.includes('#### Architecture') && !known.includes('Performance'), 'a pass that is off is left out');
	assert.ok(passChecks(passes, new Set()).includes('#### Architecture and API design\nJudge the design'));
	assert.strictEqual(passChecks(passes.map((p) => ({ ...p, enabled: false })), new Set()), '');

	const prompt = buildUpdatePrompt('/r', changes, 'review.json', 'update.md', { kind: 'resumed' }, { rules: DEFAULT_REVIEW_RULES, instructions: [] }, known);
	assert.ok(prompt.indexOf('### Passes') > prompt.indexOf('## Review checks') && prompt.indexOf('### Passes') < prompt.indexOf('### Reporting findings'));
	assert.ok(prompt.includes('Check the edited code for these as well'));
	assert.ok(prompt.includes('starts with "pass:" are yours too'));
});

test('the findings of a pass are the review agent\'s own: a second run and an update replace them, a reviewer\'s stay', async () => {
	const r = review([section('c1s1', 'a.cpp', 1, 50, { concerns: [{ tag: 'Docs', text: 'own', severity: 'low' }, { tag: 'Race', text: 'reviewer', severity: 'critical', source: 'gpu' }] }), section('c1s2', 'b.cpp', 1, 9)]);
	const source = passSource('correctness');
	const first = applyFindings(r, '/r', { id: source }, ['a.cpp', 'b.cpp'], { summary: 'Two bugs.', findings: [{ file: 'a.cpp', line: 7, severity: 'critical', tag: 'Bug', text: 'first' }, { file: 'b.cpp', line: 2, severity: 'medium', tag: 'Risk', text: 'second' }] });
	assert.deepStrictEqual([first.added, first.summary], [2, 'Two bugs.']);
	assert.deepStrictEqual(r.categories[0].sections[0].concerns!.map((c) => [c.text, c.source]), [['reviewer', 'gpu'], ['first', source], ['own', undefined]]);
	// Running the pass again replaces what it found, and nothing else.
	applyFindings(r, '/r', { id: source }, ['a.cpp', 'b.cpp'], { summary: '', findings: [{ file: 'a.cpp', line: 7, severity: 'low', tag: 'Bug', text: 'again' }] });
	assert.deepStrictEqual(r.categories[0].sections[0].concerns!.map((c) => c.text), ['reviewer', 'own', 'again']);
	assert.strictEqual(r.categories[0].sections[1].concerns, undefined);

	r.passes = [{ id: 'correctness', name: 'Correctness', findings: 1 }];
	r.reviewers = [{ id: 'gpu', name: 'GPU backends', files: ['a.cpp'], agent: 'claude' }];
	assert.deepStrictEqual([...findingSources(r)], [[source, 'Correctness pass'], ['gpu', 'GPU backends reviewer']]);

	const { review: merged, errors } = await mergeUpdate(r, { categories: [{ id: 'c1', sections: [{ id: 'c1s1', concerns: [{ tag: 'Bug', severity: 'medium', text: 'after the edit' }] }] }] }, new Set(), { head: null, source: r.source, lineCount: async () => 100 });
	assert.deepStrictEqual(errors, []);
	assert.deepStrictEqual(merged.categories[0].sections[0].concerns!.map((c) => [c.text, c.source]), [['reviewer', 'gpu'], ['after the edit', undefined]]);
});

test('setup: the review rules are stored in the repository, and removed again to go back to the built-in ones', async () => {
	const dir = folder();
	let setup = await loadSetup(dir);
	assert.strictEqual(setup.rules.origin, 'builtin');
	assert.strictEqual(setup.rules.text, DEFAULT_REVIEW_RULES);
	assert.strictEqual(setup.rules.builtin, DEFAULT_REVIEW_RULES);

	await saveRules(dir, '- **Mine**: flag everything.\r\n\r\n');
	assert.strictEqual(read(dir, '.explainyourself/review-rules.md'), '- **Mine**: flag everything.\n');
	setup = await loadSetup(dir);
	assert.deepStrictEqual([setup.rules.origin, setup.rules.text, setup.rules.file], ['repository', '- **Mine**: flag everything.', '.explainyourself/review-rules.md']);
	assert.strictEqual((await loadGuidance(dir, [])).rules, '- **Mine**: flag everything.');
	await saveRules(dir, '  ');
	assert.ok(!exists(dir, '.explainyourself/review-rules.md'));
	assert.strictEqual((await loadSetup(dir)).rules.origin, 'builtin');
});

test('setup: passes are turned off, reworded, added and removed through the config', async () => {
	const dir = folder();
	const config = () => JSON.parse(read(dir, '.explainyourself/reviewers.json'));
	await savePass(dir, { id: 'performance', enabled: false });
	assert.deepStrictEqual(config(), { passes: { performance: { enabled: false } } });
	await savePass(dir, { id: 'performance', text: 'Only the render loop matters.' });
	assert.deepStrictEqual(config().passes.performance, { instructions: 'passes/performance.md', enabled: false });
	assert.strictEqual(read(dir, '.explainyourself/passes/performance.md'), 'Only the render loop matters.\n');
	let pass = (await loadSetup(dir)).passes[2];
	assert.deepStrictEqual([pass.id, pass.enabled, pass.origin, pass.text, pass.fixed], ['performance', false, 'repository', 'Only the render loop matters.', true]);

	// Back to the built-in text, and on again: nothing is left to store.
	await savePass(dir, { id: 'performance', text: '' });
	assert.ok(!exists(dir, '.explainyourself/passes/performance.md'));
	await savePass(dir, { id: 'performance', enabled: true });
	assert.strictEqual(read(dir, '.explainyourself/reviewers.json'), '{}\n');
	assert.strictEqual((await loadSetup(dir)).passes[2].text, BUILTIN_PASSES[2].text);

	await savePass(dir, { id: 'security', name: 'Security', text: 'Look for injection.' });
	pass = (await loadSetup(dir)).passes[5];
	assert.deepStrictEqual([pass.id, pass.title, pass.enabled, pass.fixed, pass.file], ['security', 'Security', true, false, '.explainyourself/passes/security.md']);
	await assert.rejects(savePass(dir, { id: 'Not Valid', text: 'x' }), /pass id/);
	await assert.rejects(savePass(dir, { id: 'empty', name: 'Empty', text: ' ' }), /needs instructions/);
	await deletePass(dir, 'security');
	assert.ok(!exists(dir, '.explainyourself/passes/security.md'));

	// Instructions shared from outside the config's folder are edited in place, and never deleted from here.
	fs.mkdirSync(path.join(dir, 'shared'));
	fs.writeFileSync(path.join(dir, 'shared', 'style.md'), 'Shared style.\n');
	fs.writeFileSync(path.join(dir, '.explainyourself', 'reviewers.json'), JSON.stringify({ passes: { 'code-style': { instructions: '../shared/style.md' }, extra: { instructions: '../shared/style.md' } } }));
	await savePass(dir, { id: 'code-style', text: 'Shared style, edited.' });
	assert.strictEqual(read(dir, 'shared/style.md'), 'Shared style, edited.\n');
	await savePass(dir, { id: 'code-style', text: '' });
	await deletePass(dir, 'extra');
	assert.strictEqual(read(dir, 'shared/style.md'), 'Shared style, edited.\n');
	assert.strictEqual(read(dir, '.explainyourself/reviewers.json'), '{}\n');
	assert.strictEqual((await loadSetup(dir)).passes.length, 5);
});

test('setup: reviewers and areas are written the way the config is written by hand', async () => {
	const dir = folder({
		'.explainyourself/reviewers.json': `{
	"version": 2,
	"reviewers": {
		"agent": { "name": "Agent", "instructions": "../.claude/agents/agent.md" },
		"inline": { "prompt": "Mind the units." }
	},
	"areas": [
		{ "paths": ["Source/A", "Source/B"], "scrutiny": "high", "reviewer": "agent" },
		{ "path": "Source/C", "reviewer": "inline" },
		{ "paths": ["Tests"], "scrutiny": "low", "reviewer": "none" }
	]
}
`,
		'.claude/agents/agent.md': '---\nname: agent\ndescription: An agent.\n---\n\nKnow the agent.\n'
	});
	let setup = await loadReviewerSetup(dir);
	assert.deepStrictEqual(setup.reviewers.map((r) => [r.id, r.title, r.text, r.file]), [['agent', 'Agent', 'Know the agent.', '.claude/agents/agent.md'], ['inline', 'inline', 'Mind the units.', undefined]]);
	assert.deepStrictEqual(setup.areas, [
		{ paths: ['Source/A', 'Source/B'], scrutiny: 'high', reviewer: 'agent' },
		{ paths: ['Source/C'], scrutiny: '', reviewer: 'inline' },
		{ paths: ['Tests'], scrutiny: 'low', reviewer: 'none' }
	]);

	// The front matter of an agent definition stays; instructions written into the config move to a file.
	await saveReviewer(dir, { id: 'agent', name: 'The agent', text: 'Know the agent well.' });
	assert.strictEqual(read(dir, '.claude/agents/agent.md'), '---\nname: agent\ndescription: An agent.\n---\n\nKnow the agent well.\n');
	await saveReviewer(dir, { id: 'inline', name: '', text: 'Mind the units and the signs.' });
	await saveReviewer(dir, { id: 'new-one', name: 'New one', text: 'A new area.' });
	await assert.rejects(saveReviewer(dir, { id: 'none', name: '', text: 'x' }), /reviewer id/);
	await saveAreas(dir, [...setup.areas, { paths: [' Source\\D ', ''], scrutiny: 'medium', reviewer: 'new-one' }, { paths: [], scrutiny: 'high', reviewer: '' }, { paths: ['x'], scrutiny: '', reviewer: '' }]);
	assert.strictEqual(
		read(dir, '.explainyourself/reviewers.json'),
		`{
	"version": 2,
	"reviewers": {
		"agent": { "name": "The agent", "instructions": "../.claude/agents/agent.md" },
		"inline": { "instructions": "reviewers/inline.md" },
		"new-one": { "name": "New one", "instructions": "reviewers/new-one.md" }
	},
	"areas": [
		{ "paths": ["Source/A", "Source/B"], "scrutiny": "high", "reviewer": "agent" },
		{ "paths": ["Source/C"], "reviewer": "inline" },
		{ "paths": ["Tests"], "scrutiny": "low", "reviewer": "none" },
		{ "paths": ["Source/D"], "scrutiny": "medium", "reviewer": "new-one" }
	]
}
`
	);
	const loaded = await loadReviewerConfig([{ prefix: '', root: dir }]);
	assert.deepStrictEqual(loaded.warnings, []);
	assert.strictEqual(loaded.reviewers.get('inline')!.instructions, 'Mind the units and the signs.');

	// A deleted reviewer leaves its areas; an area that set nothing else goes with it. Its file stays.
	await deleteReviewer(dir, 'inline');
	await deleteReviewer(dir, 'agent');
	setup = await loadReviewerSetup(dir);
	assert.deepStrictEqual(setup.reviewers.map((r) => r.id), ['new-one']);
	assert.deepStrictEqual(setup.areas.map((a) => [a.paths.join(), a.scrutiny, a.reviewer]), [['Source/A,Source/B', 'high', ''], ['Tests', 'low', 'none'], ['Source/D', 'medium', 'new-one']]);
	assert.ok(exists(dir, '.claude/agents/agent.md'));

	// A config that cannot be parsed is reported and never overwritten.
	fs.writeFileSync(reviewersFile(dir), '{ not json');
	assert.ok((await loadReviewerSetup(dir)).error);
	await assert.rejects(saveAreas(dir, []), /not valid JSON/);
	assert.strictEqual(read(dir, '.explainyourself/reviewers.json'), '{ not json');
	assert.strictEqual(formatConfig({}), '{}\n');
});

test('a new agent runs the passes of a review that a fork of the coding session wrote; a new agent that wrote the review runs them itself', async () => {
	// A stand-in for the Claude CLI: it logs each call, answers a review prompt with a review and a pass prompt with
	// no findings, and names its session: the resumed one, or a new one for a new agent and for a fork.
	const tools = folder();
	const script = path.join(tools, 'fake-claude.js');
	const log = path.join(tools, 'calls.jsonl');
	fs.writeFileSync(
		script,
		`const fs = require('fs');
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
	const calls = fs.existsSync(${JSON.stringify(log)}) ? fs.readFileSync(${JSON.stringify(log)}, 'utf8').split('\\n').filter(Boolean).length : 0;
	const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
	const fork = args.includes('--fork-session');
	const session = resume && !fork ? resume : 'session-' + (calls + 1);
	const pass = /looks for one kind of problem only: ([^.]+)\\./.exec(prompt);
	fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ resume, fork, session, effort: args.includes('--effort') ? args[args.indexOf('--effort') + 1] : null, pass: pass ? pass[1] : null, reads: prompt.includes('Read the review file and the annotated diff completely') }) + '\\n');
	const output = pass
		? { summary: 'Nothing found.', findings: [] }
		: { title: 'T', overview: 'O', categories: [{ title: 'C', oldBehavior: 'o', newBehavior: 'n', sections: [{ file: 'a.ts', title: 'A', summary: 'S', newStart: 1, newEnd: 2 }] }] };
	console.log(JSON.stringify({ type: 'result', structured_output: output, session_id: session }));
});
`
	);
	let claude = path.join(tools, 'fake-claude.cmd');
	if (process.platform === 'win32') {
		fs.writeFileSync(claude, `@"${process.execPath}" "${script}" %*\r\n`);
	} else {
		claude = path.join(tools, 'fake-claude');
		fs.writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
	}
	process.env.CLAUDE_CONFIG_DIR = folder();
	process.env.CODEX_HOME = folder();

	const run = async (source: GenerateSource, models: AgentModels = {}) => {
		const dir = folder({ 'a.ts': 'const a = 1;\nconst b = 2;\n' });
		const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
		git('init', '-q');
		git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
		fs.rmSync(log, { force: true });
		const repo = await Workspace.open(dir);
		const session = { agent: 'claude' as const, sessionId: 'coding', cwd: dir, transcript: '', title: 'Coding', lastActive: new Date(), editedFiles: {}, writtenLines: 0, lastEdit: null, mentionsChange: false };
		const { review: written, warnings } = await generateReview(repo, {
			paths: { claude },
			models,
			newAgent: 'claude',
			source: source.kind === 'session' ? { kind: 'session', session } : source,
			sessionMaxAgeDays: 1,
			onProgress: () => undefined
		});
		const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { resume: string | null; fork: boolean; session: string; effort: string | null; pass: string | null; reads: boolean });
		return { repo, written, warnings, calls };
	};
	const names = ['Correctness', 'Architecture and API design', 'Performance', 'Documentation', 'Code style'];

	// A fork of the coding session writes the review. One new agent runs all passes: it reads the review and the
	// diff for the first, and its session continues for the rest. The fork stays the session of the review.
	const forked = await run({ kind: 'session', session: undefined as never }, { effort: { claude: 'high' }, newEffort: { claude: 'medium' } });
	assert.deepStrictEqual(forked.warnings, []);
	assert.deepStrictEqual(forked.calls[0], { resume: 'coding', fork: true, session: 'session-1', effort: 'high', pass: null, reads: false });
	assert.deepStrictEqual(forked.calls.slice(1).map((c) => [c.pass, c.resume, c.session, c.reads]), [
		[names[0], null, 'session-2', true],
		...names.slice(1).map((n) => [n, 'session-2', 'session-2', false])
	]);
	// The fork has the effort of its agent, the new agent that of new agents.
	assert.ok(forked.calls.slice(1).every((c) => c.effort === 'medium'));
	assert.deepStrictEqual([forked.written.source.kind, forked.written.source.reviewSessionId], ['session', 'session-1']);
	assert.deepStrictEqual(forked.written.passes!.map((p) => [p.name, p.findings, p.sessionId]), names.map((n) => [n, 0, 'session-2']));

	// Running the passes again starts another new agent: the last one does not know what changed since.
	fs.rmSync(log, { force: true });
	await generateReview(forked.repo, { paths: { claude }, models: {}, newAgent: 'claude', source: { kind: 'passes', ids: ['performance', 'documentation'] }, sessionMaxAgeDays: 1, onProgress: () => undefined });
	const again = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { resume: string | null; session: string; pass: string; reads: boolean });
	assert.deepStrictEqual(again.map((c) => [c.pass, c.resume, c.session, c.reads]), [['Performance', null, 'session-1', true], ['Documentation', 'session-1', 'session-1', false]]);

	// A new agent writes the review, and runs the passes as further turns of its session.
	const fresh = await run({ kind: 'fresh' }, { effort: { claude: 'high' }, newEffort: { claude: 'medium' } });
	assert.deepStrictEqual(fresh.calls[0], { resume: null, fork: false, session: 'session-1', effort: 'medium', pass: null, reads: false });
	assert.ok(fresh.calls.every((c) => c.effort === 'medium'));
	assert.deepStrictEqual(fresh.calls.slice(1).map((c) => [c.pass, c.resume, c.session, c.reads]), names.map((n) => [n, 'session-1', 'session-1', false]));
	assert.deepStrictEqual([fresh.written.source.kind, fresh.written.source.reviewSessionId], ['fresh', 'session-1']);
});
