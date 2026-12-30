import { existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentKind, AgentModels, AgentPaths, AgentProgress, AgentRun, effortOf, isMissingSession, runAgent } from './agent';
import { ChangeSet } from './changes';
import { isApiSection, isGeneratedFile } from './focus';
import { ReviewGuidance } from './guidance';
import { findingRules, messageNote, sourceNote } from './prompt';
import { bySeverity, Concern, concerns, findingsOf, maxLevel, Review, ReviewCategory, ReviewerRun, ReviewSection } from './review';
import { REVIEW_PROMPT_START } from './sessions';
import { vcsTerms } from './vcs';
import { Workspace } from './workspace';

/** How much a file matters, which decides how deep reviewer agents look at it. */
export type Scrutiny = 'low' | 'medium' | 'high';

const SCRUTINIES: readonly Scrutiny[] = ['low', 'medium', 'high'];

/** Id of the built-in reviewer, which takes the files no other reviewer is assigned to. */
export const GENERAL_REVIEWER = 'general';
/** Reviewer name in an area that no reviewer agent should look at. */
export const NO_REVIEWER = 'none';

export interface ReviewerDef {
	/** Unique among all loaded reviewers: the id from its config file, after the path of the submodule that file is in. */
	id: string;
	name: string;
	/** What the reviewer knows about its area, in Markdown. Empty for the plain general reviewer. */
	instructions: string;
	/** The file all of the instructions come from, when they come from one file. */
	file?: string;
}

interface Area {
	match: RegExp;
	scrutiny?: Scrutiny;
	reviewer?: string;
}

/** The reviewers of a workspace and the areas they cover, from the `reviewers.json` of each of its repositories. */
export interface ReviewerConfig {
	reviewers: Map<string, ReviewerDef>;
	/** In the order they apply: a later area that matches a file overrides an earlier one. */
	areas: Area[];
	/** Config files that were read. */
	files: string[];
	warnings: string[];
}

/** Reviewer config of a repository. Its paths are relative to the repository. */
export function reviewersFile(root: string): string {
	return path.join(root, '.explainyourself', 'reviewers.json');
}

/** The user's reviewer config, used for repositories without their own. */
export function userReviewersFile(): string {
	return path.join(os.homedir(), '.explainyourself', 'reviewers.json');
}

/** Config written when the user first edits the reviewers of a repository, with the instructions file it names. */
export const REVIEWERS_TEMPLATE = `{
	"reviewers": {
		"example": { "name": "Example area", "instructions": "reviewers/example.md" }
	},
	"areas": [
		{ "paths": ["src/example"], "scrutiny": "high", "reviewer": "example" },
		{ "paths": ["tests"], "scrutiny": "low" },
		{ "paths": ["**/generated"], "scrutiny": "low", "reviewer": "none" }
	]
}
`;

export const REVIEWER_INSTRUCTIONS_TEMPLATE = `# Example area reviewer

What this area of the code is, and why mistakes in it matter.

## Map
The main types and where they live.

## Invariants
The rules every change has to keep: threading, ownership, ordering, formats.

## What goes wrong
The typical bugs of this area.

## Checks
- **Tag**: what to verify, and how severe a violation is (critical, medium or low).
`;

function str(v: unknown): string {
	return typeof v === 'string' ? v.trim() : '';
}

function record(v: unknown): Record<string, unknown> {
	return (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compiles an area path: it matches that file or folder and everything below it. "*" matches inside one path
 * segment, "**" across segments, "?" one character. `prefix` is the path of the repository the config is in.
 */
export function compilePath(prefix: string, raw: string): RegExp {
	const pattern = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
	if (!pattern || pattern === '.') {
		return new RegExp(`^${escapeRegExp(prefix)}`, 'i');
	}
	let source = '';
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c === '*' && pattern[i + 1] === '*') {
			i++;
			if (pattern[i + 1] === '/') {
				i++;
				source += '(?:.*/)?';
			} else {
				source += '.*';
			}
		} else if (c === '*') {
			source += '[^/]*';
		} else if (c === '?') {
			source += '[^/]';
		} else {
			source += escapeRegExp(c);
		}
	}
	return new RegExp(`^${escapeRegExp(prefix)}${source}(?:/.*)?$`, 'i');
}

