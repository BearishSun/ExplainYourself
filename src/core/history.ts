import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AgentKind } from './agent';
import { OpenFinding, openFindings, Outcome, Resolution } from './findings';
import { FindingLevel, loadSnapshot, Review, saveReview, Severity, severityOf } from './review';
import { Workspace } from './workspace';

/**
 * What became of a finding. `open`: not settled when the review was last seen. `committed`: its code was committed
 * with the finding open. `replaced`: a new review took the place of the one it was in. `dropped`: it left the
 * review and nobody said why. The others are what the agent that updated the review said (`Outcome`).
 */
export type FindingStatus = 'open' | Outcome | 'committed' | 'replaced' | 'dropped';

export interface HistoryFinding {
	/** The finding's `key` in the review. */
	id: string;
	status: FindingStatus;
	tag: string;
	severity: Severity;
	text: string;
	/** The pass or reviewer that reported it, as the review names it; missing for the review agent itself. */
	source?: string;
	category: string;
	/** Where it was when it was found; missing for a finding about a whole category. */
	file?: string;
	section?: string;
	lines?: { start: number; end: number };
	/** The code of the section when the finding was reported. */
	code?: string;
	foundAt: string;
	closedAt?: string;
	/** What fixed it, or why it did not hold. */
	reason?: string;
	/** What the finding said before updates changed it, oldest first. */
	earlier?: { until: string; severity: Severity; text: string }[];
}

/** One time an agent worked on the review, with the verdicts of the checks after it. */
export interface HistoryRun {
	at: string;
	kind: 'review' | 'update' | 'passes' | 'reviewers';
	agent?: AgentKind;
	model?: string;
	/** What the session that asked for it told the reviewer, such as which findings it left and why. */
	message?: string;
	/** Cost of the review up to and including this run. */
	totalCostUsd?: number;
	checks: { id: string; name: string; findings?: number; level?: FindingLevel; summary?: string; error?: string }[];
}

/** Everything that happened to one review. Unlike the review itself, it only grows. */
export interface HistoryEntry {
	version: 1;
	id: string;
	createdAt: string;
	updatedAt: string;
	/** Main checkout of the repository, the same for all its worktrees. */
	repository: string;
	/** The working tree that was reviewed. */
	root: string;
	branch?: string;
	/** Perforce changelist. */
	change?: string;
	head: string | null;
	title?: string;
	overview: string;
	files: string[];
	submodules?: string[];
	/** The coding session that wrote the changes, when known. */
	author?: { agent?: AgentKind; model?: string; sessionId?: string };
	runs: HistoryRun[];
	findings: HistoryFinding[];
	/** Set once the review is over. */
	ended?: { at: string; how: 'committed' | 'replaced'; commits?: { path: string; commit: string }[] };
}

/** Most lines of code kept with a finding. */
const MAX_CODE_LINES = 80;

/** Where the reviews of all repositories are kept: outside of them, so that they outlive worktrees. */
export function historyDir(): string {
	return process.env.EXPLAINYOURSELF_HISTORY || path.join(os.homedir(), '.explainyourself', 'history');
}

function entryFile(dir: string, review: Review): string {
	return path.join(dir, `${review.generatedAt.slice(0, 10)}-${review.id}.json`);
}

async function loadEntry(dir: string, review: Review): Promise<HistoryEntry | null> {
	let text: string;
	try {
		text = await fs.readFile(entryFile(dir, review), 'utf8');
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
			return null;
		}
		throw e;
	}
	// A damaged file is an error, not a missing one: writing a new entry would lose what it holds.
	return JSON.parse(text) as HistoryEntry;
}

async function saveEntry(dir: string, review: Review, entry: HistoryEntry): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	const file = entryFile(dir, review);
	const temp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(temp, JSON.stringify(entry, null, '\t') + '\n', 'utf8');
	await fs.rename(temp, file);
}

/** The main checkout of a repository that may be one of its worktrees. */
async function mainCheckout(repo: Workspace): Promise<string> {
	const main = repo.parts()[0].repo;
	const common = path.resolve(main.root, (await main.git(['rev-parse', '--git-common-dir'], { readOnly: true })).toString('utf8').trim());
	const isWorktree = path.relative(common, path.resolve(main.gitDir)) !== '';
	return isWorktree && path.basename(common) === '.git' ? path.dirname(common) : main.root;
}

async function codeOf(repo: Workspace, review: Review, f: OpenFinding): Promise<string | undefined> {
	const range = f.section?.newRange;
	const text = range && (await loadSnapshot(repo.gitDir, review.fingerprints[f.section!.file] ?? ''));
	return text ? text.split(/\r?\n/).slice(range.start - 1, Math.min(range.end, range.start - 1 + MAX_CODE_LINES)).join('\n') : undefined;
}

