import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { builtinText } from './builtin';
import type { Scrutiny } from './reviewers';

/** What the review agent checks the changes against, besides understanding them. */
export interface ReviewGuidance {
	/** Review rules in Markdown: the user's or repository's rules file, or the defaults. */
	rules: string;
	/** Repository-relative paths of instruction files for coding agents (CLAUDE.md, AGENTS.md) that apply to the changes. */
	instructions: string[];
	/** Scrutiny of the changed files that the reviewer config rates other than medium. */
	scrutiny?: ReadonlyMap<string, Scrutiny>;
	/** Where to find the notes on the areas of the code that have changed files: the instructions of their reviewers. */
	areaNotes?: string;
	/** What the session or person that asked for the review passes on to the reviewer. */
	message?: string;
}

/** Rules used when neither the repository nor the user has a rules file: correctness and what applies to all code. */
export const DEFAULT_REVIEW_RULES = builtinText('rules.md');

/** Repository rules file; overrides the user's rules for everyone working in the repository. */
export function repositoryRulesFile(root: string): string {
	return path.join(root, '.explainyourself', 'review-rules.md');
}

/** The user's rules file, shared by all repositories. */
export function userRulesFile(): string {
	return path.join(os.homedir(), '.explainyourself', 'review-rules.md');
}

/** The rules file that applies to a repository, or null when the defaults apply. */
export async function activeRulesFile(root: string): Promise<string | null> {
	for (const file of [repositoryRulesFile(root), userRulesFile()]) {
		try {
			if ((await fs.readFile(file, 'utf8')).trim()) {
				return file;
			}
		} catch {
			// No rules file here.
		}
	}
	return null;
}

const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md', path.join('.claude', 'CLAUDE.md')];

/**
 * Instruction files for coding agents that apply to the given files: those in the repository root and in
 * every directory between the root and a file, outermost first.
 */
export async function findInstructionFiles(root: string, files: Iterable<string>): Promise<string[]> {
	const dirs = new Set<string>(['']);
	for (const file of files) {
		for (let dir = path.posix.dirname(file); dir !== '.' && dir !== '' && !dirs.has(dir); dir = path.posix.dirname(dir)) {
			dirs.add(dir);
		}
	}
	const found: string[] = [];
	for (const dir of [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))) {
		for (const name of INSTRUCTION_FILES) {
			const rel = path.posix.join(dir, name.split(path.sep).join('/'));
			try {
				if ((await fs.stat(path.join(root, rel))).isFile()) {
					found.push(rel);
				}
			} catch {
				// Not present.
			}
		}
	}
	return found;
}

export async function loadGuidance(root: string, files: Iterable<string>): Promise<ReviewGuidance> {
	const rulesFile = await activeRulesFile(root);
	return {
		rules: rulesFile ? (await fs.readFile(rulesFile, 'utf8')).trim() : DEFAULT_REVIEW_RULES.trim(),
		instructions: await findInstructionFiles(root, files)
	};
}
