import * as assert from 'assert';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { runAgent } from '../core/agent';
import { buildChangeSet } from '../core/changes';
import { loadGuidance } from '../core/guidance';
import { buildPrompt } from '../core/prompt';
import { P4Runner } from '../core/p4';
import { P4Shadow, pruneShadows, shadowDir } from '../core/p4shadow';
import { claudeConfigDirFor, claudeProfileName, findSessions } from '../core/sessions';
import { selectHunks, selectLines } from '../core/stager';
import { Workspace } from '../core/workspace';

// Session searches read this Codex home, never the user's.
process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-codex-'));

const lines = (...l: string[]) => l.map((x) => x + '\n').join('');
const BASE = lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j');

interface Opened {
	rel: string;
	action: string;
	type?: string;
	workRev?: string;
	unresolved?: boolean;
}

interface Shelved {
	rel: string;
	action: string;
	rev?: string;
	/** Shelved content, unless the shelf deletes the file. */
	content?: string;
}

/**
 * A Perforce server for one client: depot contents by "<depotFile>#<rev>", and the files open and shelved in
 * change 123.
 */
class FakeServer {
	readonly depot = new Map<string, string>();
	opened: Opened[] = [];
	shelved: Shelved[] = [];
	calls: string[][] = [];

	constructor(readonly root: string) {}

	readonly run: P4Runner = async (_conn, args) => {
		this.calls.push(args);
		const a = args.filter((x) => x !== '-Mj' && x !== '-ztag');
		const json = (records: object[]) => Buffer.from(records.map((r) => JSON.stringify(r)).join('\n') + '\n');
		switch (a[0]) {
			case 'info':
				return json([{ clientName: 'test_client', clientRoot: this.root }]);
			case 'change':
				return json([{ Change: '123', Description: 'Add the feature\n\nWith details.\n' }]);
			case 'fstat':
				if (this.opened.length === 0) {
					return json([{ data: '//test_client/... - file(s) not opened in that changelist.\n', generic: 17, severity: 2 }]);
				}
				return json(
					this.opened.map((o) => ({
						depotFile: `//depot/${o.rel}`,
						clientFile: path.join(this.root, o.rel),
						action: o.action,
						type: o.type ?? 'text',
						change: '123',
						...(o.workRev ? { workRev: o.workRev, haveRev: o.workRev } : {}),
						...(o.unresolved ? { unresolved: '' } : {})
					}))
				);
			case 'describe': {
				const record: Record<string, string> = { change: '123', desc: 'Add the feature\n', status: 'pending' };
				this.shelved.forEach((s, i) => {
					Object.assign(record, { [`depotFile${i}`]: `//depot/${s.rel}`, [`action${i}`]: s.action, [`type${i}`]: 'text', [`rev${i}`]: s.rev ?? 'none' });
					if (s.content !== undefined) {
						Object.assign(record, { [`digest${i}`]: createHash('md5').update(s.content).digest('hex').toUpperCase(), [`fileSize${i}`]: String(s.content.length) });
					}
				});
				return json([record]);
			}
			case 'print': {
				const out = a[a.indexOf('-o') + 1];
				const spec = a[a.length - 1];
				const shelved = /^\/\/depot\/(.*)@=123$/.exec(spec);
				const content = shelved ? this.shelved.find((s) => s.rel === shelved[1])?.content : this.depot.get(spec);
				if (content === undefined) {
					throw new Error(`${spec} - no such file(s).`);
				}
				fs.writeFileSync(out, content, 'latin1');
				fs.chmodSync(out, 0o444);
				return Buffer.alloc(0);
			}
		}
		throw new Error(`unexpected p4 ${args.join(' ')}`);
	};
}

function tempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(root: string, rel: string, content: string | Buffer): void {
	fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
	fs.writeFileSync(path.join(root, rel), content, typeof content === 'string' ? 'latin1' : undefined);
}

async function open(server: FakeServer, storageRoot: string): Promise<{ ws: Workspace; warnings: string[] }> {
	const shadow = await P4Shadow.open({ conn: { cwd: server.root }, change: '123', storageRoot, run: server.run });
	const { workspace, warnings } = await Workspace.openP4(shadow);
	await workspace.refresh();
	return { ws: workspace, warnings };
}

