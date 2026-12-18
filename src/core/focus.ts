import { createHash } from 'crypto';
import * as path from 'path';
import { isReadTag, maxLevel, Review, ReviewSection } from './review';

/**
 * Why a section is in the "High importance" region of its category, which the panel lists first: it is public API
 * or architecture, its most severe finding is critical or medium, a reviewer asks the human to read it, or it is
 * part of the sample of implementation code shown to check on the reviewers.
 */
export type FocusReason = 'api' | 'critical' | 'medium' | 'read' | 'sample';

const HEADER_EXTENSIONS = new Set(['.h', '.hh', '.hpp', '.hxx', '.h++', '.inc']);
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.adoc', '.dox']);

function extension(file: string): string {
	return path.posix.extname(file).toLowerCase();
}

function isHeader(file: string): boolean {
	return HEADER_EXTENSIONS.has(extension(file));
}

/**
 * Whether a section shows public API or architecture. The review agent says so per section; sections of reviews
 * written before it did go by their file: headers and documentation count as API.
 */
export function isApiSection(section: ReviewSection): boolean {
	return section.api ?? (isHeader(section.file) || DOC_EXTENSIONS.has(extension(section.file)));
}

/**
 * A category's sections in the order the panel lists them: those of high importance first, then the rest, each
 * group in the order of the review.
 */
export function focusFirst<T extends { id: string }>(sections: readonly T[], reasons: ReadonlyMap<string, unknown>): T[] {
	return [...sections.filter((s) => reasons.has(s.id)), ...sections.filter((s) => !reasons.has(s.id))];
}

/** Position of a section in an order that looks random but is the same every time for one review. */
function sampleRank(review: Review, section: ReviewSection): string {
	return createHash('sha1').update(`${review.generatedAt}\n${section.id}`).digest('hex');
}

/**
 * The sections that need a human most, each with the reasons why. `changed` gives the changed lines of a section;
 * sections without any are context and never listed for being API.
 *
 * The sample takes implementation sections that nothing else singles out, in a fixed pseudo-random
 * order, until they hold `samplePercent` percent of all changed implementation lines. The order depends only on
 * the review, so the sample stays the same while the review does, and grows or shrinks at its end when the
 * percentage changes.
 */
export function focusSections(review: Review, changed: (section: ReviewSection) => number, samplePercent: number): Map<string, FocusReason[]> {
	const result = new Map<string, FocusReason[]>();
	const candidates: { section: ReviewSection; lines: number }[] = [];
	let implementationLines = 0;
	for (const section of review.categories.flatMap((c) => c.sections)) {
		const lines = changed(section);
		const api = isApiSection(section);
		const reasons: FocusReason[] = [];
		if (api && lines > 0) {
			reasons.push('api');
		}
		if ((section.concerns ?? []).some((c) => isReadTag(c.tag))) {
			reasons.push('read');
		}
		const severity = maxLevel((section.concerns ?? []).filter((c) => !isReadTag(c.tag)));
		if (severity === 'critical' || severity === 'medium') {
			reasons.push(severity);
		}
		if (!api) {
			implementationLines += lines;
		}
		if (reasons.length > 0) {
			result.set(section.id, reasons);
		} else if (!api && lines > 0) {
			candidates.push({ section, lines });
		}
	}

	const target = (Math.max(0, Math.min(100, samplePercent)) / 100) * implementationLines;
	let sampled = 0;
	const ranked = candidates.map((c) => ({ ...c, rank: sampleRank(review, c.section) })).sort((a, b) => (a.rank < b.rank ? -1 : 1));
	for (const { section, lines } of ranked) {
		if (sampled >= target) {
			break;
		}
		result.set(section.id, ['sample']);
		sampled += lines;
	}
	return result;
}
