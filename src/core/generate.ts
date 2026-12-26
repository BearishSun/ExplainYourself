import { existsSync, writeFileSync } from 'fs';
import * as path from 'path';
import { AGENT_NAMES, AgentKind, AgentModels, AgentPaths, AgentProgress, AgentRun, availableAgent, effortOf, isMissingSession, runAgent } from './agent';
import { addedLines, buildChangeSet, ChangeSet } from './changes';
import { changedLines, snapSections } from './coverage';
import { FileDiff } from './diff';
import { buildPrompt, buildRepairPrompt, buildUpdatePrompt, UpdatedFile, UpdateMode } from './prompt';
import { coverageGaps, longSections, renderRepair } from './repair';
import { computeFingerprints, countFileLines, findingsOf, isPassSource, maxLevel, saveSnapshots, loadReview, mergeUpdate, normalizeReview, Review, reviewDir, reviewPath, saveReview, UPDATE_SCHEMA } from './review';
import { openFindings, parseResolved, refreshChecks, removeFindings, Resolution } from './findings';
import { adoptReview, closeReview, HistoryRun, recordRun } from './history';
import { loadGuidance, ReviewGuidance } from './guidance';
import { buildPassPrompt, loadPasses, passChecks, PassDef, passesToFollow, PassRun, PASS_SCHEMA, passSource } from './passes';
import { applyFindings, applyReviewerOutcomes, areaNotes, assignFile, loadReviewerConfig, planReviewers, ReviewerConfig, ReviewerTask, runReviewers, Scrutiny } from './reviewers';
import { needsAgent, planUpdate, renderUpdate, UpdatePlan } from './update';
import { beginRun } from './runs';
import { findSessions, SessionCandidate, sessionModel } from './sessions';
import { vcsTerms } from './vcs';
import { Workspace } from './workspace';

/** Keeps the last prompt sent to the agent next to the review, so the user can read it. */
function savePrompt(repo: Workspace, prompt: string): string {
	writeFileSync(path.join(reviewDir(repo.gitDir), 'prompt.md'), prompt);
	return prompt;
}

/**
 * `passes` runs the passes again over the current review, all that are enabled or the given ones, and `reviewers`
 * the reviewer agents of the deep check; neither writes a new review.
 */
export type GenerateSource =
	| { kind: 'auto'; /** Id of the session that writes the review when it edited the changes, whatever others wrote. */ prefer?: string }
	| { kind: 'fresh' }
	| { kind: 'session'; session: SessionCandidate }
	| { kind: 'update' }
	| { kind: 'passes'; ids?: string[] }
	| { kind: 'reviewers' };

/**
 * When the deep check runs by itself, with one reviewer agent per area of the code: after new reviews and
 * updates, after new reviews only, or never, which leaves it to be started by hand.
 */
export type ReviewerMode = 'always' | 'newReviews' | 'off';

export interface GenerateOptions {
	/** Defaults to 'off'. */
	reviewers?: ReviewerMode;
	/** Whether the enabled passes follow a new review, and updates apply their checks. Defaults to true. */
	passes?: boolean;
	/** What the session that asked for the review passes on to the reviewer. */
	message?: string;
	paths: AgentPaths;
	/** The model of each agent. A review runs in the agent of the session it forks or the review it updates. */
	models: AgentModels;
	/** Agent of a review that continues no session: a new agent, or an update after the review's agent went missing. */
	newAgent: AgentKind;
	source: GenerateSource;
	sessionMaxAgeDays: number;
	/** Folder that keeps what the session search read out of the transcripts, so that it reads only changed ones. */
	sessionCacheDir?: string;
	/** Folder that keeps the history of all reviews. Without it, `runReview` records none. */
	historyDir?: string;
	onProgress: (p: AgentProgress) => void;
	/** Receives the running agent so the caller can cancel it. */
	onStart?: (run: AgentRun) => void;
	/**
	 * Lets the user choose the session to write the review, from the sessions that edited the changed files, best
	 * match first, or a new agent of either kind. Undefined cancels the generation. Without it, the best match is
	 * used when it wrote some of the changed lines. A session is forked by its own agent; one that cannot be
	 * forked (its CLI or folder is gone) is read by a new agent instead.
	 */
	chooseSession?: (candidates: SessionCandidate[]) => Promise<SessionCandidate | AgentKind | undefined>;
	/**
	 * Runs before every new review, also when an update falls back to one: for a Perforce changelist, lets the user
	 * choose what to compare against and switches to it. Returns whether the base changed; throws to cancel.
	 */
	chooseBase?: () => Promise<boolean>;
	/** Receives the saved review after the first pass, when a coverage pass follows, so it can be shown already. */
	onReview?: (review: Review) => Promise<void>;
}

export interface GenerateResult {
	review: Review;
	warnings: string[];
	/** Set when an update found nothing to re-review. */
	upToDate?: boolean;
	/** What became of the findings an update took out of the review, by finding key. */
	resolutions?: Map<string, Resolution>;
}

function lineCounter(repo: Workspace) {
	return (file: string) => countFileLines(repo.absPath(file));
}

