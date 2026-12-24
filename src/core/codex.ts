import { execFile } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AgentProgress } from './agent';
import { ModelChoice } from './models';

/** Setting value for Codex with the model its own configuration picks. */
export const CODEX_DEFAULT_MODEL = 'codex';

/** Codex home: `$CODEX_HOME`, or `~/.codex`. Holds the config, the sign-in and the session transcripts. */
export function codexHome(): string {
	return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function codexSessionsDir(home = codexHome()): string {
	return path.join(home, 'sessions');
}

/**
 * Features that reach outside the repository (connectors, plugins, browsers, image generation) or remember
 * things across sessions. Review runs turn off those this CLI has; it rejects names it does not know.
 */
const OUTSIDE_FEATURES = ['apps', 'plugins', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser', 'image_generation', 'memories'];

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file);
		// The model catalog alone is close to a megabyte, execFile's default limit.
		execFile(file, args, { timeout: timeoutMs, windowsHide: true, shell, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
	});
}

const featureCache = new Map<string, Promise<string[]>>();

/** The features of `OUTSIDE_FEATURES` that this Codex CLI knows, read once per CLI. */
export function outsideFeatures(cliPath: string): Promise<string[]> {
	let features = featureCache.get(cliPath);
	if (!features) {
		features = run(cliPath, ['features', 'list'], 20000)
			.then((out) => {
				const known = new Set(out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)[0]));
				return OUTSIDE_FEATURES.filter((f) => known.has(f));
			})
			.catch(() => []);
		featureCache.set(cliPath, features);
	}
	return features;
}

/** Names of the MCP servers in a Codex config file. */
export function mcpServerNames(configText: string): string[] {
	const names = new Set<string>();
	for (const m of configText.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]/gm)) {
		names.add(m[1] ?? m[2] ?? m[3]);
	}
	return [...names];
}

/** MCP servers configured for runs in `cwd`: the user's config and the project's. */
function configuredMcpServers(cwd: string): string[] {
	const names = new Set<string>();
	for (const file of [path.join(codexHome(), 'config.toml'), path.join(cwd, '.codex', 'config.toml')]) {
		try {
			mcpServerNames(readFileSync(file, 'utf8')).forEach((n) => names.add(n));
		} catch {
			// No such config.
		}
	}
	return [...names];
}

const tomlKey = (name: string) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));

export interface CodexArgsOptions {
	model?: string;
	effort?: string;
	resumeSessionId?: string;
	fork?: boolean;
	schemaFile: string;
	mcpServers: string[];
	features: string[];
}

/**
 * Arguments for `codex exec`, reading the prompt from stdin. Codex has no tool allowlist: the read-only sandbox
 * keeps the agent from changing files, and the MCP servers and the features that reach outside the repository
 * are off, so it can only read. `resume` and `fork` take no sandbox flag; the config override works for all three.
 */
export function codexArgs(o: CodexArgsOptions): string[] {
	const args = ['exec'];
	if (o.resumeSessionId) {
		args.push(o.fork ? 'fork' : 'resume', o.resumeSessionId);
	}
	// Values that are not TOML are taken as strings, so they need no quotes that a .cmd shim could mangle.
	args.push('--json', '--skip-git-repo-check', '--output-schema', o.schemaFile, '-c', 'sandbox_mode=read-only', '-c', 'approval_policy=never');
	o.mcpServers.forEach((name) => args.push('-c', `mcp_servers.${tomlKey(name)}.enabled=false`));
	o.features.forEach((f) => args.push('--disable', f));
	if (o.model && o.model !== CODEX_DEFAULT_MODEL) {
		args.push('-m', o.model);
	}
	if (o.effort) {
		args.push('-c', `model_reasoning_effort=${o.effort}`);
	}
	args.push('-');
	return args;
}

export async function codexRunArgs(cliPath: string, cwd: string, o: Omit<CodexArgsOptions, 'mcpServers' | 'features'>): Promise<string[]> {
	return codexArgs({ ...o, mcpServers: configuredMcpServers(cwd), features: await outsideFeatures(cliPath) });
}

type Schema = Record<string, unknown>;

/**
 * Codex structured output is strict: every object lists all its properties as required. Optional properties
 * become nullable instead, and `stripNulls` turns the nulls back into left-out fields.
 */
