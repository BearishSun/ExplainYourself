import { ChildProcess, spawn } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CODEX_DEFAULT_MODEL, codexRunArgs, codexSessionsDir, CodexStream, strictSchema } from './codex';
import { claudeProjectsDir, REVIEW_SESSION_NAME } from './sessions';
import { OUTPUT_SCHEMA } from './review';

export interface AgentProgress {
	kind: 'tool' | 'text' | 'status';
	message: string;
}

/** The coding agent CLI a review runs in. */
export type AgentKind = 'claude' | 'codex';

/** Paths of the agent CLIs that were found. */
export interface AgentPaths {
	claude?: string;
	codex?: string;
}

export const AGENT_NAMES: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex' };

/** The model and effort level each agent runs with; undefined leaves the choice to the agent's own configuration. */
export interface AgentModels {
	claude?: string;
	codex?: string;
	effort?: Partial<Record<AgentKind, string>>;
	/** Effort of the agents started without a coding session, where it differs. */
	newEffort?: Partial<Record<AgentKind, string>>;
}

/**
 * The effort level for a run. `isNew`: the agent was started without a coding session. That goes for its later
 * turns too: a session keeps the effort it began with.
 */
export function effortOf(models: AgentModels, agent: AgentKind, isNew: boolean): string | undefined {
	return (isNew ? models.newEffort?.[agent] : undefined) ?? models.effort?.[agent];
}

/** The agent that runs a model: Codex for OpenAI models, Claude Code for the rest and for the Claude Code default (empty). */
export function agentForModel(model: string | undefined): AgentKind {
	return !!model && (model === CODEX_DEFAULT_MODEL || /^(gpt-|o\d|codex-)/i.test(model)) ? 'codex' : 'claude';
}

/** `preferred` when its CLI was found, otherwise the other agent when its CLI was; `preferred` when neither was, to fail with its name. */
export function availableAgent(preferred: AgentKind, paths: AgentPaths): AgentKind {
	const other: AgentKind = preferred === 'claude' ? 'codex' : 'claude';
	return paths[preferred] || !paths[other] ? preferred : other;
}

/** True for the error of resuming a session that no longer exists. */
export function isMissingSession(e: unknown): boolean {
	return /No conversation found|no rollout found/i.test(e instanceof Error ? e.message : String(e));
}

/** A session of a review agent to continue. */
export interface ReviewSession {
	id: string;
	cwd: string;
	agent: AgentKind;
	/** It began as a new agent, not as a fork of a coding session. */
	isNew: boolean;
}

export interface AgentOptions {
	agent: AgentKind;
	paths: AgentPaths;
	/** Directory the agent runs in. For forked sessions this must be the session's original directory. */
	cwd: string;
	repoRoot: string;
	prompt: string;
	model?: string;
	effort?: string;
	/** Resume this session, so the agent inherits its conversation. */
	resumeSessionId?: string;
	/** Resume into a copy of the session instead of continuing it. */
	fork?: boolean;
	/** Structured output schema. Defaults to the full review schema. */
	schema?: object;
	/** Claude Code config dir to run in; a resumed session must be in this profile. Defaults to the default profile. */
	configDir?: string;
	/** Bash commands the agent may run, in the `--allowedTools` form. Defaults to read-only git commands. */
	shellTools?: string[];
	/** Extra environment variables for the agent process. */
	env?: Record<string, string>;
	onProgress?: (p: AgentProgress) => void;
}

export interface AgentResult {
	output: unknown;
	sessionId?: string;
	costUsd?: number;
	/** Model the CLI ran, as reported in its init event. */
	model?: string;
}

/** Handle to a running agent; `result` settles when the process exits. */
export interface AgentRun {
	result: Promise<AgentResult>;
	cancel(): void;
}

const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];
export const GIT_SHELL_TOOLS = ['Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git log:*)', 'Bash(git blame:*)', 'Bash(git status:*)'];
export const P4_SHELL_TOOLS = [
	'Bash(p4 describe:*)',
	'Bash(p4 filelog:*)',
	'Bash(p4 annotate:*)',
	'Bash(p4 print:*)',
	'Bash(p4 changes:*)',
	'Bash(p4 fstat:*)',
	'Bash(p4 opened:*)',
	'Bash(p4 diff:*)',
	'Bash(p4 diff2:*)'
];

function describeTool(name: string, input: Record<string, unknown>): string {
	const target = input.file_path ?? input.path ?? input.pattern ?? input.command ?? '';
	return `${name} ${String(target)}`.trim();
}

interface TokenCounts {
	input_tokens?: number;
	output_tokens?: number;
	cache_read_input_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_creation?: { ephemeral_1h_input_tokens?: number };
}

interface ModelUsage {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
}

/**
 * Cost of this run alone. On a resumed or forked session, `total_cost_usd` also includes everything the
 * session cost before, so the run's share is estimated: its tokens, weighted by their relative prices
 * (the same ratios for every Claude model), times the session's cost per weighted token.
 */