/**
 * Brings the history of a saved review up to date after a run: adds the run and the findings that are new, and
 * closes the ones that left the review, as `resolutions` says by finding key.
 */
export async function recordRun(dir: string, repo: Workspace, review: Review, run: { kind: HistoryRun['kind']; at?: string; message?: string }, resolutions: ReadonlyMap<string, Resolution> = new Map()): Promise<void> {
	const at = run.at ?? new Date().toISOString();
	const source = review.source;
	const entry: HistoryEntry = (await loadEntry(dir, review)) ?? {
		version: 1,
		id: review.id!,
		createdAt: review.generatedAt,
		updatedAt: at,
		repository: await mainCheckout(repo),
		root: repo.root,
		...(repo.p4 ? { change: repo.p4.change } : repo.branch ? { branch: repo.branch } : {}),
		head: review.head,
		overview: '',
		files: [],
		...(source.author || source.sessionId ? { author: { ...source.author, sessionId: source.sessionId } } : {}),
		runs: [],
		findings: []
	};
	entry.updatedAt = at;
	entry.title = review.title;
	entry.overview = review.overview;
	// Also the files that left the change set: findings may name them.
	entry.files = [...new Set([...entry.files, ...(review.files ?? [])])].sort();
	entry.submodules = review.submodules;
	entry.runs.push({
		at,
		kind: run.kind,
		agent: source.agent,
		model: source.model,
		message: run.message?.trim() || undefined,
		totalCostUsd: source.costUsd,
		checks: [...(review.passes ?? []).map((p) => ({ ...p, id: `pass:${p.id}` })), ...(review.reviewers ?? [])].map(({ id, name, findings, level, summary, error }) => ({ id, name, findings, level, summary, error }))
	});

	const known = new Map(entry.findings.map((f) => [f.id, f]));
	const present = new Set<string>();
	for (const f of openFindings(review)) {
		const { key, tag, text, source: from } = f.concern;
		const severity = severityOf(f.concern);
		present.add(key!);
		const old = known.get(key!);
		if (!old) {
			entry.findings.push({
				id: key!,
				status: 'open',
				tag,
				severity,
				text,
				source: from,
				category: f.category,
				file: f.section?.file,
				section: f.section?.title,
				lines: f.section?.newRange,
				code: await codeOf(repo, review, f),
				foundAt: at
			});
			continue;
		}
		if (old.text !== text || old.severity !== severity) {
			old.earlier = [...(old.earlier ?? []), { until: at, severity: old.severity, text: old.text }];
		}
		Object.assign(old, { status: 'open', tag, severity, text, closedAt: undefined, reason: undefined });
	}
	for (const f of entry.findings) {
		if (f.status === 'open' && !present.has(f.id)) {
			const resolution = resolutions.get(f.id);
			Object.assign(f, {
				status: resolution?.outcome ?? 'dropped',
				closedAt: at,
				reason: resolution?.reason || (!resolution && (run.kind === 'passes' || run.kind === 'reviewers') ? 'The code was checked again, and this was not reported again.' : undefined)
			});
		}
	}
	await saveEntry(dir, review, entry);
}

/** Puts a review into the history that is not there yet, such as one written before there was a history. */
export async function adoptReview(dir: string, repo: Workspace, review: Review): Promise<void> {
	if (!review.id) {
		await saveReview(repo.gitDir, review);
	}
	if (!(await loadEntry(dir, review))) {
		await recordRun(dir, repo, review, { kind: 'review', at: review.updatedAt ?? review.generatedAt });
	}
}

/**
 * Ends the history of a review that was committed or that a new one replaces. `committed` tells the files whose
 * changes were committed; findings that are still open there count as committed, the others as replaced.
 */
export async function closeReview(dir: string, review: Review, committed: (file: string) => boolean, commits?: { path: string; commit: string }[]): Promise<void> {
	const entry = await loadEntry(dir, review);
	if (!entry || entry.ended) {
		return;
	}
	const at = new Date().toISOString();
	const all = (review.files ?? Object.keys(review.fingerprints)).every(committed);
	for (const f of entry.findings.filter((f) => f.status === 'open')) {
		f.status = (f.file === undefined ? all : committed(f.file)) ? 'committed' : 'replaced';
		f.closedAt = at;
	}
	entry.updatedAt = at;
	entry.ended = { at, how: all ? 'committed' : 'replaced', commits };
	await saveEntry(dir, review, entry);
}
