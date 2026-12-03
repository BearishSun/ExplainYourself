import { existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { git, GitError, gitText } from './exec';
import { changeDescription, clientInfo, isTextType, openedFiles, P4Connection, P4Runner, printToFile, runP4, ShelvedFile, shelvedFiles } from './p4';
import { reviewDir } from './review';

/** What the changes are compared against: the revision each file was opened at, or the changelist's shelved files. */
export type P4Base = 'depot' | 'shelf';

/** How the shelved files relate to the workspace, when the base is the shelf. */
export interface ShelfSummary {
	shelved: number;
	/** Text files opened after shelving, by root-relative path; they keep the revision they were opened at as base. */
	notShelved: string[];
	/** Files synced to another revision since they were shelved, by root-relative path. */
	synced: string[];
	/** Shelved files no longer open in the changelist, by depot path. */
	reverted: string[];
}

/** A text file of the changelist, as the shadow repository holds it. */
export interface ShadowFile {
	depotFile: string;
	action: string;
	type: string;
	/** Where the base content comes from: a revision, or `@=<change>#<digest>` for a shelved file; empty without a base, as for adds. */
	baseRev: string;
	/** Blob of the base content; empty without a base. */
	baseSha: string;
}

/** A binary file of the changelist; listed only. */
export interface ShadowBinaryFile {
	depotFile: string;
	action: string;
	type: string;
}

interface Manifest {
	client: string;
	change: string;
	root: string;
	base: P4Base;
	/** Set when the base is the shelf. */
	shelf?: ShelfSummary;
	/** Text files by root-relative path. */
	files: Record<string, ShadowFile>;
	binary: Record<string, ShadowBinaryFile>;
	/** Text files with a resolve pending, which keep their earlier base. */
	unresolved: string[];
}

export interface SyncResult {
	/** HEAD moved to a commit with other files or base revisions. */
	headChanged: boolean;
	/** Index entries were rewritten, so undo steps recorded before no longer apply. */
	indexChanged: boolean;
	warnings: string[];
}

export interface P4ShadowOptions {
	conn: P4Connection;
	/** Changelist number, or "default". */
	change: string;
	/** Directory that holds the shadow repositories. Defaults to ~/.explainyourself/p4. */
	storageRoot?: string;
	/** Client and root from an earlier open; with both, opening needs no server. */
	known?: { client: string; root: string };
	run?: P4Runner;
}

/** Actions whose file has a depot revision to compare against. */
const BASE_ACTIONS = new Set(['edit', 'delete', 'integrate', 'move/delete']);
const DELETE_ACTIONS = new Set(['delete', 'move/delete']);
const SHELF_PREFIX = '@=';
const PRINT_CONCURRENCY = 6;
const IDENTITY = ['-c', 'user.name=ExplainYourself', '-c', 'user.email=explainyourself@localhost'];

export function defaultShadowRoot(): string {
	return path.join(os.homedir(), '.explainyourself', 'p4');
}

/** Folder of the shadow repository of a changelist. */
export function shadowDir(storageRoot: string, client: string, change: string): string {
	return path.join(storageRoot, client.replace(/[^\w.-]/g, '_'), change);
}

/** Deletes the shadow repositories of a client's numbered changelists that are not in `keep`, such as submitted ones. */
export async function pruneShadows(storageRoot: string, client: string, keep: ReadonlySet<string>): Promise<string[]> {
	const dir = path.dirname(shadowDir(storageRoot, client, 'default'));
	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const change of entries.filter((e) => /^\d+$/.test(e) && !keep.has(e))) {
		await fs.rm(path.join(dir, change), { recursive: true, force: true, maxRetries: 2 });
		removed.push(change);
	}
	return removed;
}

function sameFile(a: ShadowFile | undefined, b: ShadowFile | undefined): boolean {
	return !!a && !!b && a.depotFile === b.depotFile && a.baseRev === b.baseRev && a.baseSha === b.baseSha;
}

/**
 * A git repository that tracks a pending Perforce changelist. Its git dir lives outside the workspace, and its
 * work tree is the client root. HEAD holds the base revision of each text file of the changelist, and the
 * index holds what has been reviewed so far, so staging marks changes as reviewed. Status lists only paths in
 * the index: the files of the changelist, with adds as intent-to-add entries.
 */
export class P4Shadow {
	description = '';
	/** Whether the repository holds a synced state of the changelist, possibly from an earlier session. */
	synced: boolean;
	private manifest: Manifest;
	private syncs: Promise<unknown> = Promise.resolve();