/** Splits the YAML front matter, as agent definition files have it, from the text of an instructions file. */
function frontMatter(text: string): { name: string; body: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
	if (!m) {
		return { name: '', body: text.trim() };
	}
	const name = /^name:[ \t]*(.+)$/m.exec(m[1])?.[1].trim().replace(/^["']|["']$/g, '') ?? '';
	return { name, body: text.substring(m[0].length).trim() };
}

/** Reads one config file into `config`. Returns false when the file does not exist. */
async function loadFile(file: string, prefix: string, config: ReviewerConfig): Promise<boolean> {
	let text: string;
	try {
		text = await fs.readFile(file, 'utf8');
	} catch {
		return false;
	}
	config.files.push(file);
	let data: Record<string, unknown>;
	try {
		data = record(JSON.parse(text.replace(/^﻿/, '')));
	} catch (e) {
		config.warnings.push(`${file} is not valid JSON and was ignored: ${e instanceof Error ? e.message : String(e)}`);
		return true;
	}

	const ids = new Map<string, string>();
	for (const [id, raw] of Object.entries(record(data.reviewers))) {
		const def = record(raw);
		let name = str(def.name);
		let instructions = str(def.prompt);
		const ref = str(def.instructions);
		// A pass points the review session at the file instead of repeating its text.
		let source: string | undefined;
		if (ref) {
			try {
				const parsed = frontMatter(await fs.readFile(path.resolve(path.dirname(file), ref), 'utf8'));
				source = instructions || id === GENERAL_REVIEWER ? undefined : path.resolve(path.dirname(file), ref);
				instructions = [instructions, parsed.body].filter(Boolean).join('\n\n');
				name ||= parsed.name;
			} catch {
				config.warnings.push(`${file}: the instructions of reviewer "${id}" (${ref}) could not be read; its files go to the general reviewer.`);
				continue;
			}
		}
		if (!instructions && id !== GENERAL_REVIEWER) {
			config.warnings.push(`${file}: reviewer "${id}" has no instructions; its files go to the general reviewer.`);
			continue;
		}
		// Every repository can add to the general reviewer; the others are its own.
		const full = id === GENERAL_REVIEWER ? GENERAL_REVIEWER : prefix + id;
		const general = id === GENERAL_REVIEWER ? config.reviewers.get(GENERAL_REVIEWER)?.instructions : '';
		config.reviewers.set(full, { id: full, name: name || (id === GENERAL_REVIEWER ? 'General' : id), instructions: [general, instructions].filter(Boolean).join('\n\n'), file: source });
		ids.set(id, full);
	}

	for (const raw of Array.isArray(data.areas) ? data.areas : []) {
		const area = record(raw);
		const named = str(area.scrutiny).toLowerCase();
		const scrutiny = SCRUTINIES.find((s) => s === named);
		if (named && !scrutiny) {
			config.warnings.push(`${file}: unknown scrutiny "${named}"; use low, medium or high.`);
		}
		const wanted = str(area.reviewer);
		let reviewer: string | undefined;
		if (wanted === NO_REVIEWER || wanted === GENERAL_REVIEWER) {
			reviewer = wanted;
		} else if (wanted) {
			reviewer = ids.get(wanted);
			if (!reviewer) {
				config.warnings.push(`${file}: an area names the unknown reviewer "${wanted}"; its files go to the general reviewer.`);
			}
		}
		const paths = Array.isArray(area.paths) ? area.paths : typeof area.path === 'string' ? [area.path] : [];
		for (const p of paths) {
			if (typeof p === 'string' && (scrutiny || reviewer)) {
				config.areas.push({ match: compilePath(prefix, p), scrutiny, reviewer });
			}
		}
	}
	return true;
}

/**
 * Loads the reviewer config of a workspace: the `.explainyourself/reviewers.json` of the root repository and of
 * each submodule under review, whose paths are relative to their own repository. A root without a config uses
 * the user's. `parts` lists the repositories with the root first.
 */
export async function loadReviewerConfig(parts: readonly { prefix: string; root: string }[]): Promise<ReviewerConfig> {
	const config: ReviewerConfig = {
		reviewers: new Map([[GENERAL_REVIEWER, { id: GENERAL_REVIEWER, name: 'General', instructions: '' }]]),
		areas: [],
		files: [],
		warnings: []
	};
	// A repository's own areas come after those of the repositories that contain it, as with nested .gitignore
	// files: a submodule decides about its files, and the root's areas apply to what it says nothing about.
	for (const part of [...parts].sort((a, b) => a.prefix.length - b.prefix.length)) {
		const found = await loadFile(reviewersFile(part.root), part.prefix, config);
		if (!found && !part.prefix) {
			await loadFile(userReviewersFile(), '', config);
		}
	}
	return config;
}

/**
 * The scrutiny of a file and the reviewer it goes to: each from the last area that matches the file and sets
 * it, as in a .gitignore or CODEOWNERS file. Without one, the scrutiny is medium and the reviewer the general
 * one. Null: no reviewer, which is always so for generated files.
 */
export function assignFile(config: ReviewerConfig, file: string): { scrutiny: Scrutiny; reviewer: string | null } {
	let scrutiny: Scrutiny = 'medium';
	let reviewer: string = GENERAL_REVIEWER;
	if (isGeneratedFile(file)) {
		return { scrutiny, reviewer: null };
	}
	for (const area of config.areas) {
		if (area.match.test(file)) {
			scrutiny = area.scrutiny ?? scrutiny;
			reviewer = area.reviewer ?? reviewer;
		}
	}
	return { scrutiny, reviewer: reviewer === NO_REVIEWER ? null : reviewer };
}

/**
 * Where to find the notes on the areas of the code that have changed files: the instructions of the reviewers
 * the config assigns the files to. The review and its passes read them as background; the deep check runs an
 * agent of its own per reviewer. Empty when no area has notes.
 */
export function areaNotes(config: ReviewerConfig, files: readonly string[]): string {
	const areas = new Map<string, string[]>();
	for (const file of files) {
		const { reviewer } = assignFile(config, file);
		if (reviewer && config.reviewers.get(reviewer)?.instructions) {
			areas.set(reviewer, [...(areas.get(reviewer) ?? []), file]);
		}
	}
	if (areas.size === 0) {
		return '';
	}
	const list = (paths: string[]) => (paths.length > 6 ? `${paths.slice(0, 6).join(', ')} and ${paths.length - 6} more` : paths.join(', '));
	const out = [...areas].map(([id, paths]) => {
		const def = config.reviewers.get(id)!;
		const where = id === GENERAL_REVIEWER ? 'All other files' : list(paths);
		return def.file ? `- ${def.name}: ${def.file}\n  For: ${where}` : `- ${def.name}, for: ${where}\n${def.instructions.replace(/^/gm, '  > ')}`;
	});
	return `The project has notes on parts of its code: their main types, the rules every change has to keep, and what typically goes wrong there. Before you judge the files of an area, read its notes, unless you read them earlier in this session. Notes written for a reviewer agent address you as that reviewer; take from them what bears on what you check.
${out.join('\n')}`;
}

export interface ReviewerFile {
	path: string;
	scrutiny: Scrutiny;
}

/** One reviewer agent to launch, with all the files of the change set that are its to review. */
export interface ReviewerTask {
	reviewer: ReviewerDef;
	files: ReviewerFile[];
}

/** Assigns the given files to their reviewers: one task per reviewer that has files, the general reviewer last. */
export function planReviewers(config: ReviewerConfig, files: readonly string[]): ReviewerTask[] {
	const tasks = new Map<string, ReviewerTask>();
	for (const file of files) {
		const { scrutiny, reviewer } = assignFile(config, file);
		const def = reviewer === null ? undefined : config.reviewers.get(reviewer);
		if (!def) {
			continue;
		}
		const task = tasks.get(def.id) ?? { reviewer: def, files: [] };
		task.files.push({ path: file, scrutiny });
		tasks.set(def.id, task);
	}
	return [...tasks.values()].sort((a, b) => Number(a.reviewer.id === GENERAL_REVIEWER) - Number(b.reviewer.id === GENERAL_REVIEWER));
}

/** Output of a reviewer agent. */
export const REVIEWER_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['summary', 'findings'],
	properties: {
		summary: { type: 'string', description: 'One or two sentences: your verdict on the implementation in your files, for the human reviewer.' },
		findings: {
			type: 'array',
			description: 'Most severe first. Empty when you found nothing.',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['file', 'line', 'severity', 'tag', 'text'],
				properties: {
					file: { type: 'string', description: 'Repository-relative path with forward slashes, as in the list of your files.' },
					line: { type: 'integer', description: '1-based line of the problem in the current version of the file (the "new" column of the diff).' },
					section: { type: 'string', description: 'Id of the review section whose change causes the problem, when the problem itself is outside the changed code.' },
					severity: { type: 'string', enum: ['low', 'medium', 'critical'] },
					tag: { type: 'string', description: 'Short name of the kind of problem, such as "Bug", "Race", "Lifetime" or the tag of a review rule. "Read" asks the human to read the code themselves.' },
					text: { type: 'string', description: 'Names the function, says what is wrong and when it happens, and gives the fix. Markdown, one to three sentences.' }
				}
			}
		}
	}
} as const;

