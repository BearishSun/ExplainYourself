import { createReadStream, existsSync, readFileSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createInterface } from 'readline';
import type { AgentKind } from './agent';
import { codexHome, codexSessionsDir } from './codex';

/** A Claude Code or Codex session transcript that edited files of the change set. */
export interface SessionCandidate {
	/** The CLI that ran the session; only that CLI can fork it. */
	agent: AgentKind;
	sessionId: string;
	transcript: string;
	/** Working directory the session ran in; needed to resume it. */
	cwd: string | null;
	title: string;
	lastActive: Date;
	/** Changed files (repo-relative) that the session edited, with edit counts. */
	editedFiles: Record<string, number>;
	/** Lines added by the change set that the session wrote: how much of the uncommitted code is its work. */
	writtenLines: number;
	/** When the session last edited a changed file. */
	lastEdit: Date | null;
	/** Whether the session ran p4 commands naming the changelist under review. */
	mentionsChange: boolean;
}

/** Lines added by the change set, per repo-relative file, in the form `addedLineKey` gives. */
export type AddedLines = ReadonlyMap<string, ReadonlySet<string>>;

/** Added lines long enough to tell where they came from when found outside their file, by key, with their file. */
type DistinctiveLines = ReadonlyMap<string, string>;
const DISTINCTIVE_LENGTH = 16;

/** Key of a line for matching what a session wrote against the change set; null for lines too common to tell. */
export function addedLineKey(text: string): string | null {
	const t = text.trim();
	return t.length >= 4 && /\w/.test(t) ? t : null;
}

/** The text an edit tool call writes to its file. */
function writtenText(input: Record<string, unknown>): string {
	const text = (v: unknown) => (typeof v === 'string' ? v : '');
	const edits = Array.isArray(input.edits) ? input.edits.map((e) => text((e as Record<string, unknown>)?.new_string)) : [];
	return [text(input.content), text(input.new_string), text(input.new_source), ...edits].join('\n');
}

export function claudeConfigDir(): string {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * Claude Code config dir of a repository. `<root>/.claude/profile` can name a profile, kept in
 * `~/.claude-<name>`; without the file, or when that folder does not exist, the default config dir.
 */
export function claudeConfigDirFor(root: string): string {
	try {
		const name = readFileSync(path.join(root, '.claude', 'profile'), 'utf8').trim();
		const dir = path.join(os.homedir(), `.claude-${name}`);
		if (/^[\w.-]+$/.test(name) && existsSync(dir)) {
			return dir;
		}
	} catch {
		// No profile file.
	}
	return claudeConfigDir();
}

/** Display name of a Claude Code config dir: "default" for `~/.claude`, `<name>` for `~/.claude-<name>`, else the path. */
export function claudeProfileName(configDir: string): string {
	const name = path.basename(configDir);
	return name === '.claude' ? 'default' : /^\.claude-[\w.-]+$/.test(name) ? name.slice('.claude-'.length) : configDir;
}

export function claudeProjectsDir(configDir = claudeConfigDir()): string {
	return path.join(configDir, 'projects');
}

/** Name of the sessions the review agent runs in. */
export const REVIEW_SESSION_NAME = 'ExplainYourself review';
/** First words of every review prompt, also of review sessions started before they were named. */
export const REVIEW_PROMPT_START = 'You are preparing a guided code review.';

const FILE_PATH = /"(?:file_path|notebook_path)":"((?:[^"\\]|\\.)*)"/g;
const EDIT_TOOLS = /"name":"(?:Edit|Write|MultiEdit|NotebookEdit)"/;
const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = /"name":"(?:Bash|PowerShell)"/;
const SHELL_TOOL_NAMES = new Set(['Bash', 'PowerShell']);

function normalize(p: string): string {
	const resolved = path.resolve(p);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function firstUserText(event: Record<string, unknown>): string | null {
	const message = event.message as { content?: unknown } | undefined;
	const content = message?.content;
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content)) {
		const text = content.find((c) => c && (c as { type?: string }).type === 'text') as { text?: string } | undefined;
		return text?.text ?? null;
	}
	return null;
}

