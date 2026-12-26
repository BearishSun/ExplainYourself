import { createHash } from 'crypto';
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

/** How much of the end of a transcript is read to find the model. Codex names it once per turn, and turns can be long. */
const MODEL_TAIL_BYTES = 8 * 1024 * 1024;

/** The model a session used last, as its transcript names it. */
export async function sessionModel(transcript: string): Promise<string | undefined> {
	try {
		const file = await fs.open(transcript, 'r');
		try {
			const { size } = await file.stat();
			const start = Math.max(0, size - MODEL_TAIL_BYTES);
			const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
			const lines = buffer.toString('utf8', 0, bytesRead).split('\n').filter((l) => l.includes('"model"'));
			for (const line of lines.reverse()) {
				try {
					// Claude Code names it in each answer, Codex in the context of each turn. "<synthetic>" marks messages of the CLI.
					const event = JSON.parse(line) as { type?: string; message?: { model?: unknown }; payload?: { model?: unknown } };
					const model = event.type === 'assistant' ? event.message?.model : event.type === 'turn_context' ? event.payload?.model : undefined;
					if (typeof model === 'string' && !model.startsWith('<')) {
						return model;
					}
				} catch {
					// The first line of the tail is cut off.
				}
			}
			return undefined;
		} finally {
			await file.close();
		}
	} catch {
		return undefined;
	}
}

/** Lines added by the change set, per repo-relative file, in the form `addedLineKey` gives. */
export type AddedLines = ReadonlyMap<string, ReadonlySet<string>>;

/** An added line this long tells where it came from when found outside its file. */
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

/**
 * A stable 53-bit hash of a line key (cyrb53). A digest keeps these instead of the code a session wrote: they
 * are all that matching needs, and a fraction of the size.
 */
