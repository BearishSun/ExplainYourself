import { readFileSync } from 'fs';
import * as path from 'path';

/**
 * The prose of the prompts that the extension comes with: the parts of the review prompt, the review rules and
 * the instructions of the built-in passes. Each is a Markdown file in the `prompts` folder of the extension, so
 * that it can be read and edited as text.
 */
const FOLDER = path.join(__dirname, '..', '..', 'prompts');

const cache = new Map<string, string>();

/** The text of a built-in prompt file, such as "rules.md" or "passes/performance.md". */
export function builtinText(name: string): string {
	let text = cache.get(name);
	if (text === undefined) {
		text = readFileSync(path.join(FOLDER, name), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
		cache.set(name, text);
	}
	return text;
}
