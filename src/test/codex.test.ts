import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { AgentProgress, agentForModel, availableAgent, isMissingSession } from '../core/agent';
import { catalogModels, codexAccount, codexArgs, codexModels, CodexStream, mcpServerNames, shortCommand, strictSchema, stripNulls } from '../core/codex';
import { OUTPUT_SCHEMA, UPDATE_SCHEMA } from '../core/review';
import { findSessions, patchWrites, REVIEW_PROMPT_START } from '../core/sessions';

// Session searches read this home, never the user's.
process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-codex-'));

test('agents: OpenAI models are Codex models, and a missing CLI falls back to the other agent', () => {
	assert.strictEqual(agentForModel('gpt-6.3-astra'), 'codex');
	assert.strictEqual(agentForModel('codex'), 'codex');
	assert.strictEqual(agentForModel('claude-opus-5-5'), 'claude');
	assert.strictEqual(agentForModel('opus'), 'claude');
	assert.strictEqual(agentForModel(undefined), 'claude');
	assert.strictEqual(availableAgent('codex', { claude: 'c', codex: 'x' }), 'codex');
	assert.strictEqual(availableAgent('codex', { claude: 'c' }), 'claude');
	assert.strictEqual(availableAgent('claude', {}), 'claude');
	assert.ok(isMissingSession(new Error('Codex failed: Error: thread/resume failed: no rollout found for thread id x')));
	assert.ok(isMissingSession(new Error('Claude failed: No conversation found with session ID: x')));
	assert.ok(!isMissingSession(new Error('Codex failed: rate limited')));
});

/** Every object of a schema, with its path. */
function objects(schema: unknown, at = '$'): [string, Record<string, unknown>][] {
	if (!schema || typeof schema !== 'object') {
		return [];
	}
	const s = schema as Record<string, unknown>;
	const found: [string, Record<string, unknown>][] = s.properties ? [[at, s]] : [];
	for (const [k, v] of Object.entries((s.properties ?? {}) as Record<string, unknown>)) {
		found.push(...objects(v, `${at}.${k}`));
	}
	return [...found, ...objects(s.items, `${at}[]`)];
}

test('strictSchema: every property is required, the optional ones nullable, and stripNulls drops the nulls again', () => {
	for (const schema of [OUTPUT_SCHEMA, UPDATE_SCHEMA]) {
		const strict = strictSchema(schema);
		for (const [at, o] of objects(strict)) {
			assert.deepStrictEqual(o.required, Object.keys(o.properties as object), at);
			assert.strictEqual(o.additionalProperties, false, at);
		}
	}
	const strict = strictSchema(OUTPUT_SCHEMA) as { properties: Record<string, { type: unknown; description?: string }> };
	assert.strictEqual(strict.properties.title.type, 'string');
	assert.deepStrictEqual(strict.properties.sourceSession.type, ['string', 'null']);
	assert.match(strict.properties.sourceSession.description!, /Null to leave it out\.$/);
	const section = objects(strict).find(([at]) => at === '$.categories[].sections[]')![1] as { properties: Record<string, { type: unknown }> };
	assert.deepStrictEqual(section.properties.notes.type, ['array', 'null']);
	assert.deepStrictEqual(section.properties.newStart.type, ['integer', 'null']);
	// The input is left as it was.
	assert.deepStrictEqual(OUTPUT_SCHEMA.required, ['title', 'overview', 'categories']);

	assert.deepStrictEqual(stripNulls({ title: 't', sourceSession: null, categories: [{ id: null, sections: [{ file: 'a', notes: null }] }] }), {
		title: 't',
		categories: [{ sections: [{ file: 'a' }] }]
	});
});

test('codexArgs: read-only, no MCP servers or outside features, the prompt on stdin', () => {
	const base = { schemaFile: 'schema.json', mcpServers: ['jetbrains', 'my server'], features: ['apps', 'plugins'] };
	const fresh = codexArgs({ ...base, model: 'gpt-6-luna' });
	assert.deepStrictEqual(fresh.slice(0, 2), ['exec', '--json']);
	assert.ok(fresh.join(' ').includes('-c sandbox_mode=read-only -c approval_policy=never'));
	assert.ok(fresh.join(' ').includes('-c mcp_servers.jetbrains.enabled=false -c mcp_servers."my server".enabled=false'));
	assert.ok(fresh.join(' ').includes('--disable apps --disable plugins'));
	assert.ok(fresh.join(' ').includes('--output-schema schema.json'));
	assert.deepStrictEqual(fresh.slice(-3), ['-m', 'gpt-6-luna', '-']);

	assert.ok(codexArgs({ ...base, effort: 'high' }).join(' ').includes('-c model_reasoning_effort=high'));
	assert.deepStrictEqual(codexArgs({ ...base, resumeSessionId: 'abc', fork: true }).slice(0, 3), ['exec', 'fork', 'abc']);
	assert.deepStrictEqual(codexArgs({ ...base, resumeSessionId: 'abc' }).slice(0, 3), ['exec', 'resume', 'abc']);
	// The Codex default leaves the model to Codex.
	assert.ok(!codexArgs({ ...base, model: 'codex' }).includes('-m'));

	assert.deepStrictEqual(mcpServerNames('model = "x"\n[mcp_servers.promptling]\nurl = "u"\n\n[mcp_servers."jetbrains-debugger"]\n[mcp_servers.node_repl.env]\n[other]\n'), [
		'promptling',
		'jetbrains-debugger'
	]);
});

