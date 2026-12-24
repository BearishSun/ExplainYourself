import { promises as fs } from 'fs';
import * as path from 'path';
import { activeRulesFile, DEFAULT_REVIEW_RULES, repositoryRulesFile } from './guidance';
import { BUILTIN_PASSES, loadPasses, validPassId } from './passes';
import { GENERAL_REVIEWER, NO_REVIEWER, reviewersFile, Scrutiny } from './reviewers';

/**
 * Reads and writes what the settings screen edits: the review rules, passes and reviewer config of a
 * repository, all under its `.explainyourself` folder.
 */

type Json = Record<string, unknown>;

function record(v: unknown): Json {
	return (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Json;
}

function str(v: unknown): string {
	return typeof v === 'string' ? v.trim() : '';
}

/** Text as it is stored: line feeds, no trailing blank lines, one final newline. */
function stored(text: string): string {
	return text.replace(/\r\n?/g, '\n').replace(/\s+$/, '') + '\n';
}

async function readText(file: string): Promise<string | null> {
	try {
		return (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
	} catch {
		return null;
	}
}

async function writeText(file: string, text: string): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, stored(text));
}

async function remove(file: string): Promise<void> {
	await fs.rm(file, { force: true });
}

/**
 * Removes an instructions file that the config of a repository names, when it is inside the folder of that
 * config. A file elsewhere, such as one shared with another repository, is only no longer referred to.
 */
async function removeOwn(configFile: string, file: string): Promise<void> {
	const rel = path.relative(path.dirname(configFile), file);
	if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
		await remove(file);
	}
}

/** A value on one line, with spaces inside braces and after separators. */
function inline(v: unknown): string {
	if (Array.isArray(v)) {
		return `[${v.map(inline).join(', ')}]`;
	}
	if (v && typeof v === 'object') {
		const entries = Object.entries(v).filter(([, x]) => x !== undefined);
		return entries.length ? `{ ${entries.map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(', ')} }` : '{}';
	}
	return JSON.stringify(v);
}

/**
 * The config as text: one pass, reviewer and area per line, the way such files are written by hand, so that a
 * save from the settings screen leaves a readable diff.
 */
export function formatConfig(data: Json): string {
	const out: string[] = [];
	for (const [key, value] of Object.entries(data)) {
		if (value === undefined) {
			continue;
		}
		const k = JSON.stringify(key);
		if ((key === 'passes' || key === 'reviewers') && value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0) {
			out.push(`\t${k}: {\n${Object.entries(value).map(([id, def]) => `\t\t${JSON.stringify(id)}: ${inline(def)}`).join(',\n')}\n\t}`);
		} else if (key === 'areas' && Array.isArray(value) && value.length > 0) {
			out.push(`\t${k}: [\n${value.map((a) => `\t\t${inline(a)}`).join(',\n')}\n\t]`);
		} else {
			out.push(`\t${k}: ${JSON.stringify(value, null, '\t').replace(/\n/g, '\n\t')}`);
		}
	}
	return out.length ? `{\n${out.join(',\n')}\n}\n` : '{}\n';
}

interface ConfigFile {
	file: string;
	exists: boolean;
	data: Json;
	/** Set when the file is not valid JSON; it is then left alone. */
	error?: string;
}

async function readConfig(root: string): Promise<ConfigFile> {
	const file = reviewersFile(root);
	const text = await readText(file);
	if (text === null) {
		return { file, exists: false, data: {} };
	}
	try {
		return { file, exists: true, data: record(JSON.parse(text)) };
	} catch (e) {
		return { file, exists: true, data: {}, error: e instanceof Error ? e.message : String(e) };
	}
}

/** Changes the config of a repository. Throws when the file cannot be parsed, instead of overwriting it. */
async function editConfig(root: string, edit: (data: Json) => void): Promise<void> {
	const config = await readConfig(root);
	if (config.error) {
		throw new Error(`${config.file} is not valid JSON (${config.error}). Fix it by hand first.`);
	}
	edit(config.data);
	if (config.data.passes && Object.keys(record(config.data.passes)).length === 0) {
		delete config.data.passes;
	}
	await fs.mkdir(path.dirname(config.file), { recursive: true });
	await fs.writeFile(config.file, formatConfig(config.data));
}

/** A path as the config file names it: relative to its folder, with forward slashes. */
function configRelative(root: string, file: string): string {
	return path.relative(path.dirname(reviewersFile(root)), file).split(path.sep).join('/');
}

function repoRelative(root: string, file: string): string {
	const rel = path.relative(root, file);
	return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
}

export interface SetupText {
	id: string;
	title: string;
	description: string;
	text: string;
	/** The built-in text. Missing when there is none to go back to. */
	builtin?: string;
	/** Where the text comes from: the built-in one, a file of the repository, or a file of the user. */
	origin: 'builtin' | 'repository' | 'user';
	/** The file the text is in, as shown to the user; missing for the built-in text. */
	file?: string;
	/** Absolute path of that file. */
	path?: string;
}