/** A workspace with an edit, an add, a delete, a move and a binary file open in change 123, among unrelated files. */
function makeWorkspace(): FakeServer {
	const root = tempDir('explainyourself-p4ws-');
	const server = new FakeServer(root);
	server.depot.set('//depot/edit.txt#2', BASE);
	server.depot.set('//depot/del.txt#1', lines('gone'));
	server.depot.set('//depot/old.txt#4', lines('m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8'));
	write(root, 'edit.txt', BASE.replace('c\n', 'C changed\n').replace('h\n', 'H changed\n'));
	write(root, 'add.txt', lines('new1', 'new2'));
	write(root, 'new.txt', lines('m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'));
	write(root, 'image.png', Buffer.from([0, 1, 2, 3]));
	for (let i = 0; i < 200; i++) {
		write(root, `build/junk${i}.txt`, `junk ${i}\n`);
	}
	server.opened = [
		{ rel: 'edit.txt', action: 'edit', workRev: '2' },
		{ rel: 'add.txt', action: 'add' },
		{ rel: 'del.txt', action: 'delete', workRev: '1' },
		{ rel: 'old.txt', action: 'move/delete', workRev: '4' },
		{ rel: 'new.txt', action: 'move/add' },
		{ rel: 'image.png', action: 'add', type: 'binary+l' }
	];
	return server;
}

test('p4: the shadow repository shows only the text files of the changelist, against their base revisions', async () => {
	const server = makeWorkspace();
	const { ws } = await open(server, tempDir('explainyourself-p4store-'));

	assert.strictEqual(ws.vcs, 'p4');
	assert.deepStrictEqual(ws.status.map((e) => e.path).sort(), ['add.txt', 'del.txt', 'edit.txt', 'new.txt', 'old.txt']);
	assert.deepStrictEqual(ws.p4!.binaryFiles, ['image.png']);
	assert.strictEqual(ws.p4!.description, 'Add the feature\n\nWith details.');
	assert.strictEqual((await ws.readHead('edit.txt')).toString('latin1'), BASE);
	assert.strictEqual(ws.unstaged.get('edit.txt')!.hunks.length, 2);
	assert.strictEqual(ws.staged.size, 0);
	// The workspace itself gets no .git, and the base was printed once.
	assert.ok(!fs.existsSync(path.join(server.root, '.git')));
	assert.strictEqual(server.calls.filter((c) => c[0] === 'print').length, 3);

	// A sync without changes on the server prints nothing and leaves the index alone.
	const result = await ws.p4!.sync();
	assert.deepStrictEqual([result.headChanged, result.indexChanged], [false, false]);
	assert.strictEqual(server.calls.filter((c) => c[0] === 'print').length, 3);
});

test('p4: marking hunks as reviewed stages them in the shadow index, with undo; new files stay visible when unmarked', async () => {
	const server = makeWorkspace();
	const { ws } = await open(server, tempDir('explainyourself-p4store-'));

	assert.ok(await ws.stageLines('edit.txt', (d) => selectHunks([d.hunks[0]])));
	assert.strictEqual((await ws.readIndex('edit.txt')).toString('latin1'), BASE.replace('c\n', 'C changed\n'));
	assert.strictEqual(ws.unstaged.get('edit.txt')!.hunks.length, 1);
	await ws.undo();
	assert.strictEqual((await ws.readIndex('edit.txt')).toString('latin1'), BASE);

	// A whole new file, then unstaged again: it is still listed, with all lines to review.
	await ws.stageFiles(['add.txt']);
	assert.ok(ws.staged.has('add.txt'));
	await ws.unstageFiles(['add.txt']);
	assert.ok(ws.status.some((e) => e.path === 'add.txt'));
	assert.ok(!ws.staged.has('add.txt'));
	assert.strictEqual(ws.unstaged.get('add.txt')!.hunks[0].newCount, 2);

	// Part of a new file, then every staged line of it unstaged.
	assert.ok(await ws.stageLines('add.txt', (d) => selectLines(d.hunks, [{ start: 1, end: 1 }], 'new')));
	assert.strictEqual((await ws.readIndex('add.txt')).toString('latin1'), lines('new1'));
	assert.ok(await ws.unstageLines('add.txt', (d) => selectHunks(d.hunks)));
	await ws.refresh();
	assert.ok(ws.status.some((e) => e.path === 'add.txt'));
	assert.ok(!ws.staged.has('add.txt'));

	// Undoing a stage of a new file keeps it listed too.
	assert.ok(await ws.stageLines('add.txt', (d) => selectHunks(d.hunks)));
	await ws.undo();
	await ws.refresh();
	assert.ok(ws.status.some((e) => e.path === 'add.txt'));
	assert.ok(!ws.staged.has('add.txt'));

	// Staging a deleted file stages the deletion.
	await ws.stageFiles(['del.txt']);
	assert.ok(!ws.unstaged.has('del.txt'));
});

