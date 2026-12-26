import type { AgentKind } from './agent';
import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { LineRange } from './diff';

export interface ReviewSection {
	id: string;
	file: string;
	title: string;
	summary: string;
	/** Lines in the working tree version. */
	newRange?: LineRange;
	/** Lines in the HEAD version. */
	oldRange?: LineRange;
	/** Sections with the same group are parts of one entity, such as a method's declaration and its definition. */
	group?: string;
	/** Comments on the parts of a long method, shown in the diff above each part. */
	notes?: SectionNote[];
	/** Review findings about this section. */
	concerns?: Concern[];
	/**
	 * True for public API and architecture, such as declarations in a header and their documentation; false for
	 * implementation. Missing in reviews written before the flag existed, which go by the file type.
	 */
	api?: boolean;
}

export interface SectionNote {
	/** Working tree line where the explained part starts, in the version the review was written against. */
	line: number;
	text: string;
}

/** How serious a finding is: low for documentation and style, medium for performance and API problems, critical for breaks. */
export type Severity = 'low' | 'medium' | 'critical';

export const SEVERITIES: readonly Severity[] = ['low', 'medium', 'critical'];

/**
 * Tag of a finding that reports no problem, but asks the human to read the code themselves. It is stored with the
 * severity critical, which says nothing: such a finding has its own level (`levelOf`).
 */
export const READ_TAG = 'Read';

/**
 * How a finding is shown and ordered, from the least to the most pressing: its severity, or `read` for a finding
 * that asks the human to read the code.
 */
export type FindingLevel = Severity | 'read';

export const LEVELS: readonly FindingLevel[] = ['low', 'read', 'medium', 'critical'];

/** A review finding, such as a code smell, tagged with the rule it breaks. */
export interface Concern {
	/** Tells the finding from all others for as long as it stays in the review, also when it is reworded or moves. Given when the review is saved. */
	key?: string;
	/** Short name of the rule, such as "Duplication". Empty for findings from reviews written before tags existed. */
	tag: string;
	text: string;
	/** Missing in reviews written before severities existed; those read as medium. */
	severity?: Severity;
	/** Id of the reviewer agent that reported the finding. Missing for findings of the review agent itself. */
	source?: string;
}

/** Severity of a finding, with the default for findings written before severities existed. */
export function severityOf(c: Concern): Severity {
	return c.severity ?? 'medium';
}

/** Level of a finding: `read` for one that asks the human to read the code, else its severity. */
export function levelOf(c: Concern): FindingLevel {
	return isReadTag(c.tag) ? 'read' : severityOf(c);
}

/** The highest level among findings, or undefined when there are none. */
export function maxLevel(concerns: readonly Concern[] | undefined): FindingLevel | undefined {
	let max = -1;
	for (const c of concerns ?? []) {
		max = Math.max(max, LEVELS.indexOf(levelOf(c)));
	}
	return max < 0 ? undefined : LEVELS[max];
}

/** Findings ordered from the highest to the lowest level; findings of one level keep their order. */
export function bySeverity(concerns: readonly Concern[]): Concern[] {
	return [...concerns].sort((a, b) => LEVELS.indexOf(levelOf(b)) - LEVELS.indexOf(levelOf(a)));
}

/** One reviewer agent's pass over its files of the change set. */
export interface ReviewerRun {
	/** Reviewer id, as findings name it in `source`. */
	id: string;
	name: string;
	/** Files the reviewer was given. */
	files: string[];
	agent: AgentKind;
	/** Session of the reviewer agent; updates resume it. */
	sessionId?: string;
	cwd?: string;
	/** The reviewer's verdict on its files, in a sentence or two. */
	summary?: string;
	/** Findings it reported in its last pass. */
	findings?: number;
	/** Level of the worst of those findings. */
	level?: FindingLevel;
	/** Why its last pass produced nothing. */
	error?: string;
}

const PASS_SOURCE = 'pass:';

/** The `source` of the findings a pass reports. */
export function passSource(id: string): string {
	return PASS_SOURCE + id;
}

/** True for findings that came from a pass of the review session, as opposed to a reviewer agent. */
export function isPassSource(source: string | undefined): boolean {
	return !!source && source.startsWith(PASS_SOURCE);
}