export interface SetupPass extends SetupText {
	enabled: boolean;
	/** One of the passes the extension comes with: it can be turned off and reworded, but not removed. */
	fixed: boolean;
}

export interface SetupArea {
	paths: string[];
	scrutiny: Scrutiny | '';
	reviewer: string;
}

export interface SetupReviewers {
	/** The config file, as shown to the user. */
	file: string;
	path: string;
	exists: boolean;
	error?: string;
	reviewers: SetupText[];
	areas: SetupArea[];
}

export interface Setup {
	rules: SetupText;
	passes: SetupPass[];
	warnings: string[];
}

/** The rules and passes of the repository whose reviews they govern. */
export async function loadSetup(root: string): Promise<Setup> {
	const active = await activeRulesFile(root);
	const rules: SetupText = {
		id: 'rules',
		title: 'Review rules',
		description:
			'What the review reports while it explains the changes: the bugs it notices, and what applies to all code. Each rule starts with the tag its findings carry. Rules for one kind of problem, such as what counts as a bug, performance or code style, belong in the pass for it. A new agent that runs the passes, and the deep check reviewers, get these rules too.',
		text: active ? ((await readText(active)) ?? '').trim() : DEFAULT_REVIEW_RULES.trim(),
		builtin: DEFAULT_REVIEW_RULES.trim(),
		origin: !active ? 'builtin' : active === repositoryRulesFile(root) ? 'repository' : 'user',
		...(active ? { file: repoRelative(root, active), path: active } : {})
	};

	const loaded = await loadPasses(root);
	const passes: SetupPass[] = loaded.passes.map((p) => {
		const builtin = BUILTIN_PASSES.find((b) => b.id === p.id);
		return {
			id: p.id,
			title: p.name,
			description: p.description,
			text: p.instructions,
			builtin: builtin?.text,
			origin: p.file ? 'repository' : 'builtin',
			...(p.file ? { file: repoRelative(root, p.file), path: p.file } : {}),
			enabled: p.enabled,
			fixed: !!builtin
		};
	});
	return { rules, passes, warnings: loaded.warnings };
}

/** Splits the YAML front matter of an agent definition file, with the blank lines after it, from its text. */
function splitFrontMatter(text: string): { head: string; body: string } {
	const m = /^---\n[\s\S]*?\n---[ \t]*\n\s*/.exec(text);
	return m ? { head: m[0], body: text.substring(m[0].length) } : { head: '', body: text };
}

/** The reviewers and areas of one repository, as its config file has them. */
export async function loadReviewerSetup(root: string): Promise<SetupReviewers> {
	const config = await readConfig(root);
	const reviewers: SetupText[] = [];
	for (const [id, raw] of Object.entries(record(config.data.reviewers))) {
		const def = record(raw);
		const ref = str(def.instructions);
		const file = ref ? path.resolve(path.dirname(config.file), ref) : undefined;
		const text = file ? await readText(file) : null;
		reviewers.push({
			id,
			title: str(def.name) || (id === GENERAL_REVIEWER ? 'General' : id),
			description: '',
			text: text !== null ? splitFrontMatter(text).body.trim() : str(def.prompt),
			origin: 'repository',
			...(file ? { file: repoRelative(root, file), path: file } : {})
		});
	}
	const areas: SetupArea[] = [];
	for (const raw of Array.isArray(config.data.areas) ? config.data.areas : []) {
		const area = record(raw);
		const paths = Array.isArray(area.paths) ? area.paths.filter((p): p is string => typeof p === 'string') : typeof area.path === 'string' ? [area.path] : [];
		const scrutiny = str(area.scrutiny).toLowerCase();
		areas.push({ paths, scrutiny: scrutiny === 'low' || scrutiny === 'medium' || scrutiny === 'high' ? scrutiny : '', reviewer: str(area.reviewer) });
	}
	return { file: repoRelative(root, config.file), path: config.file, exists: config.exists, error: config.error, reviewers, areas };
}

/** Stores the review rules of the repository; empty text goes back to the user's rules or the built-in ones. */
export async function saveRules(root: string, text: string): Promise<void> {
	const file = repositoryRulesFile(root);
	if (!text.trim()) {
		await remove(file);
	} else {
		await writeText(file, text);
	}
}

export interface PassEdit {
	id: string;
	name?: string;
	/** Missing: the instructions stay as they are. */
	text?: string;
	enabled?: boolean;
}

/**
 * Adds or changes a pass. Instructions of a pass go to `.explainyourself/passes/<id>.md`, unless the config
 * already names another file; a built-in pass whose text is the built-in one has no file.
 */