test('p4: a new base revision keeps the reviewed hunks when they merge, and resets the file when they do not', async () => {
	const server = makeWorkspace();
	const { ws } = await open(server, tempDir('explainyourself-p4store-'));
	assert.ok(await ws.stageLines('edit.txt', (d) => selectHunks([d.hunks[0]])));

	// Someone else changed line a; sync and resolve brought it in.
	const base3 = BASE.replace('a\n', 'A theirs\n');
	server.depot.set('//depot/edit.txt#3', base3);
	write(server.root, 'edit.txt', base3.replace('c\n', 'C changed\n').replace('h\n', 'H changed\n'));
	server.opened[0].workRev = '3';
	assert.deepStrictEqual(await ws.sync(), []);
	assert.strictEqual((await ws.readHead('edit.txt')).toString('latin1'), base3);
	assert.strictEqual((await ws.readIndex('edit.txt')).toString('latin1'), base3.replace('c\n', 'C changed\n'));
	assert.strictEqual(ws.unstaged.get('edit.txt')!.hunks.length, 1);
	assert.ok(!ws.canUndo);

	// A resolve still pending keeps the earlier base.
	server.opened[0].workRev = '4';
	server.opened[0].unresolved = true;
	server.depot.set('//depot/edit.txt#4', base3.replace('c\n', 'C theirs\n'));
	const pending = await ws.sync();
	assert.ok(pending.some((w) => w.includes('resolve is pending') && w.includes('edit.txt')));
	assert.strictEqual((await ws.readHead('edit.txt')).toString('latin1'), base3);

	// Resolved: the other change touched the reviewed line, so the reviewed part cannot carry over.
	server.opened[0].unresolved = false;
	const warnings = await ws.sync();
	assert.ok(warnings.some((w) => w.includes('edit.txt') && w.includes('review the file again')));
	assert.strictEqual((await ws.readIndex('edit.txt')).toString('latin1'), base3.replace('c\n', 'C theirs\n'));

	// Reverted in Perforce: the file leaves the review.
	server.opened = server.opened.filter((o) => o.rel !== 'edit.txt');
	await ws.sync();
	assert.ok(!ws.status.some((e) => e.path === 'edit.txt'));
});

test('p4: the change set names the changelist, pairs moves as renames and lists binary files', async () => {
	const server = makeWorkspace();
	const { ws } = await open(server, tempDir('explainyourself-p4store-'));
	const changes = await buildChangeSet(ws);
	const byPath = new Map(changes.files.map((f) => [f.path, f]));
	assert.strictEqual(byPath.get('edit.txt')!.status, 'modified');
	assert.strictEqual(byPath.get('add.txt')!.status, 'added');
	assert.strictEqual(byPath.get('del.txt')!.status, 'deleted');
	assert.strictEqual(byPath.get('new.txt')!.status, 'renamed');
	assert.strictEqual(byPath.get('new.txt')!.oldPath, 'old.txt');
	assert.ok(!byPath.has('image.png'));
	assert.strictEqual(changes.p4!.change, '123');
	const text = fs.readFileSync(changes.annotatedPath, 'utf8');
	assert.ok(text.startsWith('Annotated change set: Perforce changelist 123'));
	assert.ok(text.includes('=== FILE: image.png (binary file in the changelist'));
	assert.ok(ws.agent.shellTools.includes('Bash(p4 filelog:*)'));
	assert.deepStrictEqual(ws.agent.env, { P4CLIENT: 'test_client' });
});

