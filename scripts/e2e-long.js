// End-to-end check that reviews keep sections short: generates a review with a real `claude -p` run on a
// scratch repository with a long function changed only at its top and bottom, and a long new function. Prints
// the sections with their height in the diff, and whether the follow-up pass had to split any.
// Usage: node scripts/e2e-long.js [model]
const { agentModels, agentPaths } = require('./agent-paths');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Workspace } = require('../out/core/workspace.js');
const { generateReview } = require('../out/core/generate.js');
const { loadFullDiff } = require('../out/core/changes.js');
const { MAX_SECTION_LINES, sectionHeight } = require('../out/core/repair.js');

const model = process.argv[2] || 'claude-sonnet-5-5';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-long-'));
const git = (...args) => execFileSync('git', args, { cwd: dir });
git('init', '-q');
git('config', 'user.email', 't@t');
git('config', 'user.name', 't');
git('config', 'core.autocrlf', 'false');

/** A stage of a pipeline function: a comment and a block of statements, about 14 lines. */
const stage = (name, i) => [
	`	// ${name}: stage ${i}.`,
	`	const ${name}${i}Input = values.filter((v) => v.stage === ${i});`,
	`	let ${name}${i}Total = 0;`,
	`	for (const v of ${name}${i}Input) {`,
	`		if (v.weight > ${i * 3}) {`,
	`			${name}${i}Total += v.weight * ${i};`,
	`		} else {`,
	`			${name}${i}Total -= v.weight;`,
	`		}`,
	`	}`,
	`	results.push({ stage: ${i}, total: ${name}${i}Total });`,
	`	log(\`${name} stage ${i}: \${${name}${i}Total}\`);`,
	''
];
const pipeline = (first, last) =>
	[
		'export interface Value { stage: number; weight: number }',
		'export interface Result { stage: number; total: number }',
		'declare function log(text: string): void;',
		'',
		'/** Runs every stage of the pipeline over the values and returns one result per stage. */',
		'export function runPipeline(values: Value[]): Result[] {',
		first,
		'	const results: Result[] = [];',
		...Array.from({ length: 10 }, (_, i) => stage('pipeline', i + 1)).flat(),
		last,
		'}',
		''
	].join('\n');

fs.mkdirSync(path.join(dir, 'src'));
fs.writeFileSync(path.join(dir, 'src', 'pipeline.ts'), pipeline('	if (values.length === 0) return [];', '	return results;'));
git('add', '-A');
git('commit', '-q', '-m', 'init');

// 1. runPipeline changes only at its top and bottom: about 140 lines apart.
fs.writeFileSync(path.join(dir, 'src', 'pipeline.ts'), pipeline('	if (values.length === 0 || values.every((v) => v.weight === 0)) return [];', '	return results.filter((r) => r.total !== 0);'));
// 2. A new file with one long function made of distinct stages.
fs.writeFileSync(
	path.join(dir, 'src', 'report.ts'),
	[
		"import { Result, Value } from './pipeline';",
		'declare function log(text: string): void;',
		'',
		'/** Summarizes pipeline results per stage, in the same stages as runPipeline. */',
		'export function buildReport(values: Value[], results: Result[]): string[] {',
		'	const lines: string[] = [];',
		...Array.from({ length: 8 }, (_, i) => stage('report', i + 1)).flat(),
		'	return lines;',
		'}',
		''
	].join('\n')
);

(async () => {
	const repo = await Workspace.open(dir);
	const started = Date.now();
	const status = [];
	const { review, warnings } = await generateReview(repo, {
		paths: await agentPaths(),
		...agentModels(model),
		source: { kind: 'fresh' },
		sessionMaxAgeDays: 1,
		onProgress: (p) => {
			if (p.kind === 'status') {
				status.push(p.message);
				console.log(`[status] ${p.message}`);
			}
		}
	});
	console.log(`\nGenerated in ${((Date.now() - started) / 1000).toFixed(1)} s, cost $${review.source.costUsd?.toFixed(3)}`);
	console.log(`Follow-up pass: ${status.find((m) => /splitting|covering/i.test(m)) ?? 'not needed'}`);
	warnings.forEach((w) => console.log(`WARNING ${w}`));
	const diffs = await loadFullDiff(repo);
	let long = 0;
	for (const c of review.categories) {
		console.log(`\n## ${c.title}`);
		for (const s of c.sections) {
			const height = sectionHeight(diffs.get(s.file), s);
			long += height > MAX_SECTION_LINES ? 1 : 0;
			const nr = s.newRange ? `${s.newRange.start}-${s.newRange.end}` : '-';
			console.log(`  * ${s.file} new ${nr} (${height} lines${height > MAX_SECTION_LINES ? ', TOO LONG' : ''}) ${s.title}`);
		}
	}
	console.log(`\nSections longer than ${MAX_SECTION_LINES} lines: ${long}`);
	console.log(`Repository: ${dir}`);
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