export async function savePass(root: string, edit: PassEdit): Promise<void> {
	const builtin = BUILTIN_PASSES.find((b) => b.id === edit.id);
	if (!builtin && !validPassId(edit.id)) {
		throw new Error('A pass id has lower-case letters, digits and dashes, and starts with a letter or digit.');
	}
	const config = await readConfig(root);
	const existing = record(record(config.data.passes)[edit.id]);
	const ref = str(existing.instructions);
	const file = ref ? path.resolve(path.dirname(config.file), ref) : path.join(path.dirname(config.file), 'passes', `${edit.id}.md`);
	let instructions: string | undefined = ref || undefined;
	if (edit.text !== undefined) {
		if (builtin && (!edit.text.trim() || stored(edit.text) === stored(builtin.text))) {
			if (ref) {
				await removeOwn(config.file, file);
			}
			instructions = undefined;
		} else {
			if (!edit.text.trim()) {
				throw new Error('A pass needs instructions.');
			}
			await writeText(file, edit.text);
			instructions = configRelative(root, file);
		}
	} else if (!builtin && !ref) {
		throw new Error('A pass needs instructions.');
	}
	await editConfig(root, (data) => {
		const passes = record(data.passes);
		const name = edit.name !== undefined ? edit.name.trim() : str(existing.name);
		const enabled = edit.enabled ?? existing.enabled !== false;
		const def: Json = { ...existing };
		delete def.name;
		delete def.instructions;
		delete def.enabled;
		const next: Json = { ...(name && name !== builtin?.name ? { name } : {}), ...(instructions ? { instructions } : {}), ...(enabled ? {} : { enabled: false }), ...def };
		if (builtin && Object.keys(next).length === 0) {
			delete passes[edit.id];
		} else {
			passes[edit.id] = next;
		}
		data.passes = passes;
	});
}

/** Removes a pass of the repository with its instructions file. A built-in pass goes back to its built-in state. */
export async function deletePass(root: string, id: string): Promise<void> {
	const config = await readConfig(root);
	const ref = str(record(record(config.data.passes)[id]).instructions);
	if (ref) {
		await removeOwn(config.file, path.resolve(path.dirname(config.file), ref));
	}
	await editConfig(root, (data) => {
		const passes = record(data.passes);
		delete passes[id];
		data.passes = passes;
	});
}

/**
 * Adds or changes a reviewer of the deep check. Its instructions go to the file the config names, keeping the
 * front matter of an agent definition, or to `.explainyourself/reviewers/<id>.md`.
 */
export async function saveReviewer(root: string, edit: { id: string; name: string; text: string }): Promise<void> {
	const id = edit.id.trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(id) || id === NO_REVIEWER) {
		throw new Error('A reviewer id has letters, digits, dashes and underscores, and is not "none".');
	}
	if (!edit.text.trim() && id !== GENERAL_REVIEWER) {
		throw new Error('A reviewer needs instructions.');
	}
	const config = await readConfig(root);
	const existing = record(record(config.data.reviewers)[id]);
	const ref = str(existing.instructions);
	const file = ref ? path.resolve(path.dirname(config.file), ref) : path.join(path.dirname(config.file), 'reviewers', `${id}.md`);
	const head = ref ? splitFrontMatter((await readText(file)) ?? '').head : '';
	await writeText(file, head + edit.text.trim());
	await editConfig(root, (data) => {
		const reviewers = record(data.reviewers);
		const def: Json = { ...existing };
		delete def.name;
		delete def.instructions;
		// The text now lives in the file.
		delete def.prompt;
		reviewers[id] = { ...(edit.name.trim() ? { name: edit.name.trim() } : {}), instructions: configRelative(root, file), ...def };
		data.reviewers = reviewers;
	});
}

/**
 * Removes a reviewer from the config, and from the areas that name it. Its instructions file stays: it can be an
 * agent definition that other tools use.
 */
export async function deleteReviewer(root: string, id: string): Promise<void> {
	await editConfig(root, (data) => {
		const reviewers = record(data.reviewers);
		delete reviewers[id];
		data.reviewers = reviewers;
		if (Array.isArray(data.areas)) {
			data.areas = data.areas
				.map((raw) => {
					const area = { ...record(raw) };
					if (str(area.reviewer) === id) {
						delete area.reviewer;
					}
					return area;
				})
				.filter((area) => area.scrutiny || area.reviewer);
		}
	});
}

/** Replaces the areas of the config. Areas without a path, or that set neither a scrutiny nor a reviewer, are left out. */
export async function saveAreas(root: string, areas: readonly SetupArea[]): Promise<void> {
	await editConfig(root, (data) => {
		data.areas = areas
			.map((a) => ({ paths: a.paths.map((p) => p.trim().replace(/\\/g, '/')).filter(Boolean), scrutiny: a.scrutiny || undefined, reviewer: a.reviewer.trim() || undefined }))
			.filter((a) => a.paths.length > 0 && (a.scrutiny || a.reviewer));
		if (!data.reviewers) {
			// Keeps "reviewers" before "areas" in a new file, as the files written by hand have it.
			const areasValue = data.areas;
			delete data.areas;
			data.reviewers = {};
			data.areas = areasValue;
		}
	});
}