test('p4: with the shelf as base, only the changes made since shelving are reviewed; re-shelving moves the base', async () => {
	const root = tempDir('explainyourself-p4ws-');
	const server = new FakeServer(root);
	const shelvedEdit = BASE.replace('c\n', 'C shelved\n');
	server.depot.set('//depot/edit.txt#2', BASE);
	server.depot.set('//depot/later.txt#1', lines('x', 'y'));
	server.depot.set('//depot/gone.txt#1', lines('old'));
	write(root, 'edit.txt', shelvedEdit.replace('h\n', 'H later\n'));
	write(root, 'later.txt', lines('x', 'Y'));
	write(root, 'added.txt', lines('n1', 'n2'));
	write(root, 'synced.txt', lines('s'));
	server.opened = [
		{ rel: 'edit.txt', action: 'edit', workRev: '2' },
		{ rel: 'later.txt', action: 'edit', workRev: '1' },
		{ rel: 'gone.txt', action: 'delete', workRev: '1' },
		{ rel: 'added.txt', action: 'add' },
		{ rel: 'synced.txt', action: 'edit', workRev: '2' }
	];
	server.shelved = [
		{ rel: 'edit.txt', action: 'edit', rev: '2', content: shelvedEdit },
		{ rel: 'gone.txt', action: 'delete', rev: '1' },
		{ rel: 'added.txt', action: 'add', content: lines('n1') },
		{ rel: 'synced.txt', action: 'edit', rev: '1', content: lines('s') },
		{ rel: 'reverted.txt', action: 'edit', rev: '3', content: lines('r') }
	];
	server.depot.set('//depot/synced.txt#2', lines('s'));
	const { ws } = await open(server, tempDir('explainyourself-p4store-'));
	assert.strictEqual(ws.p4!.base, 'depot');
	assert.strictEqual(ws.unstaged.get('edit.txt')!.hunks.length, 2);
	assert.ok(await ws.stageLines('edit.txt', (d) => selectHunks([d.hunks[1]])));

	// Switching to the shelf: files whose base changes start over as not reviewed, so "H later" is not carried over.
	const warnings = await ws.sync('shelf');
	assert.ok(warnings.some((w) => w.includes('since they were shelved') && w.includes('synced.txt')));
	assert.ok(warnings.some((w) => w.includes('no longer open') && w.includes('//depot/reverted.txt')));
	assert.ok(!ws.canUndo);
	assert.strictEqual((await ws.readHead('edit.txt')).toString('latin1'), shelvedEdit);
	assert.strictEqual((await ws.readIndex('edit.txt')).toString('latin1'), shelvedEdit);
	assert.deepStrictEqual(
		ws.unstaged.get('edit.txt')!.hunks.flatMap((h) => h.lines.filter((l) => l.type !== ' ').map((l) => l.type + l.text.trim())),
		['-h', '+H later']
	);
	assert.deepStrictEqual(
		ws.unstaged.get('added.txt')!.hunks.flatMap((h) => h.lines.filter((l) => l.type !== ' ').map((l) => l.type + l.text.trim())),
		['+n2']
	);
	assert.strictEqual(ws.unstaged.get('later.txt')!.hunks.length, 1);
	// Deleted in the shelf and still deleted: nothing to review.
	assert.ok(!ws.status.some((e) => e.path === 'gone.txt'));
	assert.ok(ws.p4!.isShelved('edit.txt') && !ws.p4!.isShelved('later.txt'));
	assert.deepStrictEqual(ws.p4Info!.shelf, { shelved: 5, notShelved: ['later.txt'], synced: ['synced.txt'], reverted: ['//depot/reverted.txt'] });

	const changes = await buildChangeSet(ws);
	assert.ok(fs.readFileSync(changes.annotatedPath, 'utf8').startsWith('Annotated change set: Perforce changelist 123, shelved version'));
	const prompt = buildPrompt(ws.root, changes, { kind: 'skill', outputFile: 'draft.json', submitCommand: 'submit' }, await loadGuidance(ws.root, []));
	assert.ok(prompt.includes('compared with its shelved files'));
	assert.ok(prompt.includes('Opened after shelving') && prompt.includes('`later.txt`'));
	assert.ok(prompt.includes('`//depot/reverted.txt`'));

	// Reviewed since, then edited and shelved again: the base moves to the new shelf, and only later edits show.
	assert.ok(await ws.stageLines('edit.txt', (d) => selectHunks(d.hunks)));
	write(root, 'edit.txt', shelvedEdit.replace('h\n', 'H later\n').replace('j\n', 'J newer\n'));
	server.shelved[0].content = shelvedEdit.replace('h\n', 'H later\n').replace('j\n', 'J newer\n');
	await ws.sync();
	assert.strictEqual((await ws.readHead('edit.txt')).toString('latin1'), server.shelved[0].content);
	assert.ok(!ws.unstaged.has('edit.txt') && !ws.staged.has('edit.txt'));
	write(root, 'edit.txt', server.shelved[0].content.replace('a\n', 'A local\n'));
	await ws.refresh();
	assert.strictEqual(ws.unstaged.get('edit.txt')!.hunks.length, 1);

	// A sync without changes prints nothing new.
	const prints = server.calls.filter((c) => c[0] === 'print').length;
	await ws.sync();
	assert.strictEqual(server.calls.filter((c) => c[0] === 'print').length, prints);

	// Back to the depot revisions: the whole changelist again, with the review marks of edit.txt reset.
	await ws.sync('depot');
	assert.strictEqual(ws.p4!.base, 'depot');
	assert.strictEqual(ws.p4Info!.shelf, undefined);
	assert.strictEqual((await ws.readIndex('edit.txt')).toString('latin1'), BASE);
	assert.ok(ws.status.some((e) => e.path === 'gone.txt'));
	assert.strictEqual(ws.unstaged.get('added.txt')!.hunks[0].newCount, 2);
});