/** One run of a pass, as the review records it. */
export interface PassRun {
	id: string;
	name: string;
	/** Findings it reported. */
	findings?: number;
	/** Level of the worst of those findings. */
	level?: FindingLevel;
	/** Its verdict, in a sentence or two. */
	summary?: string;
	costUsd?: number;
	durationMs?: number;
	/** The review session the pass ran in, which therefore knows its instructions. */
	sessionId?: string;
	/** Why it produced nothing. */
	error?: string;
}


/** The findings of the review that name `source` as their origin: a pass or a reviewer. */
export function findingsOf(review: Review, source: string): Concern[] {
	return review.categories.flatMap((c) => [c, ...c.sections].flatMap((x) => (x.concerns ?? []).filter((k) => k.source === source)));
}

/** What to call the origin of a finding, by its `source`: "Correctness pass" or "GPU backends reviewer". */
export function findingSources(review: Review | undefined): Map<string, string> {
	return new Map([
		...(review?.passes ?? []).map((p): [string, string] => [passSource(p.id), `${p.name} pass`]),
		...(review?.reviewers ?? []).map((r): [string, string] => [r.id, `${r.name} reviewer`])
	]);
}

export interface ReviewCategory {
	id: string;
	title: string;
	oldBehavior: string;
	newBehavior: string;
	/** Review findings about the category that no single section holds. */
	concerns?: Concern[];
	sections: ReviewSection[];
}

export type ReviewSourceKind = 'fresh' | 'session' | 'skill';

export interface ReviewSource {
	kind: ReviewSourceKind;
	/** Coding session that wrote the changes, when known. */
	sessionId?: string;
	/** The agent and model of that session. */
	author?: { agent: AgentKind; model?: string };
	/** CLI of the review agent; only it can resume the review session. Missing in reviews of Claude Code, written before Codex. */
	agent?: AgentKind;
	/** Session of the review agent itself; updates resume it. */
	reviewSessionId?: string;
	/** Directory the review agent ran in; resuming must use the same directory. */
	reviewCwd?: string;
	model?: string;
	/** Total cost of generating and updating the review. */
	costUsd?: number;
}

export interface Review {
	version: 1;
	/** Names the review in the history; updates keep it. Given when the review is saved. */
	id?: string;
	generatedAt: string;
	/** Time of the last incremental update. */
	updatedAt?: string;
	/** HEAD commit the review was generated against. */
	head: string | null;
	source: ReviewSource;
	/** One-line headline of the change set. Missing in reviews written before titles existed. */
	title?: string;
	overview: string;
	categories: ReviewCategory[];
	/** Submodules whose changes the review covers. */
	submodules?: string[];
	/** HEAD commit of each reviewed submodule at generation time. */
	submoduleHeads?: Record<string, string | null>;
	/** Files of the change set (HEAD -> working tree) at generation time. */
	files?: string[];
	/** SHA-1 of each reviewed working tree file at generation time ("deleted" when missing), to detect later edits. */
	fingerprints: Record<string, string>;
	/** Passes of the review session over the change set, after the review was written: one entry per pass that ran. */
	passes?: PassRun[];
	/** Reviewer agents that checked the implementation in a deep check. */
	reviewers?: ReviewerRun[];
}

const CONCERNS_SCHEMA = {
	type: 'array',
	items: {
		type: 'object',
		additionalProperties: false,
		required: ['tag', 'severity', 'text'],
		properties: {
			tag: { type: 'string', description: 'Tag of the review rule the finding belongs to, such as "Duplication". "Read" asks the human to read the code themselves.' },
			severity: {
				type: 'string',
				enum: ['low', 'medium', 'critical'],
				description: 'low: documentation, naming, duplication, style. medium: performance, API and architecture problems, risky edge cases. critical: an obvious break, such as a bug, crash or data loss; and every "Read" finding.'
			},
			text: { type: 'string', description: 'Names the file and function, says why it is a problem, and gives the cleaner alternative.' }
		}
	}
} as const;

/** Findings in an update also say which check they belong to, so that its count stays right. */
const UPDATE_CONCERNS_SCHEMA = {
	...CONCERNS_SCHEMA,
	items: {
		...CONCERNS_SCHEMA.items,
		properties: {
			...CONCERNS_SCHEMA.items.properties,
			id: { type: 'string', description: 'Id of the open finding this one keeps or rewords, as the edits file gives it, such as "c2s1.1". Omit for a new finding.' },
			check: { type: 'string', description: 'Id of the pass whose kind of problem this is, such as "pass:correctness", as the edits file lists the checks. Omit when it belongs to none.' }
		}
	}
} as const;