test('CodexStream: the session id, progress, the final answer as structured output, and errors', () => {
	const progress: AgentProgress[] = [];
	const stream = new CodexStream((p) => progress.push(p));
	const events = [
		{ type: 'thread.started', thread_id: '01a27413-0a30-7170-ade8-83eba50b368c' },
		{ type: 'turn.started' },
		{ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Reading the diff.', phase: 'commentary' } },
		{ type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: `"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'git status'`, status: 'in_progress' } },
		{ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: '{"answer":"OK","extra":null}', phase: 'final_answer' } },
		{ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }
	];
	events.forEach((e) => stream.handle(e));
	assert.strictEqual(stream.sessionId, '01a27413-0a30-7170-ade8-83eba50b368c');
	assert.deepStrictEqual(stream.output(), { answer: 'OK' });
	assert.deepStrictEqual(progress, [
		{ kind: 'text', message: 'Reading the diff.' },
		{ kind: 'tool', message: 'Shell git status' }
	]);

	const failed = new CodexStream();
	failed.handle({ type: 'thread.started', thread_id: 't' });
	failed.handle({ type: 'turn.failed', error: { message: '{"type":"error","error":{"message":"Invalid schema for response_format","type":"invalid_request_error"}}' } });
	assert.throws(() => failed.output(), /Codex failed: Invalid schema for response_format/);

	assert.strictEqual(shortCommand(`/bin/bash -lc 'rg -n foo src'`), 'rg -n foo src');
	assert.strictEqual(shortCommand('git log -1'), 'git log -1');
});

test('codexModels: the models Codex lists, in its order, from the CLI or else its catalog cache', async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-codex-'));
	const models = [
		{ slug: 'gpt-b', display_name: 'GPT B', visibility: 'list', priority: 2 },
		{ slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 },
		{ slug: 'gpt-a', display_name: 'GPT A', visibility: 'list', priority: 1, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }
	];
	fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models }));
	assert.deepStrictEqual(catalogModels(JSON.stringify({ models })), [
		{ id: 'gpt-a', name: 'GPT A', efforts: ['low', 'high'] },
		{ id: 'gpt-b', name: 'GPT B', efforts: [] }
	]);
	// Without a CLI to ask, the cache.
	assert.deepStrictEqual(await codexModels(undefined, home), [
		{ id: 'gpt-a', name: 'GPT A', efforts: ['low', 'high'] },
		{ id: 'gpt-b', name: 'GPT B', efforts: [] }
	]);
	assert.deepStrictEqual(await codexModels(undefined, path.join(home, 'missing')), []);
});

test('patchWrites: the lines an apply_patch patch adds, per added or updated file', () => {
	const patch = ['*** Begin Patch', '*** Update File: src/a.ts', '@@', '-old', '+new line', ' same', '*** Delete File: b.ts', '-gone', '*** Add File: c.ts', '+first', '+second', '*** End Patch'].join('\n');
	assert.deepStrictEqual(patchWrites(patch), [
		{ file: 'src/a.ts', text: 'new line' },
		{ file: 'c.ts', text: 'first\nsecond' }
	]);
});

