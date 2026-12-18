import { existsSync, writeFileSync } from 'fs';
import * as path from 'path';
import { AGENT_NAMES, AgentKind, AgentModels, AgentPaths, AgentProgress, AgentRun, availableAgent, isMissingSession, runAgent } from './agent';
import { addedLines, buildChangeSet, ChangeSet } from './changes';
import { snapSections } from './coverage';
import { buildPrompt, buildRepairPrompt, buildUpdatePrompt, UpdatedFile, UpdateMode } from './prompt';
import { coverageGaps, longSections, renderRepair } from './repair';
import { computeFingerprints, countFileLines, saveSnapshots, loadReview, mergeUpdate, normalizeReview, Review, reviewDir, reviewPath, saveReview, UPDATE_SCHEMA } from './review';
import { loadGuidance, ReviewGuidance } from './guidance';
import { applyReviewerOutcomes, assignFile, loadReviewerConfig, planReviewers, ReviewerConfig, ReviewerTask, runReviewers, Scrutiny } from './reviewers';
import { needsAgent, planUpdate, renderUpdate, UpdatePlan } from './update';
import { findSessions, SessionCandidate } from './sessions';
import { vcsTerms } from './vcs';
import { Workspace } from './workspace';

/** Keeps the last prompt sent to the agent next to the review, so the user can read it. */
function savePrompt(repo: Workspace, prompt: string): string {
	writeFileSync(path.join(reviewDir(repo.gitDir), 'prompt.md'), prompt);
	return prompt;
}

/** `reviewers` runs the reviewer agents again over the current review, without writing a new one. */
export type GenerateSource = { kind: 'auto' } | { kind: 'fresh' } | { kind: 'session'; session: SessionCandidate } | { kind: 'update' } | { kind: 'reviewers' };

/** When reviewer agents check the implementation: after new reviews and updates, after new reviews only, or never. */
export type ReviewerMode = 'always' | 'newReviews' | 'off';

export interface GenerateOptions {
	/** Defaults to 'always'. */
	reviewers?: ReviewerMode;
	paths: AgentPaths;
	/** The model of each agent. A review runs in the agent of the session it forks or the review it updates. */
	models: AgentModels;
	/** Agent of a review that continues no session: a new agent, or an update after the review's agent went missing. */
	newAgent: AgentKind;
	source: GenerateSource;
	sessionMaxAgeDays: number;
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
}

function lineCounter(repo: Workspace) {
	return (file: string) => countFileLines(repo.absPath(file));
}

/**
 * What reviews of a workspace go by: the review rules, and the reviewer config of its repositories with the
 * scrutiny it gives `files`.
 */