export interface ReviewSetup {
	guidance: ReviewGuidance;
	reviewers: ReviewerConfig;
	/** The passes of the root repository, enabled or not, in the order they run. */
	passes: PassDef[];
	/** Problems in the config files. */
	warnings: string[];
}

/**
 * What reviews of a workspace go by: the review rules and prompt parts, the passes, and the reviewer config of its
 * repositories with the scrutiny it gives `files`.
 */
export async function loadReviewSetup(repo: Workspace, files: readonly string[], message?: string): Promise<ReviewSetup> {
	const reviewers = await loadReviewerConfig(repo.parts().map((p) => ({ prefix: p.prefix, root: p.repo.root })));
	const scrutiny = new Map<string, Scrutiny>();
	for (const file of files) {
		const level = assignFile(reviewers, file).scrutiny;
		if (level !== 'medium') {
			scrutiny.set(file, level);
		}
	}
	const passes = await loadPasses(repo.root);
	const notes = areaNotes(reviewers, files);
	return { guidance: { ...(await loadGuidance(repo.root, files)), scrutiny, ...(notes ? { areaNotes: notes } : {}), ...(message?.trim() ? { message } : {}) }, reviewers, passes: passes.passes, warnings: [...reviewers.warnings, ...passes.warnings] };
}

/**
 * Hands the caller the agents of the follow-up work one at a time, and remembers when the caller cancelled one:
 * the work that was to follow then does not start.
 */
function cancellable(onStart: GenerateOptions['onStart']): { onStart: (run: AgentRun) => void; cancelled: () => boolean } {
	let cancelled = false;
	return {
		onStart: (run) =>
			onStart?.({
				result: run.result,
				cancel: () => {
					cancelled = true;
					run.cancel();
				}
			}),
		cancelled: () => cancelled
	};
}

/** The reviewer agents to run over the given files of a change set. Binary files have nothing to read. */
function reviewerTasks(config: ReviewerConfig, changes: ChangeSet, files?: ReadonlySet<string>): ReviewerTask[] {
	return planReviewers(config, changes.files.filter((f) => f.status !== 'binary' && (!files || files.has(f.path))).map((f) => f.path));
}

/**
 * Collects the agents of a pass that runs several at once, and hands the caller one handle that cancels all of
 * them that still run.
 */
function runGroup(onStart: GenerateOptions['onStart']): (run: AgentRun) => void {
	const active = new Set<AgentRun>();
	return (run) => {
		active.add(run);
		run.result.catch(() => undefined).then(() => active.delete(run));
		onStart?.({ result: run.result, cancel: () => [...active].forEach((r) => r.cancel()) });
	};
}

function reviewerNames(tasks: readonly ReviewerTask[]): string {
	return tasks.map((t) => `${t.reviewer.name} (${t.files.length} file${t.files.length === 1 ? '' : 's'})`).join(', ');
}

/** Records what the review covers (change set, file fingerprints and copies of the reviewed files) and saves it. */
async function saveWithSnapshot(repo: Workspace, changes: ChangeSet, review: Review): Promise<void> {
	review.files = changes.files.map((f) => f.path);
	review.submodules = repo.selectedSubmodules.length > 0 ? repo.selectedSubmodules : undefined;
	review.submoduleHeads = repo.selectedSubmodules.length > 0 ? repo.submoduleHeads() : undefined;
	const sectionFiles = review.categories.flatMap((c) => c.sections.map((s) => s.file));
	// The versions the change set was built from, not the ones on disk now: the agent took its line numbers from
	// that change set, and the files may have been edited while it wrote. Such an edit then counts as made since
	// the review, so the sections move along with it and the next update reviews it.
	review.fingerprints = await computeFingerprints(repo.root, [...review.files, ...sectionFiles], changes.reviewed.fingerprints);
	// Copies of all changed text files, so later updates can tell exactly what was edited since.
	const textFiles = changes.files.filter((f) => f.status !== 'binary' && f.status !== 'deleted').map((f) => f.path);
	await saveSnapshots(repo.gitDir, repo.root, [...sectionFiles, ...textFiles], review.fingerprints, changes.reviewed.contents);
	await saveReview(repo.gitDir, review);
}

/** Turns raw agent output into a review, without saving it. Throws when the output is unusable. */
async function parseReview(repo: Workspace, changes: ChangeSet, raw: unknown, source: Review['source']): Promise<GenerateResult> {
	const { review, errors, warnings } = await normalizeReview(raw, { head: repo.head, source, lineCount: lineCounter(repo) });
	if (errors.length > 0) {
		throw new Error(`The review is invalid:\n${errors.join('\n')}`);
	}
	warnings.push(...snapSections(review, changes.diffs));
	return { review, warnings };
}

/** Turns raw agent output into a saved review. Throws when the output is unusable. */
export async function finishReview(repo: Workspace, changes: ChangeSet, raw: unknown, source: Review['source']): Promise<GenerateResult> {
	const result = await parseReview(repo, changes, raw, source);
	await saveWithSnapshot(repo, changes, result.review);
	return result;
}

/**
 * Merges raw update output into the planned base review and saves it: its sections, the findings it resolves, and
 * the counts and verdicts of the checks. `enabled` holds the ids of the passes that still run. Throws when the
 * output is unusable.
 */
