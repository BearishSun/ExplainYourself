import { promises as fs } from 'fs';
import { builtinText } from './builtin';
import * as path from 'path';
import { ChangeSet } from './changes';
import { isGeneratedFile } from './focus';
import { ReviewGuidance } from './guidance';
import { findingRules, messageNote, sourceNote } from './prompt';
import { reviewersFile, userReviewersFile } from './reviewers';
import { Review } from './review';

export { isPassSource, PassRun, passSource } from './review';
import { REVIEW_PROMPT_START } from './sessions';
import { vcsTerms } from './vcs';

/**
 * A pass: one more turn of the review session, after the review is written, that checks the whole change set for
 * one kind of problem and returns findings only. The session has the diff and the code in its context already,
 * which makes a pass much cheaper than an agent that starts from nothing.
 */
export interface PassDef {
	id: string;
	name: string;
	/** One line on what the pass looks for, for the settings screen. */
	description: string;
	/** What to look for and how to report it, in Markdown. */
	instructions: string;
	enabled: boolean;
	/** One of the passes the extension comes with. */
	builtin: boolean;
	/** The repository's own instructions file, when it has one for this pass. */
	file?: string;
}

interface BuiltinPass {
	id: string;
	name: string;
	description: string;
	text: string;
}

/**
 * The passes the extension comes with, in the order they run. Their instructions are files in its
 * `prompts/passes` folder. Correctness comes first: its findings matter most to the reader who has started.
 */
export const BUILTIN_PASSES: readonly BuiltinPass[] = [
	{
		id: 'correctness',
		name: 'Correctness',
		description: 'Code that is wrong and will misbehave: logic, state and lifetimes, concurrency, error paths, callers and overrides that were not updated, behavior that was removed while something still relies on it.',
		text: builtinText('passes/correctness.md')
	},
	{
		id: 'architecture',
		name: 'Architecture and API design',
		description: 'The design of what the change adds: leaky APIs, classes that do several jobs, dependencies that point the wrong way, features bolted on, names and operations that do not pair.',
		text: builtinText('passes/architecture.md')
	},
	{
		id: 'performance',
		name: 'Performance',
		description: 'Changes that make code slower or heavier where it matters: complexity, allocations, copies, blocking work on hot paths.',
		text: builtinText('passes/performance.md')
	},
	{
		id: 'documentation',
		name: 'Documentation',
		description: 'Documentation and comments that are wrong, missing, noise or hard to read, and documentation that describes the implementation instead of the contract.',
		text: builtinText('passes/documentation.md')
	},
	{
		id: 'code-style',
		name: 'Code style',
		description: 'The conventions of the code base: what the project instructions state, and naming, layout and idioms as the surrounding code has them.',
		text: builtinText('passes/code-style.md')
	}
];

/** Instructions a new pass starts with in the settings screen. */
export const PASS_TEMPLATE = `What this pass looks for, and in which code.

- **Kind of problem**: what to check, and what a violation looks like.

Tag findings \`Tag\`. Say which findings are critical, medium or low.`;

/** A pass id: lower-case letters, digits and dashes, so that it can name a file. */
export function validPassId(id: string): boolean {
	return /^[a-z0-9][a-z0-9-]{0,39}$/.test(id);
}

function record(v: unknown): Record<string, unknown> {
	return (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
}

/** The config file that sets the passes of a repository: its own, else the user's. Null when neither exists. */
async function passConfig(root: string): Promise<{ file: string; passes: Record<string, unknown> } | null> {
	for (const file of [reviewersFile(root), userReviewersFile()]) {
		try {
			return { file, passes: record(record(JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))).passes) };
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
				// Invalid JSON: the reviewer config reports it; the built-in passes apply.
				return null;
			}
		}
	}
	return null;
}

/**
 * The passes of a repository, in the order they run: the built-in ones, then its own. The `passes` object of its
 * `.explainyourself/reviewers.json` can turn each off (`"enabled": false`), replace its instructions
 * (`"instructions": "passes/x.md"`, relative to the config file) and add passes of its own, which need a name or
 * instructions.
 */