const SECTION_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['file', 'title', 'summary', 'api'],
	properties: {
		file: { type: 'string', description: 'Repository-relative path with forward slashes.' },
		title: { type: 'string' },
		summary: { type: 'string' },
		api: {
			type: 'boolean',
			description: 'true: public API or architecture, such as a declaration other code uses, with its documentation. false: implementation. A section never mixes the two.'
		},
		newStart: { type: 'integer', description: '1-based first line in the working tree version.' },
		newEnd: { type: 'integer', description: '1-based last line (inclusive) in the working tree version.' },
		oldStart: { type: 'integer', description: '1-based first line in the HEAD version.' },
		oldEnd: { type: 'integer', description: '1-based last line (inclusive) in the HEAD version.' },
		group: {
			type: 'string',
			description: 'Shared by sections that show parts of one entity, such as a declaration in a header and its definition. Use the qualified name, for example "GpuDevice::EndFrame".'
		},
		notes: {
			type: 'array',
			description: 'Only for a method longer than 60 lines with several distinct parts: one note per part, shown as a comment above it in the diff.',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['line', 'text'],
				properties: {
					line: { type: 'integer', description: '1-based working tree line where the part starts. Must lie inside the section.' },
					text: { type: 'string', description: 'One or two sentences on what the part does.' }
				}
			}
		},
		concerns: { ...CONCERNS_SCHEMA, description: 'Review findings about this section, most important first. Omit when there are none.' }
	}
} as const;

/** Update sections change, remove or add single sections. Fields left out of a change keep their value. */
const UPDATE_SECTION_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	// Unlike SECTION_SCHEMA, nothing is required: an entry gives only what changes.
	properties: {
		id: { type: 'string', description: 'Id of the existing section this entry changes or removes. Omit for a new section.' },
		remove: { type: 'boolean', description: 'With id: removes the section.' },
		before: {
			type: 'string',
			description: 'Id of the section this one should precede in its category. Omit to keep the place of an existing section, or to put a new one after the sections of the same file.'
		},
		...SECTION_SCHEMA.properties,
		concerns: { ...UPDATE_CONCERNS_SCHEMA, description: 'All of your findings about the section after the update, most important first. Omit to keep the current ones; give an empty list to remove them.' }
	}
} as const;

const CATEGORY_PROPERTIES = {
	title: { type: 'string' },
	oldBehavior: { type: 'string', description: 'What the affected code did before the change.' },
	newBehavior: { type: 'string', description: 'What the code does after the change, and why.' },
	concerns: { ...CONCERNS_SCHEMA, description: 'Review findings about the category that do not belong to a single section, most important first. Omit when there are none.' },
	sections: { type: 'array', items: SECTION_SCHEMA }
} as const;

/** JSON schema handed to `claude -p --json-schema`. Kept flat because structured output prefers simple schemas. */
export const OUTPUT_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['title', 'overview', 'categories'],
	properties: {
		title: { type: 'string', description: 'One line, at most about 80 characters, naming what the change set does.' },
		overview: { type: 'string', description: 'Two to five sentences describing the change set as a whole.' },
		sourceSession: { type: 'string', description: 'Id of the Claude Code session that produced the changes, if one was identified.' },
		categories: {
			type: 'array',
			items: { type: 'object', additionalProperties: false, required: ['title', 'oldBehavior', 'newBehavior', 'sections'], properties: CATEGORY_PROPERTIES }
		}
	}
} as const;