/** True for a line that is a review prompt sent to the review agent, not one shown in a tool result. */
function isReviewPrompt(line: string): boolean {
	try {
		const event = JSON.parse(line) as Record<string, unknown>;
		return event.type === 'user' && !!firstUserText(event)?.startsWith(REVIEW_PROMPT_START);
	} catch {
		return false;
	}
}

/**
 * Maps a path a session edited to the changed file it may be, or undefined. `byName` marks a file elsewhere
 * that only shares the changed file's name, such as a draft written to a scratch folder and copied in later.
 */
type FileResolver = (target: string) => { rel: string; byName: boolean } | undefined;

/** Edits a session made to changed files: edit counts, the added lines it wrote, and when it last edited. */
class EditLog {
	readonly editedFiles: Record<string, number> = {};
	readonly written = new Set<string>();
	lastEdit: Date | null = null;
	mentionsChange = false;

	constructor(
		private readonly resolve: FileResolver,
		private readonly added: AddedLines,
		private readonly distinctive: DistinctiveLines,
		private readonly change: RegExp | null
	) {}

	/**
	 * Records the edits of one transcript line, when it is an assistant message with edit or shell tool calls.
	 * Edits of changed files count the added lines they write. Edits of other files, such as a script that
	 * generates code or a draft copied in later, and shell commands count the distinctive added lines they hold.
	 */
	record(line: string): void {
		// Only assistant tool calls; other events repeat the same input.
		if (!line.startsWith('{"parentUuid"') && !line.includes('"type":"assistant"')) {
			return;
		}
		if (!line.includes('"type":"tool_use"') || !(EDIT_TOOLS.test(line) || SHELL_TOOLS.test(line))) {
			return;
		}
		let event: { timestamp?: string; message?: { content?: unknown } };
		try {
			event = JSON.parse(line);
		} catch {
			return;
		}
		const at = event.timestamp ? new Date(event.timestamp) : null;
		const blocks = Array.isArray(event.message?.content) ? (event.message!.content as Record<string, unknown>[]) : [];
		for (const block of blocks) {
			if (block?.type !== 'tool_use' || !block.input || typeof block.input !== 'object') {
				continue;
			}
			const input = block.input as Record<string, unknown>;
			if (SHELL_TOOL_NAMES.has(String(block.name))) {
				this.shell(typeof input.command === 'string' ? input.command : '', at);
			} else if (EDIT_TOOL_NAMES.has(String(block.name))) {
				const target = input.file_path ?? input.notebook_path;
				this.write(typeof target === 'string' ? target : '', writtenText(input), at);
			}
		}
	}

	/** Records a shell command: it may name the changelist, or write code, such as through a script or a here-string. */
	shell(command: string, at: Date | null): void {
		if (this.change && /\bp4\b/.test(command) && this.change.test(command)) {
			this.mentionsChange = true;
		}
		this.matchAnywhere(command, at);
	}

	/** Records an edit that wrote `text` to `target`. */
	write(target: string, text: string, at: Date | null): void {
		const match = target ? this.resolve(target) : undefined;
		if (!match || match.byName) {
			// Not a changed file, or one that only shares its name: what it holds decides.
			this.matchAnywhere(text, at);
			return;
		}
		const lines = this.added.get(match.rel);
		for (const l of lines ? text.split('\n') : []) {
			const key = addedLineKey(l);
			if (key && lines!.has(key)) {
				this.written.add(`${match.rel}\0${key}`);
			}
		}
		this.edited(match.rel, at);
	}

	/** Counts the distinctive added lines that `text` holds, for the files they belong to. */
	private matchAnywhere(text: string, at: Date | null): void {
		const files = new Set<string>();
		for (const l of text.split('\n')) {
			const key = addedLineKey(l);
			const rel = key ? this.distinctive.get(key) : undefined;
			if (rel) {
				this.written.add(`${rel}\0${key}`);
				files.add(rel);
			}
		}
		files.forEach((rel) => this.edited(rel, at));
	}