const SCRUTINY_RULES = `Each file has a scrutiny, which says how much its code matters:
- high: a mistake here is costly. Read every changed function in full, and its callers. Follow each changed path to its end, error paths included. Add a \`Read\` finding for each part you could not fully verify.
- medium: read every changed function in full, and its callers where its behavior changed.
- low: the code matters little, such as tests, tools or generated code. Skim it and report only critical findings.`;

function fileLine(f: ReviewerFile, changes: ChangeSet): string {
	const c = changes.files.find((x) => x.path === f.path);
	return `${f.path} (scrutiny: ${f.scrutiny}${c ? `, ${c.status}, +${c.added} -${c.removed}` : ''})`;
}

function lines(s: ReviewSection): string {
	return s.newRange ? `lines ${s.newRange.start}-${s.newRange.end}` : s.oldRange ? `removed lines ${s.oldRange.start}-${s.oldRange.end} of the old version` : '';
}

/** What the review says about a reviewer's files: their sections, and the findings already reported in them. */
function digest(review: Review, task: ReviewerTask, changes: ChangeSet): string {
	const out: string[] = [];
	for (const f of task.files) {
		out.push(`### ${fileLine(f, changes)}`);
		const sections = review.categories.flatMap((c) => c.sections.filter((s) => s.file === f.path).map((s) => ({ c, s })));
		if (sections.length === 0) {
			out.push('The review has no section in this file.');
		}
		for (const { c, s } of sections.sort((a, b) => (a.s.newRange?.start ?? 0) - (b.s.newRange?.start ?? 0))) {
			out.push(`- ${s.id} (${c.id}), ${lines(s)}, ${isApiSection(s) ? 'public API' : 'implementation'}: "${s.title}". ${s.summary.replace(/\s*\n\s*/g, ' ')}`);
			for (const k of s.concerns ?? []) {
				out.push(`  - already reported (${k.severity ?? 'medium'}, ${k.tag || 'untagged'}): ${k.text.replace(/\s*\n\s*/g, ' ')}`);
			}
		}
		out.push('');
	}
	return out.join('\n');
}

