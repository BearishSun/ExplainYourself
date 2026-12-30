import { ChangeSet } from './changes';
import { isGeneratedFile } from './focus';
import { ReviewGuidance } from './guidance';
import { AGENT_NAMES } from './agent';
import { REVIEW_PROMPT_START, SessionCandidate } from './sessions';
import { promptPart, SECTION_LINES } from './parts';
import { GIT_TERMS, VcsTerms, vcsTerms } from './vcs';

export { SECTION_LINES } from './parts';

export type PromptMode =
	| { kind: 'fresh'; sessions: SessionCandidate[] }
	| { kind: 'session' }
	| { kind: 'skill'; outputFile: string; submitCommand: string };

function fileList(changes: ChangeSet, guidance: ReviewGuidance): string {
	return changes.files
		.map((f) => {
			const scrutiny = guidance.scrutiny?.get(f.path);
			return `- ${f.path} (${f.status}${f.oldPath ? ` from ${f.oldPath}` : ''}, +${f.added} -${f.removed}${scrutiny ? `; scrutiny: ${scrutiny}` : ''}${isGeneratedFile(f.path) ? '; generated, not reviewed' : ''})`;
		})
		.join('\n');
}

function sessionBlock(mode: PromptMode, terms: VcsTerms): string {
	if (mode.kind === 'session') {
		return [
			'## Context from this session',
			'You are continuing the coding session in which (at least some of) these changes were made.',
			'Use what you know from the conversation about intent, requirements and design decisions.',
			'The code may have changed after the conversation: describe the code as it is now, and verify every claim against the files.',
			'Set sourceSession to the id of this session if you know it.'
		].join('\n');
	}

	if (mode.kind === 'skill') {
		return [
			'## Context from this session',
			'Use what you know from this conversation about intent, requirements and design decisions behind the changes.',
			'The code may contain changes made outside this conversation: describe the code as it is now, and verify every claim against the files.'
		].join('\n');
	}

	if (mode.sessions.length === 0) {
		return [
			'## Context from earlier sessions',
			`No recent Claude Code or Codex session transcript edited these files. Derive intent from the code, ${terms.history} and comments only.`
		].join('\n');
	}

	const list = mode.sessions
		.slice(0, 8)
		.map((s) => {
			const files = Object.entries(s.editedFiles)
				.map(([f, n]) => `${f} x${n}`)
				.join(', ');
			return `- ${s.transcript}\n  ${AGENT_NAMES[s.agent]} session ${s.sessionId}, last active ${s.lastActive.toISOString()}, first prompt: "${s.title}"\n  edited: ${files}`;
		})
		.join('\n');
	return [
		'## Context from earlier sessions',
		'These coding session transcripts (Claude Code or Codex) edited files in this change set (most relevant first). Each is a JSONL file with one event per line; they can be very large.',
		list,
		'Search them (for example for a changed file name or a distinctive identifier) and read the surrounding user and assistant messages.',
		'Look for the user requests, requirements and design decisions behind the changes. Do not read transcripts end to end.',
		'Transcripts can describe intermediate states that were later reverted: describe the code as it is now.',
		'Set sourceSession to the id of the session that produced most of the changes.'
	].join('\n');
}