	private edited(rel: string, at: Date | null): void {
		this.editedFiles[rel] = (this.editedFiles[rel] ?? 0) + 1;
		if (at && !isNaN(at.getTime()) && (!this.lastEdit || at > this.lastEdit)) {
			this.lastEdit = at;
		}
	}
}

/**
 * Resolves edited paths to changed files: paths inside the repository directly, and paths elsewhere, such as
 * a copy of the repository or a worktree, by the longest matching tail of directory and file names.
 */
function fileResolver(root: string, changedFiles: string[]): FileResolver {
	const rootPrefix = normalize(root) + path.sep;
	const changed = new Map(changedFiles.map((f) => [normalize(path.join(root, f)), f]));
	const byName = new Map<string, { rel: string; parts: string[] }[]>();
	for (const [abs, rel] of changed) {
		const parts = abs.slice(rootPrefix.length).split(path.sep);
		const name = parts[parts.length - 1];
		byName.set(name, [...(byName.get(name) ?? []), { rel, parts }]);
	}
	return (target) => {
		const abs = normalize(target);
		if (abs.startsWith(rootPrefix)) {
			const rel = changed.get(abs);
			return rel !== undefined ? { rel, byName: false } : undefined;
		}
		const parts = abs.split(path.sep);
		let best: { rel: string; tail: number } | undefined;
		for (const c of byName.get(parts[parts.length - 1]) ?? []) {
			let tail = 0;
			while (tail < c.parts.length && tail < parts.length && c.parts[c.parts.length - 1 - tail] === parts[parts.length - 1 - tail]) {
				tail++;
			}
			if (tail > (best?.tail ?? 0)) {
				best = { rel: c.rel, tail };
			}
		}
		return best && { rel: best.rel, byName: best.tail < 2 };
	};
}

/** Transcripts of the subagents a session ran; their edits count as the session's. */
async function subagentTranscripts(file: string): Promise<string[]> {
	const dir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
	try {
		return (await fs.readdir(dir)).filter((e) => e.endsWith('.jsonl')).map((e) => path.join(dir, e));
	} catch {
		return [];
	}
}

/**
 * Reads a transcript: where it ran, its title, the changed files it and its subagents edited, and which of the
 * added lines they wrote. Returns null for sessions that edited none of the files, and for review sessions:
 * they are forks of the coding session, so they hold the same edits, and forking one would hand the new
 * review agent the previous reviews.
 */
async function scanTranscript(
	file: string,
	resolve: FileResolver,
	added: AddedLines,
	distinctive: DistinctiveLines,
	change: RegExp | null
): Promise<Omit<SessionCandidate, 'lastActive' | 'transcript'> | null> {
	const edits = new EditLog(resolve, added, distinctive, change);
	let cwd: string | null = null;
	let title = '';
	let customTitle = '';
	let userEventsLeft = 50;

	const input = createReadStream(file, { encoding: 'utf8' });
	const lines = createInterface({ input, crlfDelay: Infinity });
	for await (const line of lines) {
		if (line.includes(`"customTitle":"${REVIEW_SESSION_NAME}"`) || (line.includes(REVIEW_PROMPT_START) && isReviewPrompt(line))) {
			input.destroy();
			return null;
		}
		if ((!cwd || !title) && userEventsLeft > 0) {
			if (line.includes('"cwd"') || line.includes('"type":"user"')) {
				userEventsLeft--;
				try {
					const event = JSON.parse(line) as Record<string, unknown>;
					cwd ??= typeof event.cwd === 'string' ? event.cwd : null;
					if (!title && event.type === 'user' && !event.isMeta) {
						const text = firstUserText(event);
						if (text && !text.startsWith('<')) {
							title = text.replace(/\s+/g, ' ').trim().substring(0, 160);
						}
					}
				} catch {
					// Partial or malformed line.
				}
			}
		}

		if (line.includes('"custom-title"') || line.includes('"type":"summary"')) {
			const m = /"(?:customTitle|summary)":"((?:[^"\\]|\\.)*)"/.exec(line);
			if (m) {
				customTitle = JSON.parse(`"${m[1]}"`);
			}
		}

		edits.record(line);
	}

	for (const sub of await subagentTranscripts(file)) {
		const subLines = createInterface({ input: createReadStream(sub, { encoding: 'utf8' }), crlfDelay: Infinity });
		for await (const line of subLines) {
			edits.record(line);
		}
	}

	if (Object.keys(edits.editedFiles).length === 0) {
		return null;
	}
	return {
		agent: 'claude',
		sessionId: path.basename(file, '.jsonl'),
		cwd,
		title: customTitle || title,
		editedFiles: edits.editedFiles,
		writtenLines: edits.written.size,
		lastEdit: edits.lastEdit,
		mentionsChange: edits.mentionsChange
	};
}

