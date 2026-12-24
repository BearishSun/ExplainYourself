import { AgentKind, AgentModels, AgentPaths, AgentProgress, AgentRun, availableAgent, effortOf, isMissingSession, ReviewSession, runAgent } from './agent';
import { git, gitText } from './exec';
import { isStaged, isUnstaged, parseStatus } from './status';
import { AgentSetup } from './vcs';
import { listSubmodules } from './workspace';

/** How much of a commit a human reviewed; recorded at the end of the first line of its message. */
export type ReviewLevel = 'none' | 'arch' | 'partial' | 'full';

export const REVIEW_LEVELS: readonly { id: ReviewLevel; label: string; detail: string }[] = [
	{ id: 'full', label: 'Full', detail: 'Every change was read.' },
	{ id: 'partial', label: 'Partial', detail: 'The API and architecture, and part of the implementation.' },
	{ id: 'arch', label: 'Architecture', detail: 'Only the API and architecture; the implementation was left to the AI reviewers.' },
	{ id: 'none', label: 'None', detail: 'Nothing was read.' }
];

const REVIEW_TAG = /[ \t]*\[review:[^\]\n]*\]/gi;

/** A commit message without the review tag of its first line. */
export function stripReviewTag(message: string): string {
	const lines = message.replace(/\r\n/g, '\n').trim().split('\n');
	lines[0] = lines[0].replace(REVIEW_TAG, '').trimEnd();
	return lines.join('\n');
}

/** A commit message with "[review: <level>]" at the end of its first line, in place of a tag it has there. */
export function tagMessage(message: string, level: ReviewLevel): string {
	const lines = stripReviewTag(message).split('\n');
	lines[0] = `${lines[0]} [review: ${level}]`;
	return lines.join('\n');
}

export interface CommitFile {
	/** Relative to its repository. */
	path: string;
	/** Status letter as git prints it: A, M, D, R, C, T, U for a conflict, ? for an untracked file. */
	status: string;
}

/**
 * A submodule whose commit its parent records anew: the submodule gets a commit now, its new commit is staged
 * already, or it moved to another commit earlier and the parent has not staged that yet.
 */
export interface CommitPin {
	/** Path of the submodule in its parent. */
	path: string;
	reason: 'commit' | 'staged' | 'moved';
}

/** One repository of a commit: the root or an initialized submodule, at any depth. */
export interface CommitRepo {
	/** Path from the root with forward slashes; '' for the root. */
	path: string;
	root: string;
	branch: string | null;
	head: string | null;
	staged: CommitFile[];
	/** Files with changes that are not staged, untracked files included. They stay out of the commit. */
	unstaged: CommitFile[];
	pins: CommitPin[];
	/** Whether the commit creates a commit in this repository: it has staged files, or a submodule commit to record. */
	commits: boolean;
}

export interface CommitPlan {
	/** The root first, then the submodules by path. */
	repos: CommitRepo[];
}

function depth(repo: { path: string }): number {
	return repo.path ? repo.path.split('/').length : 0;
}

/**
 * Works out what a commit of the staged changes does in the repository at `root` and in each of its submodules:
 * every repository with staged files gets a commit, and so does every repository above one, to record the
 * submodule's new commit, whether that was staged or not.
 */