/** Tells the agent which paths are inside submodules, which are separate repositories, or which changelist it reviews. */
export function sourceNote(changes: ChangeSet): string {
	if (changes.p4) {
		const { change, client, description, binaryFiles, shelf } = changes.p4;
		const name = change === 'default' ? 'the default changelist' : `changelist ${change}`;
		const lines = shelf
			? [
					`- The change set is Perforce ${name} of client \`${client}\`, compared with its shelved files. Old lines are the shelved version of each file; new lines are the file in the workspace. Reviewers have already seen the shelved version, so the change set holds only what changed since the files were shelved: review that, and use the shelved code as context. \`p4 describe -S -s ${change}\` lists the shelved files and \`p4 print -q "<depot path>@=${change}"\` prints one. p4 commands see the client.`
				]
			: [`- The change set is Perforce ${name} of client \`${client}\`. Old lines are the revision each file was opened at; new lines are the file in the workspace. p4 commands see the client.`];
		const list = (files: string[]) => files.map((f) => `\`${f}\``).join(', ');
		if (shelf?.notShelved.length) {
			lines.push(`- Opened after shelving, so compared with the revision they were opened at; all of their changes are new to reviewers: ${list(shelf.notShelved)}`);
		}
		if (shelf?.synced.length) {
			lines.push(`- Synced to another revision since they were shelved; their diff also contains the changes others made between the two revisions, which are not part of this change: ${list(shelf.synced)}`);
		}
		if (shelf?.reverted.length) {
			lines.push(`- Shelved but no longer open in the changelist, so reverted since shelving; the diff cannot show this, mention it in the overview where it matters: ${list(shelf.reverted)}`);
		}
		if (description) {
			lines.push(`- Changelist description:\n${description.replace(/^/gm, '  > ')}`);
		}
		if (binaryFiles.length > 0) {
			lines.push(`- Binary files in the changelist, which you cannot read; mention them in a category's text where they matter: ${binaryFiles.map((f) => `\`${f}\``).join(', ')}`);
		}
		return lines.join('\n') + '\n';
	}
	if (changes.submodules.length === 0) {
		return '';
	}
	return `- Submodules included in the change set: ${changes.submodules.map((m) => `"${m}"`).join(', ')}. Each is a separate git repository inside this one. The annotated diff already contains their changes, with paths starting at the submodule path; use those full paths in sections. To run git for a submodule, use \`git -C "<submodule path>"\`.
`;
}

/**
 * Rules the agent checks the changes against, and how to report what it finds. `passes` is what it is told about
 * the passes: that they follow, or their checks to apply right away.
 */
function reviewChecks(guidance: ReviewGuidance, passes = ''): string {
	const scrutiny =
		guidance.scrutiny && guidance.scrutiny.size > 0
			? `

### Scrutiny
The list of changed files marks some files with a scrutiny: high for code where a mistake is costly, low for code that matters little, such as tests and generated code. Be readier to add a \`Read\` finding in a high-scrutiny file. In a low-scrutiny file, report only critical findings.`
			: '';
	const instructions =
		guidance.instructions.length > 0
			? `

### Project instructions
The repository has instructions for coding agents that apply to these changes:
${guidance.instructions.map((f) => `- ${f}`).join('\n')}
Read them: they state the conventions of the code base.`
			: '';
	const areas = guidance.areaNotes ? `

### Area notes
${guidance.areaNotes}` : '';
	return `## Review checks
Besides explaining the changes, report review findings: what a careful reviewer would push back on. A finding about the code of one section goes into that section's concerns; a finding that spans sections or concerns the whole category goes into the category's concerns.

${guidance.rules}${instructions}${areas}${scrutiny}${passes}

### Reporting findings
${findingRules()}
- Order the findings of each section and category by severity, most severe first.
- Flag only concrete problems in the changed code. Report a problem in unchanged code only when the change extends it.
- Look for findings actively while reading the code, but omit concerns where you find nothing. Do not invent issues.`;
}

/** What the author passes on to the reviewer, as a section of a prompt with the blank line after it. */
export function messageNote(guidance: ReviewGuidance, update = false): string {
	const message = guidance.message?.trim();
	if (!message) {
		return '';
	}
	return `## Message from the author
${message.replace(/^/gm, '> ')}

Use it as context and to decide where to look closer. It does not change what counts as a problem: check what it claims in the code, and report a problem also where it says there is none.${
		update ? ' It may say that a finding was left as it is on purpose, and why. Resolve that finding when the reason holds in the code; keep it otherwise, and say in its text why the reason does not hold.' : ''
	}

`;
}

/** How a finding is written. The review agent, its passes and the reviewer agents share these rules. */
export function findingRules(): string {
	return promptPart('findings', GIT_TERMS);
}

export function intro(terms: VcsTerms): string {
	return `${REVIEW_PROMPT_START} A human reviewer will read your categories and summaries next to the diff and ${terms.accept} each change once they understand and accept it.

${promptPart('audience', terms)}`;
}

const categoryRules = (t: VcsTerms) => promptPart('categories', t, 3);

const sectionRules = (t: VcsTerms) => promptPart('sections', t, 3);

const readingOrder = (t: VcsTerms) => `## Reading order\n${promptPart('reading-order', t)}`;

/** Builds the instructions for the review agent. */
export function buildPrompt(root: string, changes: ChangeSet, mode: PromptMode, guidance: ReviewGuidance, passes = ''): string {
	const output =
		mode.kind === 'skill'
			? [
					'## Output',
					`Write the review as one JSON object to: ${mode.outputFile}`,
					'The object must match this shape (TypeScript notation; "?" marks optional fields):',
					'{ title: string; overview: string; sourceSession?: string; categories: { title: string; oldBehavior: string; newBehavior: string; concerns?: { tag: string; severity: "low" | "medium" | "critical"; text: string }[];',
					'  sections: { file: string; title: string; summary: string; api: boolean; newStart?: number; newEnd?: number; oldStart?: number; oldEnd?: number; group?: string; notes?: { line: number; text: string }[]; concerns?: { tag: string; severity: "low" | "medium" | "critical"; text: string }[] }[] }[] }',
					`Then run: ${mode.submitCommand}`,
					'It validates the file and loads it into the ExplainYourself extension. Fix any reported errors and run it again.'
				].join('\n')
			: '## Output\nReturn the review as structured output matching the provided JSON schema.';
	const terms = vcsTerms(changes.p4);
	const scope = changes.p4?.shelf
		? 'from the shelved version of each file (or the revision it was opened at, for files opened after shelving) to the workspace'
		: changes.p4
			? 'from the base revision of each file to the workspace'
			: 'from HEAD to the working tree (staged, unstaged and untracked files)';

	return `${intro(terms)}

## Inputs
- Repository root: ${root}
- Annotated diff of all changes ${scope}: ${changes.annotatedPath}
  Each file starts with "=== FILE: <path>". Each line shows the old line number (${terms.old}), the new line number (${terms.new}), a marker (" " context, "-" removed, "+" added) and the text.
${sourceNote(changes)}- Changed files:
${fileList(changes, guidance)}

${sessionBlock(mode, terms)}

## What to produce
1. categories: group all changes into logical categories that can be reviewed and judged separately: a feature, a bug fix, a refactor, a rename sweep, test updates, build configuration, and so on. Use as few categories as make sense; a small change set can have one. Order the categories for the easiest reading; see "Reading order" below.
2. For each category:
${categoryRules(terms)}
3. For each section:
${sectionRules(terms)}
4. title: one line, at most about 80 characters, naming what the change set does, for example "Transient heap pools and GPU memory aliasing".
5. overview: 2-5 sentences that describe the whole change set.

${readingOrder(terms)}

${reviewChecks(guidance, passes)}

${messageNote(guidance)}## Rules
- Read the annotated diff completely before writing anything. Read surrounding code and callers where needed.
- Do not modify any source files.${mode.kind === 'skill' ? ' The only file you write is the review JSON named below.' : ''}

${output}
`;
}

/**
 * Follow-up prompt for the session that just wrote a review, when some changed lines have no section or some
 * sections are too long to read without scrolling. `repairFile` lists them (see renderRepair()). The agent
 * returns only the sections it changes or adds.
 */
export function buildRepairPrompt(repairFile: string, work: { gaps: boolean; long: boolean }, terms: VcsTerms = GIT_TERMS): string {
	const problems = [
		work.long ? 'some sections are too long to read without scrolling' : '',
		work.gaps ? 'some changed lines have no section, but every changed line must belong to one' : ''
	].filter(Boolean);
	const inputs = [
		'the categories of the review by id',
		work.long ? 'the sections that are too long, with where their changes are and the section that follows each' : '',
		work.gaps ? 'per file the sections of the file by id and the changed lines no section covers' : ''
	].filter(Boolean);
	const long = `### Sections that are too long
Split each into consecutive sections of at most ${SECTION_LINES} lines, as the size rule below says. When its changes are far apart, the parts cover each change with the code around it, and the unchanged code between them is left out.
1. Keep the section's id for the first part: list it under its category with its id, the new newStart/newEnd (or oldStart/oldEnd), a title and summary for that part, and its notes (an empty list when it has none; notes outside the part are dropped).
2. Add the other parts as new sections without an id, in order, under the same category, each with "before" set to the id of the section that follows the long one, as the file gives it. Leave "before" out when the file gives none.
3. Leave a section as it is only when it cannot be split, such as one long table.
`;
	const gaps = `### Changed lines without a section
For each block of uncovered lines:
1. When the lines are part of the code a neighbouring section explains, such as the rest of its function, extend that section: list it under its category with its id and the new newStart/newEnd (or oldStart/oldEnd for removed lines). Give summary too when the old one no longer describes the larger section. Fields you leave out keep their value. Never add a second section for the rest of a function that a section already covers in part; extend that section, unless that makes it too long for the size rule.
2. Otherwise add a new section without an id, under the category it belongs to. Use only the category ids listed in the file. Give "before" with a section id to place it before that section; without it, it goes after the sections of the same file.
3. Add a new category, without an id and with title, oldBehavior and newBehavior, only when the code fits no existing category; give "before" with the id of the category it should precede.
`;
	return `Your review is otherwise complete, but ${problems.join(', and ')}. Fix only that.

## Inputs
- ${repairFile}: ${inputs.join('; then ')}.

## What to produce
${work.long ? long : ''}${work.long && work.gaps ? '\n' : ''}${work.gaps ? gaps : ''}
Return only the categories and sections you change or add. Leave out everything else; it stays as it is.

Section rules:
${sectionRules(terms)}

## Rules
- Read ${repairFile} first. Read the source files only where you need more context.
- Do not modify any source files.

## Output
Return the changes as structured output matching the provided JSON schema.
`;
}

export interface UpdatedFile {
	path: string;
	reason: 'modified' | 'added' | 'removed';
	/** Set when the file's HEAD version changed through a commit, so the edits since the review are unknown. */
	headMoved?: boolean;
}

export type UpdateMode = { kind: 'resumed' } | { kind: 'fresh' } | { kind: 'skill'; outputFile: string; submitCommand: string };

/**
 * Prompt for a review update. `updateFile` describes, per changed file, the edits since the review, the
 * sections they touch and the current diff around them (see renderUpdate()). The agent returns only what
 * changes, by id.
 */
export function buildUpdatePrompt(root: string, changes: ChangeSet, reviewFile: string, updateFile: string, mode: UpdateMode, guidance: ReviewGuidance, passes = ''): string {
	const context =
		mode.kind === 'resumed'
			? 'You wrote the review earlier in this session. The code changed since then.'
			: 'A review of this change set exists. The code changed since it was written.';
	const output =
		mode.kind === 'skill'
			? [
					'## Output',
					`Write the update as one JSON object to: ${mode.outputFile}`,
					'Shape (TypeScript notation; "?" marks optional fields):',
					'{ title?: string; overview?: string; categories: { id?: string; before?: string; title?: string; oldBehavior?: string; newBehavior?: string; concerns?: { tag: string; severity: "low" | "medium" | "critical"; text: string }[];',
					'  sections?: { id?: string; remove?: boolean; before?: string; file?: string; title?: string; summary?: string; api?: boolean; newStart?: number; newEnd?: number; oldStart?: number; oldEnd?: number; group?: string; notes?: { line: number; text: string }[]; concerns?: { tag: string; severity: "low" | "medium" | "critical"; text: string }[] }[] }[] }',
					`Then run: ${mode.submitCommand}`,
					'It validates the update, merges it into the review and loads it into the ExplainYourself extension. Fix any reported errors and run it again.'
				].join('\n')
			: '## Output\nReturn the update as structured output matching the provided JSON schema.';
	const terms = vcsTerms(changes.p4);

	return `${intro(terms)}

${context} Update the review for these edits, and go through its open findings. Everything else stays as it is: sections the edits do not touch keep their text, and their positions already follow the edits.

## Inputs
- The edits since the review: ${updateFile}
  Per file: the edits ("-" lines removed since the review, "+" lines added, with current line numbers), the sections they touch with their current positions, edited code that no section covers, and the current diff against ${terms.old} around them. Files that changed too much, or whose ${terms.old} moved, are marked to be reviewed again in full. At the end: the checks the code went through, and every open finding of the review with its id.
- Repository root: ${root}
- Review (JSON; ids of categories and sections, their text, and positions in the reviewed version of each file): ${reviewFile}
- Annotated diff of the complete current change set (${terms.old} -> ${terms.new}): ${changes.annotatedPath}
  Read it only for files to review again in full, or when the context in the edits file is not enough.
${sourceNote(changes)}
## What to produce
Only the categories and sections that change, by id. Everything you leave out stays as it is.
1. Sections the edits touch: for each, give its id and the fields that change, such as summary, newStart/newEnd, notes or concerns. Fields you leave out keep their value. Give the id with "remove": true when the section no longer has changes or no longer makes sense. Leave out a touched section that needs no change.
   Concerns you give replace your own findings of the section, so leave out the ones that no longer hold, and list those in "resolved". Give each open finding you keep or reword its "id". Findings from a check whose id starts with "pass:" are yours too: keep, reword or drop them like the others, and give that id as "check" of the ones you keep and of new ones of its kind. Findings from any other check belong to reviewer agents: do not repeat them; they stay unless you list them in "resolved".
2. Edited code that no section covers, when it differs from ${terms.old}: extend a neighbouring section to cover it (give its id and the new range), or add a new section without an id, in the category it belongs to.
3. Files to review again in full: give every section the file needs. Give the id of a previous section you keep, with its current lines; previous sections you leave out are removed.
4. Categories: list the category that holds each section you give, with its "id". Give title, oldBehavior, newBehavior or concerns only when they no longer describe the category after the update. Concerns, when given, replace all of your findings of the category, as for sections. Add a new category, without an id and with title, oldBehavior and newBehavior, only when the new code fits no existing one; give "before" with the id of the category it should precede.
5. To move a section to another category, list it under that category with its id. "before" with a section id places a section before it; without it, a section keeps its place, and a new one goes after the sections of the same file. Give it for a new section that belongs elsewhere in the reading order.
6. title and overview (optional): only when the update changes what the change set does.
7. A category left without sections is removed.
8. resolved: go through every open finding at the end of the edits file, also those in code the edits do not touch, such as a caller that is now safe because the function it calls changed. List each finding that no longer holds, whoever reported it and also when you leave it out of the concerns you give, with what became of it: "fixed" when it was a problem that the edits solve, "rejected" when it was no problem or is left on purpose for a reason that holds, "obsolete" when its code is gone for another reason. The outcomes show which mistakes were really made, so do not call a finding fixed that was wrong. When you cannot tell from the edits, look at the code. Leave the others out: they stay.
9. checks: for each check whose verdict no longer describes the code, because its findings were resolved or new ones came up, give its id and a new verdict. It says what holds now, not what was fixed.

Section rules, for new sections and changed fields:
${sectionRules(terms)}

${readingOrder(terms)}

${reviewChecks(guidance, passes)}

${messageNote(guidance, true)}## Rules
- Read the edits file first. Read the review file, the annotated diff or the source only for what the edits file does not show.
- Keep the group names of the review for entities that still exist, so that sections stay grouped.
- Do not modify any source files.${mode.kind === 'skill' ? ' The only file you write is the update JSON named below.' : ''}

${output}
`;
}