export async function finishUpdate(repo: Workspace, changes: ChangeSet, plan: UpdatePlan, raw: unknown, source: Review['source'], enabled?: ReadonlySet<string>): Promise<GenerateResult> {
	const { resolved, checks } = (raw ?? {}) as { resolved?: unknown; checks?: unknown };
	// The ids name findings by their place, which changes once some are removed.
	const given = new Map(openFindings(plan.base).map((f) => [f.id, f.concern]));
	const outcomes = parseResolved(resolved);
	const resolutions = new Map(plan.closed);
	outcomes.forEach((resolution, id) => {
		const key = given.get(id)?.key;
		if (key && resolution) {
			resolutions.set(key, resolution);
		}
	});
	removeFindings(plan.base, outcomes);
	const { review, errors, warnings } = await mergeUpdate(plan.base, raw, plan.wholeFiles, { head: repo.head, source, lineCount: lineCounter(repo), openFindings: given });
	if (errors.length > 0) {
		throw new Error(`The review update is invalid:\n${errors.join('\n')}`);
	}
	review.source = source;
	warnings.push(...dropUnchanged(review, plan, changes.diffs, resolutions));
	warnings.push(...snapSections(review, changes.diffs));
	const verdicts = (Array.isArray(checks) ? checks : []).filter((c): c is { id: string; summary: string } => typeof c?.id === 'string' && typeof c.summary === 'string' && !!c.summary.trim());
	refreshChecks(review, new Map(verdicts.map((c) => [c.id, c.summary.trim()])), enabled);
	await saveWithSnapshot(repo, changes, review);
	return { review, warnings, resolutions };
}

/**
 * Removes the sections an update looked at that no longer cover a change, such as the section of code that was
 * added and then taken out again. The agent is asked to remove them, and sometimes leaves them in; their summary
 * would then show next to code that the change set does not touch. Their findings go to `resolutions`.
 */
function dropUnchanged(review: Review, plan: UpdatePlan, diffs: ReadonlyMap<string, FileDiff>, resolutions: Map<string, Resolution>): string[] {
	const messages: string[] = [];
	for (const c of review.categories) {
		c.sections = c.sections.filter((s) => {
			const diff = diffs.get(s.file);
			if (!plan.affected.has(s.id) || !diff || diff.binary || changedLines(diff, s.newRange, s.oldRange).changed > 0) {
				return true;
			}
			messages.push(`${s.file}: section "${s.title}" no longer covers a change and was removed.`);
			s.concerns?.forEach((k) => k.key && resolutions.set(k.key, { outcome: 'obsolete', reason: 'Its section no longer covers a change.' }));
			return false;
		});
	}
	review.categories = review.categories.filter((c) => c.sections.length > 0);
	return messages;
}

/**
 * Files whose HEAD version changed through commits since the review, in the root and in each submodule. Null when
 * the HEAD of the review is unknown.
 */
async function headChanges(repo: Workspace, review: Review): Promise<Set<string> | null> {
	const headChanged = new Set<string>();
	for (const { prefix, repo: part } of repo.parts()) {
		const before = prefix ? review.submoduleHeads?.[prefix.slice(0, -1)] : review.head;
		if (before === part.head) {
			continue;
		}
		if (!before || !part.head) {
			if (!prefix) {
				return null;
			}
			// A submodule new to the review: its files count as added anyway.
			continue;
		}
		try {
			const out = await part.git(['diff', '--name-only', '-z', '--no-renames', before, part.head], { readOnly: true });
			out.toString('utf8').split('\0').filter(Boolean).forEach((f) => headChanged.add(prefix + f));
		} catch {
			if (!prefix) {
				return null;
			}
		}
	}
	return headChanged;
}

/**
 * Lists the files whose review is out of date: files that entered or left the change set, and files whose
 * content changed. Returns null when the review cannot be updated incrementally (its HEAD is unknown).
 */
export async function reviewDelta(repo: Workspace, review: Review, changes: ChangeSet): Promise<UpdatedFile[] | null> {
	const current = new Set(changes.files.map((f) => f.path));
	const previous = new Set(review.files ?? Object.keys(review.fingerprints));
	const all = new Set([...current, ...previous, ...Object.keys(review.fingerprints)]);
	const headChanged = await headChanges(repo, review);
	if (!headChanged) {
		return null;
	}

	const fingerprints = await computeFingerprints(repo.root, all, changes.reviewed.fingerprints);
	const result: UpdatedFile[] = [];
	for (const file of [...all].sort()) {
		if (current.has(file) && !previous.has(file)) {
			result.push({ path: file, reason: 'added' });
		} else if (!current.has(file) && previous.has(file)) {
			result.push({ path: file, reason: 'removed', ...(headChanged.has(file) ? { headMoved: true } : {}) });
		} else if (fingerprints[file] !== review.fingerprints[file] || headChanged.has(file)) {
			result.push({ path: file, reason: 'modified', ...(headChanged.has(file) ? { headMoved: true } : {}) });
		}
	}
	return result;
}

/** Whether a session's own agent can fork it: its CLI was found and the folder it ran in still exists. */
function canFork(session: SessionCandidate, paths: AgentPaths): boolean {
	return !!paths[session.agent] && !!session.cwd && existsSync(session.cwd);
}

