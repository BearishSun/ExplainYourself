import * as path from 'path';
import * as vscode from 'vscode';
import { PASS_TEMPLATE } from '../core/passes';
import { REVIEWER_INSTRUCTIONS_TEMPLATE } from '../core/reviewers';
import { deletePass, deleteReviewer, loadReviewerSetup, loadSetup, saveAreas, savePass, saveReviewer, saveRules, SetupArea } from '../core/setup';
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
	| { type: 'setting'; key: 'passes' | 'reviewers'; value: boolean | string }
	| { type: 'command'; command: string };

/** Commands the setup screen may start. */
const COMMANDS = new Set(['explainYourself.runPasses', 'explainYourself.runReviewers', 'explainYourself.showPrompt']);

/**
 * The setup screen: an editor tab where the rules of the review, its passes and the reviewers of the deep check
 * are edited. Everything it saves goes to the `.explainyourself` folder of the repository.
 */
export class SetupPanel implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private pendingSelect?: string;
	/** What was sent to the screen, for tests. */
	readonly posted: { select?: string; state: { passes: unknown[]; repos: unknown[] } }[] = [];
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly extensionUri: vscode.Uri, private readonly state: AppState) {
		this.disposables.push(
			state.onDidChangeRepo(() => this.refreshQuietly()),
			vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration('explainYourself') && this.refreshQuietly()),
			// Files of the setup edited in a text editor show up here when they are saved.
			vscode.workspace.onDidSaveTextDocument((d) => d.uri.fsPath.split(path.sep).includes('.explainyourself') && this.refreshQuietly())
		);
	}

	dispose(): void {
		this.disposables.forEach((d) => d.dispose());
		this.panel?.dispose();
	}

	/** Opens the setup screen, or brings it to the front. `select` names the page to show, such as "rules". */
	async show(select?: string): Promise<void> {
		if (!this.state.repo) {
			vscode.window.showWarningMessage('ExplainYourself: open a repository first.');
			return;
		}
		if (this.panel) {
			this.panel.reveal();
			await this.post(select);
			return;
		}
		this.pendingSelect = select;
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const panel = vscode.window.createWebviewPanel('explainYourself.setup', 'Review setup', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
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
		log(`Review setup: ${errorMessage(e)}`);
		vscode.window.showErrorMessage(`ExplainYourself: ${errorMessage(e)}`);
		// The screen goes back to what is stored.
		this.refreshQuietly();
	}

	private refreshQuietly(): void {
		this.post().catch((e) => log(`Review setup refresh failed: ${errorMessage(e)}`));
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
		const repo = this.state.repo;
		if (!repo) {
			return;
		}
		if (m.type === 'error') {
			log(`Review setup script error: ${m.message}`);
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
			await config().update(m.key, m.value, vscode.ConfigurationTarget.Global);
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
		if (!this.panel || !repo) {
			return;
		}
		const setup = await loadSetup(repo.root);
		const repos = [];
		for (const part of repo.parts()) {
			repos.push({ prefix: part.prefix, name: part.prefix ? part.prefix.replace(/\/$/, '') : path.basename(repo.root), ...(await loadReviewerSetup(part.repo.root)) });
		}
		const state = {
			root: path.basename(repo.root),
			...setup,
			repos,
			settings: { passes: config().get<boolean>('passes', true), reviewers: config().get<string>('reviewers', 'off') },
			templates: { pass: PASS_TEMPLATE, reviewer: REVIEWER_INSTRUCTIONS_TEMPLATE },
			hasReview: !!this.state.review
		};
		this.posted.push({ select, state });
		this.posted.splice(0, this.posted.length - 5);
		this.panel.webview.postMessage({ type: 'state', select, state });
	}
}
