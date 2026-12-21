// End-to-end check of the passes, the deep check, the sections of high importance and the commit message, with
// real agent runs on a scratch repository: a review, what checks it afterwards, an update after a fix, and a
// commit of everything.
// Usage: node scripts/e2e-reviewers.js [model] [passes|fork|deep]
//   passes (default): a new agent writes the review and checks the code pass by pass;
//   fork: a fork of a coding session writes the review, and a new agent is started for the passes (Claude only);
//   deep: one reviewer agent per area instead of the passes.
const { agentModels, agentPaths } = require('./agent-paths');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Workspace } = require('../out/core/workspace.js');
const { generateReview } = require('../out/core/generate.js');
const { loadFullDiff } = require('../out/core/changes.js');
const { changedLines } = require('../out/core/coverage.js');
const { focusSections, isApiSection } = require('../out/core/focus.js');
const { commitMessageRequest, commitStaged, planCommit, suggestCommitMessage, tagMessage } = require('../out/core/commit.js');

const model = process.argv[2] || 'claude-sonnet-5-5';
const deep = process.argv[3] === 'deep';
const fork = process.argv[3] === 'fork';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-e2e-'));
const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
const write = (name, text) => {
	fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
	fs.writeFileSync(path.join(dir, name), text);
};
git('init', '-q');
git('config', 'user.email', 't@t');
git('config', 'user.name', 't');
git('config', 'core.autocrlf', 'false');

const poolHeader = (extra = '') => `#pragma once
#include <vector>

/** Hands out fixed-size blocks of GPU memory and takes them back. */
class BlockPool
{
public:
	explicit BlockPool(int blockCount);

	/** Returns the index of a free block and marks it used, or -1 when the pool is full. */
	int Acquire();
${extra}
private:
	std::vector<bool> mUsed;
};
`;
const poolSource = (extra = '') => `#include "BlockPool.h"

BlockPool::BlockPool(int blockCount)
	: mUsed(blockCount, false)
{
}

int BlockPool::Acquire()
{
	for (int blockIndex = 0; blockIndex < (int)mUsed.size(); blockIndex++)
	{
		if (!mUsed[blockIndex])
		{
			mUsed[blockIndex] = true;
			return blockIndex;
		}
	}
	return -1;
}
${extra}`;
write('engine/gpu/BlockPool.h', poolHeader());
write('engine/gpu/BlockPool.cpp', poolSource());
write(
	'engine/util/Names.cpp',
	'#include <string>\n#include <vector>\n\nstd::string JoinNames(const std::vector<std::string>& names)\n{\n\tstd::string joined;\n\tfor (const std::string& name : names)\n\t\tjoined += name + ",";\n\treturn joined;\n}\n'
);
write('tests/PoolTest.cpp', '#include "../engine/gpu/BlockPool.h"\n\nint main()\n{\n\tBlockPool pool(2);\n\treturn pool.Acquire() == 0 ? 0 : 1;\n}\n');
write(
	'.explainyourself/reviewers.json',
	JSON.stringify(
		{
			reviewers: { gpu: { name: 'GPU memory', instructions: 'reviewers/gpu.md' } },
			areas: [
				{ paths: ['engine/gpu'], scrutiny: 'high', reviewer: 'gpu' },
				{ paths: ['tests'], scrutiny: 'low' }
			]
		},
		null,
		'\t'
	)
);
write(
	'.explainyourself/reviewers/gpu.md',
	"# GPU memory reviewer\nBlock pools hand out indices into GPU heaps. A wrong index corrupts another resource's memory.\n\n## Checks\n- **Bounds**: every index into `mUsed` is checked against its size before use. critical.\n- **Double free**: releasing a block that is not in use must be detected. critical.\n"
);
git('add', '-A');
git('commit', '-q', '-m', 'Feature: Block pool for GPU memory');
for (const [file, text, message] of [
	['engine/util/a.txt', 'a', 'Refactor: Names are now joined with a comma, and:\n - Removed the old separator constant\n - Callers updated'],
	['engine/util/b.txt', 'b', 'Fixed: Pool reported full one block early'],
	['engine/util/c.txt', 'c', 'Feature: Pool test runs as part of the unit tests'],
	['engine/util/d.txt', 'd', 'Build: Updated submodules'],
	['engine/util/e.txt', 'e', 'Refactor: Block pool no longer allocates on acquire']
]) {
	write(file, text);
	git('add', '-A');
	git('commit', '-q', '-m', message);
}

// The change set: a new public method with a planted bug (the bounds check lets blockIndex == size through),
// a quadratic helper, and a test.
const release =
	'\n\t/** Returns a block to the pool. Releasing a block that is not in use is an error and is ignored. */\n\tvoid Release(int blockIndex);\n\n\t/** Number of blocks in use. */\n\tint GetUsedCount() const;\n';
const buggy =
	'\nvoid BlockPool::Release(int blockIndex)\n{\n\tif (blockIndex < 0 || blockIndex > (int)mUsed.size())\n\t\treturn;\n\n\tmUsed[blockIndex] = false;\n}\n\nint BlockPool::GetUsedCount() const\n{\n\tint usedCount = 0;\n\tfor (bool used : mUsed)\n\t\tusedCount += used ? 1 : 0;\n\treturn usedCount;\n}\n';
write('engine/gpu/BlockPool.h', poolHeader(release));
write('engine/gpu/BlockPool.cpp', poolSource(buggy));
fs.appendFileSync(
	path.join(dir, 'engine/util/Names.cpp'),
	'\nbool HasDuplicateNames(const std::vector<std::string>& names)\n{\n\tfor (size_t first = 0; first < names.size(); first++)\n\t\tfor (size_t second = 0; second < names.size(); second++)\n\t\t\tif (first != second && names[first] == names[second])\n\t\t\t\treturn true;\n\treturn false;\n}\n'
);
fs.appendFileSync(
	path.join(dir, 'tests/PoolTest.cpp'),
	'\nint TestRelease()\n{\n\tBlockPool pool(1);\n\tint blockIndex = pool.Acquire();\n\tpool.Release(blockIndex);\n\treturn pool.GetUsedCount();\n}\n'
);

