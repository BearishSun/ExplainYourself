// Regenerates the "contributes" section of package.json. Run with: node scripts/manifest.js
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', 'package.json');
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
const cmd = (command, title, icon) => ({ command, title, category: 'ExplainYourself', ...(icon ? { icon: `$(${icon})` } : {}) });

pkg.contributes = {
	viewsContainers: { activitybar: [{ id: 'explainYourself', title: 'ExplainYourself', icon: 'media/icon.svg' }] },
	views: {
		explainYourself: [
			{ type: 'webview', id: 'explainYourself.review', name: 'Review' },
			{ id: 'explainYourself.changes', name: 'Changes', visibility: 'collapsed' }
		]
	},
	viewsWelcome: [
		{
			view: 'explainYourself.changes',
			contents: 'No Git repository or Perforce changelist is open.\n[Open Repository…](command:explainYourself.openRepository)\n[Open Perforce Changelist…](command:explainYourself.openP4Changelist)',
			when: '!explainYourself.hasRepository'
		}
	],
	commands: [
		cmd('explainYourself.openRepository', 'Open Repository…', 'folder-opened'),
		cmd('explainYourself.openP4Changelist', 'Open Perforce Changelist…', 'git-pull-request'),
		cmd('explainYourself.switchSource', 'Open Repository or Perforce Changelist…'),
		cmd('explainYourself.refresh', 'Refresh', 'refresh'),
		cmd('explainYourself.stageFile', 'Stage File', 'add'),
		cmd('explainYourself.unstageFile', 'Unstage File', 'remove'),
		cmd('explainYourself.stageAll', 'Stage All Changes', 'add'),
		cmd('explainYourself.unstageAll', 'Unstage All Changes', 'remove'),
		cmd('explainYourself.stageSelection', 'Stage/Unstage Selected Lines (or Hunk at Cursor)', 'diff-added'),
		{ ...cmd('explainYourself.undo', 'Undo Last Stage/Unstage', 'discard'), enablement: 'explainYourself.canUndo' },
		{ ...cmd('explainYourself.redo', 'Redo Stage/Unstage', 'redo'), enablement: 'explainYourself.canRedo' },
		cmd('explainYourself.generate', 'Generate Review', 'sparkle'),
		cmd('explainYourself.updateReview', 'Update Review (Re-review Changed Files)', 'sync'),
		cmd('explainYourself.settings', 'Settings', 'settings-gear'),
		cmd('explainYourself.generateFromSession', 'Generate Review from a Coding Session…'),
		cmd('explainYourself.generateFresh', 'Generate Review with a New Agent'),
		cmd('explainYourself.useInSession', 'Install the explain-yourself Skill (Reviews from Claude Code and Codex Sessions)'),
		cmd('explainYourself.cancelGeneration', 'Cancel Review Generation'),
		cmd('explainYourself.selectSubmodules', 'Select Submodules to Review…'),
		cmd('explainYourself.setSubmodules', 'Set Submodules to Review'),
		cmd('explainYourself.showPrompt', 'Show Last Prompt Sent to the Agent'),
		cmd('explainYourself.editReviewRules', 'Edit Review Rules'),
		cmd('explainYourself.editReviewers', 'Edit Reviewers (Areas, Scrutiny and Reviewer Agents)'),
		cmd('explainYourself.runPasses', 'Run the Passes Again'),
		cmd('explainYourself.runReviewers', 'Run the Deep Check (Reviewer Agents)'),
		cmd('explainYourself.commit', 'Commit Staged Changes…', 'git-commit'),
		cmd('explainYourself.stageUncovered', 'Stage Changes Not Covered by the Review'),
		cmd('explainYourself.stageSection', 'Stage Section', 'check'),
		// The same command without an icon: comment title bars then show its name, a larger target than an icon.
		cmd('explainYourself.stageSectionLabel', 'Stage'),
		// Its twin for Perforce changelists, where staging marks changes as reviewed.
		cmd('explainYourself.markSectionReviewed', 'Reviewed'),
		cmd('explainYourself.revealSection', 'Show in Review Panel', 'list-tree'),
		cmd('explainYourself.explainSection', 'Elaborate'),
		cmd('explainYourself.toggleInline', 'Toggle Inline / Side-by-Side Diff', 'split-horizontal'),
		cmd('explainYourself.compareSection', 'Compare Old ↔ New', 'versions'),
		cmd('explainYourself.compareAtCursor', 'Compare Old ↔ New Version of the Section at the Cursor', 'versions'),
		cmd('explainYourself.showAsDiff', 'Show as Diff', 'diff'),
		cmd('explainYourself.goToRelated', 'Go to Related Section (Declaration ↔ Definition)', 'go-to-file'),
		cmd('explainYourself.togglePlainCompare', 'Toggle Highlights in Old ↔ New Comparison', 'eye'),
		cmd('explainYourself.account', 'Claude / Codex Account…', 'account'),
		cmd('explainYourself.signIn', 'Sign in to Claude or Codex'),
		cmd('explainYourself.openSection', 'Open Review Section'),
		cmd('explainYourself.openDiff', 'Open Diff'),
		cmd('explainYourself.openDiffAt', 'Open Diff at Line'),
		cmd('explainYourself.stageHunk', 'Stage Hunk'),
		cmd('explainYourself.unstageHunk', 'Unstage Hunk'),
		cmd('explainYourself.stageCategory', 'Stage Category')
	],
	menus: {
		commandPalette: [
			...['generateFromSession', 'generateFresh', 'compareSection', 'openSection','openDiff', 'openDiffAt', 'stageHunk', 'unstageHunk', 'stageCategory', 'stageSection', 'stageSectionLabel', 'markSectionReviewed', 'revealSection', 'explainSection', 'stageFile', 'unstageFile', 'setSubmodules'].map(
				(c) => ({ command: `explainYourself.${c}`, when: 'false' })
			),
			{ command: 'explainYourself.commit', when: 'explainYourself.vcs == git' }
		],
		'view/title': [
			{ command: 'explainYourself.undo', when: 'view == explainYourself.changes', group: 'navigation@1' },
			{ command: 'explainYourself.redo', when: 'view == explainYourself.changes', group: 'navigation@2' },
			{ command: 'explainYourself.refresh', when: 'view == explainYourself.changes', group: 'navigation@3' },
			{ command: 'explainYourself.openRepository', when: 'view == explainYourself.changes', group: 'navigation@4' },
			{ command: 'explainYourself.openP4Changelist', when: 'view == explainYourself.changes', group: 'navigation@5' },
			{ command: 'explainYourself.commit', when: 'view == explainYourself.changes && explainYourself.vcs == git', group: 'navigation@0' },
			{ command: 'explainYourself.undo', when: 'view == explainYourself.review', group: 'navigation@1' },
			{ command: 'explainYourself.redo', when: 'view == explainYourself.review', group: 'navigation@2' },
			{ command: 'explainYourself.toggleInline', when: 'view == explainYourself.review', group: 'navigation@3' },
			{ command: 'explainYourself.account', when: 'view == explainYourself.review', group: 'navigation@4' },
			{ command: 'explainYourself.settings', when: 'view == explainYourself.review', group: 'navigation@5' }
		],
		'view/item/context': [
			{ command: 'explainYourself.stageFile', when: 'view == explainYourself.changes && viewItem == file-unstaged', group: 'inline' },
			{ command: 'explainYourself.unstageFile', when: 'view == explainYourself.changes && viewItem == file-staged', group: 'inline' },
			{ command: 'explainYourself.stageAll', when: 'view == explainYourself.changes && viewItem == group-unstaged', group: 'inline' },
			{ command: 'explainYourself.unstageAll', when: 'view == explainYourself.changes && viewItem == group-staged', group: 'inline' }
		],
		'editor/title': [
			{ command: 'explainYourself.stageSelection', when: 'explainYourself.editorView', group: 'navigation@-10' },
			{ command: 'explainYourself.undo', when: 'explainYourself.editorView', group: 'navigation@-9' },
			{ command: 'explainYourself.toggleInline', when: 'explainYourself.editorView && !explainYourself.compareActive', group: 'navigation@-8' },
			{ command: 'explainYourself.compareAtCursor', when: 'explainYourself.reviewEditor && !explainYourself.compareActive', group: 'navigation@-7' },
			{ command: 'explainYourself.showAsDiff', when: 'explainYourself.compareActive', group: 'navigation@-7' },
			{ command: 'explainYourself.goToRelated', when: 'explainYourself.hasRelated', group: 'navigation@-6.5' },
			{ command: 'explainYourself.togglePlainCompare', when: 'explainYourself.compareActive', group: 'navigation@-6' }
		],
		'editor/context': [
			{ command: 'explainYourself.stageSelection', when: 'explainYourself.editorView', group: '1_explainYourself@1' },
			{ command: 'explainYourself.undo', when: 'explainYourself.editorView', group: '1_explainYourself@2' }
		],
		// Text buttons only, and only these two: Stage stays rightmost, at the same place in every comment.
		'comments/commentThread/title': [
			{ command: 'explainYourself.explainSection', when: 'commentController == explainYourself && commentThread != explainYourselfNote', group: 'inline@1' },
			{ command: 'explainYourself.stageSectionLabel', when: 'commentController == explainYourself && commentThread != explainYourselfNote && explainYourself.vcs != p4', group: 'inline@2' },
			{ command: 'explainYourself.markSectionReviewed', when: 'commentController == explainYourself && commentThread != explainYourselfNote && explainYourself.vcs == p4', group: 'inline@2' }
		]
	},
	keybindings: [
		{ command: 'explainYourself.goToRelated', key: 'ctrl+alt+o', mac: 'cmd+alt+o', when: 'editorTextFocus && explainYourself.hasRelated' },
		{ command: 'explainYourself.stageSelection', key: 'ctrl+alt+s', mac: 'cmd+alt+s', when: 'editorTextFocus && explainYourself.editorView' },
		{ command: 'explainYourself.undo', key: 'ctrl+alt+z', mac: 'cmd+alt+z', when: 'explainYourself.editorView || focusedView == explainYourself.changes || focusedView == explainYourself.review' },
		{ command: 'explainYourself.redo', key: 'ctrl+alt+y', mac: 'cmd+alt+shift+z', when: 'explainYourself.editorView || focusedView == explainYourself.changes || focusedView == explainYourself.review' }
	],
	colors: [
		{
			id: 'explainYourself.sectionBackground',
			description: 'Background of the lines a review section covers in diffs. Keep it faint: the diff colors show the changes.',
			defaults: { dark: '#ffffff0d', light: '#0000000a', highContrast: '#ffffff0d', highContrastLight: '#0000000a' }
		},
		{
			id: 'explainYourself.sectionBorder',
			description: 'Bar along the left edge of the lines a review section covers in diffs. It stays visible over the diff colors.',
			defaults: { dark: '#ffffff59', light: '#00000040', highContrast: '#ffffffa0', highContrastLight: '#00000080' }
		}
	],
	configuration: {
		title: 'ExplainYourself',
		properties: {
			'explainYourself.claudePath': { type: 'string', default: '', description: 'Path to the claude executable. Empty: search PATH and the default install locations.' },
			'explainYourself.codexPath': { type: 'string', default: '', description: 'Path to the codex executable. Empty: the newest of the codex on PATH and the one in the Codex app.' },
			'explainYourself.gitPath': { type: 'string', default: '', description: 'Path to the git executable. Empty: use git from PATH.' },
			'explainYourself.p4Path': { type: 'string', default: '', description: 'Path to the p4 executable. Empty: use p4 from PATH.' },
			'explainYourself.p4Client': { type: 'string', default: '', description: "Perforce client workspace for reviewing changelists. Empty: p4's own settings (P4CLIENT, P4CONFIG, p4 set) decide." },
			'explainYourself.p4RefreshSeconds': {
				type: 'number',
				default: 30,
				minimum: 5,
				description: 'How often an open Perforce changelist is checked for files that joined or left it, or whose base revision changed.'
			},
			'explainYourself.model': { type: 'string', default: 'claude-opus-5-6', description: 'Claude model for reviews that run in Claude Code: those that fork or continue a Claude Code session, and new reviews when explainYourself.newAgent is claude. For example "claude-sonnet-5-6" or "opus". Empty: the Claude Code default.' },
			'explainYourself.effort': {
				type: 'string',
				enum: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
				enumDescriptions: ['The effort of your Claude Code settings', 'Fastest and cheapest', '', '', '', 'Slowest and most expensive'],
				default: '',
				description: 'Effort level of everything the extension runs in Claude Code: reviews, passes, updates, the deep check, Elaborate and commit messages. Empty: the effort of your Claude Code settings.'
			},
			'explainYourself.codexEffort': { type: 'string', default: '', description: 'Effort level of everything the extension runs in Codex, such as "medium" or "high"; the levels depend on the model. Empty: the effort of your Codex config.' },
			'explainYourself.newAgentEffort': { type: 'string', default: '', description: 'Effort level of the agents started without a coding session, where it should differ: new reviews and their updates, separate passes and the deep check. Applies to the agent of explainYourself.newAgent. Empty: the effort set for that agent.' },
			'explainYourself.codexModel': { type: 'string', default: 'gpt-6.3-astra', description: 'Codex model for reviews that run in Codex: those that fork or continue a Codex session, and new reviews when explainYourself.newAgent is codex. For example "gpt-6-luna". Empty: the model of your Codex config.' },
			'explainYourself.newAgent': { type: 'string', enum: ['claude', 'codex'], enumDescriptions: ['Claude Code', 'Codex'], default: 'claude', description: 'Agent for reviews that continue no session: a new agent, or no session wrote the changes. Reviews that fork a session run in that session\'s agent, and updates in the review\'s.' },
			'explainYourself.reviewers': {
				type: 'string',
				enum: ['always', 'newReviews', 'off'],
				enumDescriptions: ['After new reviews and after updates', 'After new reviews only', 'Only when you start it'],
				default: 'off',
				description: 'When the deep check runs by itself. It starts one new agent per reviewer of .explainyourself/reviewers.json that has changed files, and a general one for the other files; each reads its files from scratch. Thorough, but several times the cost of the review; the passes are the cheaper check.'
			},
			'explainYourself.passes': {
				type: 'boolean',
				default: true,
				description: 'After a new review, check the code again in passes: one agent looks for one kind of problem per pass (correctness, architecture, performance, documentation, code style, and the passes of the repository) and adds its findings. A new agent that wrote the review runs them itself; after a review by a fork of the coding session, a new agent is started for them. Off: the review checks for the same kinds of problems while it is written, in one turn, which is cheaper and less thorough.'
			},
			'explainYourself.spotCheckPercent': {
				type: 'number',
				default: 8,
				minimum: 0,
				maximum: 100,
				description: 'Percentage of the changed implementation lines that the "High importance" region of the categories includes as a random sample, next to the public API and the code with findings. Read the sample to judge how well the reviewer agents do their job.'
			},
			'explainYourself.sessionSearchDays': { type: 'number', default: 14, description: 'How many days of Claude Code and Codex session transcripts to search for the session that wrote the changes.' },
			'explainYourself.askForSession': { type: 'boolean', default: true, description: 'Before generating a review, choose which coding session writes it, or a new agent. The sessions that wrote the most of the uncommitted lines come first. Each session is forked by its own agent, Claude Code or Codex, with that agent\'s model. When off, the best session is used without asking, or a new agent starts when no session wrote any of the lines.' },
			'explainYourself.diffAlgorithm': { type: 'string', enum: ['histogram', 'patience', 'myers', 'minimal'], default: 'histogram', description: 'Diff algorithm used to compute hunks.' },
			'explainYourself.showSummaries': { type: 'boolean', default: true, description: 'Show section summaries inline in diffs.' },
			'explainYourself.summariesExpanded': { type: 'boolean', default: true, description: 'Expand inline section summaries by default.' },
			'explainYourself.jumpToNextSection': { type: 'boolean', default: true, description: 'After staging a section, open the next section that still has unstaged changes.' },
			'explainYourself.highlightSections': { type: 'boolean', default: true, description: 'Shade the lines each review section covers in diffs, with the nearby changes staged along with it. Change the colors with the explainYourself.sectionBackground and explainYourself.sectionBorder theme colors.' },
			'explainYourself.codeLens': { type: 'boolean', default: true, description: 'Show "Stage hunk" / "Unstage hunk" CodeLenses in diffs.' },
			'explainYourself.plainCompare': { type: 'boolean', default: false, description: 'Hide highlights, summaries and CodeLenses in the old ↔ new comparison.' },
			'explainYourself.stageFromEditors': { type: 'boolean', default: false, description: 'Also allow staging, and show hunk CodeLenses, in plain editors of repository files.' }
		}
	}
};

fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