export function strictSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) {
		return schema.map(strictSchema);
	}
	if (!schema || typeof schema !== 'object') {
		return schema;
	}
	const s: Schema = { ...(schema as Schema) };
	if (s.items) {
		s.items = strictSchema(s.items);
	}
	if (s.properties && typeof s.properties === 'object') {
		const required = new Set(Array.isArray(s.required) ? (s.required as string[]) : []);
		const properties: Schema = {};
		for (const [key, value] of Object.entries(s.properties as Schema)) {
			const p = strictSchema(value) as Schema;
			properties[key] = required.has(key) ? p : nullable(p);
		}
		s.properties = properties;
		s.required = Object.keys(properties);
		s.additionalProperties = false;
	}
	return s;
}

function nullable(p: Schema): Schema {
	const type = Array.isArray(p.type) ? [...new Set([...(p.type as string[]), 'null'])] : p.type ? [p.type, 'null'] : p.type;
	const description = `${typeof p.description === 'string' ? `${p.description} ` : ''}Null to leave it out.`;
	return { ...p, type, description };
}

/** Removes null fields, which strict structured output uses for left-out ones. */
export function stripNulls(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stripNulls);
	}
	if (!value || typeof value !== 'object') {
		return value;
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value)) {
		if (v !== null) {
			out[k] = stripNulls(v);
		}
	}
	return out;
}