export async function loadReviewSetup(repo: Workspace, files: readonly string[]): Promise<{ guidance: ReviewGuidance; reviewers: ReviewerConfig }> {
	const reviewers = await loadReviewerConfig(repo.parts().map((p) => ({ prefix: p.prefix, root: p.repo.root })));
	const scrutiny = new Map<string, Scrutiny>();
	for (const file of files) {
		const level = assignFile(reviewers, file).scrutiny;
		if (level !== 'medium') {
			scrutiny.set(file, level);
		}
	}
	return { guidance: { ...(await loadGuidance(repo.root, files)), scrutiny }, reviewers };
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
	review.fingerprints = await computeFingerprints(repo.root, [...review.files, ...sectionFiles]);
	// Copies of all changed text files, so later updates can tell exactly what was edited since.
	const textFiles = changes.files.filter((f) => f.status !== 'binary' && f.status !== 'deleted').map((f) => f.path);
	await saveSnapshots(repo.gitDir, repo.root, [...sectionFiles, ...textFiles], review.fingerprints);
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

/** Merges raw update output into the planned base review and saves it. Throws when the output is unusable. */
export async function finishUpdate(repo: Workspace, changes: ChangeSet, plan: UpdatePlan, raw: unknown, source: Review['source']): Promise<GenerateResult> {
	const { review, errors, warnings } = await mergeUpdate(plan.base, raw, plan.wholeFiles, { head: repo.head, source, lineCount: lineCounter(repo) });
	if (errors.length > 0) {
		throw new Error(`The review update is invalid:\n${errors.join('\n')}`);
	}
	review.source = source;
	warnings.push(...snapSections(review, changes.diffs));
	await saveWithSnapshot(repo, changes, review);
	return { review, warnings };
}

/**
 * Lists the files whose review is out of date: files that entered or left the change set, and files whose
 * content changed. Returns null when the review cannot be updated incrementally (its HEAD is unknown).
 */
export async function reviewDelta(repo: Workspace, review: Review, changes: ChangeSet): Promise<UpdatedFile[] | null> {
	const current = new Set(changes.files.map((f) => f.path));
	const previous = new Set(review.files ?? Object.keys(review.fingerprints));
	const all = new Set([...current, ...previous, ...Object.keys(review.fingerprints)]);

	// Files whose HEAD version changed through commits, in the root and in each submodule.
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

	const fingerprints = await computeFingerprints(repo.root, all);
	const result: UpdatedFile[] = [];
	for (const file of [...all].sort()) {
		if (current.has(file) && !previous.has(file)) {
			result.push({ path: file, reason: 'added' });
		} else if (!current.has(file) && previous.has(file)) {
			result.push({ path: file, reason: 'removed' });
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

/** Builds the change set, picks the context source, runs the agent and saves the review. */
export async function generateReview(repo: Workspace, options: GenerateOptions): Promise<GenerateResult> {
	const noChanges = () => new Error(repo.p4?.base === 'shelf' ? 'Nothing changed since the files were shelved.' : 'There are no changes to review.');
	if (options.source.kind !== 'update' && options.source.kind !== 'reviewers') {
		await options.chooseBase?.();
	}
	options.onProgress({ kind: 'status', message: 'Collecting changes…' });
	let changes = await buildChangeSet(repo);

	if (options.source.kind === 'reviewers') {
		return rerunReviewers(repo, changes, options);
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
			change: changes.p4?.change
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
		} else if (options.source.kind !== 'fresh' && candidates[0]?.writtenLines > 0) {
			// Automatically, only a session that wrote some of the uncommitted code.
			chosen = candidates[0];
		}
	}
	// Its own agent forks the session, from the folder it ran in. Otherwise a new agent reads its transcript.
	const session = chosen && canFork(chosen, options.paths) ? chosen : undefined;
	const agent = session?.agent ?? availableAgent(newAgent, options.paths);
	if (chosen && !session) {
		// The chosen session's transcript goes first in the list the new agent reads.
		candidates = [chosen, ...candidates.filter((c) => c !== chosen)];
	}

	const { guidance, reviewers } = await loadReviewSetup(repo, changes.files.map((f) => f.path));
	const prompt = buildPrompt(repo.root, changes, session ? { kind: 'session' } : { kind: 'fresh', sessions: candidates }, guidance);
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
		agent,
		reviewSessionId: result.sessionId,
		reviewCwd: cwd,
		model: result.model ?? options.models[agent],
		costUsd: result.costUsd
	});
	parsed.warnings.push(...reviewers.warnings);
	await saveWithSnapshot(repo, changes, parsed.review);
	const tasks = (options.reviewers ?? 'always') === 'off' ? [] : reviewerTasks(reviewers, changes);
	const incomplete = coverageGaps(parsed.review, changes).length > 0 || longSections(parsed.review, changes).length > 0;
	if (!incomplete && tasks.length === 0) {
		return parsed;
	}

	// The reviewer can start on the first pass while the review session fixes what it left, and while the
	// reviewer agents check the implementation. They report by file and line, so they do not wait for the fixes.
	await options.onReview?.(parsed.review);
	const onStart = runGroup(options.onStart);
	if (tasks.length > 0) {
		options.onProgress({ kind: 'status', message: `Checking the implementation: ${reviewerNames(tasks)}…` });
	}
	const reviewing = runReviewers(repo, changes, parsed.review, tasks, guidance, { paths: options.paths, models: options.models, agent, onProgress: options.onProgress, onStart });
	const repaired = incomplete ? await repairReview(repo, changes, parsed, { ...options, onStart }) : parsed;
	if (repaired.review !== parsed.review) {
		// Positions are in the files as of the first pass; its snapshot moves them along with later edits.
		await saveReview(repo.gitDir, repaired.review);
		if (tasks.length > 0) {
			await options.onReview?.(repaired.review);
		}
	}
	return finishReviewers(repo, repaired, await reviewing);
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
	const review = await loadReview(repo.gitDir);
	if (!review) {
		throw new Error('There is no review yet. Generate one first.');
	}
	const delta = await reviewDelta(repo, review, changes);
	if (!delta || delta.length > 0) {
		throw new Error('Files changed since the review was written. Update the review first; that runs the reviewers too.');
	}
	const { guidance, reviewers } = await loadReviewSetup(repo, changes.files.map((f) => f.path));
	const tasks = reviewerTasks(reviewers, changes);
	if (tasks.length === 0) {
		throw new Error('The reviewer config assigns no reviewer to the changed files.');
	}
	// Reviewers that no longer have files leave with their findings.
	const kept = new Set(tasks.map((t) => t.reviewer.id));
	for (const item of review.categories.flatMap((c) => [c, ...c.sections])) {
		const concerns = (item.concerns ?? []).filter((c) => !c.source || kept.has(c.source));
		item.concerns = concerns.length > 0 ? concerns : undefined;
	}
	review.reviewers = undefined;
	options.onProgress({ kind: 'status', message: `Checking the implementation: ${reviewerNames(tasks)}…` });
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
	if (files.length === 0) {
		options.onProgress({ kind: 'status', message: 'The review is up to date.' });
		return { review: previous, warnings: [], upToDate: true };
	}

	const plan = await planUpdate(repo, previous, files, changes);
	if (!needsAgent(plan)) {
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
		.join(', ');

	const { guidance, reviewers } = await loadReviewSetup(repo, changes.files.map((f) => f.path));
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
			prompt: savePrompt(repo, buildUpdatePrompt(repo.root, changes, reviewPath(repo.gitDir), updateFile, mode, guidance)),
			model: options.models[agent],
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
	});
	updated.warnings.push(...reviewers.warnings);

	// The reviewers check the files that changed again; each continues its own session, which knows the rest.
	const edited = new Set(files.filter((f) => f.reason !== 'removed').map((f) => f.path));
	const tasks = (options.reviewers ?? 'always') === 'always' ? reviewerTasks(reviewers, changes, edited) : [];
	if (tasks.length === 0) {
		return updated;
	}
	await options.onReview?.(updated.review);
	options.onProgress({ kind: 'status', message: `Checking the edited files: ${reviewerNames(tasks)}…` });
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
