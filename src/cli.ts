/**
 * Command line entry used by the /explain-yourself Claude Code skill, so that the session that wrote the code
 * can produce the review itself.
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
import { finishReview, loadReviewSetup } from './core/generate';
import { migrateRepositoryData } from './core/legacy';
import { P4Base, P4Shadow } from './core/p4shadow';
import { passChecks } from './core/passes';
import { buildPrompt } from './core/prompt';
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

async function main(): Promise<number> {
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
		const shadow = await P4Shadow.open({ conn: { cwd: dir }, change });
		// A new review states its base; submit keeps the one prepare used.
		let switchTo: P4Base | undefined;
		if (command === 'prepare') {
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
	const draft = path.join(reviewDir(repo.gitDir), 'review.draft.json');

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
		const { review, warnings } = await finishReview(repo, changes, raw, { kind: 'skill', sessionId: arg('--session') });
		warnings.forEach((w) => console.log(`warning: ${w}`));
		const sections = review.categories.reduce((n, c) => n + c.sections.length, 0);
		console.log(`Review saved: ${review.categories.length} categories, ${sections} sections. ExplainYourself picks it up automatically.`);
		return 0;
	}

	console.log('Usage: node cli.js prepare|submit [--repo <dir>] [--p4-change <changelist> [--p4-base shelf|depot]]');
	return 2;
}

main().then(
	(code) => process.exit(code),
	(e) => {
		console.error(e instanceof Error ? e.message : String(e));
		process.exit(1);
	}
);
