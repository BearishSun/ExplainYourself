// Renders the commit window outside VS Code with mock data, for visual checks in a headless browser.
// Usage: node scripts/commit-preview.js <out.html>
const fs = require('fs');
const path = require('path');

const state = {
	root: 'BansheeEngine',
	repos: [
		{
			path: '',
			branch: 'staging',
			commits: true,
			staged: [{ path: 'Source/EditorCore/Library/B3DProjectLibrary.cpp', status: 'M' }, { path: 'Source/EditorCore/Library/B3DProjectLibrary.h', status: 'M' }],
			unstaged: [{ path: 'CLAUDE.md', status: 'M' }, { path: '.clangd', status: '?' }],
			pins: [{ path: 'Framework', reason: 'commit' }]
		},
		{
			path: 'Framework',
			branch: 'master',
			commits: true,
			staged: [
				{ path: 'Platform/Linux/Source/Engine/Utility/Private/Linux/B3DLinuxFileDataStream.cpp', status: 'M' },
				{ path: 'Platform/MacOS/Source/Engine/Utility/Private/MacOS/B3DMacOSFileDataStream.cpp', status: 'A' },
				{ path: 'Source/Engine/Utility/FileSystem/B3DOldStream.h', status: 'D' }
			],
			unstaged: [{ path: 'CLAUDE.md', status: 'M' }],
			pins: []
		},
		{ path: 'Framework/Dependencies/Clean', branch: null, commits: false, staged: [], unstaged: [], pins: [] }
	],
	suggestion: process.env.PREVIEW_RUNNING ? { running: true, status: 'Bash git diff --cached --stat' } : { running: false, text: 'Feature: MacOS support for unbuffered file reads, and:\n - Project library reimport pins resources before use' },
	level: 'arch',
	levels: [
		{ id: 'full', label: 'Full', detail: 'Every change was read.' },
		{ id: 'partial', label: 'Partial', detail: 'The API and architecture, and part of the implementation.' },
		{ id: 'arch', label: 'Architecture', detail: 'Only the API and architecture; the implementation was left to the AI reviewers.' },
		{ id: 'none', label: 'None', detail: 'Nothing was read.' }
	],
	committing: false,
	results: process.env.PREVIEW_FAILED ? [{ path: 'Framework', error: 'git commit --cleanup=whitespace -F - failed (1): hook says no' }] : undefined,
	review: { pending: 4, total: 31 }
};

const theme = `
body { background: #1f1f1f; font-family: 'Segoe UI', sans-serif; --vscode-font-size: 13px; --vscode-foreground: #cccccc; --vscode-font-family: 'Segoe UI', sans-serif;
	--vscode-editor-font-family: Consolas, monospace; --vscode-editor-font-size: 13px;
	--vscode-descriptionForeground: #9d9d9d; --vscode-sideBar-background: #181818; --vscode-panel-border: #2b2b2b;
	--vscode-editorWarning-foreground: #cca700; --vscode-textLink-foreground: #4daafc; --vscode-errorForeground: #f85149;
	--vscode-focusBorder: #0078d4; --vscode-button-background: #0078d4; --vscode-button-foreground: #fff;
	--vscode-button-secondaryBackground: #313131; --vscode-button-secondaryForeground: #cccccc;
	--vscode-badge-background: #616161; --vscode-badge-foreground: #f8f8f8; --vscode-textCodeBlock-background: #2b2b2b;
	--vscode-input-background: #313131; --vscode-input-foreground: #cccccc; --vscode-input-border: #3c3c3c;
	--vscode-dropdown-background: #313131; --vscode-dropdown-foreground: #cccccc; --vscode-inputValidation-errorBorder: #be1100;
	--vscode-gitDecoration-modifiedResourceForeground: #e2c08d; --vscode-gitDecoration-addedResourceForeground: #81b88b;
	--vscode-gitDecoration-deletedResourceForeground: #c74e39; --vscode-gitDecoration-conflictingResourceForeground: #e4676b;
	--vscode-progressBar-background: #0078d4; }`;
const media = path.join(__dirname, '..', 'media');
const css = (name) => fs.readFileSync(path.join(media, name), 'utf8');
fs.writeFileSync(
	process.argv[2],
	`<!DOCTYPE html><html><head><meta charset="utf-8"><style>${theme}</style><style>${css('review.css')}</style><style>${css('commit.css')}</style></head>
<body><div id="root"></div>
<script>window.acquireVsCodeApi = () => ({ getState: () => null, setState() {}, postMessage() {} });</script>
<script>${css('commit.js')}</script>
<script>window.postMessage({ type: 'state', state: ${JSON.stringify(state)} }, '*');</script>
</body></html>`
);