/** Schema for review updates: categories and sections that change, by id, and new ones. */
export const UPDATE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['categories'],
	properties: {
		title: { type: 'string', description: 'Updated one-line title of the change set. Omit to keep the previous one.' },
		overview: { type: 'string', description: 'Updated overview of the whole change set. Omit to keep the previous one.' },
		categories: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					id: { type: 'string', description: 'Id of the existing category this entry changes or adds sections to. Omit for a new category, which needs title, oldBehavior and newBehavior.' },
					before: { type: 'string', description: 'New categories only: id of the existing category this one should precede in reading order. Omit to add it last.' },
					title: { type: 'string', description: 'Omit to keep the current title.' },
					oldBehavior: { type: 'string', description: 'Omit to keep the current text.' },
					newBehavior: { type: 'string', description: 'Omit to keep the current text.' },
					concerns: { ...UPDATE_CONCERNS_SCHEMA, description: 'All of your findings about the category after the update. Omit to keep the current ones; give an empty list to remove them.' },
					sections: { type: 'array', items: UPDATE_SECTION_SCHEMA }
				}
			}
		},
		resolved: {
			type: 'array',
			description: 'The open findings that no longer hold. They are removed.',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['id', 'outcome', 'reason'],
				properties: {
					id: { type: 'string', description: 'Id of the finding, as the edits file gives it, such as "c2s1.1".' },
					outcome: {
						type: 'string',
						enum: ['fixed', 'rejected', 'obsolete'],
						description: 'fixed: it was a problem, and the edits solve it. rejected: it was no problem to begin with, or the author left it on purpose for a reason that holds. obsolete: the code it was about is gone or was rewritten for another reason.'
					},
					reason: { type: 'string', description: 'One sentence: what the edits did about it, or why it does not hold.' }
				}
			}
		},
		checks: {
			type: 'array',
			description: 'New verdicts of the checks whose verdict no longer describes the code.',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['id', 'summary'],
				properties: {
					id: { type: 'string', description: 'Id of the check, as the edits file lists it.' },
					summary: { type: 'string', description: 'One or two sentences on the code as it is now, for the human reviewer. Do not tell the history.' }
				}
			}
		}
	}
} as const;

function str(v: unknown): string {
	return typeof v === 'string' ? v.trim() : '';
}

