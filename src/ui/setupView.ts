import * as path from 'path';
import * as vscode from 'vscode';
import { DEFAULT_MODELS } from '../core/models';
import { PASS_TEMPLATE } from '../core/passes';
import { REVIEWER_INSTRUCTIONS_TEMPLATE } from '../core/reviewers';
import { deletePass, deleteReviewer, loadReviewerSetup, loadSetup, saveAreas, savePass, saveReviewer, saveRules, SetupArea } from '../core/setup';
import { AGENT_NAMES, AgentKind } from '../core/agent';
import { skillInstalled } from '../core/skill';
import { ClaudeAccount, newAgent } from './claude';
import { diffColorEnabled, setDiffColor } from './reviewView';
import { AppState } from './state';
import { config, errorMessage, log } from './util';

type SetupMessage =
	| { type: 'ready' }
	| { type: 'error'; message: string }
	| { type: 'saveRules'; text: string }
	| { type: 'savePass'; id: string; name?: string; text?: string; enabled?: boolean }
	| { type: 'deletePass'; id: string }
	| { type: 'saveReviewer'; repo: string; id: string; name: string; text: string }
	| { type: 'deleteReviewer'; repo: string; id: string }
	| { type: 'saveAreas'; repo: string; areas: SetupArea[] }
	| { type: 'open'; path: string }
	| { type: 'setting'; key: string; value: boolean | string }
	| { type: 'otherModel'; agent: AgentKind }
	| { type: 'allSettings' }
	| { type: 'installSkill'; agent: AgentKind }
	| { type: 'command'; command: string };

/** Commands the settings screen may start. */
const COMMANDS = new Set(['explainYourself.runPasses', 'explainYourself.runReviewers', 'explainYourself.showPrompt']);

/** The settings the screen changes, besides the on/off settings of `TOGGLES`. */
const SETTINGS = new Set(['model', 'effort', 'codexModel', 'codexEffort', 'newAgent', 'newAgentEffort', 'passes', 'reviewers']);

/** The on/off settings of the display page: key, name, explanation and default. The first two are colors of VS Code itself. */
const TOGGLES: { group: string; items: [key: string, name: string, detail: string, fallback: boolean][] }[] = [
	{
		group: 'Diffs',
		items: [
			['changedLines', 'Changed lines', "VS Code's background color on changed lines.", true],
			['changedWords', 'Changed words', "VS Code's background color on changed words.", true],
			['showSummaries', 'Summaries in diffs', 'Section summaries as comments above each section.', true],
			['summariesExpanded', 'Summaries expanded', 'Expand those comments by default.', true],
			['highlightSections', 'Section highlights', 'Shade the lines each section covers.', true],
			['codeLens', 'Stage hunk buttons', '"Stage hunk" / "Unstage hunk" above each hunk.', true],
			['plainCompare', 'Plain Old ↔ New', 'No highlights, summaries or buttons in the old/new comparison.', false],
			['stageFromEditors', 'Staging in plain editors', 'Stage hunk buttons in editors of repository files too, not only in diffs.', false]
		]
	},
	{
		group: 'Review',
		items: [
			['jumpToNextSection', 'Jump to the next section', 'After staging a section, open the next one with unstaged changes.', true],
			['askForSession', 'Ask which session to fork', 'Before generating a review; otherwise the best match is used.', true]
		]
	}
];
const isColor = (key: string): key is 'changedLines' | 'changedWords' => key === 'changedLines' || key === 'changedWords';
const isToggle = (key: string) => TOGGLES.some((t) => t.items.some(([k]) => k === key));

/** Changes a setting where it is set: in the workspace when that has its own value, otherwise for the user. */
async function updateSetting(key: string, value: boolean | string): Promise<void> {
	if (isColor(key)) {
		await setDiffColor(key, !!value);
	} else if (SETTINGS.has(key) || isToggle(key)) {
		const target = config().inspect(key)?.workspaceValue === undefined ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace;
		await config().update(key, value, target);
	}
}

/**
 * The settings screen: an editor tab with the user's settings (agents, models, when the checks run, display) and
 * the setup of the open repository's reviews: rules, passes and the reviewers of the deep check. The first are
 * VS Code settings; the second is stored in the `.explainyourself` folder of the repository.
 */
export class SetupPanel implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private pendingSelect?: string;
	/** What was sent to the screen, for tests. */
	readonly posted: { select?: string; state: { passes: unknown[]; repos: unknown[]; agents: { models: Record<AgentKind, unknown[]> }; toggles: unknown[] } }[] = [];
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly extensionUri: vscode.Uri, private readonly state: AppState, private readonly account: ClaudeAccount) {
		this.disposables.push(
			state.onDidChangeRepo(() => this.refreshQuietly()),
			account.onDidChange(() => this.refreshQuietly()),
			vscode.workspace.onDidChangeConfiguration((e) => (e.affectsConfiguration('explainYourself') || e.affectsConfiguration('workbench.colorCustomizations')) && this.refreshQuietly()),
			// Files of the setup edited in a text editor show up here when they are saved.
			vscode.workspace.onDidSaveTextDocument((d) => d.uri.fsPath.split(path.sep).includes('.explainyourself') && this.refreshQuietly())
		);
	}

	dispose(): void {
		this.disposables.forEach((d) => d.dispose());
		this.panel?.dispose();
	}

	/** Opens the settings screen, or brings it to the front. `select` names the page to show, such as "rules". */
	async show(select?: string): Promise<void> {
		// New models show up without a restart; the list on screen is replaced when the answer differs.
		this.account.refreshModels(60000).catch((e) => log(`Could not list the models: ${errorMessage(e)}`));
		if (this.panel) {
			this.panel.reveal();
			await this.post(select);
			return;
		}
		this.pendingSelect = select;
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const panel = vscode.window.createWebviewPanel('explainYourself.setup', 'ExplainYourself Settings', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
		this.panel = panel;
		panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
		const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
		const uri = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, name));
		panel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('review.css')}"><link rel="stylesheet" href="${uri('setup.css')}"></head><body><div id="root"></div>
