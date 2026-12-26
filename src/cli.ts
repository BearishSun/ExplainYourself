/**
 * Command line entry of the extension, which the explain-yourself skill of Claude Code and Codex uses.
 *
 *   node cli.js review   [options] [--new-agent [claude|codex]]   Has an agent review the changes, prints the findings.
 *   node cli.js update   [options]                                Brings the review up to date after edits, prints the findings.
 *   node cli.js findings [options]                                Prints the open findings.
 *
 * Options: --repo <dir>, --p4-change <cl> [--p4-base shelf|depot], --message <text> or --message-file <file>, which
 * the reviewer gets with its instructions. A review is written by a fork of the session that runs the command, when
 * that session edited the changes; --caller claude|codex tells which agent that is. Agents, models and checks are those of the extension's settings.
 *
 * The session can also write the review itself, without passes:
 *
 *   node cli.js prepare [--repo <dir>] [--p4-change <cl> [--p4-base shelf|depot]]   Writes the annotated diff and prints the review instructions.
 *   node cli.js submit  [--repo <dir>] [--p4-change <cl>]                           Validates the drafted review and loads it into the extension.
 *
 * --p4-change reviews a pending Perforce changelist of the client that <dir> belongs to. When the changelist has
 * shelved files, prepare needs --p4-base: "shelf" compares with the shelved files, "depot" with the revisions the
 * files were opened at. Submit keeps the base prepare used.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import { buildChangeSet } from './core/changes';
import { AgentPaths, callingSession } from './core/agent';
import { loadCliSettings } from './core/cliSettings';
import { findCodex } from './core/codex';
import { setGitPath } from './core/exec';
import { describeFindings } from './core/findings';
import { finishReview, GenerateSource, loadReviewSetup, runReview, withHistory } from './core/generate';
import { historyDir } from './core/history';
import { migrateRepositoryData } from './core/legacy';
import { setP4Path } from './core/p4';
import { P4Base, P4Shadow } from './core/p4shadow';
import { passChecks } from './core/passes';
import { buildPrompt } from './core/prompt';
import { currentRun } from './core/runs';
import { sessionCacheDir } from './core/sessions';
import { loadReview, reviewDir } from './core/review';
import { loadSubmoduleSelection, Workspace } from './core/workspace';

function arg(name: string): string | undefined {
	const i = process.argv.indexOf(name);
	return i >= 0 ? process.argv[i + 1] : undefined;
}

function quote(s: string): string {
	return `"${s}"`;
}

async function openWorkspace(dir: string): Promise<Workspace> {
	const repo = await Workspace.open(dir);
	await migrateRepositoryData(repo.gitDir);
	// The same submodules as the extension reviews.
	await repo.setSubmodules((await loadSubmoduleSelection(repo.gitDir)) ?? (await loadReview(repo.gitDir))?.submodules ?? []);
	return repo;
}

/** Runs a review or an update with the extension's settings and prints what it found. */
async function review(repo: Workspace, command: 'review' | 'update'): Promise<number> {
	const settings = loadCliSettings();
	const file = arg('--message-file');
	const message = file ? await fs.readFile(path.resolve(file), 'utf8') : arg('--message');
	if (command === 'update' && !(await loadReview(repo.gitDir))) {
		console.log('There is no review yet. Run "review" first.');
		return 1;
	}
	const paths: AgentPaths = { claude: settings.paths.claude, codex: settings.paths.codex ?? (await findCodex()) };
	const fresh = process.argv.includes('--new-agent');
	const wanted = arg('--new-agent');
	const caller = arg('--caller');
	const source: GenerateSource = command === 'update' ? { kind: 'update' } : fresh ? { kind: 'fresh' } : { kind: 'auto', prefer: callingSession(process.env, caller === 'claude' || caller === 'codex' ? caller : undefined) };
	const { review: written, warnings, upToDate } = await runReview(repo, {
		source,
		message,
		paths,
		models: settings.models,
		newAgent: wanted === 'claude' || wanted === 'codex' ? wanted : settings.newAgent,
		passes: settings.passes,
		reviewers: settings.reviewers,
		sessionMaxAgeDays: settings.sessionSearchDays,
		sessionCacheDir: sessionCacheDir(),
		historyDir: historyDir(),
		// Only the steps: the session that waits for the review reads this output.
		onProgress: (p) => p.kind === 'status' && console.log(p.message)
	});
	warnings.forEach((w) => console.log(`warning: ${w}`));
	console.log(`\n${upToDate ? 'No reviewed file changed since the review.' : `Review ${command === 'update' ? 'updated' : 'written'}. It shows in the ExplainYourself panel of VS Code.`} ${describeFindings(written)}`);
	return 0;
}

