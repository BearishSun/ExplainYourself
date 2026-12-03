import { GIT_SHELL_TOOLS, P4_SHELL_TOOLS } from './agent';
import { P4Base, ShelfSummary } from './p4shadow';
import { claudeConfigDirFor } from './sessions';

/** The Perforce changelist a change set comes from. */
export interface P4ChangeInfo {
	change: string;
	client: string;
	description: string;
	/** Binary files of the changelist, which the review lists but does not diff. */
	binaryFiles: string[];
	base: P4Base;
	/** Set when the base is the shelf. */
	shelf?: ShelfSummary;
}

/** Words the prompts use for the two versions being compared and for history, per version control system. */
export interface VcsTerms {
	/** The version the changes are compared against, as in "the HEAD version". */
	old: string;
	/** The version with the changes, as in "the working tree version". */
	new: string;
	/** What the reviewer does with a change once they accept it, as in "stage each change". */
	accept: string;
	/** Where intent comes from without a session. */
	history: string;
	/** How to read the old version of a file. */
	showOld: string;
}

export const GIT_TERMS: VcsTerms = {
	old: 'HEAD',
	new: 'working tree',
	accept: 'stage',
	history: 'commit history (git log)',
	showOld: 'git show HEAD:<path>'
};

export const P4_TERMS: VcsTerms = {
	old: 'base revision',
	new: 'workspace',
	accept: 'mark as reviewed',
	history: 'file history (p4 filelog, p4 describe, p4 annotate)',
	showOld: 'p4 print -q "<path>#have"'
};

export function vcsTerms(p4: P4ChangeInfo | undefined): VcsTerms {
	if (!p4) {
		return GIT_TERMS;
	}
	return p4.base === 'shelf'
		? { ...P4_TERMS, old: 'base', showOld: `p4 print -q "<depot path>@=${p4.change}" for a shelved file, p4 print -q "<path>#have" for a file opened after shelving` }
		: P4_TERMS;
}

/** How to run review agents for a repository: its Claude profile, and the commands it may run. */
export interface AgentSetup {
	configDir: string;
	shellTools: string[];
	env?: Record<string, string>;
}

export function agentSetup(root: string, p4?: { client: string }): AgentSetup {
	return {
		configDir: claudeConfigDirFor(root),
		shellTools: p4 ? P4_SHELL_TOOLS : GIT_SHELL_TOOLS,
		env: p4 ? { P4CLIENT: p4.client } : undefined
	};
}