/** The command a shell item ran, without the shell that wraps it (`powershell.exe -Command '…'`, `bash -lc '…'`). */
export function shortCommand(command: string): string {
	const m = /^"?[^"]*?\b(?:powershell|pwsh|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+([\s\S]*)$/i.exec(command.trim());
	const inner = m ? m[1].trim() : command.trim();
	return /^(['"])[\s\S]*\1$/.test(inner) ? inner.slice(1, -1) : inner;
}

/** Error text from a Codex error event, whose message is often the API's JSON error. */
function errorText(message: unknown): string {
	const text = typeof message === 'string' ? message : JSON.stringify(message);
	try {
		const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
		return parsed.error?.message ?? parsed.message ?? text;
	} catch {
		return text;
	}
}

/** Follows the events of `codex exec --json`: the session id, progress, the final answer and errors. */
export class CodexStream {
	sessionId?: string;
	/** Text of the final answer, or of the last agent message when none was marked final. */
	answer?: string;
	error?: string;
	private final = false;

	constructor(private readonly onProgress?: (p: AgentProgress) => void) {}

	handle(event: Record<string, unknown>): void {
		const item = (event.item ?? {}) as Record<string, unknown>;
		switch (event.type) {
			case 'thread.started':
				this.sessionId = typeof event.thread_id === 'string' ? event.thread_id : this.sessionId;
				break;
			case 'item.started':
				if (item.type === 'command_execution' && typeof item.command === 'string') {
					this.onProgress?.({ kind: 'tool', message: `Shell ${shortCommand(item.command)}` });
				} else if (item.type === 'mcp_tool_call') {
					this.onProgress?.({ kind: 'tool', message: `${String(item.server ?? 'MCP')} ${String(item.tool ?? '')}`.trim() });
				} else if (item.type === 'web_search') {
					this.onProgress?.({ kind: 'tool', message: `WebSearch ${String(item.query ?? '')}`.trim() });
				}
				break;
			case 'item.completed':
				if (item.type === 'agent_message' && typeof item.text === 'string') {
					if (item.phase === 'final_answer') {
						this.answer = item.text;
						this.final = true;
					} else {
						if (!this.final) {
							this.answer = item.text;
						}
						if (item.text.trim()) {
							this.onProgress?.({ kind: 'text', message: item.text.trim() });
						}
					}
				}
				break;
			case 'turn.failed':
				this.error = errorText((event.error as { message?: unknown } | undefined)?.message ?? event.error);
				break;
			case 'error':
				this.error = errorText(event.message);
				break;
		}
	}

	/** The structured output, or an error describing why there is none. */
	output(): unknown {
		if (this.error) {
			throw new Error(`Codex failed: ${this.error}`);
		}
		if (this.answer === undefined) {
			throw new Error('Codex returned no answer.');
		}
		try {
			return stripNulls(JSON.parse(this.answer));
		} catch {
			throw new Error('Codex returned no structured output.');
		}
	}
}

/** Version of a Codex CLI as [major, minor, patch], or null when it does not run. */
async function cliVersion(file: string): Promise<number[] | null> {
	try {
		const m = /(\d+)\.(\d+)\.(\d+)/.exec(await run(file, ['--version'], 10000));
		return m ? m.slice(1).map(Number) : null;
	} catch {
		return null;
	}
}

/** Codex CLIs of the Codex desktop app: on Windows inside its package folder, on macOS inside the app bundle. */
async function appClis(): Promise<string[]> {
	if (process.platform === 'darwin') {
		return ['/Applications/Codex.app/Contents/Resources/codex'].filter((p) => existsSync(p));
	}
	if (process.platform !== 'win32') {
		return [];
	}
	// The app is a Store package; its folder under WindowsApps cannot be listed, but the package knows it.
	try {
		const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'], 20000);
		return out
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean)
			.map((dir) => path.join(dir, 'app', 'resources', 'codex.exe'))
			.filter((p) => existsSync(p));
	} catch {
		return [];
	}
}

/**
 * Locates the Codex CLI: the configured path, or the newest of the CLIs on PATH and in the Codex desktop app.
 * The newest wins because older CLIs cannot fork sessions headless, nor read sessions newer versions wrote.
 */
export async function findCodex(configured?: string): Promise<string | undefined> {
	if (configured) {
		return configured;
	}
	const candidates: string[] = [];
	try {
		const out = await run(process.platform === 'win32' ? 'where' : 'which', ['codex'], 5000);
		candidates.push(...out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
	} catch {
		// Not on PATH.
	}
	candidates.push(...(await appClis()));
	const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
	let best: { file: string; version: number[] } | undefined;
	for (const file of new Set(candidates)) {
		const version = await cliVersion(file);
		if (version && (!best || compare(version, best.version) > 0)) {
			best = { file, version };
		}
	}
	return best?.file;
}

/** Models a Codex model catalog lists in the model picker, in the catalog's order. */
export function catalogModels(catalogJson: string): ModelChoice[] {
	const catalog = JSON.parse(catalogJson) as { models?: unknown };
	const models = Array.isArray(catalog.models) ? (catalog.models as Record<string, unknown>[]) : [];
	return models
		.filter((m) => typeof m?.slug === 'string' && m.visibility !== 'hide')
		.sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
		.map((m) => ({
			id: m.slug as string,
			name: typeof m.display_name === 'string' ? m.display_name : (m.slug as string),
			efforts: Array.isArray(m.supported_reasoning_levels)
				? (m.supported_reasoning_levels as { effort?: unknown }[]).map((l) => l?.effort).filter((l): l is string => typeof l === 'string')
				: []
		}));
}

/**
 * Models Codex offers: the catalog the CLI renders (`codex debug models`), or the catalog cache
 * in the Codex home when that fails. The cache is written by whichever Codex client fetched last, which may be an
 * older one that does not know the newest models.
 */
export async function codexModels(cliPath: string | undefined, home = codexHome()): Promise<ModelChoice[]> {
	if (cliPath) {
		try {
			const models = catalogModels(await run(cliPath, ['debug', 'models'], 20000));
			if (models.length > 0) {
				return models;
			}
		} catch {
			// An older CLI, or no network: fall back to the cache.
		}
	}
	try {
		return catalogModels(readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
	} catch {
		return [];
	}
}

/** The account Codex is signed in with, for display: the email and plan of a ChatGPT sign-in, or an API key. */
export interface CodexAccount {
	email?: string;
	/** ChatGPT plan, such as "plus" or "pro". */
	plan?: string;
	apiKey?: boolean;
}

/**
 * Reads the account from the sign-in Codex keeps in its home (`auth.json`): the email and plan claims of its ID
 * token, decoded without verification because they are only shown. The tokens themselves are not kept.
 */
export function codexAccount(home = codexHome()): CodexAccount | undefined {
	try {
		const auth = JSON.parse(readFileSync(path.join(home, 'auth.json'), 'utf8')) as { auth_mode?: unknown; OPENAI_API_KEY?: unknown; tokens?: { id_token?: unknown } };
		const idToken = auth.tokens?.id_token;
		if (typeof idToken === 'string' && idToken.split('.').length === 3) {
			const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
			const openai = (claims['https://api.openai.com/auth'] ?? {}) as { chatgpt_plan_type?: unknown };
			return {
				email: typeof claims.email === 'string' ? claims.email : undefined,
				plan: typeof openai.chatgpt_plan_type === 'string' ? openai.chatgpt_plan_type : undefined
			};
		}
		return auth.OPENAI_API_KEY || auth.auth_mode === 'apikey' ? { apiKey: true } : undefined;
	} catch {
		return undefined;
	}
}