test('findSessions finds Codex sessions by the lines their file changes added, and leaves out review sessions and approval reviewers', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-repo-'));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-codex-'));
	const claude = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-claude-'));
	const day = path.join(home, 'sessions', '2026', '12', '14');
	fs.mkdirSync(day, { recursive: true });
	const file = path.join(root, 'src', 'stream.cpp');
	const code = ['void Stream::Open(const char* name)', '{', '\tmHandle = OpenStreamHandle(name);', '\tmOpen = true;', '}'];
	const added = new Map([['src/stream.cpp', new Set(code.map((l) => l.trim()).filter((l) => l.length >= 4))]]);

	const line = (type: string, payload: Record<string, unknown>, timestamp = '2026-12-14T10:00:00Z') => JSON.stringify({ timestamp, type, payload });
	const meta = (id: string, source: unknown = 'vscode') => line('session_meta', { id, session_id: id, cwd: root, originator: 'Codex Desktop', source });
	const user = (text: string) => line('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } });
	const instructions = line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for the repo' }] });
	const diff = `@@ -1,0 +1,5 @@\n${code.map((l) => `+${l}`).join('\n')}\n`;
	const change = (target: string, c: Record<string, unknown>, timestamp?: string) =>
		line('event_msg', { type: 'item_completed', item: { type: 'FileChange', changes: { [target]: c }, status: 'completed' } }, timestamp);
	const command = (cmd: string) => line('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', command: cmd, status: 'completed' } });
	const id = (n: number) => `01a2740a-aee2-7841-b4f0-2c0acdfe2e0${n}`;
	const rollouts: Record<number, string[]> = {
		// Wrote the whole function through a file change, and ran p4 naming the changelist.
		1: [meta(id(1)), instructions, user('Add unbuffered reads'), change(file, { type: 'update', unified_diff: diff, move_path: null }), command('p4 reopen -c 123 //depot/stream.cpp')],
		// A new file holding one of the lines, given relative to the session's folder; its later edit ranks it above session 3.
		2: [meta(id(2)), user('Draft it'), change(path.join('src', 'stream.cpp'), { type: 'add', content: '\tmOpen = true;\n' }, '2026-12-14T12:00:00Z')],
		// An older CLI: only the apply_patch call is recorded.
		3: [meta(id(3)), line('event_msg', { type: 'user_message', message: 'Old CLI' }), line('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: `*** Begin Patch\n*** Update File: src/stream.cpp\n@@\n+\tmHandle = OpenStreamHandle(name);\n*** End Patch` })],
		// A review session forked from session 1: the same edits are not in its file, but its prompt is.
		4: [meta(id(4)), user(`${REVIEW_PROMPT_START} A human reviewer will read your categories.`), change(file, { type: 'update', unified_diff: diff })],
		// Codex's approval reviewer.
		5: [meta(id(5), { subagent: { other: 'guardian' } }), change(file, { type: 'update', unified_diff: diff })],
		// Worked on another file only.
		6: [meta(id(6)), user('Other work'), change(path.join(root, 'other.cpp'), { type: 'update', unified_diff: '@@\n+int x = 0;\n' })],
		// A newer CLI records a command as the arguments of its process. This session edits through scripts:
		// one line as a line of a here-string, two more as string literals of a replacement, with escapes.
		7: [
			meta(id(7)),
			user('Scripted edits'),
			line('event_msg', {
				type: 'item_completed',
				item: {
					type: 'CommandExecution',
					command: ['pwsh.exe', '-Command', "$code = @'\n\tmHandle = OpenStreamHandle(name);\n'@\npython edit.py\np4 edit -c 123 //depot/stream.cpp"],
					status: 'completed'
				}
			}),
			line('event_msg', {
				type: 'item_completed',
				item: { type: 'CommandExecution', command: ['python', '-c', String.raw`change(f, 'int Open()', 'void Stream::Open(const char* name)'); before(f, "x", "\tmOpen = true;\n}")`], status: 'completed' }
			})
		]
	};
	for (const [n, lines] of Object.entries(rollouts)) {
		fs.writeFileSync(path.join(day, `rollout-2026-12-14T11-13-0${n}-${id(Number(n))}.jsonl`), lines.join('\n') + '\n');
	}
	fs.writeFileSync(path.join(home, 'session_index.jsonl'), [JSON.stringify({ id: id(1), thread_name: 'Old name' }), JSON.stringify({ id: id(1), thread_name: 'Add Windows unbuffered file reads' })].join('\n') + '\n');

	const sessions = await findSessions(root, ['src/stream.cpp'], 100000, added, { configDir: claude, codexHome: home, change: '123' });
	assert.deepStrictEqual(
		sessions.map((s) => [s.agent, s.sessionId, s.title, s.writtenLines, s.mentionsChange, s.cwd]),
		[
			// Three of the lines are long enough to tell where they came from.
			['codex', id(1), 'Add Windows unbuffered file reads', 3, true, root],
			// The short line in a string literal does not tell where it came from.
			['codex', id(7), 'Scripted edits', 2, true, root],
			['codex', id(2), 'Draft it', 1, false, root],
			['codex', id(3), 'Old CLI', 1, false, root]
		]
	);
	assert.deepStrictEqual(sessions[0].editedFiles, { 'src/stream.cpp': 1 });
});

test('codexAccount: the email and plan of a ChatGPT sign-in, or an API key', () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-codex-'));
	const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
	const idToken = [part({ alg: 'none' }), part({ email: 'dev@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }), 'sig'].join('.');
	fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: idToken, access_token: 'a', refresh_token: 'r' } }));
	assert.deepStrictEqual(codexAccount(home), { email: 'dev@example.com', plan: 'plus' });
	fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-test' }));
	assert.deepStrictEqual(codexAccount(home), { apiKey: true });
	assert.strictEqual(codexAccount(path.join(home, 'missing')), undefined);
});