	private constructor(
		readonly conn: P4Connection,
		readonly client: string,
		readonly root: string,
		readonly change: string,
		readonly gitDir: string,
		private readonly run: P4Runner,
		manifest: Manifest | null
	) {
		this.manifest = manifest ?? { client, change, root, base: 'depot', files: {}, binary: {}, unresolved: [] };
		this.synced = manifest !== null;
	}

	/** Opens the shadow repository of a changelist, creating it on first use. Call sync() to fill it. */
	static async open(options: P4ShadowOptions): Promise<P4Shadow> {
		const run = options.run ?? runP4;
		const info = options.known ?? (await clientInfo(run, options.conn));
		const conn = { ...options.conn, client: info.client };
		const root = path.resolve(info.root);
		const gitDir = shadowDir(options.storageRoot ?? defaultShadowRoot(), info.client, options.change);
		await initGitDir(gitDir, root);
		const manifest = await loadManifest(gitDir);
		const usable = manifest && manifest.root === root && (await hasHead(gitDir, root));
		return new P4Shadow(conn, info.client, root, options.change, gitDir, run, usable ? manifest : null);
	}

	/** Binary files of the changelist, by root-relative path. */
	get binaryFiles(): string[] {
		return Object.keys(this.manifest.binary).sort();
	}

	/** Text files of the changelist that still have a resolve pending. */
	get unresolvedFiles(): string[] {
		return [...this.manifest.unresolved];
	}

	get base(): P4Base {
		return this.manifest.base;
	}

	/** How the shelved files relate to the workspace; unset unless the base is the shelf. */
	get shelf(): ShelfSummary | undefined {
		return this.manifest.base === 'shelf' ? this.manifest.shelf : undefined;
	}

	/** Whether a text file of the changelist is compared against its shelved version. */
	isShelved(rel: string): boolean {
		return this.manifest.files[rel]?.baseRev.startsWith(SHELF_PREFIX) ?? false;
	}

	/** Files shelved in the changelist now, from the server. */
	shelvedFiles(): Promise<ShelvedFile[]> {
		return shelvedFiles(this.run, this.conn, this.change);
	}

	/** Whether a root-relative path is a text file of the changelist. */
	hasFile(rel: string): boolean {
		if (rel in this.manifest.files) {
			return true;
		}
		const lower = rel.toLowerCase();
		return process.platform === 'win32' && Object.keys(this.manifest.files).some((f) => f.toLowerCase() === lower);
	}

	private git(args: string[], options: Parameters<typeof git>[2] = {}): Promise<Buffer> {
		return git(this.root, [`--git-dir=${this.gitDir}`, ...args], options);
	}

	private async gitLine(args: string[], options: Parameters<typeof git>[2] = {}): Promise<string> {
		return (await this.git(args, options)).toString('utf8').trim();
	}

	/**
	 * Brings HEAD and the index in line with the files open in the changelist. New files get their base, or an
	 * intent-to-add entry; files that left the changelist leave the index; when a base changes, the reviewed part
	 * carries over where it merges cleanly. A different `base` switches what the changes are compared against;
	 * files whose base changes with it start over as not reviewed. `exclusive` runs the index update, so that it
	 * does not interleave with staging. Syncs run one at a time.
	 */
	sync(exclusive: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(), base?: P4Base): Promise<SyncResult> {
		const result = this.syncs.then(() => this.syncNow(exclusive, base));
		this.syncs = result.catch(() => undefined);
		return result;
	}

