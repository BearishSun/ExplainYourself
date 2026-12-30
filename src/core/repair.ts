import { ChangeSet, decode } from './changes';
import { changedLines, findCoverage, UncoveredChange } from './coverage';
import { FileDiff, Hunk, LineRange } from './diff';
import { isGeneratedFile } from './focus';
import { Review, ReviewCategory, ReviewSection } from './review';

/** Most diff lines shown per uncovered change; the agent reads the rest from the file. */
const MAX_GAP_LINES = 60;

/**
 * Longest section a new review keeps, in lines shown in the diff; longer ones go back to the agent to split.
 * The agent is asked for SECTION_LINES, so sections a little over that are left alone.
 */
export const MAX_SECTION_LINES = 60;

/** Most change positions listed per long section. */
const MAX_LISTED_CHANGES = 20;

export interface LongSection {
	category: ReviewCategory;
	section: ReviewSection;
	/** Lines the section shows in the diff. */
	lines: number;
	/** Id of the section after it in its category. */
	next?: string;
}

/**
 * Lines a section takes in a side-by-side diff: its working tree lines, plus the removed lines that no added
 * line stands beside. Sections of removed code only are not counted: the reviewer skims them.
 */
export function sectionHeight(diff: FileDiff | undefined, section: ReviewSection): number {
	const r = section.newRange;
	if (!r) {
		return 0;
	}
	const { added, removed } = changedLines(diff, r, section.oldRange);
	return r.end - r.start + 1 + Math.max(0, removed - added);
}

/** Sections of a new review too long to read without scrolling. Binary files and generated ones, which nobody reads, are left out. */
export function longSections(review: Review, changes: ChangeSet): LongSection[] {
	const result: LongSection[] = [];
	for (const category of review.categories) {
		category.sections.forEach((section, i) => {
			const diff = changes.diffs.get(section.file);
			const lines = diff?.binary || isGeneratedFile(section.file) ? 0 : sectionHeight(diff, section);
			if (lines > MAX_SECTION_LINES) {
				result.push({ category, section, lines, next: category.sections[i + 1]?.id });
			}
		});
	}
	return result;
}

/** Where the changes inside a working tree range are, such as "lines 12-14 (+3 -1); 40 removed after line 120". */
function changesIn(hunks: readonly Hunk[], r: LineRange): string {
	const parts: string[] = [];
	for (const h of hunks) {
		if (h.newCount > 0) {
			const start = Math.max(h.newStart, r.start);
			const end = Math.min(h.newStart + h.newCount - 1, r.end);
			if (start <= end) {
				parts.push(`${rangeText({ start, end })} (+${h.newCount} -${h.oldCount})`);
			}
		} else if (h.newStart >= r.start && h.newStart < r.end) {
			parts.push(`${h.oldCount} removed after line ${h.newStart}`);
		}
	}
	const shown = parts.slice(0, MAX_LISTED_CHANGES).join('; ');
	return parts.length > MAX_LISTED_CHANGES ? `${shown}; and ${parts.length - MAX_LISTED_CHANGES} more` : shown || 'none';
}

/**
 * Changes of the change set that no section of a new review covers. Whitespace-only changes and small
 * changes next to a section count as covered, as they are staged with it. Binary files are left out.
 */
export function coverageGaps(review: Review, changes: ChangeSet): UncoveredChange[] {
	return findCoverage(review, changes.diffs, (s) => s.newRange).uncovered.filter((u) => !changes.diffs.get(u.file)?.binary);
}

function rangeText(r: LineRange): string {
	return r.start === r.end ? `line ${r.start}` : `lines ${r.start}-${r.end}`;
}

/**
 * Describes what the first pass of a review left to fix, for the agent: the categories of the review by id, the
 * sections too long to read without scrolling with where their changes are, and per file the changed lines no
 * section covers, with the file's sections so the agent can extend one of them.
 */
export function renderRepair(review: Review, gaps: UncoveredChange[], long: LongSection[], changes: ChangeSet): string {
	const out: string[] = ['Categories of the review:'];
	review.categories.forEach((c) => out.push(`- ${c.id}: "${c.title}"`));
	out.push('');

	if (long.length > 0) {
		out.push(`=== SECTIONS LONGER THAN ${MAX_SECTION_LINES} LINES`);
		for (const { category, section, lines, next } of long) {
			out.push(
				`- ${section.id} in category ${category.id}: "${section.title}" in ${section.file}, ${rangeText(section.newRange!)}${section.oldRange ? `, old ${rangeText(section.oldRange)}` : ''}: ${lines} lines in the diff.`,
				`  Changes inside it: ${changesIn(changes.diffs.get(section.file)?.hunks ?? [], section.newRange!)}.`,
				`  ${next ? `Followed by ${next}.` : 'Last in its category.'}${section.notes?.length ? ` Notes at lines ${section.notes.map((n) => n.line).join(', ')}.` : ''}`
			);
		}
		out.push('');
	}

	for (const file of [...new Set(gaps.map((g) => g.file))]) {
		out.push(`=== FILE: ${file}`);
		const sections = review.categories
			.flatMap((c) => c.sections.filter((s) => s.file === file).map((s) => ({ c, s })))
			.sort((a, b) => (a.s.newRange?.start ?? 0) - (b.s.newRange?.start ?? 0));
		if (sections.length > 0) {
			out.push('Its sections:');
			sections.forEach(({ c, s }) =>
				out.push(`- ${s.id} in category ${c.id}: "${s.title}", ${s.newRange ? rangeText(s.newRange) : `old ${rangeText(s.oldRange!)}`}`)
			);
		} else {
			out.push('No section covers this file yet.');
		}

		const hunks = changes.diffs.get(file)?.hunks ?? [];
		// Untracked files are read as UTF-8 already; git diffs as latin1.
		const text = changes.files.find((f) => f.path === file)?.status === 'untracked' ? (t: string) => t : decode;
		for (const gap of gaps.filter((g) => g.file === file)) {
			const where = [gap.newRange ? rangeText(gap.newRange) : '', gap.oldRange ? `old ${rangeText(gap.oldRange)}` : ''].filter(Boolean).join(', ');
			out.push('', `Not covered: ${where} (+${gap.added} -${gap.removed}). Old line, new line, marker, text:`);
			const inRange = (n: number, r?: LineRange) => !!r && n >= r.start && n <= r.end;
			const lines = hunks.flatMap((h) => h.lines).filter((l) => (l.type === '+' ? inRange(l.newLine, gap.newRange) : inRange(l.oldLine, gap.oldRange)));
			for (const l of lines.slice(0, MAX_GAP_LINES)) {
				const oldNo = l.oldLine ? String(l.oldLine).padStart(6) : '      ';
				const newNo = l.newLine ? String(l.newLine).padStart(6) : '      ';
				out.push(`${oldNo} ${newNo} ${l.type}| ${text(l.text.replace(/\r?\n$/, ''))}`);
			}
			if (lines.length > MAX_GAP_LINES) {
				out.push(`(${lines.length - MAX_GAP_LINES} more lines; read the file for the rest)`);
			}
		}
		out.push('');
	}
	return out.join('\n');
}
