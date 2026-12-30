import * as path from 'path';
import { isReadTag, maxLevel, Review, ReviewSection } from './review';

/**
 * Why a section is in the "High importance" region of its category, which the panel lists first in focus mode: it
 * is public API or architecture, its most severe finding is critical or medium, or a reviewer asks the human to
 * read it.
 */
export type FocusReason = 'api' | 'critical' | 'medium' | 'read';

const HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx', '.h++', '.inc']);
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.adoc', '.dox']);

function extension(file: string): string {
	return path.posix.extname(file).toLowerCase();
}

function isHeader(file: string): boolean {
	return HEADER_EXTENSIONS.has(extension(file));
}

/**
 * Whether a tool wrote the file, which its name says, such as "B3DMesh.generated.cs". The review lists such files
 * without reviewing them: their code follows from its source, which is reviewed.
 */
export function isGeneratedFile(file: string): boolean {
	return /\.generated\./i.test(path.posix.basename(file));
}

/**
 * Whether a section shows public API or architecture. The review agent says so per section; sections of reviews
 * written before it did go by their file: headers and documentation count as API. Generated code never
 * does.
 */
export function isApiSection(section: ReviewSection): boolean {
	return !isGeneratedFile(section.file) && (section.api ?? (isHeader(section.file) || DOC_EXTENSIONS.has(extension(section.file))));
}

/**
 * A category's sections in the order the panel lists them in focus mode: those of high importance first, then the
 * rest, each group in the order of the review.
 */
export function focusFirst<T extends { id: string }>(sections: readonly T[], reasons: ReadonlyMap<string, unknown>): T[] {
	return [...sections.filter((s) => reasons.has(s.id)), ...sections.filter((s) => !reasons.has(s.id))];
}

/**
 * The sections that need a human most, each with the reasons why. `changed` gives the changed lines of a section;
 * sections without any are context and never listed for being API.
 */
export function focusSections(review: Review, changed: (section: ReviewSection) => number): Map<string, FocusReason[]> {
	const result = new Map<string, FocusReason[]>();
	for (const section of review.categories.flatMap((c) => c.sections)) {
		const reasons: FocusReason[] = [];
		if (isApiSection(section) && changed(section) > 0) {
			reasons.push('api');
		}
		if ((section.concerns ?? []).some((c) => isReadTag(c.tag))) {
			reasons.push('read');
		}
		const severity = maxLevel((section.concerns ?? []).filter((c) => !isReadTag(c.tag)));
		if (severity === 'critical' || severity === 'medium') {
			reasons.push(severity);
		}
		if (reasons.length > 0) {
			result.set(section.id, reasons);
		}
	}
	return result;
}
