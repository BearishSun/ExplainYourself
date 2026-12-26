import { execFile } from 'child_process';
import { existsSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AGENT_NAMES, AgentKind, agentForModel, AgentModels, AgentPaths } from '../core/agent';
import { CODEX_DEFAULT_MODEL, codexAccount, codexModels, findCodex } from '../core/codex';
import { CliSettings } from '../core/cliSettings';
import { claudeModels, DEFAULT_MODELS, FALLBACK_CLAUDE_MODELS, ModelChoice } from '../core/models';
import { claudeConfigDir, claudeProfileName } from '../core/sessions';
import { config, log } from './util';

export interface AuthStatus {
	installed: boolean;
	loggedIn: boolean;
	email?: string;
	method?: string;
	orgName?: string;
	/** Subscription, such as "max" or "team". */
	plan?: string;
	/** Config dir the status was read from, and its profile name ("default", "work"). */
	configDir?: string;
	profile?: string;
}

function run(file: string, args: string[], timeoutMs = 15000, env?: Record<string, string>): Promise<string> {
	return new Promise((resolve, reject) => {
		const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(file);
		execFile(file, args, { timeout: timeoutMs, windowsHide: true, shell, env: env && { ...process.env, ...env } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
	});
}

/** Locates the Claude Code CLI: the configured path, PATH, or the default install locations. */
export async function resolveClaudePath(): Promise<string | undefined> {
	const configured = config().get<string>('claudePath');
	if (configured) {
		return configured;
	}

	try {
		const out = await run(process.platform === 'win32' ? 'where' : 'which', ['claude'], 5000);
		const candidates = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		const exe = candidates.find((c) => /\.exe$/i.test(c)) ?? candidates[0];
		if (exe) {
			return exe;
		}
	} catch {
		// Not on PATH.
	}

	const home = os.homedir();
	const known = process.platform === 'win32'
		? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA ?? '', 'npm', 'claude.cmd')]
		: [path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude'];
	return known.find((p) => existsSync(p));
}

/** Sign-in state of the Claude profile in `configDir`, or of the default profile. */
export async function authStatus(claudePath: string | undefined, configDir?: string): Promise<AuthStatus> {
	if (!claudePath) {
		return { installed: false, loggedIn: false };
	}
	try {
		const out = JSON.parse(await run(claudePath, ['auth', 'status', '--json'], 15000, configDir ? { CLAUDE_CONFIG_DIR: configDir } : undefined));
		return withProfile({ installed: true, loggedIn: !!out.loggedIn, email: out.email ?? undefined, method: out.authMethod, orgName: out.orgName ?? undefined, plan: out.subscriptionType ?? undefined }, out.configDirectory ?? configDir);
	} catch (e) {
		// `auth status` exits non-zero when signed out but still prints JSON on stdout.
		const stdout = (e as { stdout?: string }).stdout;
		if (stdout) {
			try {
				const out = JSON.parse(stdout);
				return withProfile({ installed: true, loggedIn: !!out.loggedIn, email: out.email ?? undefined, method: out.authMethod }, out.configDirectory ?? configDir);
			} catch {
				// Fall through.
			}
		}
		log(`claude auth status failed: ${e}`);
		return withProfile({ installed: existsSync(claudePath) || !path.isAbsolute(claudePath), loggedIn: false }, configDir);
	}
}

function withProfile(status: AuthStatus, configDir = claudeConfigDir()): AuthStatus {
	return { ...status, configDir, profile: claudeProfileName(configDir) };
}

export interface CodexStatus {
	installed: boolean;
	loggedIn: boolean;
	/** What `codex login status` printed, such as "Logged in using ChatGPT". */
	detail?: string;
	email?: string;
	/** ChatGPT plan, such as "plus". */
	plan?: string;
	apiKey?: boolean;
}

/** How a Codex sign-in reads: its email, or how it signs in. */
export function codexWho(status: CodexStatus): string {
	return status.email || (status.apiKey ? 'API key' : status.detail || 'signed in');
}

/** The ChatGPT plan of a Codex sign-in, as "ChatGPT Plus". */
export function codexPlan(status: CodexStatus): string | undefined {
	return status.plan ? `ChatGPT ${status.plan.charAt(0).toUpperCase()}${status.plan.slice(1)}` : undefined;
}

let codexLookup: { configured: string; path: Promise<string | undefined>; at: number } | undefined;

/**
 * Locates the Codex CLI, reusing the last answer because finding the newest runs every candidate. It looks again
 * when the setting changes, when the CLI it found is gone (an update of the Codex app moves it to a new versioned
 * folder), and a minute after finding none.
 */
export async function resolveCodexPath(): Promise<string | undefined> {
	const configured = config().get<string>('codexPath') ?? '';
	if (codexLookup?.configured === configured) {
		const found = await codexLookup.path;
		if (found ? existsSync(found) || !path.isAbsolute(found) : Date.now() - codexLookup.at < 60000) {
			return found;
		}
	}
	codexLookup = { configured, path: findCodex(configured || undefined), at: Date.now() };
	return codexLookup.path;
}

export async function codexStatus(codexPath: string | undefined): Promise<CodexStatus> {
	if (!codexPath) {
		return { installed: false, loggedIn: false };
	}
	// `codex login status` prints to stderr, and exits non-zero when signed out; a CLI that does not start is not installed.
	const status = await new Promise<{ code: unknown; text: string }>((resolve) => {
		const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(codexPath);
		execFile(codexPath, ['login', 'status'], { timeout: 15000, windowsHide: true, shell }, (err, stdout, stderr) =>
			resolve({ code: err ? (err as { code?: unknown }).code : 0, text: `${stdout}${stderr}`.trim() })
		);
	});
	if (status.code !== 0) {
		return { installed: typeof status.code === 'number', loggedIn: false, detail: status.text || undefined };
	}
	return { installed: true, loggedIn: true, detail: status.text || undefined, ...codexAccount() };
}

/** The model and effort settings of each agent; empty settings leave the choice to the agent. */
export function agentModels(): AgentModels {
	const setting = (key: string, fallback = '') => config().get<string>(key, fallback) || undefined;
	return {
		claude: setting('model', DEFAULT_MODELS.claude),
		codex: setting('codexModel', DEFAULT_MODELS.codex),
		effort: { claude: setting('effort'), codex: setting('codexEffort') },
		// Chosen from the levels of the agent for new reviews; the other agent may not have that level.
		newEffort: { [newAgent()]: setting('newAgentEffort') }
	};
}

/** The settings for reviews that are started outside VS Code. */
export function cliSettings(paths: AgentPaths): CliSettings {
	return {
		paths,
		models: agentModels(),
		newAgent: newAgent(),
		passes: config().get<boolean>('passes', true),
		reviewers: config().get<CliSettings['reviewers']>('reviewers', 'off'),
		sessionSearchDays: config().get<number>('sessionSearchDays', 14),
		diffAlgorithm: config().get<string>('diffAlgorithm', 'histogram'),
		gitPath: config().get<string>('gitPath', ''),
		p4Path: config().get<string>('p4Path', ''),
		p4Client: config().get<string>('p4Client', '')
	};
}

/** The agent for reviews that continue no session. */
export function newAgent(): AgentKind {
	return config().get<string>('newAgent', 'claude') === 'codex' ? 'codex' : 'claude';
}

/**
 * Versions before per-agent models had one model setting, whose model also picked the agent. A Codex model there
 * moves to the Codex model setting and makes Codex the agent for new reviews, where it was set.
 */
export async function migrateModelSetting(): Promise<void> {
	const inspect = config().inspect<string>('model');
	const scopes: [string | undefined, vscode.ConfigurationTarget][] = [
		[inspect?.globalValue, vscode.ConfigurationTarget.Global],
		[inspect?.workspaceValue, vscode.ConfigurationTarget.Workspace]
	];
	for (const [value, target] of scopes) {
		if (value && agentForModel(value) === 'codex') {
			await config().update('codexModel', value === CODEX_DEFAULT_MODEL ? '' : value, target);
			await config().update('newAgent', 'codex', target);
			await config().update('model', undefined, target);
		}
	}
}

/** Sign-in state of one agent, as the panel shows it. */
export interface AgentStatus {
	installed: boolean;
	loggedIn: boolean;
}

/**
 * Status bar entry for the accounts the extension uses: the Claude account and the Codex sign-in. Reviews run in
 * either, depending on the session they continue; the entry warns about the agent for new reviews.
 */
export class ClaudeAccount implements vscode.Disposable {
	private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	private readonly disposables: vscode.Disposable[] = [this.item];
	status: AuthStatus = { installed: false, loggedIn: false };
	claudePath: string | undefined;
	codex: CodexStatus = { installed: false, loggedIn: false };
	codexPath: string | undefined;
	/** Models each agent offers, as its CLI last told; without the Codex CLI, none for Codex. */
	models: Record<AgentKind, ModelChoice[]> = { claude: FALLBACK_CLAUDE_MODELS, codex: [] };
	/** What the models were read with and when. */
	private modelsRead = { from: '', at: 0 };
	private readonly emitter = new vscode.EventEmitter<void>();
	readonly onDidChange = this.emitter.event;
	private refreshes = 0;

	/** `configDir`: Claude profile of the open repository; sign-in and the status apply to it. Unset: the default profile. */
	constructor(private configDir: string | undefined) {
		this.item.command = 'explainYourself.account';
		this.item.show();
		this.disposables.push(this.emitter);
		this.disposables.push(
			vscode.workspace.onDidChangeConfiguration(
				(e) => (e.affectsConfiguration('explainYourself.claudePath') || e.affectsConfiguration('explainYourself.codexPath') || e.affectsConfiguration('explainYourself.newAgent')) && this.refresh()
			)
		);
	}

	/** The CLIs found, for running agents. */
	get paths(): AgentPaths {
		return { claude: this.claudePath, codex: this.codexPath };
	}

	/** Sign-in state of an agent. */
	statusOf(agent: AgentKind): AgentStatus {
		return agent === 'codex' ? this.codex : this.status;
	}

	/** Whether any agent can run. */
	get anyInstalled(): boolean {
		return this.status.installed || this.codex.installed;
	}

	dispose(): void {
		this.disposables.forEach((d) => d.dispose());
	}

	/** Switches to the Claude profile of the open repository. */
	setConfigDir(configDir: string | undefined): void {
		if (configDir !== this.configDir) {
			this.configDir = configDir;
			this.refresh();
		}
	}

	async refresh(): Promise<void> {
		// Only the latest refresh applies, so a slow status of the previous profile cannot replace the current one.
		const refresh = ++this.refreshes;
		const [claude, codex] = await Promise.all([
			resolveClaudePath().then(async (p) => ({ path: p, status: await authStatus(p, this.configDir) })),
			resolveCodexPath().then(async (p) => ({ path: p, status: await codexStatus(p) }))
		]);
		if (refresh !== this.refreshes) {
			return;
		}
		this.claudePath = claude.path;
		this.status = claude.status;
		this.codexPath = codex.path;
		this.codex = codex.status;
		this.showStatus();
		this.emitter.fire();
		this.refreshModels(60 * 60000).catch((e) => log(`Could not list the models: ${e}`));
	}

	/** Asks the CLIs for their models, unless the same ones answered less than `maxAgeMs` ago. */
	async refreshModels(maxAgeMs: number): Promise<void> {
		const from = JSON.stringify([this.claudePath, this.configDir, this.codexPath, this.codex.installed]);
		if (from === this.modelsRead.from && Date.now() - this.modelsRead.at < maxAgeMs) {
			return;
		}
		this.modelsRead = { from, at: Date.now() };
		const [claude, codex] = await Promise.all([claudeModels(this.claudePath, this.configDir), this.codex.installed ? codexModels(this.codexPath) : []]);
		if (from !== this.modelsRead.from) {
			return;
		}
		// A CLI that did not answer this time keeps the list it gave before.
		const models = { claude: claude.length > 0 ? claude : this.models.claude, codex: codex.length > 0 || !this.codex.installed ? codex : this.models.codex };
		if (JSON.stringify(models) !== JSON.stringify(this.models)) {
			this.models = models;
			this.emitter.fire();
		}
	}

	private showStatus(): void {
		const { status, codex } = this;
		const suffix = status.profile && status.profile !== 'default' ? ` (${status.profile})` : '';
		const claudeLine = !status.installed
			? 'Claude Code: not installed (set explainYourself.claudePath if it is)'
			: !status.loggedIn
				? `Claude${suffix}: not signed in`
				: `Claude${suffix}: ${status.email ?? 'signed in'} (${status.method ?? 'unknown method'})\nCLI: ${this.claudePath}\nProfile: ${status.profile} (${status.configDir})`;
		const codexLine = !codex.installed
			? 'Codex: not installed (set explainYourself.codexPath if it is)'
			: !codex.loggedIn
				? 'Codex: not signed in'
				: `Codex: ${codexWho(codex)}${codexPlan(codex) ? ` (${codexPlan(codex)})` : ''}\nCLI: ${this.codexPath}`;
		const ready = [status.loggedIn ? `Claude${suffix}` : '', codex.loggedIn ? 'Codex' : ''].filter(Boolean);
		const preferred = this.statusOf(newAgent());
		this.item.text = ready.length === 0 ? (this.anyInstalled ? '$(account) Sign in to Claude or Codex' : '$(warning) No Claude Code or Codex') : `${preferred.loggedIn ? '$(sparkle)' : '$(warning)'} ${ready.join(' · ')}`;
		this.item.tooltip = `${claudeLine}\n\n${codexLine}\n\nNew reviews without a session use ${AGENT_NAMES[newAgent()]}. Click to sign in or out.`;
	}

	private runInTerminal(name: string, command: string, agent: AgentKind): void {
		const terminal = vscode.window.createTerminal({ name, env: this.configDir && agent === 'claude' ? { CLAUDE_CONFIG_DIR: this.configDir } : undefined });
		terminal.show();
		terminal.sendText(command);
		const sub = vscode.window.onDidCloseTerminal((t) => {
			if (t === terminal) {
				sub.dispose();
				this.refresh();
			}
		});
		// Sign-in completes in the browser; poll so the status updates without closing the terminal.
		let polls = 0;
		const timer = setInterval(async () => {
			await this.refresh();
			if (this.statusOf(agent).loggedIn || ++polls > 60) {
				clearInterval(timer);
			}
		}, 5000);
	}

	private quote(p: string): string {
		return process.platform === 'win32' ? `& "${p}"` : `"${p}"`;
	}

	signIn(agent: AgentKind = newAgent()): void {
		const cli = this.paths[agent];
		if (!cli) {
			this.install(agent);
		} else if (agent === 'codex') {
			this.runInTerminal('Codex sign-in', `${this.quote(cli)} login`, agent);
		} else {
			this.runInTerminal('Claude sign-in', `${this.quote(cli)} auth login --claudeai`, agent);
		}
	}

	signOut(agent: AgentKind): void {
		const cli = this.paths[agent];
		if (cli) {
			this.runInTerminal(`${AGENT_NAMES[agent]} sign-out`, agent === 'codex' ? `${this.quote(cli)} logout` : `${this.quote(cli)} auth logout`, agent);
		}
	}

	install(agent: AgentKind): void {
		if (agent === 'codex') {
			this.runInTerminal('Install Codex', 'npm install -g @openai/codex', agent);
			return;
		}
		const command = process.platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash';
		this.runInTerminal('Install Claude Code', command, agent);
	}

	async showMenu(): Promise<void> {
		await this.refresh();
		type Item = vscode.QuickPickItem & { action?: () => void };
		const items: Item[] = [{ label: `Claude (${this.status.profile} profile)`, kind: vscode.QuickPickItemKind.Separator }];
		if (!this.status.installed) {
			items.push({ label: '$(cloud-download) Install Claude Code', action: () => this.install('claude') });
			items.push({ label: '$(gear) Set path to the claude executable', action: () => vscode.commands.executeCommand('workbench.action.openSettings', 'explainYourself.claudePath') });
		} else if (!this.status.loggedIn) {
			items.push({ label: '$(sign-in) Sign in with your Claude subscription', action: () => this.signIn('claude') });
		} else {
			items.push({ label: `$(account) ${this.status.email ?? 'Signed in'}`, description: this.status.orgName });
			items.push({ label: '$(sign-in) Sign in with a different Claude account', action: () => this.signIn('claude') });
			items.push({ label: '$(sign-out) Sign out of Claude', action: () => this.signOut('claude') });
		}
		items.push({ label: 'Codex', kind: vscode.QuickPickItemKind.Separator });
		if (!this.codex.installed) {
			items.push({ label: '$(cloud-download) Install the Codex CLI (npm)', description: 'or install the Codex app', action: () => this.install('codex') });
			items.push({ label: '$(gear) Set path to the codex executable', action: () => vscode.commands.executeCommand('workbench.action.openSettings', 'explainYourself.codexPath') });
		} else if (!this.codex.loggedIn) {
			items.push({ label: '$(sign-in) Sign in to Codex', action: () => this.signIn('codex') });
		} else {
			items.push({ label: `$(account) ${codexWho(this.codex)}`, description: codexPlan(this.codex) ?? this.codex.detail });
			items.push({ label: '$(sign-in) Sign in to Codex with a different account', action: () => this.signIn('codex') });
			items.push({ label: '$(sign-out) Sign out of Codex', action: () => this.signOut('codex') });
		}
		items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
		items.push({ label: '$(refresh) Refresh status', action: () => this.refresh() });
		const pick = await vscode.window.showQuickPick(items, { title: 'Accounts used by ExplainYourself' });
		pick?.action?.();
	}
}
