import { existsSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentRun } from '../core/agent';
import { commitMessageRequest, CommitPlan, CommitResult, commitStaged, planCommit, REVIEW_LEVELS, ReviewLevel, suggestCommitMessage, tagMessage } from '../core/commit';
import { git } from '../core/exec';
import { adoptReview, closeReview, historyDir } from '../core/history';
import { archiveReview, loadReview } from '../core/review';
import { agentModels, ClaudeAccount, newAgent } from './claude';
import { AppState } from './state';
import { errorMessage, log } from './util';

type CommitMessage =
	| { type: 'ready' }
	| { type: 'commit'; message: string; level: ReviewLevel }
	| { type: 'regenerate' }
	| { type: 'refresh' }
	| { type: 'stageAll'; repo: string }
	| { type: 'open'; repo: string; path: string; staged: boolean }
	| { type: 'level'; level: ReviewLevel }
	| { type: 'cancel' }
	| { type: 'error'; message: string };

const LEVEL_KEY = 'explainYourself.reviewLevel';

/** What a commit plan stages and records, to tell whether a suggested message still describes it. */
function signature(plan: CommitPlan): string {
	return JSON.stringify(plan.repos.filter((r) => r.commits).map((r) => [r.path, r.staged.map((f) => `${f.status}${f.path}`), r.pins.map((p) => p.path)]));
}

/**
 * The commit window: an editor tab with the message the review agent suggests, how much of the change a human
 * reviewed, and per repository what the commit takes and what it leaves behind unstaged.
 */
export class CommitPanel implements vscode.Disposable {
	private panel?: vscode.WebviewPanel;
	private plan?: CommitPlan;
	private suggestion: { text?: string; running: boolean; error?: string; status?: string; for?: string } = { running: false };
	private run?: AgentRun;
	private committing = false;
	private results?: CommitResult[];
	private refreshTimer?: NodeJS.Timeout;
	private readonly disposables: vscode.Disposable[] = [];

	constructor(private readonly extensionUri: vscode.Uri, private readonly state: AppState, private readonly account: ClaudeAccount, private readonly memento: vscode.Memento) {
		this.disposables.push(state.onDidChangeRepo(() => this.scheduleRefresh()));
	}

	dispose(): void {
		this.disposables.forEach((d) => d.dispose());
		this.panel?.dispose();
	}

	private get level(): ReviewLevel {
		const saved = this.memento.get<ReviewLevel>(LEVEL_KEY);
		return REVIEW_LEVELS.some((l) => l.id === saved) ? saved! : 'full';
	}

	/** Opens the commit window, or brings it to the front, and asks the agent for a message. */
	async show(): Promise<void> {
		const repo = this.state.repo;
		if (!repo || repo.p4) {
			vscode.window.showWarningMessage(repo?.p4 ? 'ExplainYourself: a Perforce changelist is submitted with p4, not committed here.' : 'ExplainYourself: open a Git repository first.');
			return;
		}
		if (this.panel) {
			this.panel.reveal();
			await this.refresh();
			return;
		}
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const panel = vscode.window.createWebviewPanel('explainYourself.commit', 'Commit', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true });
		this.panel = panel;
		this.results = undefined;
		this.suggestion = { running: false };
		panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
		const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
		const uri = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, name));
		panel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${uri('review.css')}"><link rel="stylesheet" href="${uri('commit.css')}"></head><body><div id="root"></div>