/**
 * Does work that writes or changes the review, and records in the history what came of it. A history that cannot
 * be written is a warning: the review itself is fine.
 */
export async function withHistory(repo: Workspace, dir: string | undefined, run: { kind: HistoryRun['kind']; message?: string }, work: () => Promise<GenerateResult>): Promise<GenerateResult> {
	if (!dir) {
		return work();
	}
	const problems: string[] = [];
	const attempt = async (step: () => Promise<void>) => {
		try {
			await step();
		} catch (e) {
			problems.push(`The review history could not be written: ${e instanceof Error ? e.message : String(e)}`);
		}
	};
	const before = await loadReview(repo.gitDir);
	if (before) {
		// Now, while the code it was written for is still at hand.
		await attempt(() => adoptReview(dir, repo, before));
	}
	const result = await work();
	if (!result.upToDate) {
		const isNew = before?.id !== result.review.id;
		if (before && isNew) {
			await attempt(async () => {
				const committed = repo.p4 ? null : await headChanges(repo, before);
				await closeReview(dir, before, (file) => !!committed?.has(file));
			});
		}
		await attempt(() => recordRun(dir, repo, result.review, { ...run, kind: isNew ? 'review' : run.kind }, result.resolutions));
	}
	result.warnings.push(...problems);
	return result;
}

const RUN_KINDS: Record<GenerateSource['kind'], HistoryRun['kind']> = { auto: 'review', fresh: 'review', session: 'review', update: 'update', passes: 'passes', reviewers: 'reviewers' };

/**
 * Runs `generateReview` as the one run over this review: another one, from the panel or the command line, is
 * refused while it lasts, and its progress shows in the panel wherever it was started. What it did goes to the
 * history.
 */
export async function runReview(repo: Workspace, options: GenerateOptions): Promise<GenerateResult> {
	let current: AgentRun | undefined;
	let cancelled = false;
	const run = await beginRun(repo.gitDir, () => {
		cancelled = true;
		current?.cancel();
	});
	try {
		return await withHistory(repo, options.historyDir, { kind: RUN_KINDS[options.source.kind], message: options.message }, () => generateReview(repo, {
			...options,
			onProgress: (p) => {
				run.progress(p);
				options.onProgress(p);
			},
			onStart: (agent) => {
				current = agent;
				options.onStart?.(agent);
				if (cancelled) {
					agent.cancel();
				}
			},
			onReview: async (review) => {
				run.showReview();
				await options.onReview?.(review);
			}
		}));
	} finally {
		run.end();
	}
}