	private async syncNow(exclusive: <T>(fn: () => Promise<T>) => Promise<T>, requested: P4Base | undefined): Promise<SyncResult> {
		// Another process, such as the command line, may have synced the same repository since.
		const stored = await loadManifest(this.gitDir);
		if (stored && stored.root === this.root) {
			this.manifest = stored;
		}
		const base = requested ?? this.manifest.base;
		const [opened, description, shelved] = await Promise.all([
			openedFiles(this.run, this.conn, this.client, this.change),
			changeDescription(this.run, this.conn, this.change),
			base === 'shelf' ? shelvedFiles(this.run, this.conn, this.change) : Promise.resolve([])
		]);
		this.description = description;
		const warnings: string[] = [];
		const previous = this.manifest;
		const next: Manifest = { client: this.client, change: this.change, root: this.root, base, files: {}, binary: {}, unresolved: [] };
		const shelf = new Map(shelved.map((s) => [s.depotFile, s]));
		const summary: ShelfSummary = { shelved: shelved.length, notShelved: [], synced: [], reverted: [] };

		const toFetch: { rel: string; spec: string }[] = [];
		for (const file of opened) {
			const rel = this.relPath(file.clientFile);
			if (rel === null) {
				warnings.push(`${file.depotFile} is outside the workspace root ${this.root}; it is not reviewed.`);
				continue;
			}
			if (!isTextType(file.type)) {
				next.binary[rel] = { depotFile: file.depotFile, action: file.action, type: file.type };
				continue;
			}
			const old = previous.files[rel];
			const openedRev = BASE_ACTIONS.has(file.action) ? file.workRev || file.haveRev : '';
			const shelvedFile = base === 'shelf' ? shelf.get(file.depotFile) : undefined;
			let rev: string;
			let spec = '';
			if (shelvedFile) {
				if (BASE_ACTIONS.has(shelvedFile.action) && /^\d+$/.test(shelvedFile.rev) && openedRev && shelvedFile.rev !== openedRev) {
					summary.synced.push(rel);
				}
				if (DELETE_ACTIONS.has(shelvedFile.action)) {
					if (!existsSync(path.join(this.root, rel))) {
						// Deleted in the shelf and still deleted: nothing changed since shelving.
						continue;
					}
					rev = '';
				} else {
					rev = `${SHELF_PREFIX}${this.change}#${shelvedFile.digest || `${shelvedFile.rev}:${shelvedFile.fileSize}`}`;
					spec = `${file.depotFile}${SHELF_PREFIX}${this.change}`;
				}
			} else {
				if (base === 'shelf') {
					summary.notShelved.push(rel);
				}
				rev = openedRev;
				if (file.unresolved) {
					next.unresolved.push(rel);
					if (old?.depotFile === file.depotFile && old.baseRev && !old.baseRev.startsWith(SHELF_PREFIX)) {
						// The base after the resolve is not known yet; keep comparing against the earlier one.
						rev = old.baseRev;
					}
				}
				spec = rev ? `${file.depotFile}#${rev}` : '';
			}
			if (old && old.depotFile === file.depotFile && old.baseRev === rev) {
				next.files[rel] = { ...old, action: file.action, type: file.type };
			} else {
				next.files[rel] = { depotFile: file.depotFile, action: file.action, type: file.type, baseRev: rev, baseSha: '' };
				if (spec) {
					toFetch.push({ rel, spec });
				}
			}
		}
		if (base === 'shelf') {
			const open = new Set(opened.map((f) => f.depotFile));
			summary.reverted = shelved.filter((s) => !open.has(s.depotFile)).map((s) => s.depotFile);
			next.shelf = summary;
			if (shelved.length === 0) {
				warnings.push('The changelist has no shelved files; the files are compared with the revisions they were opened at.');
			}
			if (summary.synced.length > 0) {
				warnings.push(`Synced to another revision since they were shelved, so their diff also shows the changes between the two revisions: ${summary.synced.join(', ')}.`);
			}
			if (summary.reverted.length > 0) {
				warnings.push(`Shelved but no longer open in the changelist, so the review cannot show that they were reverted: ${summary.reverted.join(', ')}.`);
			}
		}

		for (const fetched of await this.fetchBases(toFetch, warnings)) {
			next.files[fetched.rel].baseSha = fetched.sha;
		}

		const relsOf = (m: Manifest) => Object.keys(m.files).sort().join('\0');
		const headTree = (m: Manifest) =>
			Object.entries(m.files)
				.filter(([, f]) => f.baseSha)
				.map(([rel, f]) => `${rel}\0${f.baseSha}`)
				.sort()
				.join('\0');
		const headChanged = headTree(next) !== headTree(previous) || !(await hasHead(this.gitDir, this.root));
		const fileSetChanged = relsOf(next) !== relsOf(previous);
		if (headChanged) {
			await this.writeHead(next);
		}
		let indexChanged = false;
		if (headChanged || fileSetChanged) {
			indexChanged = await exclusive(() => this.updateIndex(previous, next, warnings, base === previous.base));
		}

		this.manifest = next;
		this.synced = true;
		await saveManifest(this.gitDir, next);
		if (next.unresolved.length > 0) {
			warnings.push(`A resolve is pending for ${next.unresolved.join(', ')}; resolve to review against the new base revision.`);
		}
		return { headChanged, indexChanged, warnings };
	}

