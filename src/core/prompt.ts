import { ChangeSet } from './changes';
import { ReviewGuidance } from './guidance';
import { AGENT_NAMES } from './agent';
import { REVIEW_PROMPT_START, SessionCandidate } from './sessions';
import { GIT_TERMS, VcsTerms, vcsTerms } from './vcs';

/** Longest section the agent should write, in lines shown in the diff, so it reads without scrolling. */
export const SECTION_LINES = 50;

export type PromptMode =
	| { kind: 'fresh'; sessions: SessionCandidate[] }
	| { kind: 'session' }
	| { kind: 'skill'; outputFile: string; submitCommand: string };

function fileList(changes: ChangeSet, guidance: ReviewGuidance): string {
	return changes.files
		.map((f) => {
			const scrutiny = guidance.scrutiny?.get(f.path);
			return `- ${f.path} (${f.status}${f.oldPath ? ` from ${f.oldPath}` : ''}, +${f.added} -${f.removed}${scrutiny ? `; scrutiny: ${scrutiny}` : ''})`;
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

const READING_ORDER = `## Reading order
Order the categories, and the sections within each category, from the easiest to review to the hardest. The reviewer clears the small, simple changes quickly and reaches the most complex ones last, knowing that only a few remain.
- Judge each category and section by its size and by how hard its code is to get right. Short mechanical changes, such as renames, plumbing, simple accessors, boilerplate, code that is only removed, or code that only moved, come first. Code that moved with a few changes is judged by those changes, not by its size. Ordinary logic comes next. Code where mistakes hide, such as concurrency, lifetimes, memory, error handling or subtle invariants, comes last. When two are about equally hard, the smaller one goes first.
- A section that cannot be understood without another one goes after it, even when the other one is larger. Do not reorder for dependencies otherwise.
- Within a category, keep a declaration next to its definition.
- Tests always get their own category, never mixed into a category with production code, and come last, after all production code. Many reviewers skip them. Use one tests category, or a few when the tests cover clearly separate areas.`;

/** How a finding is written. The review agent and the reviewer agents share these rules. */
export const FINDING_RULES = `- tag: the tag of the rule the finding belongs to, as written in the rules, or a short name for the kind of problem, such as "Bug".
- severity: how serious the finding is.
  - critical: an obvious break. The code is wrong and will misbehave: a bug, a crash, undefined behavior, a race, a leak, lost or corrupted data, a broken build, callers that no longer work.
  - medium: a real problem that breaks nothing today: performance, API and architecture problems, risky edge cases.
  - low: documentation, naming, duplication, dead code and other problems of style.
  Between two levels, take the lower one unless you are sure.
- text: name the file and function, say why it is a problem, and give the cleaner alternative in one sentence. Markdown, one or two sentences.
- A finding with the tag \`Read\` and the severity critical reports no problem: it asks the human to read the code themselves, and its text says why in one sentence. The human reads the public API and the code with critical or medium findings, and accepts the rest of the implementation on the word of automated review. Add a \`Read\` finding to implementation code they should not accept that way: code that is hard to get right and costly when wrong (concurrency, lifetimes, memory, ordering, stored formats), code at the heart of the change that the rest depends on, and code you could not fully verify. Keep these rare: a few sections of a large change set, and none in most small ones.`;

/** Rules the agent checks the changes against, and how to report what it finds. */
function reviewChecks(guidance: ReviewGuidance): string {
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
Read them. Flag changes that break the conventions they state, with the tag "Convention".`
			: '';
	return `## Review checks
Besides explaining the changes, report review findings: what a careful reviewer would push back on. A finding about the code of one section goes into that section's concerns; a finding that spans sections or concerns the whole category goes into the category's concerns.

${guidance.rules}${instructions}${scrutiny}

### Reporting findings
${FINDING_RULES}
- Order the findings of each section and category by severity, most severe first.
- Flag only concrete problems in the changed code. Report a problem in unchanged code only when the change extends it.
- Look for findings actively while reading the code, but omit concerns where you find nothing. Do not invent issues.`;
}

export function intro(terms: VcsTerms): string {
	return `${REVIEW_PROMPT_START} A human reviewer will read your categories and summaries next to the diff and ${terms.accept} each change once they understand and accept it.

Assume the reviewer is a competent engineer who is completely unfamiliar with this code. Explain the role of each component and domain term on first mention. Prefer concrete statements ("Load() now retries three times before failing") over vague ones ("improves robustness").

All text fields are rendered as Markdown. Wrap every code identifier, type, file name, setting, command and literal value in backticks, for example \`GpuDevice::EndFrame()\` or \`gpu.TransientIdleFrames\`. Use "- " bullet lists for enumerations of three or more items, and separate paragraphs with a blank line.`;
}

const CATEGORY_RULES = `   - title: a short noun phrase.
   - oldBehavior: what the affected code did before the change. Name the components involved and their role. For new functionality, say what was missing.
   - newBehavior: what the code does after the change, and why it changed.
   - concerns (optional): review findings (see "Review checks") that do not belong to a single section, for example duplication between two sections or an architectural problem of the whole category.
   - sections: the regions of code the reviewer must read to understand the category.`;

const sectionRules = (t: VcsTerms) => `   - A section is a region of code that is meaningful for understanding the change, not only the changed lines. When a function changed meaningfully, mark the whole function so the reviewer reads the new version as a unit, in parts when it is long (see the size rule below). When only a small part of a large function changed, mark that part plus the smallest enclosing construct needed to understand it (a branch, a loop, a block).
   - A method or function whose implementation is longer than 30 lines always gets a section of its own. Never put other code, such as a neighbouring method, in the same section.
   - Size: a section fits on one screen, at most ${SECTION_LINES} lines counting the removed lines shown between its lines, so the reviewer reads it without scrolling. Split longer code into consecutive sections at natural boundaries: a long function gets one section per part (argument checks, setup, the main loop, cleanup), each titled with the function's name and the part, such as "Render: culling". When the changes in a region are far apart, give each change its own section with the code around it, and leave the unchanged code between them out; never stretch a section over unchanged code to join changes. Code that cannot be split, such as one long table, and sections that hold only removed code may be longer.
   - newStart/newEnd: 1-based inclusive lines in the ${t.new} version (the "new" column). Required unless the section covers removed code only. A section that covers a declaration or definition starts at the first line of the documentation comment above it, and ends at its last line, such as the closing brace. Take the numbers from the "new" column of the annotated diff; do not count lines yourself.
   - oldStart/oldEnd: 1-based inclusive lines in the ${t.old} version (the "old" column). Give them when removed or replaced code matters for understanding, for example a deleted or rewritten function. Otherwise omit them.
   - group (optional): a name shared by sections that show parts of one entity in different places, so the reviewer can jump between them. The main case is a declaration and its definition, for example a method added to a header and its implementation in the source file: give both sections the qualified name, such as "GpuDevice::EndFrame". Put grouped sections in the same category, give each part its own section, and do not group code only because one part calls the other.
   - notes (optional): for a section of more than 25 lines made of several distinct parts (for example argument checks, setup, the main loop, cleanup), add one note per part. line is the first ${t.new} line of the part, inside the section; text is one or two sentences on what the part does. The reviewer sees each note as a comment above its part in the diff, not in the review panel. Do not add notes to shorter code, and do not repeat the summary.
   - concerns (optional): review findings (see "Review checks") about the code in this section. The reviewer sees a warning icon next to the section, colored by the most severe finding, and reads them on hover.
   - api: true when the section shows public API or architecture: what other code sees, uses or depends on. That is a declaration in a header or interface file (a class with its public members, a function signature, an enum, a constant, a macro) together with its documentation; a public data layout or file format; an interface exposed to scripts or over a network; the structure of the build or of modules. false for implementation: function bodies, private members and helpers, internal types, tests. The reviewer has a view that shows only the API sections, to judge the design without reading the implementation, so:
     - Never mix the two in one section. Split at the boundary: the public part of a class declaration is one section and its private members another; a function body defined in a header gets an implementation section of its own, unless it is a line or two.
     - A declaration is API even when only its documentation comment changed.
     - When unsure, ask whether someone who calls the code needs to know about the change. If so, it is API.
   - summary: 1-4 sentences on what this region does now and what changed in it, written for someone who has not seen it before. Mention the old behavior where it differs.
   - file: repository-relative path with forward slashes. Sections can point at unchanged files when a short piece of unchanged code is necessary to understand the change (for example a type definition), but keep those rare.
   - Moved code: a diff shows code that moved as removed in one place and added in another, in full, so the reviewer cannot tell how much of it really changed. Look for it: code moved to another file, code in a renamed file, and code moved to another place in its file, relative to the code before and after it. For each move, the summary of the section at the new place starts by saying where the code came from and whether it moved unchanged or also changed. When it changed, name every change, however small, such as a renamed identifier, a changed condition or an added parameter, with where it is, so the reviewer reads those and skips the rest. Compare the removed and added text line by line to tell; do not guess from their size. The section at the old place, which holds only removed code, gets a one-line summary that points to the new place. Give both sections the same group, so the reviewer can jump between them. In a renamed file whose content ${t === GIT_TERMS ? 'git' : 'the diff'} matched, the diff shows only the real changes: say in the file's first section that the file was renamed, and from where.
   - Every changed line ("-" or "+") must belong to at least one section. An empty or binary file has no lines and needs no section; mention it in its category's text when it matters. Each changed line should belong to only one category where possible.
   - Take line numbers from the annotated diff or from reading the files. Never estimate them. Read the ${t.new} file to find the exact start and end of a function.`;

/** Builds the instructions for the review agent. */
export function buildPrompt(root: string, changes: ChangeSet, mode: PromptMode, guidance: ReviewGuidance): string {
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
${CATEGORY_RULES}
3. For each section:
${sectionRules(terms)}
4. title: one line, at most about 80 characters, naming what the change set does, for example "Transient heap pools and GPU memory aliasing".
5. overview: 2-5 sentences that describe the whole change set.

${READING_ORDER}

${reviewChecks(guidance)}

## Rules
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
export function buildUpdatePrompt(root: string, changes: ChangeSet, reviewFile: string, updateFile: string, mode: UpdateMode, guidance: ReviewGuidance): string {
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

${context} Update the review for these edits only. Everything else stays as it is: sections the edits do not touch keep their text, and their positions already follow the edits.

## Inputs
- The edits since the review: ${updateFile}
  Per file: the edits ("-" lines removed since the review, "+" lines added, with current line numbers), the sections they touch with their current positions, edited code that no section covers, and the current diff against ${terms.old} around them. Files that changed too much, or whose ${terms.old} moved, are marked to be reviewed again in full.
- Repository root: ${root}
- Review (JSON; ids of categories and sections, their text, and positions in the reviewed version of each file): ${reviewFile}
- Annotated diff of the complete current change set (${terms.old} -> ${terms.new}): ${changes.annotatedPath}
  Read it only for files to review again in full, or when the context in the edits file is not enough.
${sourceNote(changes)}
## What to produce
Only the categories and sections that change, by id. Everything you leave out stays as it is.
1. Sections the edits touch: for each, give its id and the fields that change, such as summary, newStart/newEnd, notes or concerns. Fields you leave out keep their value. Give the id with "remove": true when the section no longer has changes or no longer makes sense. Leave out a touched section that needs no change.
   Concerns you give replace your own findings of the section, so drop the ones the edits fixed. Findings with a "source" in the review file belong to reviewer agents, which check the edited files again after you: do not repeat them.
2. Edited code that no section covers, when it differs from ${terms.old}: extend a neighbouring section to cover it (give its id and the new range), or add a new section without an id, in the category it belongs to.
3. Files to review again in full: give every section the file needs. Give the id of a previous section you keep, with its current lines; previous sections you leave out are removed.
4. Categories: list the category that holds each section you give, with its "id". Give title, oldBehavior, newBehavior or concerns only when they no longer describe the category after the update. Concerns, when given, replace all of your findings of the category. Add a new category, without an id and with title, oldBehavior and newBehavior, only when the new code fits no existing one; give "before" with the id of the category it should precede.
5. To move a section to another category, list it under that category with its id. "before" with a section id places a section before it; without it, a section keeps its place, and a new one goes after the sections of the same file.
6. title and overview (optional): only when the update changes what the change set does.
7. A category left without sections is removed.

Section rules, for new sections and changed fields:
${sectionRules(terms)}

${READING_ORDER}

${reviewChecks(guidance)}

## Rules
- Read the edits file first. Read the review file, the annotated diff or the source only for what the edits file does not show.
- Keep the group names of the review for entities that still exist, so that sections stay grouped.
- Do not modify any source files.${mode.kind === 'skill' ? ' The only file you write is the update JSON named below.' : ''}

${output}
`;
}
