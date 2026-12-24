import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AGENT_NAMES, AgentKind } from '../core/agent';
import { claudeConfigDir } from '../core/sessions';
import { installSkill, SKILL_NAME, skillContent, skillFile } from '../core/skill';

const cliOf = (extensionPath: string) => path.join(extensionPath, 'out', 'cli.js');

/** Rewrites installed skills whose text or CLI path is that of another extension version, in each of the given Claude profiles and for Codex. */
export async function updateSkillIfInstalled(extensionPath: string, configDirs: string[] = [claudeConfigDir()]): Promise<void> {
	for (const configDir of new Set(configDirs)) {
		// The skill was called /slop-review before the extension was renamed; replace it.
		const legacy = path.join(configDir, 'skills', 'slop-review');
		try {
			await fs.access(legacy);
			await installSkill('claude', cliOf(extensionPath), configDir);
			await fs.rm(legacy, { recursive: true, force: true });
		} catch {
			// No legacy skill.
		}
		await updateSkill('claude', extensionPath, configDir);
	}
	await updateSkill('codex', extensionPath);
}

async function updateSkill(agent: AgentKind, extensionPath: string, configDir?: string): Promise<void> {
	try {
		if ((await fs.readFile(skillFile(agent, configDir), 'utf8')) !== skillContent(agent, cliOf(extensionPath))) {
			await installSkill(agent, cliOf(extensionPath), configDir);
		}
	} catch {
		// Not installed.
	}
}

/** Installs the skill for each of the given agents and tells the user how to use it. */
export async function useInSession(extensionPath: string, agents: AgentKind[], configDir: string | undefined): Promise<void> {
	for (const agent of agents) {
		await installSkill(agent, cliOf(extensionPath), configDir);
	}
	vscode.window.showInformationMessage(
		`Installed the ${SKILL_NAME} skill for ${agents.map((a) => AGENT_NAMES[a]).join(' and ')}. In a new session, or after a restart of a running one, ask for example: "Perform a review, apply meaningful fixes, then update the review."`
	);
}