test('p4: CRLF files compare byte for byte, whatever .gitattributes the workspace holds', async () => {
	const root = tempDir('explainyourself-p4ws-');
	const server = new FakeServer(root);
	const base = 'one\r\ntwo\r\nthree\r\n';
	server.depot.set('//depot/win.txt#1', base);
	write(root, '.gitattributes', '* text=auto eol=lf\n');
	write(root, 'win.txt', 'one\r\nTWO\r\nthree\r\n');
	server.opened = [{ rel: 'win.txt', action: 'edit', workRev: '1' }];
	const { ws } = await open(server, tempDir('explainyourself-p4store-'));
	const diff = ws.unstaged.get('win.txt')!;
	assert.strictEqual(diff.hunks.length, 1);
	assert.deepStrictEqual(
		diff.hunks[0].lines.map((l) => [l.type, l.text]),
		[
			['-', 'two\r\n'],
			['+', 'TWO\r\n']
		]
	);
});

test('p4: a synced changelist opens without the server, and old shadow repositories can be pruned', async () => {
	const server = makeWorkspace();
	const storage = tempDir('explainyourself-p4store-');
	await open(server, storage);

	const offline: P4Runner = async () => {
		throw new Error('Connect to server failed');
	};
	const shadow = await P4Shadow.open({ conn: { cwd: server.root }, change: '123', storageRoot: storage, run: offline, known: { client: 'test_client', root: server.root } });
	const { workspace, warnings } = await Workspace.openP4(shadow);
	await workspace.refresh();
	assert.ok(warnings[0].includes('Connect to server failed'));
	assert.ok(workspace.status.some((e) => e.path === 'edit.txt'));

	const other = shadowDir(storage, 'test_client', '99');
	fs.mkdirSync(other, { recursive: true });
	assert.deepStrictEqual(await pruneShadows(storage, 'test_client', new Set(['123'])), ['99']);
	assert.ok(!fs.existsSync(other));
	assert.ok(fs.existsSync(shadowDir(storage, 'test_client', '123')));
});

/** Runs `fn` with the home directory and CLAUDE_CONFIG_DIR replaced. */
async function withHome(home: string, configDir: string | undefined, fn: () => Promise<void>): Promise<void> {
	const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	if (configDir === undefined) {
		delete process.env.CLAUDE_CONFIG_DIR;
	} else {
		process.env.CLAUDE_CONFIG_DIR = configDir;
	}
	try {
		await fn();
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) {
				delete process.env[k];
			} else {
				process.env[k] = v;
			}
		}
	}
}