	private relPath(local: string): string | null {
		const rel = path.relative(this.root, path.resolve(local));
		if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
			return null;
		}
		return rel.split(path.sep).join('/');
	}

	/** Prints the bases (`spec`: a revision or a shelved file) as the client would sync them and stores them as blobs. */
	private async fetchBases(items: { rel: string; spec: string }[], warnings: string[]): Promise<{ rel: string; sha: string }[]> {
		if (items.length === 0) {
			return [];
		}
		const tmp = path.join(reviewDir(this.gitDir), 'tmp');
		await fs.mkdir(tmp, { recursive: true });
		const results: { rel: string; sha: string }[] = [];
		let next = 0;
		const worker = async (id: number) => {
			const out = path.join(tmp, `base-${id}`);
			while (next < items.length) {
				const item = items[next++];
				try {
					await removeFile(out);
					await printToFile(this.run, this.conn, item.spec, out);
					const sha = await this.gitLine(['hash-object', '-w', '--no-filters', '--', out]);
					results.push({ rel: item.rel, sha });
				} catch (e) {
					warnings.push(`Could not read the base of ${item.rel}, ${item.spec} (${e instanceof Error ? e.message : String(e)}); it shows as a new file.`);
				} finally {
					await removeFile(out);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(PRINT_CONCURRENCY, items.length) }, (_, i) => worker(i)));
		return results;
	}

	/** Commits the base revisions of the text files, with the previous HEAD as parent. */
	private async writeHead(manifest: Manifest): Promise<void> {
		const indexFile = path.join(reviewDir(this.gitDir), 'tmp', 'head-index');
		await fs.mkdir(path.dirname(indexFile), { recursive: true });
		await removeFile(indexFile);
		const env = { GIT_INDEX_FILE: indexFile };
		const input = Object.entries(manifest.files)
			.filter(([, f]) => f.baseSha)
			.map(([rel, f]) => `100644 ${f.baseSha}\t${rel}\0`)
			.join('');
		await this.git(['update-index', '-z', '--index-info'], { env, input: Buffer.from(input, 'utf8') });
		const tree = await this.gitLine(['write-tree'], { env });
		await removeFile(indexFile);
		const parent = await this.gitLine(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { okCodes: [0, 1] });
		const message = `Base revisions of ${this.change === 'default' ? 'the default changelist' : `change ${this.change}`}`;
		const commit = await this.gitLine([...IDENTITY, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]);
		await this.git(['update-ref', 'HEAD', commit]);
	}

	/**
	 * Applies the changes from `base` to `ours` onto `theirs`, three blobs, and stores the result. Returns its blob,
	 * or null when the changes conflict. Merges files rather than objects: `merge-file --object-id` hits a git BUG()
	 * when the git dir is given with --git-dir.
	 */
	private async mergeBlobs(ours: string, base: string, theirs: string): Promise<string | null> {
		const tmp = path.join(reviewDir(this.gitDir), 'tmp');
		await fs.mkdir(tmp, { recursive: true });
		const files = ['merge-ours', 'merge-base', 'merge-theirs'].map((f) => path.join(tmp, f));
		try {
			await Promise.all([ours, base, theirs].map(async (sha, i) => fs.writeFile(files[i], await this.git(['cat-file', 'blob', sha], { readOnly: true }))));
			let merged: Buffer;
			try {
				merged = await git(this.root, ['merge-file', '-p', '-q', ...files], { readOnly: true });
			} catch (e) {
				// merge-file exits with the number of conflicts.
				if (e instanceof GitError && e.exitCode > 0 && e.exitCode < 128) {
					return null;
				}
				throw e;
			}
			return (await this.git(['hash-object', '-w', '--no-filters', '--stdin'], { input: merged })).toString('utf8').trim();
		} finally {
			await Promise.all(files.map(removeFile));
		}
	}

	/**
	 * Updates the reviewed state for files that joined or left the changelist, or whose base changed. With
	 * `carryOver`, the part of a file reviewed against its earlier base is merged into the new base.
	 */
	private async updateIndex(previous: Manifest, next: Manifest, warnings: string[], carryOver: boolean): Promise<boolean> {
		const entries = new Map<string, string>();
		const out = await gitText(this.root, [`--git-dir=${this.gitDir}`, 'ls-files', '-s', '-z'], { readOnly: true });
		for (const record of out.split('\0')) {
			const m = /^(\d+) ([0-9a-f]+) (\d)\t(.*)$/s.exec(record);
			if (m && m[3] === '0') {
				entries.set(m[4], m[2]);
			}
		}

		const writes: string[] = [];
		const intentToAdd: string[] = [];
		for (const [rel, file] of Object.entries(next.files)) {
			const old = previous.files[rel];
			const indexed = entries.get(rel);
			if ((sameFile(old, file) || (!!file.baseSha && old?.baseSha === file.baseSha)) && indexed !== undefined) {
				continue;
			}
			if (!file.baseSha) {
				if (indexed === undefined || old?.baseSha) {
					writes.push(`0 ${'0'.repeat(40)}\t${rel}\0`);
					intentToAdd.push(rel);
				}
				continue;
			}
			let sha = file.baseSha;
			if (carryOver && old?.baseSha && indexed !== undefined && indexed !== old.baseSha && old.depotFile === file.depotFile) {
				// Part of the file was reviewed: carry that over to the new base where it merges cleanly.
				try {
					const merged = await this.mergeBlobs(indexed, old.baseSha, file.baseSha);
					if (merged) {
						sha = merged;
					} else {
						warnings.push(`The base revision of ${rel} changed and the changes reviewed so far do not merge into it; review the file again.`);
					}
				} catch (e) {
					warnings.push(`The base revision of ${rel} changed and the changes reviewed so far could not be carried over (${e instanceof Error ? e.message : String(e)}); review the file again.`);
				}
			}
			writes.push(`100644 ${sha}\t${rel}\0`);
		}
		for (const rel of entries.keys()) {
			if (!next.files[rel]) {
				writes.push(`0 ${'0'.repeat(40)}\t${rel}\0`);
			}
		}

		if (writes.length > 0) {
			await this.git(['update-index', '-z', '--index-info'], { input: Buffer.from(writes.join(''), 'utf8') });
		}
		const present = intentToAdd.filter((rel) => existsSync(path.join(this.root, rel)));
		if (present.length > 0) {
			await this.git(['add', '--intent-to-add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: Buffer.from(present.join('\0'), 'utf8') });
		}
		return writes.length > 0 || present.length > 0;
	}
}

async function removeFile(file: string): Promise<void> {
	try {
		// p4 print writes read-only files, which Windows does not let us delete.
		await fs.chmod(file, 0o666);
		await fs.rm(file, { force: true });
	} catch {
		// Not there.
	}
}

async function hasHead(gitDir: string, root: string): Promise<boolean> {
	const out = await git(root, [`--git-dir=${gitDir}`, 'rev-parse', '-q', '--verify', 'HEAD^{commit}'], { okCodes: [0, 1], readOnly: true });
	return out.toString('utf8').trim().length > 0;
}

/**
 * Creates the git dir, or updates its settings. Line ending conversion, filters and file modes are off, so the
 * index compares bytes as p4 writes them; status lists neither untracked files nor renames, matching the
 * unstaged diff, which does not detect renames either.
 */
async function initGitDir(gitDir: string, root: string): Promise<void> {
	if (!existsSync(path.join(gitDir, 'HEAD'))) {
		await fs.mkdir(gitDir, { recursive: true });
		await git(root, [`--git-dir=${gitDir}`, 'init', '-q']);
	}
	const settings: [string, string][] = [
		['core.bare', 'false'],
		['core.worktree', root.split(path.sep).join('/')],
		['core.autocrlf', 'false'],
		['core.safecrlf', 'false'],
		['core.filemode', 'false'],
		['core.symlinks', 'false'],
		['core.ignorecase', process.platform === 'win32' || process.platform === 'darwin' ? 'true' : 'false'],
		['core.longpaths', 'true'],
		['core.fsmonitor', 'false'],
		['core.untrackedCache', 'false'],
		['status.showUntrackedFiles', 'no'],
		['status.renames', 'false'],
		['gc.auto', '0']
	];
	const current = await git(root, [`--git-dir=${gitDir}`, 'config', '--local', '--list'], { readOnly: true }).then((b) => b.toString('utf8'));
	for (const [key, value] of settings) {
		if (!current.toLowerCase().split(/\r?\n/).includes(`${key.toLowerCase()}=${value.toLowerCase()}`)) {
			await git(root, [`--git-dir=${gitDir}`, 'config', key, value]);
		}
	}
	await fs.mkdir(path.join(gitDir, 'info'), { recursive: true });
	await fs.writeFile(path.join(gitDir, 'info', 'exclude'), '*\n');
	await fs.writeFile(path.join(gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
}

function manifestPath(gitDir: string): string {
	return path.join(reviewDir(gitDir), 'p4.json');
}

async function loadManifest(gitDir: string): Promise<Manifest | null> {
	try {
		const data = JSON.parse(await fs.readFile(manifestPath(gitDir), 'utf8')) as Manifest;
		return data && typeof data.files === 'object' ? { ...data, base: data.base ?? 'depot', binary: data.binary ?? {}, unresolved: data.unresolved ?? [] } : null;
	} catch {
		return null;
	}
}

async function saveManifest(gitDir: string, manifest: Manifest): Promise<void> {
	await fs.mkdir(reviewDir(gitDir), { recursive: true });
	await fs.writeFile(manifestPath(gitDir), JSON.stringify(manifest, null, '\t'));
}