export async function planCommit(root: string): Promise<CommitPlan> {
	const paths = ['', ...(await listSubmodules(root)).filter((s) => s.initialized).map((s) => s.path)];
	const read = await Promise.all(
		paths.map(async (p) => {
			const dir = p ? `${root}/${p}` : root;
			const status = parseStatus(await git(dir, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'], { readOnly: true }));
			return { path: p, dir, status };
		})
	);
	/** The repository that holds a submodule: the one with the longest path above it. */
	const parentOf = (p: string) => paths.filter((q) => q && p.startsWith(`${q}/`)).sort((a, b) => b.length - a.length)[0] ?? '';
	const repos = new Map<string, CommitRepo>();
	// Submodules before the repositories that hold them, so each repository knows which of its submodules commit.
	for (const { path: p, dir, status } of [...read].sort((a, b) => depth(b) - depth(a))) {
		const files = status.entries.filter((e) => !e.submodule);
		const pins: CommitPin[] = [];
		for (const e of status.entries.filter((x) => !!x.submodule)) {
			const child = repos.get(p ? `${p}/${e.path}` : e.path);
			const reason = child?.commits ? 'commit' : e.x !== '.' ? 'staged' : e.submodule!.commitChanged ? 'moved' : undefined;
			if (reason) {
				pins.push({ path: e.path, reason });
			}
		}
		// A submodule that gets its first change now has no entry in its parent's status yet.
		for (const child of repos.values()) {
			const rel = p ? child.path.substring(p.length + 1) : child.path;
			if (child.path && parentOf(child.path) === p && child.commits && !pins.some((x) => x.path === rel)) {
				pins.push({ path: rel, reason: 'commit' });
			}
		}
		const staged = files.filter(isStaged).map((e) => ({ path: e.path, status: e.x }));
		repos.set(p, {
			path: p,
			root: dir,
			branch: status.branch,
			head: status.head,
			staged,
			unstaged: files.filter(isUnstaged).map((e) => ({ path: e.path, status: e.kind === 'untracked' ? '?' : e.kind === 'conflict' ? 'U' : e.y })),
			pins: pins.sort((a, b) => a.path.localeCompare(b.path)),
			commits: staged.length > 0 || pins.length > 0
		});
	}
	return { repos: paths.map((p) => repos.get(p)!) };
}

export interface CommitResult {
	/** Path of the repository from the root; '' for the root. */
	path: string;
	/** Abbreviated hash of the new commit. */
	commit?: string;
	error?: string;
}

/**
 * Commits the staged changes of the repository at `root` and of its submodules with one message, submodules
 * first, and records each submodule's new commit in its parent. Stops at the first repository that fails, so
 * that no parent records a state its submodule does not have; the results say how far it got.
 */
export async function commitStaged(root: string, message: string): Promise<CommitResult[]> {
	const plan = await planCommit(root);
	const results: CommitResult[] = [];
	for (const repo of [...plan.repos].sort((a, b) => depth(b) - depth(a) || a.path.localeCompare(b.path))) {
		if (!repo.commits) {
			continue;
		}
		try {
			const pins = repo.pins.filter((p) => p.reason !== 'staged').map((p) => p.path);
			if (pins.length > 0) {
				await git(repo.root, ['add', '--', ...pins]);
			}
			await git(repo.root, ['commit', '--cleanup=whitespace', '-F', '-'], { input: message.replace(/\r\n/g, '\n').trim() + '\n' });
			results.push({ path: repo.path, commit: (await gitText(repo.root, ['rev-parse', '--short', 'HEAD'])).trim() });
		} catch (e) {
			results.push({ path: repo.path, error: e instanceof Error ? e.message : String(e) });
			break;
		}
	}
	return results;
}

/** Longest commit message handed to the agent as a style sample. */
const MAX_SAMPLE_LENGTH = 800;

/**
 * Recent commit messages of the user in the given repositories, newest first, without review tags: what the
 * agent takes the style of a new message from. A repository where the user has few commits gives everyone's.
 */
export async function styleSamples(roots: readonly string[], limit = 30): Promise<string[]> {
	const perRepo = Math.max(10, Math.ceil(limit / Math.max(1, roots.length)));
	const samples: string[] = [];
	for (const root of roots) {
		const log = async (author?: string) => {
			try {
				const out = await gitText(root, ['log', '-n', String(perRepo), '--no-merges', '--format=%B%x00', ...(author ? ['--fixed-strings', `--author=${author}`] : [])], { readOnly: true });
				return out.split('\0').map((m) => m.trim()).filter(Boolean);
			} catch {
				// No commits yet.
				return [];
			}
		};
		const email = (await gitText(root, ['config', 'user.email'], { readOnly: true, okCodes: [0, 1] })).trim();
		let messages = email ? await log(email) : [];
		if (messages.length < 5) {
			messages = await log();
		}
		for (const m of messages) {
			const text = stripReviewTag(m);
			const sample = text.length > MAX_SAMPLE_LENGTH ? `${text.substring(0, MAX_SAMPLE_LENGTH)}…` : text;
			if (!samples.includes(sample)) {
				samples.push(sample);
			}
		}
	}
	return samples.slice(0, limit);
}

export interface CommitMessageRequest {
	/** The repositories that get a commit, with the lines of `git diff --cached --numstat` of each. */
	repos: { path: string; root: string; files: string[]; pins: string[] }[];
	samples: string[];
	/** Whether changes stay behind unstaged, so that the commit holds only part of the change set. */
	partial: boolean;
}

/** Collects what the agent needs to write the message for the commit `plan` describes. */
export async function commitMessageRequest(plan: CommitPlan): Promise<CommitMessageRequest> {
	const committing = plan.repos.filter((r) => r.commits);
	const repos = await Promise.all(
		committing.map(async (r) => {
			const stat = await gitText(r.root, ['diff', '--cached', '--numstat', '--no-renames'], { readOnly: true });
			const files = stat
				.split('\n')
				.filter(Boolean)
				.map((l) => {
					const [added, removed, ...name] = l.split('\t');
					return `+${added} -${removed} ${name.join('\t')}`;
				});
			return { path: r.path, root: r.root, files, pins: r.pins.map((p) => p.path) };
		})
	);
	return { repos, samples: await styleSamples(committing.map((r) => r.root)), partial: plan.repos.some((r) => r.unstaged.length > 0) };
}

export const COMMIT_MESSAGE_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['message'],
	properties: {
		message: { type: 'string', description: 'The complete commit message: the first line, and further lines when the style of the history has them.' }
	}
} as const;

/** Most staged files listed per repository; the agent reads the rest with git. */
const MAX_LISTED_FILES = 80;

/** Prompt asking for a commit message. `resumed` when the agent reviewed the change set in this session. */
export function buildCommitPrompt(request: CommitMessageRequest, resumed: boolean): string {
	const repos = request.repos
		.map((r) => {
			const listed = r.files.slice(0, MAX_LISTED_FILES).map((f) => `  ${f}`);
			if (r.files.length > MAX_LISTED_FILES) {
				listed.push(`  … and ${r.files.length - MAX_LISTED_FILES} more`);
			}
			const pins = r.pins.length > 0 ? `\n  Also records the new commit of the submodule${r.pins.length === 1 ? '' : 's'} ${r.pins.map((p) => `\`${p}\``).join(', ')}.` : '';
			return `- ${r.path ? `Submodule \`${r.path}\`` : 'The root repository'} (\`${r.root}\`), ${r.files.length} staged file(s):\n${listed.join('\n')}${pins}`;
		})
		.join('\n');
	const several = request.repos.length > 1;
	const show = `\`git diff --cached\` shows the staged changes${several ? ' of the root repository, and `git -C "<path>" diff --cached` those of a submodule' : ''}`;
	const scope = request.partial
		? `Only part of the changes is staged; the rest stays uncommitted. Describe only what is staged: ${show}.`
		: resumed
			? `Everything is staged. The code may have changed since you reviewed it; ${show}.`
			: `Read them before you write: ${show}.`;
	const style =
		request.samples.length > 0
			? `The message must read as if the author wrote it. These are their recent commit messages, newest first, separated by lines of "---":

${request.samples.join('\n---\n')}

Match them: how the first line starts (such as a category word and a colon), its tense, capitalization and punctuation, how long and how detailed it is, and whether and how further lines follow it (a blank line, a list, an indent). Where their messages are a single line, write a single line.`
			: 'The repository has no commits to take a style from. Write one line in the imperative, at most 72 characters, and a body after a blank line only when the change needs explaining.';
	return `${resumed ? 'The reviewer is about to commit the changes you reviewed in this session. Write the commit message.' : 'Write the commit message for the changes that are staged for commit.'}

## What is committed
${several ? 'One commit per repository, all with the same message:' : 'One commit:'}
${repos}
${scope}

## Style
${style}

## Rules
- Say what the change does as a whole, for someone who reads the history later. Do not list files.${several ? '\n- The same message goes into every repository, so it has to make sense in each of them.' : ''}
- Do not mention the review. Add no tags in brackets, trailers, sign-offs or co-author lines.
- Do not modify any files, and do not commit.

## Output
Return the message as structured output matching the provided JSON schema.
`;
}