test('profiles: .claude/profile picks ~/.claude-<name>, otherwise the default config dir', async () => {
	const home = tempDir('explainyourself-home-');
	fs.mkdirSync(path.join(home, '.claude-work'));
	const work = tempDir('explainyourself-repo-');
	write(work, '.claude/profile', 'work\r\n');
	const missing = tempDir('explainyourself-repo-');
	write(missing, '.claude/profile', 'other');
	const plain = tempDir('explainyourself-repo-');

	await withHome(home, undefined, async () => {
		assert.strictEqual(claudeConfigDirFor(work), path.join(home, '.claude-work'));
		assert.strictEqual(claudeConfigDirFor(missing), path.join(home, '.claude'));
		assert.strictEqual(claudeConfigDirFor(plain), path.join(home, '.claude'));
	});
	await withHome(home, path.join(home, 'custom'), async () => {
		assert.strictEqual(claudeConfigDirFor(plain), path.join(home, 'custom'));
		assert.strictEqual(claudeConfigDirFor(work), path.join(home, '.claude-work'));
	});
	assert.strictEqual(claudeProfileName(path.join(home, '.claude')), 'default');
	assert.strictEqual(claudeProfileName(path.join(home, '.claude-work')), 'work');
	assert.strictEqual(claudeProfileName(path.join(home, 'custom')), path.join(home, 'custom'));
});

test('profiles: sessions come from the repository profile; a session that worked on the changelist ranks first among equals', async () => {
	const home = tempDir('explainyourself-home-');
	const root = tempDir('explainyourself-repo-');
	write(root, '.claude/profile', 'work');
	const project = path.join(home, '.claude-work', 'projects', 'p');
	fs.mkdirSync(project, { recursive: true });
	fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), { recursive: true });
	const user = JSON.stringify({ type: 'user', cwd: root, message: { content: [{ type: 'text', text: 'Work' }] } });
	const tool = (iso: string, name: string, input: Record<string, unknown>) =>
		JSON.stringify({ parentUuid: null, type: 'assistant', timestamp: iso, message: { content: [{ type: 'tool_use', name, input }] } });
	const edit = (iso: string) => tool(iso, 'Edit', { file_path: path.join(root, 'a.ts'), new_string: 'x' });
	fs.writeFileSync(path.join(project, 'newer.jsonl'), [user, edit('2026-01-02T00:00:00Z')].join('\n') + '\n');
	fs.writeFileSync(path.join(project, 'owner.jsonl'), [user, edit('2026-01-01T00:00:00Z'), tool('2026-01-01T00:00:00Z', 'PowerShell', { command: 'p4 reopen -c 123 //depot/a.ts' })].join('\n') + '\n');
	// The default profile is not searched.
	fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'personal.jsonl'), [user, edit('2026-01-03T00:00:00Z')].join('\n') + '\n');

	await withHome(home, undefined, async () => {
		const sessions = await findSessions(root, ['a.ts'], 100000, new Map(), { change: '123' });
		assert.deepStrictEqual(
			sessions.map((s) => [s.sessionId, s.mentionsChange]),
			[
				['owner', true],
				['newer', false]
			]
		);
		// Another number that merely contains 123 does not count.
		const other = await findSessions(root, ['a.ts'], 100000, new Map(), { change: '12' });
		assert.ok(other.every((s) => !s.mentionsChange));
	});
});

test('profiles: the agent runs in the given config dir, with the given tools and environment', async () => {
	const dir = tempDir('explainyourself-claude-');
	const script = path.join(dir, 'fake-claude.js');
	fs.writeFileSync(
		script,
		`const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
	console.log(JSON.stringify({ type: 'result', structured_output: { configDir: process.env.CLAUDE_CONFIG_DIR, client: process.env.P4CLIENT, argv: args.join(' ') } }));
});
`
	);
	let claudePath = path.join(dir, 'fake-claude.cmd');
	if (process.platform === 'win32') {
		fs.writeFileSync(claudePath, `@"${process.execPath}" "${script}" %*\r\n`);
	} else {
		claudePath = path.join(dir, 'fake-claude');
		fs.writeFileSync(claudePath, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
	}

	const configDir = path.join(dir, 'profile');
	const run = runAgent({ agent: 'claude', paths: { claude: claudePath }, cwd: dir, repoRoot: dir, prompt: 'hi', schema: {}, configDir, shellTools: ['Bash(p4 describe:*)'], env: { P4CLIENT: 'test_client' } });
	const { output } = await run.result;
	const o = output as { configDir: string; client: string; argv: string };
	assert.strictEqual(o.configDir, configDir);
	assert.strictEqual(o.client, 'test_client');
	assert.ok(o.argv.includes('--allowedTools Read,Grep,Glob,Bash(p4 describe:*) '), o.argv);
	assert.ok(o.argv.includes(`--add-dir ${dir} ${path.join(configDir, 'projects')}`), o.argv);
});
