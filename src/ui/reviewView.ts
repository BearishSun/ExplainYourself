import * as path from 'path';
import * as vscode from 'vscode';
import { LineRange } from '../core/diff';
import { focusFirst, isApiSection } from '../core/focus';
import { DEFAULT_MODELS } from '../core/models';
import { bySeverity, Concern, findingsOf, findingSources, levelOf, maxLevel, passSource, ReviewSection } from '../core/review';
import { ClaudeAccount, codexWho } from './claude';
import { AppState } from './state';
import { config, log } from './util';

export type ViewMessage =
	| { type: 'command'; command: string; args?: unknown[] }
	| { type: 'ready' }
	| { type: 'rendered'; buttons: string[] }
	| { type: 'error'; message: string };

const COLOR_KEYS = {
	changedLines: ['diffEditor.insertedLineBackground', 'diffEditor.removedLineBackground'],
	changedWords: ['diffEditor.insertedTextBackground', 'diffEditor.removedTextBackground']
} as const;

/** Whether VS Code's own diff colors are on; turning them off overrides them with transparent colors. */
export function diffColorEnabled(kind: keyof typeof COLOR_KEYS): boolean {
	const custom = vscode.workspace.getConfiguration('workbench').get<Record<string, string>>('colorCustomizations') ?? {};
	return !COLOR_KEYS[kind].every((k) => custom[k] === '#00000000');
}

export async function setDiffColor(kind: keyof typeof COLOR_KEYS, enabled: boolean): Promise<void> {
	const wb = vscode.workspace.getConfiguration('workbench');
	const custom = { ...(wb.inspect<Record<string, string>>('colorCustomizations')?.globalValue ?? {}) };
	for (const k of COLOR_KEYS[kind]) {
		if (enabled) {
			delete custom[k];
		} else {
			custom[k] = '#00000000';
		}
	}
	await wb.update('colorCustomizations', custom, vscode.ConfigurationTarget.Global);
}

/** Sidebar webview showing review categories, summaries and progress. */
export class ReviewView implements vscode.WebviewViewProvider {
	private view?: vscode.WebviewView;
	private pending = false;
	/** Button labels of the last rendered state; integration tests check them. */
	renderedButtons: string[] = [];