/** Builds the change set, picks the context source, runs the agent and saves the review. */
export async function generateReview(repo: Workspace, options: GenerateOptions): Promise<GenerateResult> {
	const noChanges = () => new Error(repo.p4?.base === 'shelf' ? 'Nothing changed since the files were shelved.' : 'There are no changes to review.');
	if (options.source.kind !== 'update' && options.source.kind !== 'reviewers' && options.source.kind !== 'passes') {
		await options.chooseBase?.();
	}
	options.onProgress({ kind: 'status', message: 'Collecting changes…' });
	let changes = await buildChangeSet(repo);

	if (options.source.kind === 'reviewers') {
		return rerunReviewers(repo, changes, options);
	}
	if (options.source.kind === 'passes') {
		return rerunPasses(repo, changes, options, options.source.ids);
	}
	if (options.source.kind === 'update') {
		if (changes.files.length === 0) {
			throw noChanges();
		}
		const previous = await loadReview(repo.gitDir);
		const files = previous && (await reviewDelta(repo, previous, changes));
		if (previous && files) {
			return updateReview(repo, changes, previous, files, options);
		}
		options.onProgress({ kind: 'status', message: 'The review cannot be updated incrementally; generating a new one.' });
		if (await options.chooseBase?.()) {
			changes = await buildChangeSet(repo);
		}
	}
	if (changes.files.length === 0) {
		throw noChanges();
	}

	let newAgent = options.newAgent;
	let chosen: SessionCandidate | undefined;
	let candidates: SessionCandidate[] = [];
	if (options.source.kind === 'session') {
		chosen = options.source.session;
	} else {
		options.onProgress({ kind: 'status', message: 'Searching recent coding sessions…' });
		candidates = await findSessions(repo.root, changes.files.map((f) => f.path), options.sessionMaxAgeDays, addedLines(changes), {
			configDir: repo.agent.configDir,
			change: changes.p4?.change,
			cacheDir: options.sessionCacheDir
		});
		if (options.source.kind !== 'fresh' && options.chooseSession && candidates.length > 0) {
			const choice = await options.chooseSession(candidates);
			if (!choice) {
				throw new Error('Cancelled.');
			}
			if (typeof choice === 'string') {
				newAgent = choice;
			} else {
				chosen = choice;
			}
		} else if (options.source.kind !== 'fresh') {
			// Automatically, only a session that wrote some of the uncommitted code, unless the caller names one.
			const prefer = options.source.kind === 'auto' ? options.source.prefer : undefined;
			chosen = candidates.find((c) => c.sessionId === prefer) ?? candidates.find((c) => c.writtenLines > 0);
		}
	}
	// Its own agent forks the session, from the folder it ran in. Otherwise a new agent reads its transcript.
	const session = chosen && canFork(chosen, options.paths) ? chosen : undefined;
	const agent = session?.agent ?? availableAgent(newAgent, options.paths);
	if (chosen && !session) {
		// The chosen session's transcript goes first in the list the new agent reads.
		candidates = [chosen, ...candidates.filter((c) => c !== chosen)];
	}

	const setup = await loadReviewSetup(repo, changes.files.map((f) => f.path), options.message);
	const { guidance, reviewers } = setup;
	// With the passes off, the review checks for their kinds of problems itself, in the one turn it has.
	const passNote = options.passes === false ? passChecks(setup.passes, new Set(), true) : passesToFollow(setup.passes);
	const prompt = buildPrompt(repo.root, changes, session ? { kind: 'session' } : { kind: 'fresh', sessions: candidates }, guidance, passNote);
	options.onProgress({
		kind: 'status',
		message: session
			? `Forking session "${session.title || session.sessionId}"…`
			: chosen
				? `Starting a new ${AGENT_NAMES[agent]} agent that reads the ${AGENT_NAMES[chosen.agent]} session "${chosen.title || chosen.sessionId}"…`
				: `Starting a new ${AGENT_NAMES[agent]} review agent…`
	});

	const cwd = session?.cwd ?? repo.root;
	const run = runAgent({
		agent,
		paths: options.paths,
		cwd,
		repoRoot: repo.root,
		prompt: savePrompt(repo, prompt),
		model: options.models[agent],
		effort: effortOf(options.models, agent, !session),
		resumeSessionId: session?.sessionId,
		fork: true,
		...repo.agent,
		onProgress: options.onProgress
	});
	options.onStart?.(run);
	const result = await run.result;

	options.onProgress({ kind: 'status', message: 'Validating review…' });
	const parsed = await parseReview(repo, changes, result.output, {
		kind: session ? 'session' : 'fresh',
		sessionId: chosen?.sessionId,
		author: chosen && { agent: chosen.agent, model: await sessionModel(chosen.transcript) },
		agent,
		reviewSessionId: result.sessionId,
		reviewCwd: cwd,
		model: result.model ?? options.models[agent],
		costUsd: result.costUsd
	});
	parsed.warnings.push(...setup.warnings);
	await saveWithSnapshot(repo, changes, parsed.review);
	const passes = options.passes === false ? [] : setup.passes.filter((p) => p.enabled);
	const tasks = (options.reviewers ?? 'off') === 'off' ? [] : reviewerTasks(reviewers, changes);
	const incomplete = coverageGaps(parsed.review, changes).length > 0 || longSections(parsed.review, changes).length > 0;
	if (!incomplete && tasks.length === 0 && passes.length === 0) {
		return parsed;
	}

	// The reviewer can start reading while the review session fixes what it left, and then the code is checked
	// pass by pass. Findings appear as each pass finishes.
	await options.onReview?.(parsed.review);
	const follow = cancellable(options.onStart);
	let current = incomplete ? await repairReview(repo, changes, parsed, { ...options, onStart: follow.onStart }) : parsed;
	if (current.review !== parsed.review) {
		// Positions are in the files as of the first pass; its snapshot moves them along with later edits.
		await saveReview(repo.gitDir, current.review);
		await options.onReview?.(current.review);
	}
	if (!follow.cancelled()) {
		current = await runPasses(repo, changes, current, setup, passes, { ...options, onStart: follow.onStart });
	}
	if (tasks.length === 0 || follow.cancelled()) {
		return current;
	}
	options.onProgress({ kind: 'status', message: `Deep check: ${reviewerNames(tasks)}…` });
	const outcomes = await runReviewers(repo, changes, current.review, tasks, guidance, { paths: options.paths, models: options.models, agent, onProgress: options.onProgress, onStart: runGroup(follow.onStart) });
	return finishReviewers(repo, current, outcomes);
}

/**
 * Runs the given passes over a saved review, one after another, all in one session. After each, its findings
 * replace the ones it reported before and the review is saved and shown. A pass that fails is recorded with its
 * error and the next one runs; cancelling stops the passes.
 *
 * Which session, depends on who wrote the review. A new agent that wrote it runs the passes too, as further turns
 * of its session: it has read the code and is nobody's author. A fork of the coding session explains the code
 * best, but would check its own work, and carries the whole coding session along; a new agent is started for its
 * passes instead, one for all of them, which reads the review and the diff first. The same goes for a review
 * that has no session to continue, such as one written by the skill; there the new agent's session becomes the
 * review's, so that updates have a session to continue.
 */
