// Renders the settings screen outside VS Code, for visual checks in a headless browser. The state comes
// from a real repository when one is given, read with the same code the extension uses.
// Usage: node scripts/setup-preview.js <out.html> [repository] [page] [submodule ...]
//   page: "general", "display", "rules", "pass:correctness", "pass:+", "areas:", "reviewer:|<id>", "reviewer:|+"
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadSetup, loadReviewerSetup } = require('../out/core/setup');
const { claudeModels } = require('../out/core/models');
const { codexModels, findCodex } = require('../out/core/codex');
const { PASS_TEMPLATE } = require('../out/core/passes');
const { REVIEWER_INSTRUCTIONS_TEMPLATE } = require('../out/core/reviewers');

const [out, repoArg, page = 'general', ...submodules] = process.argv.slice(2);

async function main() {
	const root = repoArg && repoArg !== '-' ? path.resolve(repoArg) : fs.mkdtempSync(path.join(os.tmpdir(), 'explainyourself-setup-'));
	const repos = [];
	for (const prefix of ['', ...submodules.map((s) => `${s}/`)]) {
		repos.push({ prefix, name: prefix ? prefix.slice(0, -1) : path.basename(root), ...(await loadReviewerSetup(path.join(root, prefix))) });
	}
	const state = {
		root: path.basename(root),
		...(await loadSetup(root)),
		repos,
		settings: { model: 'claude-opus-5-5', effort: '', codexModel: 'gpt-6.3-astra', codexEffort: 'high', newAgent: 'claude', newAgentEffort: 'medium', passes: true, reviewers: 'off' },
		agents: { installed: { claude: true, codex: true }, skills: { claude: true, codex: false }, models: { claude: await claudeModels('claude'), codex: await codexModels(await findCodex()) } },
		toggles: [{ group: 'Diffs', items: [{ key: 'showSummaries', name: 'Summaries in diffs', detail: 'Section summaries as comments above each section.', on: true }, { key: 'plainCompare', name: 'Plain Old ↔ New', detail: 'No highlights, summaries or buttons in the old/new comparison.', on: false }] }],
		templates: { pass: PASS_TEMPLATE, reviewer: REVIEWER_INSTRUCTIONS_TEMPLATE },
		hasReview: true
	};
	const theme = `
body { background: #1f1f1f; color: #cccccc; font-size: 13px; font-family: 'Segoe UI', sans-serif; --vscode-font-size: 13px; --vscode-foreground: #cccccc; --vscode-font-family: 'Segoe UI', sans-serif;
	--vscode-editor-font-family: Consolas, monospace; --vscode-editor-font-size: 13px;
	--vscode-descriptionForeground: #9d9d9d; --vscode-sideBar-background: #181818; --vscode-panel-border: #2b2b2b;
	--vscode-editorWarning-foreground: #cca700; --vscode-textLink-foreground: #4daafc; --vscode-errorForeground: #f85149;
	--vscode-focusBorder: #0078d4; --vscode-button-background: #0078d4; --vscode-button-foreground: #fff;
	--vscode-button-secondaryBackground: #313131; --vscode-button-secondaryForeground: #cccccc;
	--vscode-badge-background: #616161; --vscode-badge-foreground: #f8f8f8; --vscode-textCodeBlock-background: #2b2b2b;
	--vscode-input-background: #313131; --vscode-input-foreground: #cccccc; --vscode-input-border: #3c3c3c;
	--vscode-dropdown-background: #313131; --vscode-dropdown-foreground: #cccccc;
	--vscode-list-hoverBackground: #2a2d2e; --vscode-list-activeSelectionBackground: #04395e; --vscode-list-activeSelectionForeground: #ffffff; }`;
	const media = path.join(__dirname, '..', 'media');
	const css = (name) => fs.readFileSync(path.join(media, name), 'utf8');
	fs.writeFileSync(
		out,
		`<!DOCTYPE html><html><head><meta charset="utf-8"><style>${theme}</style><style>${css('review.css')}</style><style>${css('setup.css')}</style></head>
<body><div id="root"></div>
<script>window.acquireVsCodeApi = () => ({ getState: () => null, setState() {}, postMessage() {} });</script>
<script>${css('setup.js')}</script>
<script>window.postMessage({ type: 'state', select: ${JSON.stringify(page)}, state: ${JSON.stringify(state).replace(/</g, '\\u003c')} }, '*');</script>
</body></html>`
	);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