	constructor(private readonly extensionUri: vscode.Uri, private readonly state: AppState, private readonly account: ClaudeAccount) {
		const update = () => this.scheduleUpdate();
		state.onDidChangeRepo(update);
		state.onDidChangeReview(update);
		state.onDidChangeGeneration(update);
		account.onDidChange(update);
		vscode.workspace.onDidChangeConfiguration((e) => (e.affectsConfiguration('explainYourself') || e.affectsConfiguration('workbench.colorCustomizations')) && update());
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		view.webview.options = { enableScripts: true, localResourceRoots: [media] };
		const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
		const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'review.css'));
		const js = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'review.js'));
		view.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}"></head><body><div id="root"></div>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
		view.webview.onDidReceiveMessage((m: ViewMessage) => {
			if (m.type === 'ready') {
				this.update();
			} else if (m.type === 'rendered') {
				this.renderedButtons = m.buttons;
			} else if (m.type === 'error') {
				log(`Review panel script error: ${m.message}`);
			} else if (m.type === 'command') {
				vscode.commands.executeCommand(m.command, ...(m.args ?? []));
			}
		});
		view.onDidChangeVisibility(() => view.visible && this.update());
	}

	private scheduleUpdate(): void {
		if (this.pending) {
			return;
		}
		this.pending = true;
		setTimeout(() => {
			this.pending = false;
			this.update();
		}, 50);
	}

	/** Reveals a section card in the view. */
	/** Scrolls the panel to a section when the panel is open, without opening it. */
	follow(sectionId: string): void {
		if (this.view?.visible) {
			this.view.webview.postMessage({ type: 'reveal', sectionId });
		}
	}

	reveal(sectionId: string): void {
		this.view?.show(true);
		this.view?.webview.postMessage({ type: 'reveal', sectionId });
	}

	private update(): void {
		if (!this.view?.visible) {
			return;
		}
		const s = this.state;
		s.warmSessionSearch();
		const repo = s.repo;
		const review = s.review;
		let staged = 0;
		let total = 0;
		const focusMode = s.focusMode;
		const reasons = s.focusReasons();

		// Findings name the pass or the reviewer that reported them.
		const sources = findingSources(review);
		const findings = (list: Concern[] | undefined) => bySeverity(list ?? []).map((c) => ({ tag: c.tag, text: c.text, level: levelOf(c), source: c.source ? (sources.get(c.source) ?? c.source) : undefined }));
		const categories = (review?.categories ?? []).map((c) => {
			const sections = (focusMode ? focusFirst(c.sections, reasons) : c.sections).map((sec) => {
				const range = s.newRange(sec);
				const status = s.sectionStatus(sec);
				if (status !== 'context') {
					total++;
					staged += status === 'staged' ? 1 : 0;
				}
				return {
					id: sec.id,
					file: sec.file,
					title: sec.title,
					summary: sec.summary,
					lines: rangeLabel(range, sec),
					status,
					comparable: !!range && !!s.compareOldRange(sec) && s.headPath(sec) !== null,
					...s.changedLines(sec),
					related: s.relatedSections(sec).map((r) => ({ id: r.id, file: r.file, lines: rangeLabel(s.newRange(r), r) })),
					concerns: findings(sec.concerns),
					level: maxLevel(sec.concerns) ?? null,
					api: isApiSection(sec),
					focus: reasons.get(sec.id) ?? [],

					category: c.title,
					nearby: s.attached.get(sec.id)?.length ?? 0
				};
			});
			const counted = sections.filter((x) => x.status !== 'context');
			// The sections of high importance: those that need a human most, which the category lists first in focus mode.
			const first = counted.filter((x) => x.focus.length > 0);
			return {
				focus: { staged: first.filter((x) => x.status === 'staged').length, total: first.length },
				id: c.id,
				title: c.title,
				oldBehavior: c.oldBehavior,
				newBehavior: c.newBehavior,
				concerns: findings(c.concerns),
				sections,
				staged: counted.filter((x) => x.status === 'staged').length,
				total: counted.length,
				added: counted.reduce((n, x) => n + x.added, 0),
				changed: counted.reduce((n, x) => n + x.changed, 0),
				removed: counted.reduce((n, x) => n + x.removed, 0)
			};
		});


		const own = s.generation;
		const g = s.externalRun && (!own || own.done) ? { ...s.externalRun, done: false, error: undefined } : own;
		this.view.webview.postMessage({
			type: 'state',
			state: {
				repo: repo
					? {
							name: path.basename(repo.root),
							root: repo.root,
							branch: repo.p4 ? null : repo.branch,
							p4: repo.p4
								? {
										change: repo.p4.change,
										client: repo.p4.client,
										description: repo.p4.description.split(/\r?\n/)[0] ?? '',
										binaryFiles: repo.p4.binaryFiles,
										shelf: repo.p4.shelf ?? null,
										warnings: s.p4Warnings
									}
								: null,
							changes: repo.status.length,
							submodules: repo.submodules.map((m) => ({
								path: m.path,
								initialized: m.initialized,
								selected: repo.selectedSubmodules.includes(m.path),
								changed: m.initialized && repo.submoduleChanged(m.path)
							}))
						}
					: null,
				account: this.account.status,
				codex: { ...this.account.codex, who: codexWho(this.account.codex), models: this.account.models.codex.map((m) => [m.id, m.name]) },
				model: config().get<string>('model', DEFAULT_MODELS.claude),
				codexModel: config().get<string>('codexModel', DEFAULT_MODELS.codex),
				effort: config().get<string>('effort', ''),
				codexEffort: config().get<string>('codexEffort', ''),

				canCommit: !!repo && !repo.p4,
				focusMode,
				generation: g ? { running: !g.done, followUp: !!g.followUp, log: g.log.slice(-40), error: g.error } : null,
				review: review
					? {
							generatedAt: review.generatedAt,
							updatedAt: review.updatedAt,
							source: review.source,
							title: review.title,
							overview: review.overview,
							// The level of the worst finding; reviews written before it was recorded tell it by the findings still there.
							passes: (review.passes ?? []).map((p) => ({ name: p.name, findings: p.findings ?? 0, level: p.level ?? maxLevel(findingsOf(review, passSource(p.id))) ?? '', summary: p.summary ?? '', error: p.error ?? '', costUsd: p.costUsd ?? 0, minutes: p.durationMs ? p.durationMs / 60000 : 0 })),
							reviewers: (review.reviewers ?? []).map((r) => ({ name: r.name, files: r.files.length, findings: r.findings ?? 0, level: r.level ?? maxLevel(findingsOf(review, r.id)) ?? '', summary: r.summary ?? '', error: r.error ?? '' })),
							categories,
							staged,
							total,
							stale: [...s.staleFiles]
						}
					: null,
				uncovered: s.uncovered,
				uncoveredPending: s.uncoveredSections().some((u) => s.sectionStatus(u) === 'pending')
			}
		});
	}
}

function rangeLabel(range: LineRange | undefined, section: ReviewSection): string {
	return range ? `${range.start}-${range.end}` : section.oldRange ? `old ${section.oldRange.start}-${section.oldRange.end}` : '';
}