async function runPasses(repo: Workspace, changes: ChangeSet, result: GenerateResult, setup: ReviewSetup, passes: readonly PassDef[], options: GenerateOptions): Promise<GenerateResult> {
	const { review, warnings } = result;
	const files = [...new Set([...changes.files.map((f) => f.path), ...review.categories.flatMap((c) => c.sections.map((s) => s.file))])];
	const first = review.source;
	const reviewAgent = first.agent ?? 'claude';
	// The session the passes run in, once there is one.
	let session: { agent: AgentKind; sessionId: string; cwd: string } | undefined;
	// Whether that session wrote the review, and whether it is the review's session, which later updates continue.
	let wrote = false;
	let adopted = !first.reviewSessionId;
	if (first.kind === 'fresh' && first.reviewSessionId && first.reviewCwd && existsSync(first.reviewCwd) && availableAgent(reviewAgent, options.paths) === reviewAgent) {
		session = { agent: reviewAgent, sessionId: first.reviewSessionId, cwd: first.reviewCwd };
		wrote = adopted = true;
	}
	for (const [i, pass] of passes.entries()) {
		const source = review.source;
		const started = Date.now();
		const start = async () => {
			const resume = session;
			const agent = resume?.agent ?? availableAgent(options.newAgent, options.paths);
			const cwd = resume?.cwd ?? repo.root;
			const prompt = buildPassPrompt(pass, changes, review, setup.guidance, resume ? { kind: wrote ? 'resumed' : 'continued' } : { kind: 'fresh', root: repo.root, reviewFile: reviewPath(repo.gitDir) });
			writeFileSync(path.join(reviewDir(repo.gitDir), `pass-${pass.id}.md`), prompt);
			options.onProgress({ kind: 'status', message: `Pass ${i + 1} of ${passes.length}: ${pass.name}${resume ? '' : `, in a new ${AGENT_NAMES[agent]} agent`}…` });
			const run = runAgent({
				agent,
				paths: options.paths,
				cwd,
				repoRoot: repo.root,
				prompt,
				model: options.models[agent],
				effort: effortOf(options.models, agent, true),
				resumeSessionId: resume?.sessionId,
				schema: PASS_SCHEMA,
				...repo.agent,
				onProgress: (p) => options.onProgress(p.kind === 'status' ? p : { kind: p.kind, message: `[${pass.name}] ${p.message}` })
			});
			options.onStart?.(run);
			return { result: await run.result, agent, cwd, resumed: resume };
		};
		const earlier = (review.passes ?? []).filter((p) => p.id !== pass.id);
		let record: PassRun = { id: pass.id, name: pass.name };
		try {
			let done: Awaited<ReturnType<typeof start>>;
			try {
				done = await start();
			} catch (e) {
				// The session may have been deleted; a new agent reads the review and takes over.
				if (!session || !isMissingSession(e)) {
					throw e;
				}
				adopted ||= wrote;
				wrote = false;
				session = undefined;
				done = await start();
			}
			const sourceId = passSource(pass.id);
			const { summary } = applyFindings(review, repo.root, { id: sourceId }, files, done.result.output);
			const found = findingsOf(review, sourceId);
			const sessionId = done.result.sessionId ?? done.resumed?.sessionId;
			// Without a session id the next pass cannot continue this one, and starts an agent of its own.
			session = sessionId ? { agent: done.agent, sessionId, cwd: done.cwd } : undefined;
			const costUsd = (source.costUsd ?? 0) + (done.result.costUsd ?? 0) || undefined;
			review.source = adopted ? { ...source, agent: done.agent, reviewSessionId: sessionId, reviewCwd: done.cwd, model: done.result.model ?? source.model, costUsd } : { ...source, costUsd };
			record = { ...record, findings: found.length, level: maxLevel(found), summary: summary || undefined, costUsd: done.result.costUsd, durationMs: Date.now() - started, sessionId };
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			if (message === 'Cancelled.') {
				break;
			}
			warnings.push(`The ${pass.name} pass failed: ${message.split('\n')[0]}`);
			record = { ...(review.passes?.find((p) => p.id === pass.id) ?? record), error: message.split('\n')[0] };
		}
		review.passes = [...earlier, record];
		await saveReview(repo.gitDir, review);
		await options.onReview?.(review);
	}
	return { review, warnings };
}

/** The current review, for work that adds to it instead of writing a new one. It has to describe the files as they are. */
async function currentReview(repo: Workspace, changes: ChangeSet, then: string): Promise<Review> {
	const review = await loadReview(repo.gitDir);
	if (!review) {
		throw new Error('There is no review yet. Generate one first.');
	}
	const delta = await reviewDelta(repo, review, changes);
	if (!delta || delta.length > 0) {
		throw new Error(`Files changed since the review was written. Update the review first; ${then}`);
	}
	return review;
}

/**
 * Runs passes again over the current review, in place of what they found before: all enabled ones, or the given
 * ones. For when their instructions changed, or a pass was added.
 */
async function rerunPasses(repo: Workspace, changes: ChangeSet, options: GenerateOptions, ids?: readonly string[]): Promise<GenerateResult> {
	const review = await currentReview(repo, changes, 'the update applies the checks of the passes to the edited code.');
	const setup = await loadReviewSetup(repo, changes.files.map((f) => f.path), options.message);
	const passes = setup.passes.filter((p) => (ids ? ids.includes(p.id) : p.enabled));
	if (passes.length === 0) {
		throw new Error('No pass is enabled. Enable one in the review setup.');
	}
	return runPasses(repo, changes, { review, warnings: [...setup.warnings] }, setup, passes, options);
}