function int(v: unknown): number | undefined {
	const n = typeof v === 'string' ? parseInt(v, 10) : v;
	return typeof n === 'number' && Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function range(start: unknown, end: unknown, nested: unknown): LineRange | undefined {
	if (nested && typeof nested === 'object') {
		const r = nested as Record<string, unknown>;
		return range(r.start, r.end, undefined);
	}

	const s = int(start);
	const e = int(end) ?? s;
	if (s === undefined || e === undefined || s < 1) {
		return undefined;
	}
	return { start: Math.min(s, e), end: Math.max(s, e) };
}

/**
 * Reads findings as tagged items. Also accepts plain strings and Markdown bullet lists, which get no tag.
 * `own` reads findings an agent wrote itself: they never name a reviewer as their source, and have no key yet.
 */
export function concerns(raw: unknown, own = false): Concern[] | undefined {
	const items = typeof raw === 'string' ? raw.split(/\n(?=\s*[-*] )/) : Array.isArray(raw) ? raw : [];
	const result: Concern[] = [];
	for (const item of items) {
		const o = (item && typeof item === 'object' ? item : { text: item }) as Record<string, unknown>;
		const text = str(o.text).replace(/^[-*] /, '');
		if (!text) {
			continue;
		}
		const tag = str(o.tag);
		const named = str(o.severity).toLowerCase();
		const severity = isReadTag(tag) ? 'critical' : SEVERITIES.find((s) => s === named);
		const source = own ? '' : str(o.source);
		const key = own ? '' : str(o.key);
		result.push({ ...(key ? { key } : {}), tag, text, ...(severity ? { severity } : {}), ...(source ? { source } : {}) });
	}
	return result.length > 0 ? result : undefined;
}

/** True for the tag of a finding that asks the human to read the code. */
export function isReadTag(tag: string): boolean {
	return tag.trim().toLowerCase() === READ_TAG.toLowerCase();
}

/**
 * The findings an agent gives for an item in an update, with the findings of reviewer agents, which it does not
 * own, kept. The findings of its passes are its own: each names its pass, or is one that a pass reported before.
 * `open` holds the findings the agent was given, by id: one that it keeps or rewords stays the same finding.
 */
function ownConcerns(raw: unknown, previous: readonly Concern[] | undefined, passes: ReadonlySet<string>, open?: ReadonlyMap<string, Concern>): Concern[] | undefined {
	const own = (Array.isArray(raw) ? raw : [raw]).flatMap((item) =>
		(concerns(typeof item === 'string' ? item : [item], true) ?? []).flatMap((c): Concern[] => {
			const check = str(record(item).check);
			const before = open?.get(str(record(item).id)) ?? previous?.find((p) => p.text === c.text && (!p.source || isPassSource(p.source)));
			if (before?.source && !isPassSource(before.source)) {
				// A finding of a reviewer agent, which stays where it is.
				return [];
			}
			const source = passes.has(check) ? check : before?.source;
			return [{ ...(before?.key ? { key: before.key } : {}), ...c, ...(source ? { source } : {}) }];
		})
	);
	const result = [...own, ...(previous ?? []).filter((c) => !!c.source && !isPassSource(c.source))];
	return result.length > 0 ? bySeverity(result) : undefined;
}

/** Validates the notes of a section: each needs text and a line inside the section's new range. */
function notes(raw: unknown, range: LineRange | undefined, label: string, warnings: string[]): SectionNote[] | undefined {
	if (!Array.isArray(raw)) {
		return undefined;
	}
	const result: SectionNote[] = [];
	for (const n of raw) {
		const o = (n ?? {}) as Record<string, unknown>;
		const line = int(o.line);
		const text = str(o.text);
		if (line === undefined || !text) {
			continue;
		}
		if (!range || line < range.start || line > range.end) {
			warnings.push(`${label}: the note at line ${line} lies outside the section and was dropped.`);
			continue;
		}
		result.push({ line, text });
	}
	result.sort((a, b) => a.line - b.line);
	return result.length > 0 ? result : undefined;
}

export interface NormalizeResult {
	review: Review;
	errors: string[];
	warnings: string[];
}

export interface NormalizeContext {
	head: string | null;
	source: Review['source'];
	/** Line counts of working tree files, used to clamp ranges. Missing files are reported. */
	lineCount: (file: string) => Promise<number | null>;
	/** For an update: the open findings by the ids the agent was given. */
	openFindings?: ReadonlyMap<string, Concern>;
}

function record(v: unknown): Record<string, unknown> {
	return (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
}

/**
 * Validates one section of agent output. Returns null, after a warning that says why, when it is unusable:
 * one bad section must not cost the whole review. The lines it was meant to cover show as not covered.
 */
async function parseSection(s: Record<string, unknown>, label: string, ctx: NormalizeContext, errors: string[], warnings: string[]): Promise<Omit<ReviewSection, 'id'> | null> {
	const file = str(s.file).replace(/\\/g, '/').replace(/^\.\//, '');
	if (!file) {
		warnings.push(`${label}: no file given; the section was left out.`);
		return null;
	}

	let newRange = range(s.newStart, s.newEnd, s.newRange);
	const oldRange = range(s.oldStart, s.oldEnd, s.oldRange);
	if (!newRange && !oldRange) {
		warnings.push(`${label} (${file}): no lines given; the section was left out.`);
		return null;
	}

	if (newRange) {
		const count = await ctx.lineCount(file);
		if (count === null) {
			warnings.push(`${label}: ${file} does not exist in the working tree; its new range was dropped.`);
			newRange = undefined;
		} else if (newRange.start > count) {
			warnings.push(`${label}: lines ${newRange.start}-${newRange.end} lie past the end of ${file} (${count} lines).`);
			newRange = undefined;
		} else if (newRange.end > count) {
			newRange.end = count;
		}
	}
	if (!newRange && !oldRange) {
		return null;
	}

	return {
		file,
		title: str(s.title) || path.posix.basename(file),
		summary: str(s.summary),
		newRange,
		oldRange,
		group: str(s.group) || undefined,
		notes: notes(s.notes, newRange, label, warnings),
		concerns: concerns(s.concerns),
		api: typeof s.api === 'boolean' ? s.api : undefined
	};
}

/** Converts agent output (flat or nested ranges) into a Review, reporting problems instead of throwing. */
export async function normalizeReview(raw: unknown, ctx: NormalizeContext): Promise<NormalizeResult> {
	const errors: string[] = [];
	const warnings: string[] = [];
	const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const rawCategories = Array.isArray(obj.categories) ? obj.categories : [];
	if (rawCategories.length === 0) {
		errors.push('The review has no categories.');
	}

	const categories: ReviewCategory[] = [];
	for (const [ci, rc] of rawCategories.entries()) {
		const c = (rc ?? {}) as Record<string, unknown>;
		const category: ReviewCategory = {
			id: `c${ci + 1}`,
			title: str(c.title) || `Category ${ci + 1}`,
			oldBehavior: str(c.oldBehavior),
			newBehavior: str(c.newBehavior),
			concerns: concerns(c.concerns, true),
			sections: []
		};

		const rawSections = Array.isArray(c.sections) ? c.sections : [];
		for (const [si, rs] of rawSections.entries()) {
			const section = await parseSection(record(rs), `Category "${category.title}", section ${si + 1}`, ctx, errors, warnings);
			if (section) {
				category.sections.push({ id: `${category.id}s${si + 1}`, ...section, concerns: concerns(record(rs).concerns, true) });
			}
		}
		if (category.sections.length > 0) {
			categories.push(category);
		} else {
			warnings.push(`Category "${category.title}" has no usable sections and was left out.`);
		}
	}
	if (rawCategories.length > 0 && categories.length === 0) {
		errors.push('The review has no usable sections.');
	}

	const source = { ...ctx.source };
	const sessionId = str(obj.sourceSession);
	if (sessionId && !source.sessionId) {
		source.sessionId = sessionId;
	}

	const review: Review = {
		version: 1,
		generatedAt: new Date().toISOString(),
		head: ctx.head,
		source,
		title: str(obj.title).split('\n')[0].trim() || undefined,
		overview: str(obj.overview),
		categories,
		fingerprints: {}
	};
	return { review, errors, warnings };
}

export function fingerprint(content: Buffer): string {
	return createHash('sha1').update(content).digest('hex');
}

/** Fingerprints of the files as they are on disk, except for the ones in `known`, which keep the fingerprint given there. */
export async function computeFingerprints(root: string, files: Iterable<string>, known: Readonly<Record<string, string>> = {}): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	for (const f of new Set(files)) {
		if (known[f] !== undefined) {
			result[f] = known[f];
			continue;
		}
		try {
			result[f] = fingerprint(await fs.readFile(path.join(root, f)));
		} catch {
			result[f] = DELETED;
		}
	}
	return result;
}

/** Fingerprint of a file that does not exist in the working tree. */
export const DELETED = 'deleted';

function snapshotDir(gitDir: string): string {
	return path.join(reviewDir(gitDir), 'snapshots');
}

/**
 * Keeps a copy of each reviewed file as the review saw it, named by its fingerprint. Section and note
 * positions refer to these versions; diffing them against the current files moves the positions along
 * with later edits. Removes copies the review no longer uses.
 *
 * `contents` holds the files as the review saw them, for the ones read back then. Without it, a file is copied
 * from disk, and only when it still has the fingerprint.
 */
export async function saveSnapshots(gitDir: string, root: string, files: Iterable<string>, fingerprints: Record<string, string>, contents?: ReadonlyMap<string, Buffer>): Promise<void> {
	const dir = snapshotDir(gitDir);
	await fs.mkdir(dir, { recursive: true });
	const keep = new Set<string>();
	for (const file of new Set(files)) {
		const fp = fingerprints[file];
		const seen = contents?.get(file);
		if (fp && fp !== DELETED && seen && fingerprint(seen) === fp) {
			await fs.writeFile(path.join(dir, fp), seen);
			keep.add(fp);
		} else if (fp && fp !== DELETED && (await adoptSnapshot(gitDir, root, file, fp)) !== null) {
			keep.add(fp);
		}
	}
	for (const name of await fs.readdir(dir)) {
		if (!keep.has(name)) {
			await fs.rm(path.join(dir, name), { force: true });
		}
	}
}

/** The reviewed version of a file, or null when no copy exists. */
export async function loadSnapshot(gitDir: string, fp: string): Promise<string | null> {
	try {
		return await fs.readFile(path.join(snapshotDir(gitDir), fp), 'utf8');
	} catch {
		return null;
	}
}

/**
 * Stores the current file as the snapshot `fp` when its content still matches, and returns that content.
 * Also gives reviews written before snapshots existed a snapshot of every file that has not changed since.
 */
export async function adoptSnapshot(gitDir: string, root: string, file: string, fp: string): Promise<string | null> {
	const existing = await loadSnapshot(gitDir, fp);
	if (existing !== null) {
		return existing;
	}
	try {
		const content = await fs.readFile(path.join(root, file));
		if (fingerprint(content) !== fp) {
			return null;
		}
		await fs.mkdir(snapshotDir(gitDir), { recursive: true });
		await fs.writeFile(path.join(snapshotDir(gitDir), fp), content);
		return content.toString('utf8');
	} catch {
		return null;
	}
}

/**
 * Merges an incremental update into the previous review. Sections of `changed` files are replaced by the
 * update; everything else is kept. Update categories with a known id update that category, others are added.
 * Categories left without sections are dropped.
 */
/**
 * Applies update output to `base`, the previous review with its positions moved to the current files.
 * Entries with an id change or remove that category or section; fields they leave out keep their value.
 * Entries without an id add categories and sections. In `wholeFiles`, files the update reviewed again in
 * full, sections that the output does not mention are removed. Categories left without sections are removed.
 */
export async function mergeUpdate(base: Review, raw: unknown, wholeFiles: ReadonlySet<string>, ctx: NormalizeContext): Promise<NormalizeResult> {
	const errors: string[] = [];
	const warnings: string[] = [];
	const obj = record(raw);
	const categories: ReviewCategory[] = base.categories.map((c) => ({ ...c, sections: [...c.sections] }));
	let nextCategory = Math.max(0, ...categories.map((c) => parseInt(c.id.substring(1), 10) || 0)) + 1;
	const ids = new Set(categories.flatMap((c) => c.sections.map((s) => s.id)));
	const mentioned = new Set<string>();
	const passes = new Set((base.passes ?? []).map((p) => passSource(p.id)));

	const newId = (c: ReviewCategory): string => {
		let n = 1;
		while (ids.has(`${c.id}s${n}`)) {
			n++;
		}
		ids.add(`${c.id}s${n}`);
		return `${c.id}s${n}`;
	};
	const locate = (id: string): { category: ReviewCategory; index: number } | undefined => {
		for (const category of categories) {
			const index = category.sections.findIndex((s) => s.id === id);
			if (index >= 0) {
				return { category, index };
			}
		}
		return undefined;
	};
	// Before the given section, or after the other sections of the same file, or last.
	const place = (target: ReviewCategory, section: ReviewSection, before: string) => {
		let at = before ? target.sections.findIndex((s) => s.id === before) : -1;
		if (at < 0) {
			const last = target.sections.map((s) => s.file).lastIndexOf(section.file);
			at = last >= 0 ? last + 1 : target.sections.length;
		}
		target.sections.splice(at, 0, section);
	};
	// The fields of an existing section, in the form the agent writes them.
	const asRaw = (s: ReviewSection): Record<string, unknown> => ({
		file: s.file,
		title: s.title,
		summary: s.summary,
		newStart: s.newRange?.start,
		newEnd: s.newRange?.end,
		oldStart: s.oldRange?.start,
		oldEnd: s.oldRange?.end,
		group: s.group,
		notes: s.notes,
		concerns: s.concerns,
		api: s.api
	});

	const rawCategories = Array.isArray(obj.categories) ? obj.categories : [];
	for (const [ci, entry] of rawCategories.entries()) {
		const rc = record(entry);
		const id = str(rc.id);
		let target = id ? categories.find((c) => c.id === id) : undefined;
		if (!target) {
			if (!str(rc.title) || !str(rc.newBehavior)) {
				errors.push(id ? `Unknown category id "${id}".` : `New category ${ci + 1}: needs title, oldBehavior and newBehavior.`);
				continue;
			}
			if (id) {
				warnings.push(`Unknown category id "${id}"; "${str(rc.title)}" was added as a new category.`);
			}
			target = { id: `c${nextCategory++}`, title: '', oldBehavior: '', newBehavior: '', sections: [] };
			const before = categories.findIndex((c) => c.id === str(rc.before));
			categories.splice(before >= 0 ? before : categories.length, 0, target);
		}
		target.title = str(rc.title) || target.title;
		target.oldBehavior = str(rc.oldBehavior) || target.oldBehavior;
		target.newBehavior = str(rc.newBehavior) || target.newBehavior;
		if (rc.concerns !== undefined && rc.concerns !== null) {
			target.concerns = ownConcerns(rc.concerns, target.concerns, passes, ctx.openFindings);
		}

		const rawSections = Array.isArray(rc.sections) ? rc.sections : [];
		for (const [si, item] of rawSections.entries()) {
			const rs = record(item);
			const sid = str(rs.id);
			const label = `Category "${target.title}", section ${si + 1}${sid ? ` (${sid})` : ''}`;
			const found = sid ? locate(sid) : undefined;
			if (sid && !found) {
				warnings.push(`${label}: unknown section id; added as a new section.`);
			}
			if (rs.remove === true) {
				if (found) {
					mentioned.add(sid);
					found.category.sections.splice(found.index, 1);
				}
				continue;
			}

			if (found) {
				const old = found.category.sections[found.index];
				const fields = Object.fromEntries(Object.entries(rs).filter(([k, v]) => v !== undefined && v !== null && k !== 'id' && k !== 'before' && k !== 'remove' && k !== 'file'));
				if ('concerns' in fields) {
					fields.concerns = ownConcerns(fields.concerns, old.concerns, passes, ctx.openFindings);
				}
				const section = await parseSection({ ...asRaw(old), ...fields }, label, ctx, errors, warnings);
				mentioned.add(sid);
				if (!section) {
					continue;
				}
				const updated: ReviewSection = { ...section, id: old.id };
				if (found.category === target && !str(rs.before)) {
					target.sections[found.index] = updated;
				} else {
					found.category.sections.splice(found.index, 1);
					place(target, updated, str(rs.before));
				}
				continue;
			}

			const section = await parseSection(rs, label, ctx, errors, warnings);
			if (section) {
				const added: ReviewSection = { ...section, concerns: ownConcerns(rs.concerns ?? [], undefined, passes, ctx.openFindings), id: newId(target) };
				mentioned.add(added.id);
				place(target, added, str(rs.before));
			}
		}
	}

	for (const c of categories) {
		c.sections = c.sections.filter((s) => !wholeFiles.has(s.file) || mentioned.has(s.id));
	}
	const review: Review = {
		...base,
		updatedAt: new Date().toISOString(),
		head: ctx.head,
		title: str(obj.title).split('\n')[0].trim() || base.title,
		overview: str(obj.overview) || base.overview,
		categories: categories.filter((c) => c.sections.length > 0)
	};
	return { review, errors, warnings };
}

export function reviewDir(gitDir: string): string {
	return path.join(gitDir, 'explainyourself');
}

export function reviewPath(gitDir: string): string {
	return path.join(reviewDir(gitDir), 'review.json');
}

/** Gives the review and each of its findings the id it is known by from then on, where they have none. */
export function identify(review: Review): void {
	const newId = () => randomBytes(6).toString('hex');
	review.id ??= newId();
	const seen = new Set<string>();
	for (const c of review.categories.flatMap((c) => [c, ...c.sections]).flatMap((x) => x.concerns ?? [])) {
		// An agent may repeat a finding in another section; the first one is the original.
		if (!c.key || seen.has(c.key)) {
			c.key = newId();
		}
		seen.add(c.key);
	}
}

export async function saveReview(gitDir: string, review: Review): Promise<void> {
	identify(review);
	await fs.mkdir(reviewDir(gitDir), { recursive: true });
	const target = reviewPath(gitDir);
	const temp = `${target}.${process.pid}.tmp`;
	await fs.writeFile(temp, JSON.stringify(review, null, '\t'), 'utf8');
	await fs.rename(temp, target);
}

/**
 * Puts the review aside once its changes are committed, so that the next change set starts without one. The
 * last review put aside stays next to where the review was.
 */
export async function archiveReview(gitDir: string): Promise<void> {
	try {
		await fs.rename(reviewPath(gitDir), path.join(reviewDir(gitDir), 'review.committed.json'));
	} catch {
		// No review to put aside.
	}
}

export async function loadReview(gitDir: string): Promise<Review | null> {
	try {
		const data = JSON.parse(await fs.readFile(reviewPath(gitDir), 'utf8')) as Review;
		if (data.version !== 1 || !Array.isArray(data.categories)) {
			return null;
		}
		// Reviews written before tagged findings hold category findings as one Markdown string.
		for (const c of data.categories) {
			c.concerns = concerns(c.concerns);
		}
		return data;
	} catch {
		return null;
	}
}

/** Counts lines the same way editors do: a trailing newline does not start a new line. */
export async function countFileLines(file: string): Promise<number | null> {
	try {
		const content = await fs.readFile(file);
		if (content.length === 0) {
			return 0;
		}
		let count = 0;
		for (const b of content) {
			if (b === 10) {
				count++;
			}
		}
		return content[content.length - 1] === 10 ? count : count + 1;
	} catch {
		return null;
	}
}