function print(review, diffs) {
	const changed = (s) => changedLines(diffs.get(s.file), s.newRange, s.oldRange).changed;
	const focus = focusSections(review, changed, 10);
	for (const c of review.categories) {
		console.log(`## ${c.title}`);
		(c.concerns ?? []).forEach((x) => console.log(`  check ${x.severity} [${x.tag}]${x.source ? ` (${x.source})` : ''} ${x.text}`));
		for (const s of c.sections) {
			const where = s.newRange ? `${s.newRange.start}-${s.newRange.end}` : 'removed';
			console.log(`  * ${s.id} ${s.file} ${where} ${isApiSection(s) ? 'API ' : 'impl'} ${s.api === undefined ? '(no flag!) ' : ''}[${(focus.get(s.id) ?? []).join(',')}] ${s.title}`);
			(s.concerns ?? []).forEach((x) => console.log(`      check ${x.severity} [${x.tag}]${x.source ? ` (${x.source})` : ''} ${x.text}`));
		}
	}
	(review.passes ?? []).forEach((p) =>
		console.log(`Pass ${p.name}: ${p.findings} finding(s), ${((p.durationMs ?? 0) / 1000).toFixed(0)} s, $${(p.costUsd ?? 0).toFixed(3)}${p.error ? `, FAILED ${p.error}` : ''}. ${p.summary ?? ''}`)
	);
	(review.reviewers ?? []).forEach((r) => console.log(`Reviewer ${r.name}: ${r.files.join(', ')} -> ${r.findings} finding(s)${r.error ? `, FAILED ${r.error}` : ''}. ${r.summary ?? ''}`));
	console.log(`Sections, as [category, high importance, regular importance]: ${JSON.stringify(review.categories.map((c) => [c.title, c.sections.filter((s) => focus.has(s.id)).length, c.sections.filter((s) => !focus.has(s.id)).length]))}`);
}

(async () => {
	const repo = await Workspace.open(dir);
	const paths = await agentPaths();
	const options = {
		paths,
		...agentModels(model),
		reviewers: deep ? 'always' : 'off',
		passes: !deep,
		sessionMaxAgeDays: 1,
		onProgress: (p) => console.log(`[${p.kind}] ${p.message.slice(0, 150).replace(/\n/g, ' ')}`)
	};
	let source = { kind: 'fresh' };
	if (fork) {
		// A tiny session that states the intent, standing in for the session that wrote the code.
		const seed = 'Remember this about the uncommitted changes here: BlockPool::Release was added because the streaming system returns blocks when a texture is unloaded. Reply OK.';
		const out = execFileSync(paths.claude, ['-p', '--model', model, '--output-format', 'json'], { cwd: dir, encoding: 'utf8', input: seed, shell: process.platform === 'win32' });
		const sessionId = JSON.parse(out).session_id;
		console.log(`Coding session ${sessionId}`);
		source = { kind: 'session', session: { agent: 'claude', sessionId, cwd: dir, transcript: '', title: 'seed', lastActive: new Date(), editedFiles: {}, writtenLines: 0, lastEdit: null, mentionsChange: false } };
	}
	let started = Date.now();
	let { review, warnings } = await generateReview(repo, { ...options, source });
	console.log(`\nGenerated in ${((Date.now() - started) / 1000).toFixed(1)} s, cost $${review.source.costUsd?.toFixed(3)}`);
	console.log(`Review by ${review.source.kind}, session ${review.source.reviewSessionId}; passes ran in ${[...new Set((review.passes ?? []).map((p) => p.sessionId))].join(', ')}`);
	warnings.forEach((w) => console.log(`WARNING ${w}`));
	print(review, await loadFullDiff(repo));

	// Fix the planted bug. The update applies the checks of the passes to the edit, or continues the reviewers'
	// sessions for the edited file.
	write('engine/gpu/BlockPool.cpp', poolSource(buggy.replace('blockIndex > (int)mUsed.size()', 'blockIndex >= (int)mUsed.size()')));
	started = Date.now();
	({ review, warnings } = await generateReview(repo, { ...options, source: { kind: 'update' } }));
	console.log(`\nUpdated in ${((Date.now() - started) / 1000).toFixed(1)} s, cost so far $${review.source.costUsd?.toFixed(3)}`);
	warnings.forEach((w) => console.log(`WARNING ${w}`));
	print(review, await loadFullDiff(repo));

	// Commit everything with a message in the style of the history.
	git('add', '-A', '--', 'engine', 'tests');
	const plan = await planCommit(dir);
	started = Date.now();
	const { message } = await suggestCommitMessage(await commitMessageRequest(plan), {
		paths,
		models: options.models,
		newAgent: options.newAgent,
		repoRoot: dir,
		session: { id: review.source.reviewSessionId, cwd: review.source.reviewCwd, agent: review.source.agent },
		agent: repo.agent
	});
	console.log(`\nCommit message, written in ${((Date.now() - started) / 1000).toFixed(1)} s:\n${message}`);
	console.log(`Committed: ${JSON.stringify(await commitStaged(dir, tagMessage(message, 'arch')))}`);
	console.log(git('log', '-1', '--format=%B'));
	console.log(`Repository: ${dir}`);
})().catch((e) => {
	console.error('FAILED', e.stack ?? e.message);
	process.exit(1);
});