/** Merges what the reviewer agents reported into the review and saves it. */
async function finishReviewers(repo: Workspace, result: GenerateResult, outcomes: Awaited<ReturnType<typeof runReviewers>>): Promise<GenerateResult> {
	if (outcomes.length > 0) {
		result.warnings.push(...applyReviewerOutcomes(result.review, repo.root, outcomes));
		await saveReview(repo.gitDir, result.review);
	}
	return result;
}

/**
 * Runs every reviewer agent again over the whole change set, in place of the findings they reported before:
 * for when their instructions changed. The review itself stays as it is, so it has to be up to date.
 */
async function rerunReviewers(repo: Workspace, changes: ChangeSet, options: GenerateOptions): Promise<GenerateResult> {
	const review = await currentReview(repo, changes, 'then run the deep check.');
	const { guidance, reviewers } = await loadReviewSetup(repo, changes.files.map((f) => f.path), options.message);
	const tasks = reviewerTasks(reviewers, changes);
	if (tasks.length === 0) {
		throw new Error('The reviewer config assigns no reviewer to the changed files.');
	}
	// Reviewers that no longer have files leave with their findings.
	const kept = new Set(tasks.map((t) => t.reviewer.id));
	for (const item of review.categories.flatMap((c) => [c, ...c.sections])) {
		const concerns = (item.concerns ?? []).filter((c) => !c.source || isPassSource(c.source) || kept.has(c.source));
		item.concerns = concerns.length > 0 ? concerns : undefined;
	}
	review.reviewers = undefined;
	options.onProgress({ kind: 'status', message: `Deep check: ${reviewerNames(tasks)}…` });
	const agent = availableAgent(review.source.agent ?? options.newAgent, options.paths);
	const outcomes = await runReviewers(repo, changes, review, tasks, guidance, { paths: options.paths, models: options.models, agent, onProgress: options.onProgress, onStart: runGroup(options.onStart) });
	return finishReviewers(repo, { review, warnings: [...reviewers.warnings] }, outcomes);
}

/**
 * Checks that the sections of a new review cover every changed line and read without scrolling. When they do
 * not, the review session continues with only those problems: it adds or extends sections for the uncovered
 * lines, and splits the long sections. Once: what is left after that stays for the reviewer. A failed pass
 * keeps the review as it is.
 */
export async function repairReview(repo: Workspace, changes: ChangeSet, parsed: GenerateResult, options: GenerateOptions): Promise<GenerateResult> {
	const { review, warnings } = parsed;
	const gaps = coverageGaps(review, changes);
	const long = longSections(review, changes);
	const source = review.source;
	if ((gaps.length === 0 && long.length === 0) || !source.reviewSessionId || !source.reviewCwd) {
		return parsed;
	}

	const files = new Set(gaps.map((g) => g.file)).size;
	const work = [long.length > 0 ? `splitting ${long.length} long section(s)` : '', gaps.length > 0 ? `covering ${gaps.length} change(s) the review missed, in ${files} file(s)` : '']
		.filter(Boolean)
		.join(' and ');
	options.onProgress({ kind: 'status', message: `${work[0].toUpperCase()}${work.slice(1)}…` });
	const repairFile = path.join(reviewDir(repo.gitDir), 'repair.md');
	writeFileSync(repairFile, renderRepair(review, gaps, long, changes));
	try {
		const reviewAgent = source.agent ?? 'claude';
		const agent = runAgent({
			agent: reviewAgent,
			paths: options.paths,
			cwd: source.reviewCwd,
			repoRoot: repo.root,
			prompt: buildRepairPrompt(repairFile, { gaps: gaps.length > 0, long: long.length > 0 }, vcsTerms(changes.p4)),
			model: options.models[reviewAgent],
			effort: effortOf(options.models, reviewAgent, source.kind === 'fresh'),
			resumeSessionId: source.reviewSessionId,
			schema: UPDATE_SCHEMA,
			...repo.agent,
			onProgress: options.onProgress
		});
		options.onStart?.(agent);
		const result = await agent.result;

		options.onProgress({ kind: 'status', message: 'Merging the changed sections…' });
		// Invalid entries are skipped; the lines they were meant to cover stay listed as uncovered.
		const merged = await mergeUpdate(review, result.output, new Set(), { head: repo.head, source, lineCount: lineCounter(repo) });
		merged.review.updatedAt = review.updatedAt;
		merged.review.source = {
			...source,
			reviewSessionId: result.sessionId ?? source.reviewSessionId,
			model: result.model ?? source.model,
			costUsd: (source.costUsd ?? 0) + (result.costUsd ?? 0)
		};
		warnings.push(...merged.errors, ...merged.warnings, ...snapSections(merged.review, changes.diffs));
		const left = coverageGaps(merged.review, changes).length;
		if (left > 0) {
			warnings.push(`${left} change(s) still have no section; they are listed under "Not covered by the review".`);
		}
		return { review: merged.review, warnings };
	} catch (e) {
		const reason = e instanceof Error ? e.message : String(e);
		return { review, warnings: [...warnings, `Fixing the first pass of the review failed (${reason}); the review is saved as that pass wrote it.`] };
	}
}

/**
 * Updates the review for the edits made since it was written, continuing the review agent's session when
 * possible. Only sections the edits touch, and edited code no section covers, go to the agent; the other
 * sections keep their text and move with the edits.
 */
