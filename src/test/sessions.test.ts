import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { findSessions, warmSessionDigests } from '../core/sessions';

const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `explainyourself-${name}-`));

test('the session search keeps what it read from a transcript, and reads a transcript again only when it changed', async () => {
	const root = temp('repo');
	const config = temp('claude');
	const codexHome = temp('codex');
	const cacheDir = path.join(temp('cache'), 'sessions');
	const project = path.join(config, 'projects', 'p');
	fs.mkdirSync(project, { recursive: true });
	const tool = (name: string, input: Record<string, unknown>) =>
		JSON.stringify({ parentUuid: null, type: 'assistant', timestamp: '2026-01-02T00:00:00Z', message: { content: [{ type: 'tool_use', name, input }] } });
	const user = (text: string) => JSON.stringify({ type: 'user', cwd: root, message: { content: [{ type: 'text', text }] } });
	const file = path.join(root, 'src', 'stream.cpp');
	const code = ['void Stream::Open(const char* name)', '{', '\tmHandle = OpenStreamHandle(name);', '\tmOpen = true;', '}'];
	const added = new Map([['src/stream.cpp', new Set(code.map((l) => l.trim()).filter((l) => l.length >= 4))]]);
	const transcript = path.join(project, 'writer.jsonl');
	const lines = [user('Write the stream'), tool('Write', { file_path: file, content: code.join('\n') }), tool('Bash', { command: 'p4 shelve -c 123' })];
	fs.writeFileSync(transcript, lines.join('\n') + '\n');
	fs.writeFileSync(path.join(project, 'other.jsonl'), [user('Something else'), tool('Write', { file_path: path.join(root, 'b.cpp'), content: 'int b;' })].join('\n') + '\n');

	const options = { configDir: config, codexHome, change: '123' };
	const search = async (cache: boolean, files = ['src/stream.cpp']) =>
		(await findSessions(root, files, 100000, added, cache ? { ...options, cacheDir } : options)).map((s) => [s.sessionId, s.title, s.cwd, s.writtenLines, s.editedFiles, s.mentionsChange, s.lastEdit?.toISOString()]);
	const expected = [['writer', 'Write the stream', root, 3, { 'src/stream.cpp': 1 }, true, '2026-01-02T00:00:00.000Z']];
	assert.deepStrictEqual(await search(false), expected);
	assert.ok(!fs.existsSync(cacheDir), 'without a cache folder nothing is kept');
	assert.deepStrictEqual(await search(true), expected);
	assert.strictEqual(fs.readdirSync(cacheDir).length, 2, 'one digest per transcript, also for one that did not edit the files');
	assert.ok(!fs.readdirSync(cacheDir).some((n) => fs.readFileSync(path.join(cacheDir, n), 'utf8').includes('OpenStreamHandle')), 'a digest holds hashes, not the code');

	// A kept digest answers for any change set: another file, another changelist.
	assert.deepStrictEqual((await findSessions(root, ['b.cpp'], 100000, new Map(), { ...options, change: '12', cacheDir })).map((s) => [s.sessionId, s.mentionsChange]), [['other', false]]);

	// The transcript is not read while its size and time stay: other content of the same size goes unnoticed.
	const stat = fs.statSync(transcript);
	const original = fs.readFileSync(transcript, 'utf8');
	fs.writeFileSync(transcript, original.replace(/OpenStreamHandle/g, 'XxxxStreamHandle'));
	fs.utimesSync(transcript, stat.atime, stat.mtime);
	assert.deepStrictEqual(await search(true), expected);
	assert.strictEqual((await search(false))[0][3], 2, 'read again, it wrote one line less');

	// A transcript that grew is read again.
	fs.writeFileSync(transcript, original + tool('Edit', { file_path: file, new_string: 'int more = 0;' }) + '\n');
	assert.deepStrictEqual((await search(true))[0][4], { 'src/stream.cpp': 2 });

	// A digest that cannot be read, or that another version wrote, is replaced.
	for (const name of fs.readdirSync(cacheDir)) {
		const kept = path.join(cacheDir, name);
		fs.writeFileSync(kept, name < '8' ? '{ "version": 0' : fs.readFileSync(kept, 'utf8').replace(/"version":\d+/, '"version":0'));
	}
	assert.deepStrictEqual((await search(true))[0][4], { 'src/stream.cpp': 2 });
	assert.ok(fs.readdirSync(cacheDir).every((n) => /"version":[1-9]/.test(fs.readFileSync(path.join(cacheDir, n), 'utf8'))));

	// Digests no search used for a long time are removed; the rest stay.
	const long = new Date(Date.now() - 40 * 24 * 3600 * 1000);
	const stale = path.join(cacheDir, 'stale.json');
	const recent = path.join(cacheDir, 'recent.json');
	fs.writeFileSync(stale, '{}');
	fs.writeFileSync(recent, '{}');
	fs.utimesSync(stale, long, long);
	fs.readdirSync(cacheDir).filter((n) => n !== 'recent.json').forEach((n) => fs.utimesSync(path.join(cacheDir, n), long, long));
	await search(true);
	assert.deepStrictEqual(fs.readdirSync(cacheDir).filter((n) => !/^[0-9a-f]{40}\.json$/.test(n)), ['recent.json']);
	assert.strictEqual(fs.readdirSync(cacheDir).length, 3, 'digests in use stay, however old');

	// Reading ahead fills the cache folder, and never fails.
	fs.rmSync(cacheDir, { recursive: true });
	await warmSessionDigests(root, 100000, { ...options, cacheDir });
	assert.strictEqual(fs.readdirSync(cacheDir).length, 2);
	await warmSessionDigests(root, 100000, { configDir: path.join(config, 'missing'), codexHome, cacheDir });
});
