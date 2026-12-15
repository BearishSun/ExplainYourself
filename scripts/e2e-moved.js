// End-to-end check that the review notes moved code: generates a review with a real `claude -p` run on a
// scratch repository where code moved to a new file with one change, moved within its file unchanged, and
// sits in a renamed file with one edit.
// Usage: node scripts/e2e-moved.js [model]
const { agentModels, agentPaths } = require('./agent-paths');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Workspace } = require('../out/core/workspace.js');
const { generateReview } = require('../out/core/generate.js');

const model = process.argv[2] || 'claude-sonnet-5-5';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-moved-'));
const git = (...args) => execFileSync('git', args, { cwd: dir });
git('init', '-q');
git('config', 'user.email', 't@t');
git('config', 'user.name', 't');
git('config', 'core.autocrlf', 'false');

const parse = `/** Splits a "key=value; key=value" string into a map. Empty keys are skipped. */
export function parseSettings(text: string): Map<string, string> {
	const result = new Map<string, string>();
	for (const part of text.split(';')) {
		const index = part.indexOf('=');
		if (index <= 0) {
			continue;
		}
		const key = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		result.set(key, value);
	}
	return result;
}
`;
const format = `/** Writes a map back as "key=value; key=value", in insertion order. */
export function formatSettings(settings: Map<string, string>): string {
	const parts: string[] = [];
	for (const [key, value] of settings) {
		parts.push(\`\${key}=\${value}\`);
	}
	return parts.join('; ');
}
`;
const clamp = `/** Limits a value to [min, max]. */
export function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}
`;
const lerp = `/** Linear interpolation between a and b. */
export function lerp(a: number, b: number, t: number): number {
	return a + (b - a) * t;
}
`;
const lengthOf = `/** Length of a 2D vector. */
export function lengthOf(x: number, y: number): number {
	return Math.sqrt(x * x + y * y);
}
`;
const colors = `/** Parses "#rrggbb" into its channels. */
export function parseColor(hex: string): [number, number, number] {
	const value = parseInt(hex.slice(1), 16);
	return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/** Formats channels as "#rrggbb". */
export function formatColor(r: number, g: number, b: number): string {
	return '#' + [r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('');
}
`;
fs.mkdirSync(path.join(dir, 'src'));
fs.writeFileSync(path.join(dir, 'src', 'util.ts'), [parse, format].join('\n'));
fs.writeFileSync(path.join(dir, 'src', 'math.ts'), [clamp, lerp, lengthOf].join('\n'));
fs.writeFileSync(path.join(dir, 'src', 'colour.ts'), colors);
git('add', '-A');
git('commit', '-q', '-m', 'init');

// 1. parseSettings moves to a new file, settings.ts, and now lowercases keys: one changed line.
fs.writeFileSync(path.join(dir, 'src', 'util.ts'), format);
fs.writeFileSync(path.join(dir, 'src', 'settings.ts'), parse.replace('const key = part.slice(0, index).trim();', 'const key = part.slice(0, index).trim().toLowerCase();'));
// 2. lengthOf moves to the top of math.ts, unchanged.
fs.writeFileSync(path.join(dir, 'src', 'math.ts'), [lengthOf, clamp, lerp].join('\n'));
// 3. colour.ts is renamed to color.ts, and formatColor now uppercases its output.
git('mv', 'src/colour.ts', 'src/color.ts');
fs.writeFileSync(path.join(dir, 'src', 'color.ts'), colors.replace(".join('');", ".join('').toUpperCase();"));

(async () => {
	const repo = await Workspace.open(dir);
	const started = Date.now();
	const { review, warnings } = await generateReview(repo, {
		paths: await agentPaths(),
		...agentModels(model),
		source: { kind: 'fresh' },
		sessionMaxAgeDays: 1,
		onProgress: (p) => p.kind === 'status' && console.log(`[status] ${p.message}`)
	});
	console.log(`\nGenerated in ${((Date.now() - started) / 1000).toFixed(1)} s, cost $${review.source.costUsd?.toFixed(3)}`);
	warnings.forEach((w) => console.log(`WARNING ${w}`));
	for (const c of review.categories) {
		console.log(`\n## ${c.title}`);
		for (const s of c.sections) {
			const nr = s.newRange ? `${s.newRange.start}-${s.newRange.end}` : '-';
			const or = s.oldRange ? `${s.oldRange.start}-${s.oldRange.end}` : '-';
			console.log(`  * ${s.file} new ${nr} old ${or}${s.group ? ` [group ${s.group}]` : ''} ${s.title}\n      ${s.summary.replace(/\n/g, '\n      ')}`);
		}
	}
	console.log(`\nRepository: ${dir}`);
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