async function updateReview(repo: Workspace, changes: ChangeSet, previous: Review, files: UpdatedFile[], options: GenerateOptions): Promise<GenerateResult> {
	// With a message, the findings are gone through even when no file changed: it may say why some do not hold.
	const discuss = !!options.message?.trim() && openFindings(previous).length > 0;
	if (files.length === 0 && !discuss) {
		options.onProgress({ kind: 'status', message: 'The review is up to date.' });
		return { review: previous, warnings: [], upToDate: true };
	}

	const plan = await planUpdate(repo, previous, files, changes);
	if (!needsAgent(plan) && !discuss) {
		options.onProgress({ kind: 'status', message: 'The edits touch no reviewed code; moving the sections along with them.' });
		return finishUpdate(repo, changes, plan, { categories: [] }, previous.source);
	}
	const updateFile = path.join(reviewDir(repo.gitDir), 'update.md');
	writeFileSync(updateFile, renderUpdate(plan, changes));
	const scope = [
		plan.affected.size > 0 ? `${plan.affected.size} section(s)` : '',
		plan.uncovered.length > 0 ? `${plan.uncovered.length} new edit(s)` : '',
		plan.wholeFiles.size > 0 ? `${plan.wholeFiles.size} whole file(s)` : ''
	]
		.filter(Boolean)
		.join(', ') || 'the open findings';

	const setup = await loadReviewSetup(repo, changes.files.map((f) => f.path), options.message);
	const { guidance, reviewers } = setup;
	// The passes whose instructions the review session has seen; it is told the others in full.
	const ran = new Set((previous.passes ?? []).filter((p) => !!p.sessionId && p.sessionId === previous.source.reviewSessionId).map((p) => p.id));
	const checks = (resume: boolean) => passChecks(setup.passes, resume ? ran : new Set());
	// The review's agent updates it; when its CLI is gone, the other one starts over from the review file.
	const agent = availableAgent(previous.source.agent ?? 'claude', options.paths);
	const run = async (resume: boolean) => {
		const cwd = resume ? previous.source.reviewCwd! : repo.root;
		const mode: UpdateMode = resume ? { kind: 'resumed' } : { kind: 'fresh' };
		options.onProgress({
			kind: 'status',
			message: `${resume ? 'Resuming the review session' : 'Starting a new review agent'} to review ${scope}…`
		});
		const updater = runAgent({
			agent,
			paths: options.paths,
			cwd,
			repoRoot: repo.root,
			prompt: savePrompt(repo, buildUpdatePrompt(repo.root, changes, reviewPath(repo.gitDir), updateFile, mode, guidance, checks(resume))),
			model: options.models[agent],
			effort: effortOf(options.models, agent, !resume || previous.source.kind === 'fresh'),
			resumeSessionId: resume ? previous.source.reviewSessionId : undefined,
			schema: UPDATE_SCHEMA,
			...repo.agent,
			onProgress: options.onProgress
		});
		options.onStart?.(updater);
		return { result: await updater.result, cwd };
	};

	const canResume =
		(previous.source.agent ?? 'claude') === agent && !!previous.source.reviewSessionId && !!previous.source.reviewCwd && existsSync(previous.source.reviewCwd);
	let outcome: Awaited<ReturnType<typeof run>>;
	let resumed = canResume;
	try {
		outcome = await run(canResume);
	} catch (e) {
		// The review session may have been deleted; a new agent can still update from the review file.
		if (!canResume || !isMissingSession(e)) {
			throw e;
		}
		resumed = false;
		outcome = await run(false);
	}

	options.onProgress({ kind: 'status', message: 'Merging the update…' });
	const { result, cwd } = outcome;
	const updated = await finishUpdate(repo, changes, plan, result.output, {
		...previous.source,
		agent,
		reviewSessionId: result.sessionId ?? (resumed ? previous.source.reviewSessionId : undefined),
		reviewCwd: cwd,
		model: result.model ?? options.models[agent] ?? (resumed ? previous.source.model : undefined),
		costUsd: (previous.source.costUsd ?? 0) + (result.costUsd ?? 0)
	}, new Set(setup.passes.filter((p) => p.enabled).map((p) => p.id)));
	updated.warnings.push(...setup.warnings);

	// With the deep check set to follow updates too, the reviewers check the files that changed again; each
	// continues its own session, which knows the rest.
	const edited = new Set(files.filter((f) => f.reason !== 'removed').map((f) => f.path));
	const tasks = (options.reviewers ?? 'off') === 'always' ? reviewerTasks(reviewers, changes, edited) : [];
	if (tasks.length === 0) {
		return updated;
	}
	await options.onReview?.(updated.review);
	options.onProgress({ kind: 'status', message: `Deep check of the edited files: ${reviewerNames(tasks)}…` });
	const outcomes = await runReviewers(repo, changes, updated.review, tasks, guidance, {
		paths: options.paths,
		models: options.models,
		agent,
		onProgress: options.onProgress,
		onStart: runGroup(options.onStart),
		update: { previous: previous.reviewers ?? [], updateFile }
	});
	return finishReviewers(repo, updated, outcomes);
}