async function main(): Promise<number> {
	const settings = loadCliSettings();
	setGitPath(settings.gitPath || 'git');
	setP4Path(settings.p4Path || 'p4');
	const command = process.argv[2];
	const change = arg('--p4-change');
	const base = arg('--p4-base');
	if (base !== undefined && base !== 'shelf' && base !== 'depot') {
		console.log('--p4-base is "shelf" or "depot".');
		return 2;
	}
	const dir = path.resolve(arg('--repo') ?? process.cwd());
	let repo: Workspace;
	if (change) {
		const shadow = await P4Shadow.open({ conn: { cwd: dir, client: settings.p4Client || undefined }, change });
		// A new review states its base; submit keeps the one prepare used.
		let switchTo: P4Base | undefined;
		if (command === 'prepare' || command === 'review') {
			switchTo = base as P4Base | undefined;
			if (!switchTo) {
				const shelved = await shadow.shelvedFiles();
				if (shelved.length > 0) {
					console.log(
						`Changelist ${change} has ${shelved.length} shelved file(s). Ask the user which version to review against, then run this command again with the answer:\n` +
							'  --p4-base shelf   only the changes made since the files were shelved (what reviewers have not seen yet)\n' +
							'  --p4-base depot   the whole changelist, against the revisions the files were opened at'
					);
					return 3;
				}
				switchTo = 'depot';
			}
		}
		const opened = await Workspace.openP4(shadow, switchTo);
		opened.warnings.forEach((w) => console.log(`warning: ${w}`));
		repo = opened.workspace;
	} else {
		repo = await openWorkspace(dir);
	}
	repo.diffAlgorithm = settings.diffAlgorithm;
	const draft = path.join(reviewDir(repo.gitDir), 'review.draft.json');

	if (command === 'review' || command === 'update') {
		return review(repo, command);
	}

	if (command === 'findings') {
		const saved = await loadReview(repo.gitDir);
		console.log(saved ? describeFindings(saved) : 'There is no review yet.');
		if (currentRun(repo.gitDir)) {
			console.log('\nA review is being written; more findings may follow.');
		}
		return saved ? 0 : 1;
	}

	if (command === 'prepare') {
		const changes = await buildChangeSet(repo);
		if (changes.files.length === 0) {
			console.log(repo.p4?.base === 'shelf' ? 'Nothing changed since the files were shelved.' : 'There are no changes to review.');
			return 1;
		}
		const submit = `node ${quote(__filename)} submit --repo ${quote(repo.root)}${change ? ` --p4-change ${change}` : ''}`;
		const { guidance, passes } = await loadReviewSetup(repo, changes.files.map((f) => f.path));
		// No passes follow a review written inside the user's own session: it applies their checks itself.
		console.log(buildPrompt(repo.root, changes, { kind: 'skill', outputFile: draft, submitCommand: submit }, guidance, passChecks(passes, new Set(), true)));
		return 0;
	}

	if (command === 'submit') {
		const raw = JSON.parse(await fs.readFile(draft, 'utf8'));
		const changes = await buildChangeSet(repo);
		const { review, warnings } = await withHistory(repo, historyDir(), { kind: 'review' }, () => finishReview(repo, changes, raw, { kind: 'skill', sessionId: arg('--session') }));
		warnings.forEach((w) => console.log(`warning: ${w}`));
		const sections = review.categories.reduce((n, c) => n + c.sections.length, 0);
		console.log(`Review saved: ${review.categories.length} categories, ${sections} sections. ExplainYourself picks it up automatically.`);
		return 0;
	}

	console.log('Usage: node cli.js review|update|findings|prepare|submit [--repo <dir>] [--message <text> | --message-file <file>] [--new-agent [claude|codex]] [--p4-change <changelist> [--p4-base shelf|depot]]');
	return 2;
}

main().then(
	(code) => process.exit(code),
	(e) => {
		console.error(e instanceof Error ? e.message : String(e));
		process.exit(1);
	}
);