/** Text of a Codex message: its text parts, joined. */
function codexText(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	return Array.isArray(content)
		? content
				.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
				.filter(Boolean)
				.join('\n')
		: '';
}

/**
 * The text a Codex file change writes: the content of an added file, or the added lines of a unified diff.
 * Newer CLIs record `{ type: 'add', content }` and `{ type: 'update', unified_diff }`, older ones `{ add: { content } }`
 * and `{ update: { unified_diff } }`.
 */
function codexChangeText(change: Record<string, unknown>): string {
	const add = (change.type === 'add' ? change : change.add) as { content?: unknown } | undefined;
	if (typeof add?.content === 'string') {
		return add.content;
	}
	const update = (change.type === 'update' ? change : change.update) as { unified_diff?: unknown } | undefined;
	if (typeof update?.unified_diff !== 'string') {
		return '';
	}
	return update.unified_diff
		.split('\n')
		.filter((l) => l.startsWith('+') && !l.startsWith('+++'))
		.map((l) => l.slice(1))
		.join('\n');
}

/** The files an `apply_patch` patch adds or updates, with the lines it adds to each. */
export function patchWrites(patch: string): { file: string; text: string }[] {
	const writes: { file: string; lines: string[] }[] = [];
	let current: { file: string; lines: string[] } | undefined;
	for (const line of patch.split(/\r?\n/)) {
		const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line.trim());
		if (header) {
			current = header[1] === 'Delete' ? undefined : { file: header[2].trim(), lines: [] };
			current && writes.push(current);
		} else if (current && line.startsWith('+')) {
			current.lines.push(line.slice(1));
		}
	}
	return writes.map((w) => ({ file: w.file, text: w.lines.join('\n') }));
}

/** Shell tools of older Codex CLIs, whose call arguments hold the command. */
const CODEX_SHELL_TOOLS = new Set(['shell', 'local_shell', 'shell_command', 'exec_command', 'container.exec']);

/**
 * Thread names Codex gave its sessions, by session id, from `session_index.jsonl`; the last name of a session wins.
 */
async function codexThreadNames(home: string): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	try {
		const lines = createInterface({ input: createReadStream(path.join(home, 'session_index.jsonl'), { encoding: 'utf8' }), crlfDelay: Infinity });
		for await (const line of lines) {
			try {
				const e = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
				if (typeof e.id === 'string' && typeof e.thread_name === 'string' && e.thread_name) {
					names.set(e.id, e.thread_name);
				}
			} catch {
				// Partial line.
			}
		}
	} catch {
		// No index.
	}
	return names;
}

/**
 * Reads a Codex session transcript (a rollout file): where it ran, its title, and the changed files it edited,
 * as `scanTranscript` does for Claude Code. Edits come from the file changes Codex records; transcripts of older
 * CLIs that record none count the patches of their `apply_patch` calls instead. Returns null for sessions that
 * edited none of the files, for review sessions, and for Codex's own approval reviewers.
 */
