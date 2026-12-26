import { spawn } from 'child_process';
import { existsSync, readdirSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A model an agent offers, for the settings screen. */
export interface ModelChoice {
	id: string;
	name: string;
	/** Effort levels the model takes, lowest first; empty when it takes none. */
	efforts: string[];
}

/** Models for reviews until the user chooses others; the defaults in scripts/manifest.js say the same. */
export const DEFAULT_MODELS = { claude: 'claude-opus-5-6', codex: 'gpt-6.3-astra' };

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Offered until Claude Code has told its models, and when it cannot. */
export const FALLBACK_CLAUDE_MODELS: ModelChoice[] = [
	{ id: 'claude-opus-5-6', name: 'Opus 5.6', efforts: EFFORTS },
	{ id: 'claude-fable-5-2', name: 'Fable 5.2', efforts: EFFORTS },
	{ id: 'claude-sonnet-5-6', name: 'Sonnet 5.6', efforts: EFFORTS },
	{ id: 'claude-haiku-5-5', name: 'Haiku 5.5', efforts: EFFORTS }
];

interface ClaudeCatalog {
	version: string;
	models: ModelChoice[];
}

/** Reads the models from Claude Code's answer to an `initialize` request; undefined for any other line of its output. */
export function parseClaudeCatalog(line: string): ClaudeCatalog | undefined {
	let answer: Record<string, unknown> | undefined;
	try {
		answer = (JSON.parse(line) as { response?: { response?: Record<string, unknown> } }).response?.response;
	} catch {
		return undefined;
	}
	if (!Array.isArray(answer?.models)) {
		return undefined;
	}
	const models = new Map<string, ModelChoice>();
	for (const m of answer.models as Record<string, unknown>[]) {
		// "default" repeats one of the others. Names such as "opus" stand for a model that changes with the CLI: list the model.
		const id = typeof m.resolvedModel === 'string' ? m.resolvedModel : m.value;
		if (m.value === 'default' || m.disabled || typeof id !== 'string' || models.has(id)) {
			continue;
		}
		models.set(id, {
			id,
			name: typeof m.displayName === 'string' ? m.displayName : id,
			efforts: Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((l): l is string => typeof l === 'string') : []
		});
	}
	return { version: typeof answer.claude_code_version === 'string' ? answer.claude_code_version : '0.0.0', models: [...models.values()] };
}

/** Asks a Claude Code CLI for its models. It answers before any prompt, so this starts no conversation and costs nothing. */
function claudeCatalog(cliPath: string, configDir: string | undefined): Promise<ClaudeCatalog | undefined> {
	return new Promise((resolve) => {
		const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config'];
		const env = configDir ? { ...process.env, CLAUDE_CONFIG_DIR: configDir } : process.env;
		const child = spawn(cliPath, args, { cwd: os.tmpdir(), windowsHide: true, shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath), env });
		let pending = '';
		const finish = (catalog?: ClaudeCatalog) => {
			clearTimeout(timer);
			// The end of its input ends the CLI, also behind a .cmd shim, which `kill` would not reach through.
			child.stdin.end();
			resolve(catalog);
		};
		const timer = setTimeout(() => {
			finish();
			child.kill();
		}, 20000);
		child.on('error', () => finish());
		child.on('close', () => finish());
		child.stdin.on('error', () => undefined);
		child.stdout.setEncoding('utf8').on('data', (text: string) => {
			const lines = (pending + text).split('\n');
			pending = lines.pop()!;
			const catalog = lines.map(parseClaudeCatalog).find((c) => !!c);
			if (catalog) {
				finish(catalog);
			}
		});
		child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`);
	});
}

const versionOf = (text: string) => (/(\d+)\.(\d+)\.(\d+)/.exec(text) ?? []).slice(1).map(Number);

/** Whether version `a` is later than `b`; both may be any text that holds a version. */
export function isNewer(a: string, b: string): boolean {
	const [x, y] = [versionOf(a), versionOf(b)];
	const i = [0, 1, 2].find((k) => (x[k] ?? 0) !== (y[k] ?? 0));
	return i !== undefined && (x[i] ?? 0) > (y[i] ?? 0);
}

/**
 * The newest Claude Code that the Claude desktop app and the VS Code extension bring along. Both update by
 * themselves, so they know new models that an older CLI does not list, although it runs them.
 */
export function newestBundledClaude(home = os.homedir(), appData = process.env.APPDATA): string | undefined {
	const folders = (dir: string) => {
		try {
			return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
		} catch {
			return [];
		}
	};
	const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
	const found: { version: string; file: string }[] = [];
	const add = (version: string, files: string[]) => {
		const file = files.find((f) => existsSync(f));
		if (file) {
			found.push({ version, file });
		}
	};
	const extensions = path.join(home, '.vscode', 'extensions');
	for (const name of folders(extensions).filter((n) => n.startsWith('anthropic.claude-code-'))) {
		add(name, [path.join(extensions, name, 'resources', 'native-binary', exe)]);
	}
	const desktop = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code') : path.join(appData ?? path.join(home, '.config'), 'Claude', 'claude-code');
	for (const version of folders(desktop)) {
		const dir = path.join(desktop, version);
		add(version, [dir, ...folders(dir).map((d) => path.join(dir, d))].flatMap((d) => [path.join(d, exe), path.join(d, 'claude.app', 'Contents', 'MacOS', 'claude')]));
	}
	return found.reduce<{ version: string; file: string } | undefined>((best, f) => (!best || isNewer(f.version, best.version) ? f : best), undefined)?.file;
}

/**
 * The models Claude Code offers, newest first: those of the CLI in use, and those of a newer Claude Code that is
 * installed next to it. Empty when no CLI answers.
 */
export async function claudeModels(cliPath: string | undefined, configDir?: string, bundled = newestBundledClaude()): Promise<ModelChoice[]> {
	const [own, other] = await Promise.all([cliPath, bundled].map((p) => (p ? claudeCatalog(p, configDir) : undefined)));
	const newest = own && other && isNewer(other.version, own.version) ? [other, own] : [own];
	const models = new Map<string, ModelChoice>();
	newest.flatMap((c) => c?.models ?? []).forEach((m) => models.has(m.id) || models.set(m.id, m));
	return [...models.values()];
}