export async function loadPasses(root: string): Promise<{ passes: PassDef[]; warnings: string[] }> {
	const config = await passConfig(root);
	const warnings: string[] = [];
	const passes: PassDef[] = [];
	const read = async (id: string, raw: unknown, builtin?: BuiltinPass): Promise<void> => {
		const def = record(raw);
		const ref = typeof def.instructions === 'string' ? def.instructions.trim() : '';
		let instructions = builtin?.text ?? '';
		let file: string | undefined;
		if (ref && config) {
			file = path.resolve(path.dirname(config.file), ref);
			try {
				const text = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '').trim();
				instructions = text || instructions;
			} catch {
				warnings.push(`${config.file}: the instructions of the pass "${id}" (${ref}) could not be read${builtin ? '; the built-in ones are used' : '; the pass is skipped'}.`);
				file = undefined;
			}
		}
		if (!instructions) {
			if (!builtin && !ref) {
				warnings.push(`${config?.file}: the pass "${id}" has no instructions and is skipped.`);
			}
			return;
		}
		passes.push({
			id,
			name: (typeof def.name === 'string' && def.name.trim()) || builtin?.name || id,
			description: builtin?.description ?? '',
			instructions,
			enabled: def.enabled !== false,
			builtin: !!builtin,
			file
		});
	};
	for (const builtin of BUILTIN_PASSES) {
		await read(builtin.id, config?.passes[builtin.id], builtin);
	}
	for (const [id, raw] of Object.entries(config?.passes ?? {})) {
		if (BUILTIN_PASSES.some((b) => b.id === id)) {
			continue;
		}
		if (!validPassId(id)) {
			warnings.push(`${config!.file}: "${id}" is not a valid pass id (lower-case letters, digits and dashes); the pass is skipped.`);
			continue;
		}
		await read(id, raw);
	}
	return { passes, warnings };
}

/** Output of a pass: the same as that of a reviewer agent. */
export const PASS_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['summary', 'findings'],
	properties: {
		summary: { type: 'string', description: 'One or two sentences: what this pass found, for the human reviewer.' },
		findings: {
			type: 'array',
			description: 'Most severe first. Empty when the pass found nothing.',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['file', 'line', 'severity', 'tag', 'text'],
				properties: {
					file: { type: 'string', description: 'Repository-relative path with forward slashes, as in the review.' },
					line: { type: 'integer', description: '1-based line of the problem in the current version of the file (the "new" column of the diff).' },
					section: { type: 'string', description: 'Id of the review section whose change causes the problem, when the problem itself is outside the changed code.' },
					severity: { type: 'string', enum: ['low', 'medium', 'critical'] },
					tag: { type: 'string', description: 'Short name of the kind of problem, as the instructions of the pass give it. "Read" asks the human to read the code themselves.' },
					text: { type: 'string', description: 'Names the function, says what is wrong and when it happens, and gives the fix. Markdown, one to three sentences.' }
				}
			}
		}
	}
} as const;

function scrutinyNote(guidance: ReviewGuidance): string {
	const of = (level: string) => [...(guidance.scrutiny ?? [])].filter(([, s]) => s === level).map(([f]) => f);
	const high = of('high');
	const low = of('low');
	if (high.length === 0 && low.length === 0) {
		return '';
	}
	return `## Scrutiny
${high.length ? `- High, where a mistake is costly: ${high.join(', ')}\n` : ''}${low.length ? `- Low, code that matters little, such as tests and generated code: ${low.join(', ')}\n` : ''}- Every other file is medium.

`;
}

export type PassPromptMode =
	/** The review session continues: a new agent wrote the review, has read the diff, and runs the passes too. */
	| { kind: 'resumed' }
	/**
	 * A new agent starts on the passes, for a review that a fork of the coding session wrote or that came from
	 * elsewhere: it reads the review and the diff first.
	 */
	| { kind: 'fresh'; root: string; reviewFile: string }
	/** The agent that was started for the passes goes on to its next one. */
	| { kind: 'continued' };