async function scanCodexTranscript(
	file: string,
	threadNames: ReadonlyMap<string, string>,
	resolve: FileResolver,
	added: AddedLines,
	distinctive: DistinctiveLines,
	change: RegExp | null
): Promise<Omit<SessionCandidate, 'lastActive' | 'transcript'> | null> {
	const edits = new EditLog(resolve, added, distinctive, change);
	let sessionId = '';
	let cwd: string | null = null;
	let title = '';
	let structured = false;
	const fallback: { kind: 'patch' | 'shell'; text: string; at: Date | null }[] = [];
	const inCwd = (p: string) => (cwd && !path.isAbsolute(p) ? path.join(cwd, p) : p);

	const input = createReadStream(file, { encoding: 'utf8' });
	const lines = createInterface({ input, crlfDelay: Infinity });
	for await (const line of lines) {
		const relevant =
			line.includes('"session_meta"') ||
			line.includes('"UserMessage"') ||
			line.includes('"user_message"') ||
			line.includes('"FileChange"') ||
			line.includes('"CommandExecution"') ||
			line.includes('"patch_apply_begin"') ||
			line.includes('_call"') ||
			line.includes(REVIEW_PROMPT_START);
		if (!relevant) {
			continue;
		}
		let event: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		const p = event.payload ?? {};
		const at = event.timestamp ? new Date(event.timestamp) : null;
		const item = (p.item ?? {}) as Record<string, unknown>;

		if (event.type === 'session_meta') {
			// Codex's approval reviewers read the patches they judge; they are not coding sessions.
			if (JSON.stringify(p.source ?? '').includes('guardian')) {
				input.destroy();
				return null;
			}
			sessionId = typeof p.id === 'string' ? p.id : sessionId;
			cwd = typeof p.cwd === 'string' ? p.cwd : cwd;
			continue;
		}

		const userText =
			p.type === 'item_completed' && item.type === 'UserMessage'
				? codexText(item.content)
				: p.type === 'user_message'
					? codexText(p.message)
					: p.type === 'message' && p.role === 'user'
						? codexText(p.content)
						: null;
		if (userText !== null) {
			if (userText.startsWith(REVIEW_PROMPT_START)) {
				input.destroy();
				return null;
			}
			// Messages of the message type also hold the instructions and environment Codex sends along.
			if (!title && p.type !== 'message' && userText.trim()) {
				title = userText.replace(/\s+/g, ' ').trim().substring(0, 160);
			}
			continue;
		}

		const changes = (p.type === 'item_completed' && item.type === 'FileChange' ? item.changes : p.type === 'patch_apply_begin' ? p.changes : undefined) as
			| Record<string, Record<string, unknown>>
			| undefined;
		if (changes && typeof changes === 'object') {
			structured = true;
			for (const [target, c] of Object.entries(changes)) {
				const text = c && typeof c === 'object' ? codexChangeText(c) : '';
				const moved = c && typeof c === 'object' ? ((c.move_path ?? (c.update as { move_path?: unknown } | undefined)?.move_path) as unknown) : undefined;
				edits.write(inCwd(typeof moved === 'string' && moved ? moved : target), text, at);
			}
			continue;
		}
		if (p.type === 'item_completed' && item.type === 'CommandExecution' && typeof item.command === 'string') {
			structured = true;
			edits.shell(item.command, at);
			continue;
		}
		if (event.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call')) {
			const name = String(p.name ?? '');
			const args = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : '';
			if (name === 'apply_patch') {
				let patch = args;
				try {
					patch = String((JSON.parse(args) as { input?: unknown }).input ?? args);
				} catch {
					// A freeform patch.
				}
				fallback.push({ kind: 'patch', text: patch, at });
			} else if (CODEX_SHELL_TOOLS.has(name)) {
				fallback.push({ kind: 'shell', text: args, at });
			}
		}
	}

	// Older transcripts record only the tool calls.
	if (!structured) {
		for (const f of fallback) {
			if (f.kind === 'shell') {
				edits.shell(f.text, f.at);
			} else {
				patchWrites(f.text).forEach((w) => edits.write(inCwd(w.file), w.text, f.at));
			}
		}
	}

	if (Object.keys(edits.editedFiles).length === 0) {
		return null;
	}
	sessionId ||= /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file)?.[1] ?? path.basename(file, '.jsonl');
	return {
		agent: 'codex',
		sessionId,
		cwd,
		title: threadNames.get(sessionId) || title,
		editedFiles: edits.editedFiles,
		writtenLines: edits.written.size,
		lastEdit: edits.lastEdit,
		mentionsChange: edits.mentionsChange
	};
}