function hashKey(text: string): number {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Hashes of the line keys of `text` that are at least `minLength` long, each once. */
function keyHashes(text: string, minLength: number): number[] {
	const hashes = new Set<number>();
	for (const l of text.split('\n')) {
		const key = addedLineKey(l);
		if (key && key.length >= minLength) {
			hashes.add(hashKey(key));
		}
	}
	return [...hashes];
}

/**
 * The string literals of a script, unescaped, one per line. A session that edits through a script, such as
 * `change(file, 'old line', 'new line')`, has the code it writes in them, with the rest of the statement around it.
 */
function literalText(script: string): string {
	const literals: string[] = [];
	for (const m of script.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g)) {
		const body = m[1] ?? m[2];
		if (body.length >= DISTINCTIVE_LENGTH) {
			literals.push(body.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(['"\\])/g, '$1'));
		}
	}
	return literals.join('\n');
}

/** An edit or a shell command of a session. */
interface DigestEvent {
	/** When the session made the call, in milliseconds; null when the transcript does not say. */
	at: number | null;
	/** The file an edit wrote to. Absent for a shell command, and for an edit that names no file. */
	target?: string;
	/** Hashes of the line keys an edit wrote, or of the lines and string literals of a shell command long enough to be distinctive. */
	lines: number[];
	/** The numbers a p4 command names, changelists among them. */
	p4?: string[];
}

/**
 * What a search needs from a transcript, whatever the change set: where the session ran, its title, and what
 * it and its subagents wrote. Reading it out of a transcript of tens of megabytes is what takes time, so it is
 * kept between searches, and matched against the change set of each.
 */
interface Digest {
	/** A review session, or an approval reviewer of Codex: never a candidate. */
	review: boolean;
	/** The session id a Codex transcript states; a Claude Code session is named by its file. */
	sessionId: string;
	cwd: string | null;
	title: string;
	events: DigestEvent[];
}

const REVIEW_DIGEST: Digest = { review: true, sessionId: '', cwd: null, title: '', events: [] };

/** Collects the edits and shell commands of a session for its digest. */
class DigestLog {
	readonly events: DigestEvent[] = [];

	/** Records the edits of one Claude Code transcript line, when it is an assistant message with edit or shell tool calls. */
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

	/** Records a shell command: it may name a changelist, or write code, such as through a script or a here-string. */
	shell(command: string, at: Date | null): void {
		const p4 = /\bp4\b/.test(command) ? [...new Set(command.match(/(?<![\w-])\d+(?!\w)/g) ?? [])] : [];
		const lines = keyHashes(`${command}\n${literalText(command)}`, DISTINCTIVE_LENGTH);
		if (p4.length > 0 || lines.length > 0) {
			this.events.push({ at: DigestLog.time(at), lines, ...(p4.length > 0 ? { p4 } : {}) });
		}
	}

	/** Records an edit that wrote `text` to `target`. */
	write(target: string, text: string, at: Date | null): void {
		this.events.push({ at: DigestLog.time(at), ...(target ? { target } : {}), lines: keyHashes(text, 0) });
	}

	private static time(at: Date | null): number | null {
		return at && !isNaN(at.getTime()) ? at.getTime() : null;
	}
}

/** The change set of a search, in the form digests are matched against. */
interface ChangeQuery {
	/** Maps an edited path to the changed file it may be; remembers its answers, as sessions edit a file many times. */
	resolve: FileResolver;
	/** Hashes of the added lines of each changed file. */
	added: ReadonlyMap<string, ReadonlySet<number>>;
	/** Added lines long enough to tell where they came from when found outside their file: their file, by hash. */
	distinctive: ReadonlyMap<number, string>;
	/** The changelist under review. */
	change: string | null;
}

/**
 * The edits a session made to the changed files: edit counts, the added lines it wrote, and when it last edited.
 * Edits of changed files count the added lines they write. Edits of other files, such as a script that generates
 * code or a draft copied in later, and shell commands count the distinctive added lines they hold.
 */
function matchDigest(digest: Digest, query: ChangeQuery): Pick<SessionCandidate, 'editedFiles' | 'writtenLines' | 'lastEdit' | 'mentionsChange'> {
	const editedFiles: Record<string, number> = {};
	const written = new Set<string>();
	let lastEdit: number | null = null;
	let mentionsChange = false;
	const edited = (rel: string, at: number | null) => {
		editedFiles[rel] = (editedFiles[rel] ?? 0) + 1;
		if (at !== null && (lastEdit === null || at > lastEdit)) {
			lastEdit = at;
		}
	};
	for (const e of digest.events) {
		if (query.change && e.p4?.includes(query.change)) {
			mentionsChange = true;
		}
		const match = e.target ? query.resolve(e.target) : undefined;
		if (match && !match.byName) {
			const lines = query.added.get(match.rel);
			for (const h of lines ? e.lines : []) {
				if (lines!.has(h)) {
					written.add(`${match.rel}\0${h}`);
				}
			}
			edited(match.rel, e.at);
			continue;
		}
		// A shell command, a file that is not a changed one, or one that only shares its name: what it holds decides.
		const files = new Set<string>();
		for (const h of e.lines) {
			const rel = query.distinctive.get(h);
			if (rel) {
				written.add(`${rel}\0${h}`);
				files.add(rel);
			}
		}
		files.forEach((rel) => edited(rel, e.at));
	}
	return { editedFiles, writtenLines: written.size, lastEdit: lastEdit === null ? null : new Date(lastEdit), mentionsChange };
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
 * Reads a Claude Code transcript into its digest: where it ran, its title, and what it and its subagents wrote.
 * A review session is marked as one: it is a fork of the coding session, so it holds the same edits, and
 * forking it would hand the new review agent the previous reviews.
 */
async function scanTranscript(file: string): Promise<Digest> {
	const edits = new DigestLog();
	let cwd: string | null = null;
	let title = '';
	let customTitle = '';
	let userEventsLeft = 50;

	const input = createReadStream(file, { encoding: 'utf8' });
	const lines = createInterface({ input, crlfDelay: Infinity });
	for await (const line of lines) {
		if (line.includes(`"customTitle":"${REVIEW_SESSION_NAME}"`) || (line.includes(REVIEW_PROMPT_START) && isReviewPrompt(line))) {
			input.destroy();
			return REVIEW_DIGEST;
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
	return { review: false, sessionId: '', cwd, title: customTitle || title, events: edits.events };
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
 * Reads a Codex session transcript (a rollout file) into its digest, as `scanTranscript` does for Claude Code.
 * Edits come from the file changes Codex records; transcripts of older CLIs that record none count the patches
 * of their `apply_patch` calls instead. Review sessions and Codex's own approval reviewers are marked as reviews.
 */
async function scanCodexTranscript(file: string): Promise<Digest> {
	const edits = new DigestLog();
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
				return REVIEW_DIGEST;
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
				return REVIEW_DIGEST;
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
		// Newer CLIs record the command as the arguments of its process, with the script as the last one.
		const command =
			p.type !== 'item_completed' || item.type !== 'CommandExecution'
				? null
				: typeof item.command === 'string'
					? item.command
					: Array.isArray(item.command)
						? item.command.filter((a) => typeof a === 'string').join('\n')
						: null;
		if (command !== null) {
			structured = true;
			edits.shell(command, at);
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

	sessionId ||= /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(file)?.[1] ?? path.basename(file, '.jsonl');
	return { review: false, sessionId, cwd, title, events: edits.events };
}

/** A transcript to search: its file, and what tells whether it changed since its digest was kept. */
interface TranscriptFile {
	file: string;
	mtime: Date;
	size: number;
}

/** Changes whenever digests are read out of transcripts differently: kept digests of another version are read again. */
const DIGEST_VERSION = 2;

/** Kept digests that no search used for this long are removed. */
const DIGEST_KEEP_DAYS = 30;

/** Where the extension keeps the digests of the user's transcripts between searches. */
export function sessionCacheDir(): string {
	return path.join(os.homedir(), '.explainyourself', 'cache', 'sessions');
}

function digestFile(cacheDir: string, transcript: string): string {
	return path.join(cacheDir, `${createHash('sha1').update(normalize(transcript)).digest('hex')}.json`);
}

/**
 * The digest of a transcript: the kept one while the transcript has the size and time it was read at, else read
 * again and kept. A session appends to its transcript whenever it or one of its subagents does something, so a
 * changed transcript shows in both. Without a cache folder, every transcript is read.
 */
async function digestOf(t: TranscriptFile, scan: (file: string) => Promise<Digest>, cacheDir: string | undefined): Promise<Digest> {
	if (!cacheDir) {
		return scan(t.file);
	}
	// Two searches at a time, such as one that reads ahead and one for a review, read a transcript once.
	const key = `${cacheDir}\0${t.file}\0${t.size}\0${t.mtime.getTime()}`;
	let reading = digestsInFlight.get(key);
	if (!reading) {
		reading = keptDigest(t, scan, cacheDir).finally(() => digestsInFlight.delete(key));
		digestsInFlight.set(key, reading);
	}
	return reading;
}

const digestsInFlight = new Map<string, Promise<Digest>>();

async function keptDigest(t: TranscriptFile, scan: (file: string) => Promise<Digest>, cacheDir: string): Promise<Digest> {
	const kept = digestFile(cacheDir, t.file);
	try {
		const entry = JSON.parse(await fs.readFile(kept, 'utf8')) as { version?: number; size?: number; mtimeMs?: number; digest?: Digest };
		if (entry.version === DIGEST_VERSION && entry.size === t.size && entry.mtimeMs === t.mtime.getTime() && entry.digest && Array.isArray(entry.digest.events)) {
			return entry.digest;
		}
	} catch {
		// Not kept yet, or half written by another window.
	}
	const digest = await scan(t.file);
	try {
		// Written under another name first: another window may be reading the kept one.
		const partial = `${kept}.${process.pid}.tmp`;
		await fs.mkdir(cacheDir, { recursive: true });
		await fs.writeFile(partial, JSON.stringify({ version: DIGEST_VERSION, size: t.size, mtimeMs: t.mtime.getTime(), digest }));
		await fs.rename(partial, kept);
	} catch {
		// The search works without the cache.
	}
	return digest;
}

/** Removes the kept digests that this search did not use and that are old: their transcripts are gone or out of range. */
async function pruneDigests(cacheDir: string, used: ReadonlySet<string>): Promise<void> {
	const cutoff = Date.now() - DIGEST_KEEP_DAYS * 24 * 3600 * 1000;
	try {
		for (const name of await fs.readdir(cacheDir)) {
			const file = path.join(cacheDir, name);
			if (!used.has(file) && (await fs.stat(file)).mtimeMs < cutoff) {
				await fs.rm(file, { force: true });
			}
		}
	} catch {
		// No cache folder, or a file another window removed.
	}
}

/** The `.jsonl` files under `dir` changed since `cutoff`, `depth` folder levels down. */
async function recentTranscripts(dir: string, depth: number, cutoff: number): Promise<TranscriptFile[]> {
	let entries: import('fs').Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const found: TranscriptFile[] = [];
	for (const e of entries) {
		const full = path.join(dir, e.name);
		if (e.isDirectory() && depth > 0) {
			found.push(...(await recentTranscripts(full, depth - 1, cutoff)));
		} else if (e.isFile() && e.name.endsWith('.jsonl') && depth === 0) {
			try {
				const st = await fs.stat(full);
				if (st.mtimeMs >= cutoff) {
					found.push({ file: full, mtime: st.mtime, size: st.size });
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
	/**
	 * Folder to keep the digests of the transcripts in, so that a search reads only the transcripts that changed
	 * since the last one. Without it every transcript is read each time, which takes seconds per gigabyte.
	 */
	cacheDir?: string;
}

/**
 * Reads the digests of the recent transcripts into the cache folder ahead of a search, so that the search finds
 * them there. Never fails: a search reads what is missing.
 */
export async function warmSessionDigests(root: string, maxAgeDays: number, options: FindSessionsOptions): Promise<void> {
	await findSessions(root, [], maxAgeDays, new Map(), options).catch(() => undefined);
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
	const cutoff = Date.now() - maxAgeDays * 24 * 3600 * 1000;
	const resolveFile = fileResolver(root, changedFiles);
	const resolved = new Map<string, ReturnType<FileResolver>>();
	const query: ChangeQuery = {
		resolve: (target) => {
			if (!resolved.has(target)) {
				resolved.set(target, resolveFile(target));
			}
			return resolved.get(target);
		},
		added: new Map([...added].map(([rel, keys]) => [rel, new Set([...keys].map(hashKey))])),
		distinctive: new Map(),
		change: options.change && /^\d+$/.test(options.change) ? options.change : null
	};
	const distinctive = query.distinctive as Map<number, string>;
	for (const [rel, keys] of added) {
		keys.forEach((key) => key.length >= DISTINCTIVE_LENGTH && !distinctive.has(hashKey(key)) && distinctive.set(hashKey(key), rel));
	}

	// Claude Code keeps a folder of transcripts per project, Codex a folder per day (sessions/YYYY/MM/DD).
	const codex = options.codexHome ?? codexHome();
	const [claudeFiles, codexFiles, threadNames] = await Promise.all([recentTranscripts(projects, 1, cutoff), recentTranscripts(codexSessionsDir(codex), 3, cutoff), codexThreadNames(codex)]);
	const transcripts = [...claudeFiles.map((t) => ({ ...t, agent: 'claude' as const })), ...codexFiles.map((t) => ({ ...t, agent: 'codex' as const }))];

	// Read a few transcripts at a time; some are tens of megabytes.
	const results: (SessionCandidate | null)[] = [];
	const used = new Set<string>();
	let next = 0;
	const worker = async () => {
		while (next < transcripts.length) {
			const t = transcripts[next++];
			options.cacheDir && used.add(digestFile(options.cacheDir, t.file));
			const digest = await digestOf(t, t.agent === 'codex' ? scanCodexTranscript : scanTranscript, options.cacheDir).catch(() => null);
			const edits = digest && !digest.review ? matchDigest(digest, query) : null;
			if (!digest || !edits || Object.keys(edits.editedFiles).length === 0) {
				results.push(null);
				continue;
			}
			const sessionId = t.agent === 'codex' ? digest.sessionId : path.basename(t.file, '.jsonl');
			const title = (t.agent === 'codex' && threadNames.get(sessionId)) || digest.title;
			results.push({ agent: t.agent, sessionId, transcript: t.file, cwd: digest.cwd, title, lastActive: t.mtime, ...edits });
		}
	};
	await Promise.all(Array.from({ length: 6 }, worker));
	if (options.cacheDir) {
		await pruneDigests(options.cacheDir, used);
	}

	return results
		.filter((r): r is SessionCandidate => r !== null)
		.sort(
			(a, b) =>
				b.writtenLines - a.writtenLines ||
				Number(b.mentionsChange) - Number(a.mentionsChange) ||
				(b.lastEdit ?? b.lastActive).getTime() - (a.lastEdit ?? a.lastActive).getTime()
		);
}
