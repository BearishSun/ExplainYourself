import { builtinText } from './builtin';
import { VcsTerms } from './vcs';

/** Longest section the agent should write, in lines shown in the diff, so it reads without scrolling. */
export const SECTION_LINES = 50;

/**
 * The parts of the review prompt that are prose: who the review is written for, what a category and a section
 * hold, the reading order, and how findings are written. Each is a file in the `prompts` folder of the
 * extension. `{{old}}` and `{{new}}` in them stand for the two versions compared, `{{sectionLines}}` for the
 * section size limit.
 */
export type PromptPartId = 'audience' | 'categories' | 'sections' | 'reading-order' | 'findings';

/** A part of the prompt with its placeholders filled, indented when it continues a list item of the prompt. */
export function promptPart(id: PromptPartId, terms: VcsTerms, indent = 0): string {
	const filled = builtinText(`${id}.md`)
		.replace(/\{\{\s*old\s*\}\}/g, terms.old)
		.replace(/\{\{\s*new\s*\}\}/g, terms.new)
		.replace(/\{\{\s*sectionLines\s*\}\}/g, String(SECTION_LINES));
	const pad = ' '.repeat(indent);
	return indent > 0 ? filled.split('\n').map((l) => (l ? pad + l : l)).join('\n') : filled;
}