function categoryDigest(review: Review, task: ReviewerTask): string {
	const mine = new Set(task.files.map((f) => f.path));
	return review.categories
		.filter((c) => c.sections.some((s) => mine.has(s.file)))
		.map((c) => `### ${c.id}: ${c.title}\nBefore: ${c.oldBehavior}\nAfter: ${c.newBehavior}`)
		.join('\n\n');
}

export type ReviewerPromptMode =
	| { kind: 'new' }
	/** The reviewer session continues: only the edits since its review, which `updateFile` lists, are new to it. */
	| { kind: 'resumed'; updateFile: string };

/** Builds the instructions for one reviewer agent. */
export function buildReviewerPrompt(root: string, changes: ChangeSet, review: Review, task: ReviewerTask, guidance: ReviewGuidance, mode: ReviewerPromptMode): string {
	const terms = vcsTerms(changes.p4);
	const files = `## Your files
The sections the review split them into, each with its id, and the findings the review already has:

${digest(review, task, changes)}`;
	const output = `## Findings
${findingRules()}
- file and line: where the problem is, in the ${terms.new} version; take the line from the "new" column of the annotated diff or from the file. For removed code, the line after which it was removed. section: only for a problem outside the changed code, such as a caller in another file that the change breaks; give the id of the section whose change causes it.
- Report only what you confirmed in the code. Say when and how the problem happens: which input, state or order of calls. Leave out what you could not confirm, or, when the risk is real, add a \`Read\` finding that says what to check.
- Leave out what the review already reports for your files ("already reported" above), also when you would word it better or can add detail. Report it again only when it is more severe than the review says, and then say what makes it so.
- summary: one or two sentences with your verdict on the implementation in your files.

## Rules
- Do not modify any files.
- Review only your files; read other code only to understand them.

## Output
Return the summary and findings as structured output matching the provided JSON schema.`;

	if (mode.kind === 'resumed') {
		return `The code changed since you reviewed it. Review your files that changed again.

## Inputs
- The edits since your review: ${mode.updateFile}
  Per file ("=== FILE: <path>"): "-" lines removed since the review, "+" lines added, with their current line numbers. It lists all edited files; only the ones below are yours.
- Annotated diff of the complete current change set (${terms.old} -> ${terms.new}): ${changes.annotatedPath}

${files}
## What to do
1. Read the edits to these files, and the code around them.
2. Check each finding you reported in these files before: does it still hold as the code is now?
3. Look for new problems the edits bring, as thoroughly as in your first review.
Return the complete list of findings for these files as they are now: findings you leave out are removed. Findings in your other files stay as they are; do not return them.

${output}
`;
	}

	const area = task.reviewer.instructions
		? `## Your area: ${task.reviewer.name}
${task.reviewer.instructions}`
		: `## Your area
You review the files that no specialized reviewer covers.`;
	const instructions =
		guidance.instructions.length > 0
			? `\n\nThe repository has instructions for coding agents that apply to these changes; read them, and flag changes that break the conventions they state with the tag "Convention":\n${guidance.instructions.map((f) => `- ${f}`).join('\n')}`
			: '';
	return `${REVIEW_PROMPT_START} A review that explains this change set exists already. Your part, as the "${task.reviewer.name}" reviewer, is to check the implementation in the files listed below and to report what is wrong with it.

The human reviewer may read only the public API and the code with critical or medium findings. Everything else in your files they then accept on your word, so be thorough: a problem you miss is merged.

## Inputs
- Repository root: ${root}
- Annotated diff of all changes (${terms.old} -> ${terms.new}): ${changes.annotatedPath}
  Each file starts with "=== FILE: <path>". Each line shows the old line number (${terms.old}), the new line number (${terms.new}), a marker (" " context, "-" removed, "+" added) and the text.
${sourceNote(changes)}
## The change set
${review.title ? `**${review.title}**\n\n` : ''}${review.overview}

${categoryDigest(review, task)}

${files}
${area}

${messageNote(guidance)}## What to look for
Correctness comes first. The review already checked the changes against the rules below while it explained them. Report what it missed in your files.

${guidance.rules}${instructions}

## How to review
1. For each of your files, read its part of the annotated diff completely ("=== FILE: <path>"), then the code around the changes in the file itself.
2. ${SCRUTINY_RULES.replace(/\n/g, '\n   ')}
3. Read the ${terms.old} version (${terms.showOld}) where you need to know what the code did before.

${output}
`;
}

