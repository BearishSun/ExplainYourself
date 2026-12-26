import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { DEFAULT_MODELS, isNewer, newestBundledClaude, parseClaudeCatalog } from '../core/models';

test('parseClaudeCatalog: the models behind the names, each once, with their effort levels', () => {
	const models = [
		{ value: 'default', resolvedModel: 'claude-opus-9', displayName: 'Default (recommended)' },
		{ value: 'opus', resolvedModel: 'claude-opus-9', displayName: 'Opus 9', supportedEffortLevels: ['low', 'high'] },
		{ value: 'claude-opus-9', resolvedModel: 'claude-opus-9', displayName: 'Opus 9 again' },
		{ value: 'claude-haiku-8', displayName: 'Haiku 8' },
		{ value: 'cc-update-required-1', displayName: 'Opus 10 (disabled)', disabled: true }
	];
	assert.deepStrictEqual(parseClaudeCatalog(JSON.stringify({ type: 'control_response', response: { response: { models, claude_code_version: '3.0.1' } } })), {
		version: '3.0.1',
		models: [
			{ id: 'claude-opus-9', name: 'Opus 9', efforts: ['low', 'high'] },
			{ id: 'claude-haiku-8', name: 'Haiku 8', efforts: [] }
		]
	});
	assert.strictEqual(parseClaudeCatalog('{"type":"system"}'), undefined);
	assert.strictEqual(parseClaudeCatalog('not json'), undefined);
});

test('newestBundledClaude: the newest of the desktop app and the VS Code extension', () => {
	assert.ok(isNewer('2.1.10', '2.1.9') && !isNewer('2.1.9', '2.1.9') && !isNewer('2.1.9', '2.2.0'));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-models-'));
	assert.strictEqual(newestBundledClaude(home, home), undefined);
	const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
	const extension = (version: string) => path.join(home, '.vscode', 'extensions', `anthropic.claude-code-${version}-x64`, 'resources', 'native-binary', exe);
	for (const file of [extension('2.1.9'), extension('2.1.10')]) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, '');
	}
	assert.strictEqual(newestBundledClaude(home, home), extension('2.1.10'));
});

test('the default models are those of the settings in package.json', () => {
	const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
	const settings = manifest.contributes.configuration.properties;
	assert.strictEqual(settings['explainYourself.model'].default, DEFAULT_MODELS.claude);
	assert.strictEqual(settings['explainYourself.codexModel'].default, DEFAULT_MODELS.codex);
});
