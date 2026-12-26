import { bySeverity, Concern, findingSources, findingsOf, levelOf, maxLevel, Review, ReviewSection } from './review';

/** A finding of a review, with an id that holds until the review changes. */
export interface OpenFinding {
	/** Id of the section or category it belongs to, a dot, and its place there: "c2s1.1". */
	id: string;
	concern: Concern;
	/** The section it is about; missing for a finding about a whole category. */
	section?: ReviewSection;
	category: string;
}

/** Why a finding left the review: the edits fixed it, it was no problem or left on purpose, or its code is gone. */
export type Outcome = 'fixed' | 'rejected' | 'obsolete';

const OUTCOMES: readonly Outcome[] = ['fixed', 'rejected', 'obsolete'];

export interface Resolution {
	outcome: Outcome | 'committed';
	reason?: string;
}

/** Reads the findings an update resolves, by the ids it was given. Entries without a known outcome only remove the finding. */
export function parseResolved(raw: unknown): Map<string, Resolution | undefined> {
	const result = new Map<string, Resolution | undefined>();
	for (const item of Array.isArray(raw) ? raw : []) {
		const { id, outcome, reason } = (item && typeof item === 'object' ? item : { id: item }) as { id?: unknown; outcome?: unknown; reason?: unknown };
		if (typeof id !== 'string') {
			continue;
		}
		const known = OUTCOMES.find((o) => o === outcome);
		result.set(id, known && { outcome: known, ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {}) });
	}
	return result;
}

export function openFindings(review: Review): OpenFinding[] {
	const of = (id: string, concerns: Concern[] | undefined, category: string, section?: ReviewSection) => (concerns ?? []).map((concern, i) => ({ id: `${id}.${i + 1}`, concern, section, category }));
	return review.categories.flatMap((c) => [...of(c.id, c.concerns, c.title), ...c.sections.flatMap((s) => of(s.id, s.concerns, c.title, s))]);
}

/** Where a finding is, as "src/a.ts:10-20", or the category it is about. */
export function findingPlace(f: OpenFinding): string {
	if (!f.section) {
		return `category "${f.category}"`;
	}
	const range = f.section.newRange;
	return `${f.section.file}${range ? `:${range.start}-${range.end}` : ''}`;
}

/** Takes the findings with the given ids out of the review. */
export function removeFindings(review: Review, ids: Pick<ReadonlySet<string>, 'has' | 'size'>): void {
	if (ids.size === 0) {
		return;
	}
	for (const item of review.categories.flatMap((c) => [c, ...c.sections])) {
		const kept = (item.concerns ?? []).filter((_, i) => !ids.has(`${item.id}.${i + 1}`));
		item.concerns = kept.length > 0 ? kept : undefined;
	}
}

/**
 * Brings the checks of the review, its passes and reviewers, in line with the findings they still have.
 * `verdicts` holds new summaries by check id. A pass that is no longer enabled leaves once it has no findings.
 */
export function refreshChecks(review: Review, verdicts: ReadonlyMap<string, string>, enabled?: ReadonlySet<string>): void {
	const refresh = <T extends { findings?: number; summary?: string }>(run: T, source: string): T => {
		const found = findingsOf(review, source);
		return { ...run, findings: found.length, level: maxLevel(found), summary: verdicts.get(source) || run.summary };
	};
	review.passes = review.passes?.map((p) => refresh(p, `pass:${p.id}`)).filter((p) => !enabled || enabled.has(p.id) || (p.findings ?? 0) > 0);
	review.reviewers = review.reviewers?.map((r) => refresh(r, r.id));
}

/** The checks and findings for the agent that updates the review; it returns the ids it is given here. */
export function renderFindings(review: Review): string {
	const checks = [...(review.passes ?? []).map((p) => ({ id: `pass:${p.id}`, run: p, kind: 'pass' })), ...(review.reviewers ?? []).map((r) => ({ id: r.id, run: r, kind: 'reviewer' }))];
	const findings = openFindings(review);
	const out: string[] = [];
	if (checks.length > 0) {
		out.push('=== CHECKS', 'What the code was checked for, with the id of each check and its verdict so far:');
		checks.forEach(({ id, run, kind }) => out.push(`- ${id} (${run.name} ${kind}): ${run.summary || run.error || 'no verdict'}`));
		out.push('');
	}
	out.push('=== OPEN FINDINGS');
	if (findings.length === 0) {
		out.push('None.');
	}
	for (const f of findings) {
		out.push(`- ${f.id} [${f.concern.tag || 'untagged'}, ${levelOf(f.concern)}${f.concern.source ? `, ${f.concern.source}` : ''}] ${findingPlace(f)}: ${f.concern.text.replace(/\n/g, '\n  ')}`);
	}
	return `${out.join('\n')}\n`;
}

/** The review's findings as plain text for the session that asked for the review, most severe first. */
export function describeFindings(review: Review): string {
	const sources = findingSources(review);
	const findings = openFindings(review);
	const order = bySeverity(findings.map((f) => f.concern));
	findings.sort((a, b) => order.indexOf(a.concern) - order.indexOf(b.concern));
	const checks = [...(review.passes ?? []), ...(review.reviewers ?? [])].map((r) => `- ${r.name}: ${r.error ? `failed (${r.error})` : `${r.findings ?? 0} finding(s)`}`);
	return [
		`${findings.length} open finding(s)${review.title ? ` in "${review.title}"` : ''}.`,
		...(checks.length > 0 ? ['', 'Checks:', ...checks] : []),
		...findings.flatMap((f) => [
			'',
			`[${levelOf(f.concern)}] ${f.id} ${f.concern.tag}${f.concern.source ? ` (${sources.get(f.concern.source) ?? f.concern.source})` : ''}`,
			`  ${findingPlace(f)}${f.section ? ` "${f.section.title}"` : ''}`,
			`  ${f.concern.text.replace(/\n/g, '\n  ')}`
		])
	].join('\n');
}