export function runCost(result: Record<string, unknown>, resumed: boolean): number | undefined {
	const total = result.total_cost_usd;
	if (typeof total !== 'number') {
		return undefined;
	}
	if (!resumed) {
		return total;
	}
	const usage = result.usage as TokenCounts | undefined;
	const models = result.modelUsage as Record<string, ModelUsage> | undefined;
	if (!usage || !models) {
		return undefined;
	}
	const cacheWrite = (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0 ? 2 : 1.25;
	const weigh = (input = 0, output = 0, read = 0, created = 0) => input + 5 * output + 0.1 * read + cacheWrite * created;
	const run = weigh(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
	let session = 0;
	for (const m of Object.values(models)) {
		session += weigh(m.inputTokens, m.outputTokens, m.cacheReadInputTokens, m.cacheCreationInputTokens);
	}
	return session > 0 ? total * Math.min(1, run / session) : undefined;
}

/** A CLI to start, and what to send it on stdin. */
interface ProcessSpec {
	name: string;
	file: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	prompt: string;
}

/**
 * Starts an agent CLI that prints one JSON event per line, hands each event to `onEvent`, and settles with what
 * `finish` makes of the run once the process exits. `finish` throws when the run failed.
 */
function streamProcess(
	spec: Promise<ProcessSpec>,
	onEvent: (event: Record<string, unknown>) => void,
	finish: (code: number | null, stderr: string) => AgentResult,
	cleanup?: () => Promise<unknown>
): AgentRun {
	let child: ChildProcess | null = null;
	let cancelled = false;

	const run = (s: ProcessSpec) =>
		new Promise<AgentResult>((resolve, reject) => {
			if (cancelled) {
				reject(new Error('Cancelled.'));
				return;
			}
			const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(s.file);
			child = spawn(s.file, s.args, { cwd: s.cwd, windowsHide: true, shell, env: s.env });

			let buffer = '';
			let stderr = '';
			const handleLine = (line: string) => {
				if (!line.trim()) {
					return;
				}
				try {
					onEvent(JSON.parse(line));
				} catch {
					// Not an event.
				}
			};

			child.stdout!.setEncoding('utf8');
			child.stdout!.on('data', (chunk: string) => {
				buffer += chunk;
				let nl: number;
				while ((nl = buffer.indexOf('\n')) >= 0) {
					handleLine(buffer.substring(0, nl));
					buffer = buffer.substring(nl + 1);
				}
			});
			child.stderr!.setEncoding('utf8');
			child.stderr!.on('data', (chunk: string) => (stderr += chunk));
			child.on('error', (e) => reject(new Error(`Could not start ${s.name} (${s.file}): ${e.message}`)));
			child.on('close', (code) => {
				handleLine(buffer);
				if (cancelled) {
					reject(new Error('Cancelled.'));
					return;
				}
				try {
					resolve(finish(code, stderr));
				} catch (e) {
					reject(e);
				}
			});
			child.stdin!.end(s.prompt);
		});

	const result = spec.then(run).finally(() => cleanup?.().catch(() => undefined));
	return {
		result,
		cancel: () => {
			cancelled = true;
			child?.kill();
		}
	};
}

/** Launches the agent CLI with structured output and streams its progress. */
export function runAgent(options: AgentOptions): AgentRun {
	const file = options.paths[options.agent];
	if (!file) {
		const hint = options.agent === 'codex' ? 'Install the Codex app or CLI, or set explainYourself.codexPath.' : 'Install Claude Code, or set explainYourself.claudePath.';
		return { result: Promise.reject(new Error(`${AGENT_NAMES[options.agent]} was not found. ${hint}`)), cancel: () => undefined };
	}
	return options.agent === 'codex' ? runCodex(file, options) : runClaude(file, options);
}

/**
 * What a coding session tells the commands it runs about itself. A review started from a session is not part of
 * it: with these, the agent would take itself for a child of the session, or take over its effort level.
 */
const SESSION_ENV = [
	'CLAUDECODE',
	'CLAUDE_EFFORT',
	'CLAUDE_PID',
	...['CHILD_NOTES_DIR', 'CHILD_SESSION', 'EFFORT_LEVEL', 'ENTRYPOINT', 'HOST_SESSION_ID', 'MESSAGING_SOCKET', 'MESSAGING_TOKEN', 'REPORT_FINDINGS', 'SESSION_ATTENDED', 'SESSION_ID', 'SIMPLE'].map((n) => `CLAUDE_CODE_${n}`),
	'CODEX_SESSION_ID',
	'CODEX_THREAD_ID',
	'CODEX_TOOL_CALL_ID',
	'CODEX_SANDBOX_NETWORK_DISABLED'
];

/**
 * The coding session this process was started from, as its agent tells the commands it runs. With `agent`, only a
 * session of that agent: one agent started from the other passes on the id of a session that is not its own.
 */
export function callingSession(env: NodeJS.ProcessEnv = process.env, agent?: AgentKind): string | undefined {
	return (agent !== 'codex' && env.CLAUDE_CODE_SESSION_ID) || (agent !== 'claude' && env.CODEX_THREAD_ID) || undefined;
}

export function agentEnv(extra?: Record<string, string>, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	// A process inside VS Code has no session of its own to hide; what is set there, the user set.
	const own = callingSession(env) ? Object.fromEntries(Object.entries(env).filter(([k]) => !SESSION_ENV.includes(k))) : env;
	return { ...own, ...extra };
}

/** Launches `claude -p`. */
function runClaude(file: string, options: AgentOptions): AgentRun {
	const codexSessions = codexSessionsDir();
	const args = [
		'-p',
		'--output-format',
		'stream-json',
		'--verbose',
		'--json-schema',
		JSON.stringify(options.schema ?? OUTPUT_SCHEMA),
		'--permission-mode',
		'dontAsk',
		'--allowedTools',
		[...READ_ONLY_TOOLS, ...(options.shellTools ?? GIT_SHELL_TOOLS)].join(','),
		'--disallowedTools',
		'Edit,Write,NotebookEdit',
		'--add-dir',
		options.repoRoot,
		claudeProjectsDir(options.configDir),
		// Codex transcripts the prompt may point to.
		...(existsSync(codexSessions) ? [codexSessions] : [])
	];
	if (options.model) {
		args.push('--model', options.model);
	}
	if (options.effort) {
		args.push('--effort', options.effort);
	}
	// Sessions persist so that later review updates can resume them.
	if (options.resumeSessionId) {
		args.push('--resume', options.resumeSessionId);
		if (options.fork) {
			args.push('--fork-session');
		}
	}
	if (!options.resumeSessionId || options.fork) {
		args.push('--name', REVIEW_SESSION_NAME);
	}

	const env = agentEnv(options.env);
	if (options.configDir) {
		env.CLAUDE_CONFIG_DIR = options.configDir;
	}

	let final: Record<string, unknown> | null = null;
	let model: string | undefined;
	const onEvent = (event: Record<string, unknown>) => {
		if (event.type === 'system' && event.subtype === 'init' && typeof event.model === 'string') {
			model = event.model;
		} else if (event.type === 'result') {
			final = event;
		} else if (event.type === 'assistant') {
			const content = (event.message as { content?: unknown[] } | undefined)?.content ?? [];
			for (const c of content as Record<string, unknown>[]) {
				if (c.type === 'tool_use') {
					options.onProgress?.({ kind: 'tool', message: describeTool(String(c.name), (c.input ?? {}) as Record<string, unknown>) });
				} else if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
					options.onProgress?.({ kind: 'text', message: c.text.trim() });
				}
			}
		}
	};
	const finish = (code: number | null, stderr: string): AgentResult => {
		const r = final as Record<string, unknown> | null;
		if (!r || r.is_error) {
			const detail = (r && (r.result || r.subtype)) || stderr.trim() || `exit code ${code}`;
			throw new Error(`Claude failed: ${String(detail)}`);
		}
		let output = r.structured_output;
		if (output === undefined && typeof r.result === 'string') {
			try {
				output = JSON.parse(r.result);
			} catch {
				throw new Error('Claude returned no structured output.');
			}
		}
		return { output, sessionId: r.session_id as string | undefined, costUsd: runCost(r, !!options.resumeSessionId), model };
	};
	return streamProcess(Promise.resolve({ name: 'Claude', file, args, cwd: options.cwd, env, prompt: options.prompt }), onEvent, finish);
}

/** What Codex printed on stderr, without its log lines and notices. */
function codexErrors(stderr: string): string {
	return stderr
		.split(/\r?\n/)
		.filter((l) => l.trim() && !/^\d{4}-\d\d-\d\dT\S+\s+(?:TRACE|DEBUG|INFO|WARN)\b/.test(l) && !/^Reading (?:additional )?(?:input|prompt) from stdin/i.test(l))
		.join('\n')
		.trim();
}

/**
 * Launches `codex exec`. Codex reports no cost: it bills the subscription. Without a model, it runs the model of
 * the user's Codex config, or of the session it continues.
 */
function runCodex(file: string, options: AgentOptions): AgentRun {
	const stream = new CodexStream(options.onProgress);
	const schemaFile = path.join(os.tmpdir(), `explainyourself-schema-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
	const spec = (async (): Promise<ProcessSpec> => {
		await fs.writeFile(schemaFile, JSON.stringify(strictSchema(options.schema ?? OUTPUT_SCHEMA)));
		const args = await codexRunArgs(file, options.cwd, { model: options.model, effort: options.effort, resumeSessionId: options.resumeSessionId, fork: options.fork, schemaFile });
		return { name: 'Codex', file, args, cwd: options.cwd, env: agentEnv(options.env), prompt: options.prompt };
	})();
	const finish = (code: number | null, stderr: string): AgentResult => {
		if (stream.error === undefined && stream.answer === undefined) {
			throw new Error(`Codex failed: ${codexErrors(stderr) || `exit code ${code}`}`);
		}
		const model = options.model && options.model !== CODEX_DEFAULT_MODEL ? options.model : undefined;
		return { output: stream.output(), sessionId: stream.sessionId, model };
	};
	return streamProcess(spec, (e) => stream.handle(e), finish, () => fs.unlink(schemaFile));
}