function normalizeFile(root: string, raw: string): string {
	let file = raw.replace(/\\/g, '/').replace(/^\.\//, '');
	const base = root.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
	if (file.toLowerCase().startsWith(base.toLowerCase())) {
		file = file.substring(base.length);
	}
	return file;
}

/**
 * Puts the findings of one reviewer into the review, in place of the findings it reported before in `files`.
 * Each finding goes to the section that holds its line, otherwise to the section it names or the nearest
 * section of its file, otherwise to the category with most of the reviewer's files. Returns the number added.
 */
export function applyFindings(review: Review, root: string, reviewer: { id: string }, files: readonly string[], raw: unknown): { added: number; summary: string } {
	const mine = new Set(files);
	const sections = review.categories.flatMap((c) => c.sections);
	// A finding it reports again in the same words is the one it reported before.
	const keys = new Map(findingsOf(review, reviewer.id).map((c) => [c.text, c.key]));
	for (const s of sections) {
		if (mine.has(s.file) && s.concerns) {
			const kept = s.concerns.filter((c) => c.source !== reviewer.id);
			s.concerns = kept.length > 0 ? kept : undefined;
		}
	}
	for (const c of review.categories) {
		const kept = (c.concerns ?? []).filter((k) => k.source !== reviewer.id);
		c.concerns = kept.length > 0 ? kept : undefined;
	}

	const add = (target: ReviewSection | ReviewCategory, concern: Concern): boolean => {
		if ((target.concerns ?? []).some((c) => c.text === concern.text)) {
			return false;
		}
		const key = keys.get(concern.text);
		if (key) {
			concern.key = key;
			keys.delete(concern.text);
		}
		target.concerns = bySeverity([...(target.concerns ?? []), concern]);
		return true;
	};
	const distance = (s: ReviewSection, line: number) => (s.newRange ? (line < s.newRange.start ? s.newRange.start - line : line > s.newRange.end ? line - s.newRange.end : 0) : Number.MAX_SAFE_INTEGER);
	const size = (s: ReviewSection) => (s.newRange ? s.newRange.end - s.newRange.start : Number.MAX_SAFE_INTEGER);

	const obj = record(raw);
	let added = 0;
	for (const item of Array.isArray(obj.findings) ? obj.findings : []) {
		const f = record(item);
		const concern = concerns([{ tag: f.tag, severity: f.severity, text: f.text }], true)?.[0];
		if (!concern) {
			continue;
		}
		concern.severity ??= 'medium';
		concern.source = reviewer.id;
		const file = normalizeFile(root, str(f.file));
		const line = typeof f.line === 'number' && Number.isFinite(f.line) ? Math.trunc(f.line) : 0;
		const inFile = sections.filter((s) => s.file === file);
		// The smallest section that holds the line, then the named one, then the nearest one of the file.
		const holding = inFile.filter((s) => distance(s, line) === 0).sort((a, b) => size(a) - size(b))[0];
		const named = sections.find((s) => s.id === str(f.section));
		const nearest = [...inFile].sort((a, b) => distance(a, line) - distance(b, line))[0];
		const section = holding ?? named ?? nearest;
		if (section) {
			added += add(section, concern) ? 1 : 0;
			continue;
		}
		// A problem in a file the review has no section in, such as a caller the change breaks.
		concern.text = `\`${file}${line > 0 ? `:${line}` : ''}\`: ${concern.text}`;
		const category = [...review.categories].sort((a, b) => b.sections.filter((s) => mine.has(s.file)).length - a.sections.filter((s) => mine.has(s.file)).length)[0];
		if (category) {
			added += add(category, concern) ? 1 : 0;
		}
	}
	return { added, summary: str(obj.summary) };
}

export interface ReviewerPassOptions {
	paths: AgentPaths;
	models: AgentModels;
	/** Agent the reviewers run in: the one that wrote the review. */
	agent: AgentKind;
	onProgress: (p: AgentProgress) => void;
	/** Receives each reviewer agent as it starts, so the caller can cancel it. */
	onStart?: (run: AgentRun) => void;
	/** For an update: the earlier runs of the reviewers, whose sessions continue, and the file that lists the edits since. */
	update?: { previous: readonly ReviewerRun[]; updateFile: string };
}

export interface ReviewerOutcome {
	task: ReviewerTask;
	run: ReviewerRun;
	/** The reviewer's output; missing when it failed. */
	output?: unknown;
	costUsd?: number;
}

/** Reviewer agents that run at the same time. */
const MAX_PARALLEL = 3;

/**
 * Runs one reviewer agent per task, a few at a time, and returns what each reported. A reviewer that fails does
 * not stop the others; its outcome carries the error. `review` is the review the reviewers read about their files.
 */
export async function runReviewers(repo: Workspace, changes: ChangeSet, review: Review, tasks: readonly ReviewerTask[], guidance: ReviewGuidance, options: ReviewerPassOptions): Promise<ReviewerOutcome[]> {
	const outcomes: ReviewerOutcome[] = new Array(tasks.length);
	let next = 0;
	let cancelled = false;

	const runOne = async (task: ReviewerTask): Promise<ReviewerOutcome> => {
		const name = task.reviewer.name;
		const before = options.update?.previous.find((r) => r.id === task.reviewer.id);
		const canResume = !!options.update && !!before?.sessionId && !!before.cwd && before.agent === options.agent && existsSync(before.cwd);
		const record: ReviewerRun = { id: task.reviewer.id, name, files: task.files.map((f) => f.path), agent: options.agent };
		const start = (resume: boolean) => {
			const cwd = resume ? before!.cwd! : repo.root;
			const mode: ReviewerPromptMode = resume ? { kind: 'resumed', updateFile: options.update!.updateFile } : { kind: 'new' };
			options.onProgress({ kind: 'status', message: `${name} reviewer: ${resume ? 'continuing with' : 'reviewing'} ${task.files.length} file(s)…` });
			const agent = runAgent({
				agent: options.agent,
				paths: options.paths,
				cwd,
				repoRoot: repo.root,
				prompt: buildReviewerPrompt(repo.root, changes, review, task, guidance, mode),
				model: options.models[options.agent],
				effort: effortOf(options.models, options.agent, true),
				resumeSessionId: resume ? before!.sessionId : undefined,
				schema: REVIEWER_SCHEMA,
				...repo.agent,
				onProgress: (p) => options.onProgress({ kind: p.kind === 'status' ? 'status' : p.kind, message: `[${name}] ${p.message}` })
			});
			options.onStart?.(agent);
			return agent.result.then((result) => ({ result, cwd }));
		};
		try {
			let done: Awaited<ReturnType<typeof start>>;
			try {
				done = await start(canResume);
			} catch (e) {
				// The reviewer's session may have been deleted; a new agent reviews the files from scratch.
				if (!canResume || !isMissingSession(e)) {
					throw e;
				}
				done = await start(false);
			}
			return { task, run: { ...record, sessionId: done.result.sessionId, cwd: done.cwd }, output: done.result.output, costUsd: done.result.costUsd };
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			cancelled ||= message === 'Cancelled.';
			return { task, run: { ...record, sessionId: before?.sessionId, cwd: before?.cwd, error: message.split('\n')[0] } };
		}
	};

	const worker = async () => {
		while (next < tasks.length) {
			const i = next++;
			outcomes[i] = cancelled ? { task: tasks[i], run: { id: tasks[i].reviewer.id, name: tasks[i].reviewer.name, files: tasks[i].files.map((f) => f.path), agent: options.agent, error: 'Cancelled.' } } : await runOne(tasks[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, tasks.length) }, worker));
	return outcomes;
}

/**
 * Merges what the reviewers reported into `review`: their findings, and a record of each run in place of the
 * reviewer's earlier one. A reviewer that failed keeps its earlier findings. Returns one message per failure.
 */
export function applyReviewerOutcomes(review: Review, root: string, outcomes: readonly ReviewerOutcome[]): string[] {
	const warnings: string[] = [];
	const runs = new Map((review.reviewers ?? []).map((r) => [r.id, r]));
	for (const { task, run, output, costUsd } of outcomes) {
		const earlier = runs.get(run.id);
		// An update reviews only the files that changed; the reviewer still stands for all it has seen.
		const files = [...new Set([...(earlier?.files ?? []), ...run.files])].sort();
		if (output === undefined) {
			if (run.error !== 'Cancelled.') {
				warnings.push(`The ${run.name} reviewer failed: ${run.error}`);
			}
			runs.set(run.id, { ...(earlier ?? run), files, error: run.error });
			continue;
		}
		const { summary } = applyFindings(review, root, task.reviewer, run.files, output);
		const found = findingsOf(review, run.id);
		runs.set(run.id, { ...run, files, summary: summary || undefined, findings: found.length, level: maxLevel(found) });
		review.source.costUsd = (review.source.costUsd ?? 0) + (costUsd ?? 0) || undefined;
	}
	review.reviewers = runs.size > 0 ? [...runs.values()] : undefined;
	return warnings;
}