<script nonce="${nonce}" src="${uri('setup.js')}"></script></body></html>`;
		panel.webview.onDidReceiveMessage((m: SetupMessage) => this.receive(m).catch((e) => this.fail(e)));
		panel.onDidDispose(() => (this.panel = undefined));
	}

	private fail(e: unknown): void {
		log(`Settings screen: ${errorMessage(e)}`);
		vscode.window.showErrorMessage(`ExplainYourself: ${errorMessage(e)}`);
		// The screen goes back to what is stored.
		this.refreshQuietly();
	}

	private refreshQuietly(): void {
		this.post().catch((e) => log(`Settings screen refresh failed: ${errorMessage(e)}`));
	}

	/** Root folder of a repository of the workspace, by the path of the submodule it is, "" for the root. */
	private rootOf(prefix: string): string {
		const part = this.state.repo?.parts().find((p) => p.prefix === prefix);
		if (!part) {
			throw new Error(`"${prefix}" is not part of the review.`);
		}
		return part.repo.root;
	}

	private async receive(m: SetupMessage): Promise<void> {
		if (m.type === 'error') {
			log(`Settings screen script error: ${m.message}`);
			return;
		}
		if (m.type === 'ready') {
			await this.post(this.pendingSelect);
			this.pendingSelect = undefined;
			return;
		}
		if (m.type === 'open') {
			await vscode.window.showTextDocument(vscode.Uri.file(m.path), { preview: true, viewColumn: vscode.ViewColumn.Beside });
			return;
		}
		if (m.type === 'command') {
			if (COMMANDS.has(m.command)) {
				await vscode.commands.executeCommand(m.command);
			}
			return;
		}
		if (m.type === 'setting') {
			await updateSetting(m.key, m.value);
			return;
		}
		if (m.type === 'otherModel') {
			const key = m.agent === 'codex' ? 'codexModel' : 'model';
			const id = await vscode.window.showInputBox({
				title: `${AGENT_NAMES[m.agent]} model`,
				prompt: 'The id of any model your account can use, as the CLI takes it. Empty: the default of the CLI.',
				value: config().get<string>(key, ''),
				ignoreFocusOut: true
			});
			if (id !== undefined) {
				await updateSetting(key, id.trim());
			}
			// The list goes back to the stored model, also after Escape.
			await this.post();
			return;
		}
		if (m.type === 'installSkill') {
			await vscode.commands.executeCommand('explainYourself.useInSession', m.agent);
			await this.post();
			return;
		}
		if (m.type === 'allSettings') {
			await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:markopintera.explain-yourself');
			return;
		}
		const repo = this.state.repo;
		if (!repo) {
			return;
		}
		if (m.type === 'saveRules') {
			await saveRules(repo.root, m.text);
		} else if (m.type === 'savePass') {
			await savePass(repo.root, m);
		} else if (m.type === 'deletePass') {
			await deletePass(repo.root, m.id);
		} else if (m.type === 'saveReviewer') {
			await saveReviewer(this.rootOf(m.repo), m);
		} else if (m.type === 'deleteReviewer') {
			await deleteReviewer(this.rootOf(m.repo), m.id);
		} else if (m.type === 'saveAreas') {
			await saveAreas(this.rootOf(m.repo), m.areas);
		}
		// The panel shows scrutiny and reviewers of the stored config.
		await this.state.reloadReview().catch(() => undefined);
		await this.post();
	}

	private async post(select?: string): Promise<void> {
		const repo = this.state.repo;
		if (!this.panel) {
			return;
		}
		const setup = repo ? await loadSetup(repo.root) : { rules: null, passes: [], warnings: [] };
		const repos = [];
		for (const part of repo?.parts() ?? []) {
			repos.push({ prefix: part.prefix, name: part.prefix ? part.prefix.replace(/\/$/, '') : path.basename(part.repo.root), ...(await loadReviewerSetup(part.repo.root)) });
		}
		const state = {
			root: repo ? path.basename(repo.root) : null,
			...setup,
			repos,
			settings: {
				model: config().get<string>('model', DEFAULT_MODELS.claude),
				effort: config().get<string>('effort', ''),
				codexModel: config().get<string>('codexModel', DEFAULT_MODELS.codex),
				codexEffort: config().get<string>('codexEffort', ''),
				newAgent: newAgent(),
				newAgentEffort: config().get<string>('newAgentEffort', ''),
				passes: config().get<boolean>('passes', true),
				reviewers: config().get<string>('reviewers', 'off')
			},
			agents: { installed: { claude: this.account.status.installed, codex: this.account.codex.installed }, models: this.account.models, skills: { claude: await skillInstalled('claude', repo?.agent.configDir), codex: await skillInstalled('codex') } },
			toggles: TOGGLES.map((t) => ({ group: t.group, items: t.items.map(([key, name, detail, fallback]) => ({ key, name, detail, on: isColor(key) ? diffColorEnabled(key) : config().get<boolean>(key, fallback) })) })),
			templates: { pass: PASS_TEMPLATE, reviewer: REVIEWER_INSTRUCTIONS_TEMPLATE },
			hasReview: !!this.state.review
		};
		this.posted.push({ select, state });
		this.posted.splice(0, this.posted.length - 5);
		this.panel.webview.postMessage({ type: 'state', select, state });
	}
}
