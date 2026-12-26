import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentKind } from './agent';
import { claudeConfigDir } from './sessions';

export const SKILL_NAME = 'explain-yourself';

/** Where an agent looks for the user's skills. Claude Code has them per profile (`configDir`). */
export function skillFile(agent: AgentKind, configDir = claudeConfigDir(), home = os.homedir()): string {
	return path.join(agent === 'codex' ? path.join(home, '.agents') : configDir, 'skills', SKILL_NAME, 'SKILL.md');
}

/** The skill that lets a coding session have its changes reviewed, work through the findings and update the review. */
export function skillContent(agent: AgentKind, cliPath: string): string {
	const cli = `node "${cliPath.replace(/\\/g, '/')}"`;
	const running =
		agent === 'codex'
			? `The commands start another agent, which needs the network and writes next to the repository's git data. Neither works in the sandbox, so request to run them outside it (escalated permissions) right away. A review can take 5 to 30 minutes: keep waiting on the running command, with long waits, and do not start it a second time.`
			: `A review can take 5 to 30 minutes, so run \`review\` and \`update\` in the background and wait for the notification that they are done. Do not poll, and do not start one a second time.`;
	return `---
name: ${SKILL_NAME}
description: Have a separate agent review the uncommitted changes (or a pending Perforce changelist) with ExplainYourself, read its findings, and update the review after fixes. The review shows in the ExplainYourself panel of VS Code. Use when the user runs /${SKILL_NAME}, or asks to perform, run, generate or update "the review", "a review of these changes" or an ExplainYourself review, including as one step of a task, such as "perform a review, apply meaningful fixes, then update the review".${
		agent === 'claude' ? `\nallowed-tools: Bash(${cli} *)` : ''
	}
---

# Review the changes with ExplainYourself

Run the commands from the repository that has the changes, or pass \`--repo "<repository root>"\`.

    ${cli} review --caller ${agent}      a new review of all uncommitted changes
    ${cli} update      brings the existing review up to date after edits
    ${cli} findings    lists the open findings again

${running}

\`review\` and \`update\` print the open findings when they finish. By default a fork of this session explains the changes, since it knows why they were made, and a new agent then checks the code. Add \`--new-agent\` when the user wants a reviewer that knows nothing of this session. The models and checks are those of the extension's settings.

## Submodules

A review covers the changes inside a submodule only when that submodule is selected; otherwise it sees at most the submodule's commit pointer. The selection belongs to one working tree, so a new worktree starts without any. Before \`review\`, when the changes to review are inside submodules, check \`explainyourself/settings.json\` in the folder that \`git rev-parse --absolute-git-dir\` prints at the root of the outermost repository (in a worktree, that is not \`<root>/.git\`). If it does not select them, create or edit it:

    { "submodules": ["Platform/PS5", "External/Physics"] }

Paths are relative to the root of the outermost repository, with forward slashes, also for nested submodules. Submodules that are not initialized are skipped. Add the ones that hold the changes, and keep the other entries and settings of the file: they are the user's choice.

## Message to the reviewer

\`--message "<text>"\` goes into the reviewer's prompt; for a long one, write a file and pass \`--message-file <path>\`. Pass on what the user wants the reviewer to know or to look at. On your own, add only facts the code does not show, such as a constraint or a part that is unfinished on purpose. Do not argue that the code is right or steer the reviewer away from something.

## What to do

Do the steps the user asked for. If they only asked for a review, stop after the first step and report the findings.

1. **Review.** Run \`review\`. When a review of these changes exists already and you only edited them since, run \`update\` instead: \`review\` starts over and replaces it.
2. **Fix.** The findings are claims of another agent. Check each in the current code before you act on it.
   - Fix those that hold and matter: bugs, risks, real design or performance problems, wrong or missing documentation.
   - Leave those that are wrong, or whose fix would make the code worse. Note the reason.
   - Findings tagged \`Read\` ask the user to read the code. There is nothing to fix.
   - Ask the user before a fix that changes behavior or an API they decided on.
   - Build and test as you would after any other change.
3. **Update.** Run \`update\` once, after all fixes, with a \`--message\` that says which findings you left and why. The reviewer checks the edits, removes the findings that no longer hold and may report new ones.
4. If the update reports new findings that matter, fix them and update once more. Do not go on after that: report what is left.

Then tell the user, finding by finding and in plain words, what you fixed, what you left and why. The ids are only for you.

## Rules

- Do not stage or commit, unless the user asks. Staging is how the user marks a section as reviewed.
- In the \`explainyourself\` folder of the git data, edit only \`settings.json\`, to select submodules as described above. Leave the review and the other files there alone: the commands write them.
- Do not edit the code or the submodule selection while a review or update runs.

## Perforce

Add \`--p4-change <number>\` (or \`default\`) to each command. When the changelist has shelved files, \`review\` stops and asks for \`--p4-base\`. Ask the user whether to review only the changes made since the files were shelved (\`--p4-base shelf\`) or the whole changelist (\`--p4-base depot\`), each time.
`;
}

/** Installs or updates the skill. Returns its path. */
export async function installSkill(agent: AgentKind, cliPath: string, configDir?: string, home?: string): Promise<string> {
	const file = skillFile(agent, configDir, home);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, skillContent(agent, cliPath), 'utf8');
	return file;
}

export async function skillInstalled(agent: AgentKind, configDir?: string): Promise<boolean> {
	return fs.access(skillFile(agent, configDir)).then(
		() => true,
		() => false
	);
}