<script nonce="${nonce}" src="${uri('commit.js')}"></script></body></html>`;
		panel.webview.onDidReceiveMessage((m: CommitMessage) => this.receive(m).catch((e) => this.fail(e)));
		panel.onDidDispose(() => {
			this.run?.cancel();
			this.panel = undefined;
		});
	}

	private fail(e: unknown): void {
		log(`Commit window: ${errorMessage(e)}`);
		vscode.window.showErrorMessage(`ExplainYourself: ${errorMessage(e)}`);
	}

	private async receive(m: CommitMessage): Promise<void> {
		const repo = this.state.repo;
		if (m.type === 'error') {
			log(`Commit window script error: ${m.message}`);
		} else if (m.type === 'ready') {
			await this.refresh();
			this.suggest();
		} else if (m.type === 'regenerate') {
			this.suggest();
		} else if (m.type === 'refresh') {
			await this.refresh();
		} else if (m.type === 'level') {
			await this.memento.update(LEVEL_KEY, m.level);
		} else if (m.type === 'cancel') {
			this.panel?.dispose();
		} else if (m.type === 'stageAll' && repo) {
			await this.stageAll(m.repo);
		} else if (m.type === 'open' && repo) {
			const rel = m.repo ? `${m.repo}/${m.path}` : m.path;
			if (!m.repo || repo.selectedSubmodules.includes(m.repo)) {
				await vscode.commands.executeCommand('explainYourself.openDiff', rel, m.staged ? 'staged' : 'unstaged');
			} else {
				await vscode.window.showTextDocument(vscode.Uri.file(repo.absPath(rel)), { preview: true });
			}
		} else if (m.type === 'commit') {
			await this.commit(m.message, m.level);
		}
	}

	private scheduleRefresh(): void {
		if (!this.panel || this.committing) {
			return;
		}
		clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => this.refresh().catch((e) => log(`Commit window refresh failed: ${errorMessage(e)}`)), 200);
	}

	private async refresh(): Promise<void> {
		const repo = this.state.repo;
		if (!this.panel || !repo) {
			return;
		}
		this.plan = await planCommit(repo.root);
		this.post();
	}

	private post(): void {
		const repo = this.state.repo;
		const plan = this.plan;
		if (!this.panel || !repo || !plan) {
			return;
		}
		const review = this.state.review;
		const sections = (review?.categories ?? []).flatMap((c) => c.sections).map((s) => this.state.sectionStatus(s));
		this.panel.webview.postMessage({
			type: 'state',
			state: {
				root: path.basename(repo.root),
				repos: plan.repos.map((r) => ({ path: r.path, branch: r.branch, staged: r.staged, unstaged: r.unstaged, pins: r.pins, commits: r.commits })),
				suggestion: { text: this.suggestion.text, running: this.suggestion.running, error: this.suggestion.error, status: this.suggestion.status, stale: !!this.suggestion.for && this.suggestion.for !== signature(plan) },
				level: this.level,
				levels: REVIEW_LEVELS,
				committing: this.committing,
				results: this.results,
				review: review ? { pending: sections.filter((s) => s === 'pending').length, total: sections.filter((s) => s !== 'context').length } : null
			}
		});
	}

	/** Stages every unstaged change of one repository of the plan. */
	private async stageAll(repoPath: string): Promise<void> {
		const repo = this.state.repo!;
		const target = this.plan?.repos.find((r) => r.path === repoPath);
		if (!target || target.unstaged.length === 0) {
			return;
		}
		if (!repoPath || repo.selectedSubmodules.includes(repoPath)) {
			// Part of the review: staged through the workspace, so that it can be undone.
			await repo.stageFiles(target.unstaged.map((f) => (repoPath ? `${repoPath}/${f.path}` : f.path)), `Stage all in ${repoPath || path.basename(repo.root)}`);
		} else {
			await git(target.root, ['add', '-A', '--', ...target.unstaged.map((f) => f.path)]);
		}
		this.state.scheduleRefresh();
		await this.refresh();
	}

	/** Asks the agent for a message; the review session continues when it still exists. */
	private async suggest(): Promise<void> {
		const repo = this.state.repo;
		const plan = this.plan;
		if (!repo || !plan || this.suggestion.running || !plan.repos.some((r) => r.commits)) {
			return;
		}
		const made = signature(plan);
		this.suggestion = { text: this.suggestion.text, running: true, status: 'Starting the agent…' };
		this.post();
		try {
			if (this.state.externalRun || (this.state.generation && !this.state.generation.done)) {
				throw new Error('The review is still being written; its session writes the message once it is done. Try again then, or type the message.');
			}
			await this.account.refresh();
			if (!this.account.anyInstalled) {
				throw new Error('Neither Claude Code nor Codex was found, so no message can be suggested. Type one.');
			}
			const source = this.state.review?.source;
			const result = await suggestCommitMessage(await commitMessageRequest(plan), {
				paths: this.account.paths,
				models: agentModels(),
				newAgent: newAgent(),
				repoRoot: repo.root,
				session: source?.reviewSessionId && source.reviewCwd && existsSync(source.reviewCwd) ? { id: source.reviewSessionId, cwd: source.reviewCwd, agent: source.agent ?? 'claude', isNew: source.kind === 'fresh' } : undefined,
				agent: repo.agent,
				onStart: (run) => (this.run = run),
				onProgress: (p) => {
					this.suggestion.status = p.kind === 'tool' ? p.message : this.suggestion.status;
					this.post();
				}
			});
			this.suggestion = { text: result.message, running: false, for: made };
			await this.state.addReviewCost(result.costUsd, result.sessionId).catch((e) => log(`Could not record the cost of the commit message: ${errorMessage(e)}`));
		} catch (e) {
			const message = errorMessage(e);
			this.suggestion = { text: this.suggestion.text, running: false, error: message === 'Cancelled.' ? undefined : message.split('\n')[0] };
			if (message !== 'Cancelled.') {
				log(`Commit message: ${message}`);
			}
		} finally {
			this.run = undefined;
			this.post();
		}
	}

	private async commit(message: string, level: ReviewLevel): Promise<void> {
		const repo = this.state.repo;
		if (!repo || this.committing || !message.trim()) {
			return;
		}
		this.run?.cancel();
		this.committing = true;
		this.results = undefined;
		this.post();
		let results: CommitResult[] = [];
		try {
			await this.memento.update(LEVEL_KEY, level);
			results = await commitStaged(repo.root, tagMessage(message, level));
		} finally {
			this.committing = false;
			// The index of every repository changed from outside the workspace: its undo steps no longer apply.
			repo.resetHistory();
			await repo.refresh().catch(() => undefined);
		}
		const failed = results.find((r) => r.error);
		const done = results.filter((r) => r.commit).map((r) => `${r.path || path.basename(repo.root)} ${r.commit}`);
		if (failed || results.length === 0) {
			this.results = results;
			await this.refresh();
			vscode.window.showErrorMessage(
				`ExplainYourself: ${failed ? `the commit failed in ${failed.path || path.basename(repo.root)}: ${failed.error!.split('\n')[0]}` : 'nothing is staged to commit.'}${done.length ? ` Committed before that: ${done.join(', ')}.` : ''}`
			);
			return;
		}
		// With everything committed, the review has nothing left to show.
		if (repo.status.length === 0) {
			const review = await loadReview(repo.gitDir);
			if (review) {
				const commits = results.flatMap((r) => (r.commit ? [{ path: r.path, commit: r.commit }] : []));
				await adoptReview(historyDir(), repo, review)
					.then(() => closeReview(historyDir(), review, () => true, commits))
					.catch((e) => log(`Could not write the review history: ${errorMessage(e)}`));
			}
			await archiveReview(repo.gitDir);
		}
		await this.state.reloadReview();
		this.panel?.dispose();
		vscode.window.showInformationMessage(`ExplainYourself: committed ${done.join(', ')}.`);
	}
}
