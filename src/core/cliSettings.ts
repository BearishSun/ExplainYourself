import { promises as fs, readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentKind, AgentModels, AgentPaths } from './agent';
import { ReviewerMode } from './generate';
import { DEFAULT_MODELS } from './models';

/**
 * The settings of the extension that reviews started from the command line go by. The extension keeps this copy in
 * the user's folder, because VS Code settings cannot be read from outside VS Code.
 */
export interface CliSettings {
	paths: AgentPaths;
	models: AgentModels;
	newAgent: AgentKind;
	passes: boolean;
	reviewers: ReviewerMode;
	sessionSearchDays: number;
	diffAlgorithm: string;
	gitPath: string;
	p4Path: string;
	p4Client: string;
}

export const DEFAULT_CLI_SETTINGS: CliSettings = {
	paths: { claude: 'claude' },
	models: DEFAULT_MODELS,
	newAgent: 'claude',
	passes: true,
	reviewers: 'off',
	sessionSearchDays: 14,
	diffAlgorithm: 'histogram',
	gitPath: '',
	p4Path: '',
	p4Client: ''
};

function settingsFile(): string {
	return process.env.EXPLAINYOURSELF_SETTINGS || path.join(os.homedir(), '.explainyourself', 'settings.json');
}

export function loadCliSettings(file = settingsFile()): CliSettings {
	try {
		return { ...DEFAULT_CLI_SETTINGS, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<CliSettings>) };
	} catch {
		return DEFAULT_CLI_SETTINGS;
	}
}

export async function saveCliSettings(settings: CliSettings, file = settingsFile()): Promise<void> {
	const text = JSON.stringify(settings, null, '\t') + '\n';
	if ((await fs.readFile(file, 'utf8').catch(() => '')) === text) {
		return;
	}
	await fs.mkdir(path.dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	await fs.writeFile(temp, text, 'utf8');
	await fs.rename(temp, file);
}