/** The `.jsonl` files under `dir` changed since `cutoff`, `depth` folder levels down. */
async function recentTranscripts(dir: string, depth: number, cutoff: number): Promise<{ file: string; mtime: Date }[]> {
	let entries: import('fs').Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const found: { file: string; mtime: Date }[] = [];
	for (const e of entries) {
		const full = path.join(dir, e.name);
		if (e.isDirectory() && depth > 0) {
			found.push(...(await recentTranscripts(full, depth - 1, cutoff)));
		} else if (e.isFile() && e.name.endsWith('.jsonl') && depth === 0) {
			try {
				const st = await fs.stat(full);
				if (st.mtimeMs >= cutoff) {
					found.push({ file: full, mtime: st.mtime });
				}
			} catch {
				// Removed while scanning.
			}
		}
	}
	return found;
}

export interface FindSessionsOptions {
	/** Claude Code config dir to search. Defaults to the repository's profile. */
	configDir?: string;
	/** Codex home to search. Defaults to `$CODEX_HOME` or `~/.codex`. */
	codexHome?: string;
	/** Perforce changelist under review; sessions that ran p4 commands naming it rank first among equals. */
	change?: string;
}

/**
 * Finds recent Claude Code and Codex sessions that edited files in the change set, leaving out review sessions.
 * Sessions are ranked by how many of the `added` lines they wrote, then by whether they worked on the
 * changelist, then by their last edit. A session that edited the files long ago, in code since committed,
 * wrote none of them.
 */
export async function findSessions(
	root: string,
	changedFiles: string[],
	maxAgeDays: number,
	added: AddedLines = new Map(),
	options: FindSessionsOptions = {}
): Promise<SessionCandidate[]> {
	const projects = claudeProjectsDir(options.configDir ?? claudeConfigDirFor(root));
	const change = options.change && /^\d+$/.test(options.change) ? new RegExp(`(?<![\\w-])${options.change}(?!\\w)`) : null;
	const cutoff = Date.now() - maxAgeDays * 24 * 3600 * 1000;
	const resolve = fileResolver(root, changedFiles);
	const distinctive = new Map<string, string>();
	for (const [rel, keys] of added) {
		keys.forEach((key) => key.length >= DISTINCTIVE_LENGTH && !distinctive.has(key) && distinctive.set(key, rel));
	}

	// Claude Code keeps a folder of transcripts per project, Codex a folder per day (sessions/YYYY/MM/DD).
	const codex = options.codexHome ?? codexHome();
	const [claudeFiles, codexFiles, threadNames] = await Promise.all([recentTranscripts(projects, 1, cutoff), recentTranscripts(codexSessionsDir(codex), 3, cutoff), codexThreadNames(codex)]);
	const transcripts = [...claudeFiles.map((t) => ({ ...t, agent: 'claude' as const })), ...codexFiles.map((t) => ({ ...t, agent: 'codex' as const }))];

	// Scan a few transcripts at a time; some are tens of megabytes.
	const results: (SessionCandidate | null)[] = [];
	let next = 0;
	const worker = async () => {
		while (next < transcripts.length) {
			const t = transcripts[next++];
			const scan =
				t.agent === 'codex'
					? scanCodexTranscript(t.file, threadNames, resolve, added, distinctive, change)
					: scanTranscript(t.file, resolve, added, distinctive, change);
			const r = await scan.catch(() => null);
			results.push(r ? { ...r, transcript: t.file, lastActive: t.mtime } : null);
		}
	};
	await Promise.all(Array.from({ length: 6 }, worker));

	return results
		.filter((r): r is SessionCandidate => r !== null)
		.sort(
			(a, b) =>
				b.writtenLines - a.writtenLines ||
				Number(b.mentionsChange) - Number(a.mentionsChange) ||
				(b.lastEdit ?? b.lastActive).getTime() - (a.lastEdit ?? a.lastActive).getTime()
		);
}