export interface CommitMessageOptions {
	paths: AgentPaths;
	models: AgentModels;
	/** Agent to start when there is no review session to continue. */
	newAgent: AgentKind;
	repoRoot: string;
	/** The review session to continue, when it still exists; otherwise a new agent reads the staged changes. */
	session?: ReviewSession;
	agent?: AgentSetup;
	onProgress?: (p: AgentProgress) => void;
	onStart?: (run: AgentRun) => void;
}

/** The message an agent returned, without a review tag or a code fence around it. */
export function parseCommitMessage(raw: unknown): string {
	const message = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>).message : undefined) ?? '';
	const text = typeof message === 'string' ? message.replace(/^```[a-z]*\n([\s\S]*?)\n```$/i, '$1').trim() : '';
	if (!text) {
		throw new Error('The agent returned no commit message.');
	}
	return stripReviewTag(text);
}

/** Asks the agent for a commit message in the style of the history. Continues the review session when it still exists. */
export async function suggestCommitMessage(request: CommitMessageRequest, options: CommitMessageOptions): Promise<{ message: string; sessionId?: string; costUsd?: number }> {
	const session = options.session && options.paths[options.session.agent] ? options.session : undefined;
	const kind = session?.agent ?? availableAgent(options.newAgent, options.paths);
	const run = async (resume: boolean) => {
		const agent = runAgent({
			agent: kind,
			paths: options.paths,
			cwd: resume ? session!.cwd : options.repoRoot,
			repoRoot: options.repoRoot,
			prompt: buildCommitPrompt(request, resume),
			model: options.models[kind],
			effort: effortOf(options.models, kind, !resume || session!.isNew),
			resumeSessionId: resume ? session!.id : undefined,
			schema: COMMIT_MESSAGE_SCHEMA,
			...options.agent,
			onProgress: options.onProgress
		});
		options.onStart?.(agent);
		return agent.result;
	};

	let result;
	try {
		result = await run(!!session);
	} catch (e) {
		// The review session may have been deleted; a new agent can still read the staged changes.
		if (!session || !isMissingSession(e)) {
			throw e;
		}
		result = await run(false);
	}
	return { message: parseCommitMessage(result.output), sessionId: result.sessionId, costUsd: result.costUsd };
}