/** Builds the instructions for one pass. */
export function buildPassPrompt(pass: PassDef, changes: ChangeSet, review: Review, guidance: ReviewGuidance, mode: PassPromptMode): string {
	const terms = vcsTerms(changes.p4);
	const instructions =
		guidance.instructions.length > 0
			? `## Project instructions
The repository has instructions for coding agents that apply to these changes; they state the conventions of the code base. Read them, unless you read them earlier in this session:
${guidance.instructions.map((f) => `- ${f}`).join('\n')}

`
			: '';
	const areas = guidance.areaNotes ? `## Area notes\n${guidance.areaNotes}\n\n` : '';
	const start =
		mode.kind === 'resumed'
			? `The review is written and the human reviewer is reading it. Check the change set once more, in a separate pass that looks for one kind of problem only: ${pass.name}.`
			: mode.kind === 'continued'
				? `Check the change set once more, in another pass that looks for one kind of problem only: ${pass.name}.`
				: `${REVIEW_PROMPT_START} A review that explains this change set exists already, and the human reviewer is reading it. Your part is to check the change set in separate passes, each for one kind of problem. You wrote neither the code nor the review: judge the code by what it says, not by what the review says about it. This pass looks for one kind of problem only: ${pass.name}.

## Inputs
- Repository root: ${mode.root}
- Review (JSON; categories and sections with their ids, text, positions and the findings reported so far): ${mode.reviewFile}
- Annotated diff of all changes (${terms.old} -> ${terms.new}): ${changes.annotatedPath}
  Each file starts with "=== FILE: <path>". Each line shows the old line number (${terms.old}), the new line number (${terms.new}), a marker (" " context, "-" removed, "+" added) and the text.
${sourceNote(changes)}
Read the review file and the annotated diff completely before you start.`;
	// A new agent has not seen the rules the review was written with; the session that wrote the review, and an agent on a later pass, have.
	const rules = mode.kind === 'fresh' && guidance.rules.trim() ? `## Review rules\nThe review checked the changes against these rules while it explained them. A pass may refer to them.\n\n${guidance.rules.trim()}\n\n` : '';
	const work =
		mode.kind !== 'fresh'
			? `- Work from what you have read in this session: the annotated diff (${changes.annotatedPath}) and the code you opened. Do not read the diff again as a whole; read a part of it or of a file again only where you need the exact code.
- Open code you have not read only where a judgment depends on it. In a file of high scrutiny, follow the changed code to its callers. Elsewhere, a look at a caller or a declaration is enough. Do not explore the code base.`
			: `- Open code beyond the diff only where a judgment depends on it. In a file of high scrutiny, follow the changed code to its callers. Elsewhere, a look at a caller or a declaration is enough. Do not explore the code base.`;
	return `${start}

## ${pass.name}
${pass.instructions}

${rules}${instructions}${scrutinyNote(guidance)}${areas}## How to work
${work}
- In a file of low scrutiny, report only critical findings.
${changes.files.some((f) => isGeneratedFile(f.path)) ? '- Do not check generated files, those with ".generated." in their name, and report nothing about them. The annotated diff leaves out their content.\n' : ''}- Report only what you confirmed in the code. Say when and how the problem happens: which input, state or order of calls.
- Leave out what the review already reports: ${mode.kind === 'resumed' ? 'the findings you gave when you wrote it and in earlier passes' : mode.kind === 'continued' ? 'the "concerns" of its sections and categories, and what you reported in earlier passes' : 'the "concerns" of its sections and categories'}, also when you would word it better. Report something again only when it is more severe than the review says, and then say what makes it so.
- An empty list of findings is a good result. Do not invent problems to have something to report.

## Findings
${findingRules()}
- file and line: where the problem is, in the ${terms.new} version; take the line from the "new" column of the annotated diff or from the file. For removed code, the line after which it was removed. section: only for a problem outside the changed code, such as a caller in another file that the change breaks; give the id of the section whose change causes it.
- summary: one or two sentences on what this pass found.

${mode.kind === 'fresh' ? messageNote(guidance) : ''}## Rules
- Do not modify any files.
- Stay with this pass: leave other kinds of problems to the other passes.

## Output
Return the summary and findings as structured output matching the provided JSON schema.
`;
}

/**
 * What a review is told when the passes follow it: that the thorough search for their kinds of problems is
 * theirs. The review still reports what its rules ask for and what it notices. Empty when no pass is enabled.
 */
export function passesToFollow(passes: readonly PassDef[]): string {
	const enabled = passes.filter((p) => p.enabled);
	if (enabled.length === 0) {
		return '';
	}
	return `

### Passes
Once the review is written, the code is checked again in separate passes, each for one kind of problem: ${enabled.map((p) => p.name).join(', ')}. The passes do the thorough search for those kinds of problems, so do not search for them yourself. Report what the rules above ask for, and what you notice while you explain the code.`;
}

/**
 * The checks of the passes for a prompt that applies them itself: an update of the review, which checks the
 * edited code the way the passes did, or a review that no passes follow (`whole`). A session that ran a pass
 * knows its instructions; a new agent, and a pass that has not run yet, gets them in full.
 */
export function passChecks(passes: readonly PassDef[], known: ReadonlySet<string>, whole = false): string {
	const enabled = passes.filter((p) => p.enabled);
	if (enabled.length === 0) {
		return '';
	}
	const again = enabled.filter((p) => known.has(p.id));
	const full = enabled.filter((p) => !known.has(p.id));
	return `

### Passes
Besides the rules above, the code is checked for the kinds of problems below, each called a pass. ${whole ? 'Check the changes for these as well, and report what you find as concerns of their sections and categories.' : 'Check the edited code for these as well, and report what you find as concerns of its sections.'}${
		again.length ? `\nAs in your passes earlier in this session: ${again.map((p) => p.name).join(', ')}.` : ''
	}${full.map((p) => `\n\n#### ${p.name}\n${p.instructions}`).join('')}`;
}
