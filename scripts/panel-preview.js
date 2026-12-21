// Renders the Review panel outside VS Code with mock data, for visual checks in a headless browser.
// Usage: node scripts/panel-preview.js <out.html> [sections] [staged] [open-submodules] [expand: index of the category to open]   (0 sections: no review yet; "-" skips an option)
const fs = require('fs');
const path = require('path');

const [out, sectionCount = '103', stagedCount = '30', openArg, expandArg] = process.argv.slice(2);
const openSubmodules = openArg && openArg !== '-';
const expand = expandArg && expandArg !== '-';
const total = Number(sectionCount);
const staged = Number(stagedCount);
const categories = [];
for (let c = 0, i = 0; i < total; c++) {
	const sections = [];
	for (let s = 0; s < 3 + (c % 5) * 3 && i < total; s++, i++) {
		sections.push({
			id: `c${c}s${s}`,
			file: `src/module${c}/file${s}.cpp`,
			title: `Section ${i}`,
			summary: `Changes \`Function${i}()\`.`,
			lines: `${10 * s + 1}-${10 * s + 8}`,
			status: (i * 7) % total < staged ? 'staged' : 'pending',
			comparable: true,
			related: s === 0 ? Array.from({ length: 7 }, (_, k) => ({ id: `c${c}s${k + 1}`, file: `src/module${c}/subsystem/file${k + 1}.h`, lines: `${4 + 10 * k}-${9 + 10 * k}` })) : s === 1 ? [{ id: `c${c}s1`, file: `src/module${c}/file1.h`, lines: '4-6' }] : [],
			added: (i * 37) % 90,
			removed: (i * 11) % 20,
			changed: Math.max((i * 37) % 90, (i * 11) % 20),
			concerns:
				i % 4 === 1
					? [
							...(i % 8 === 1 ? [{ tag: 'Race', level: 'critical', source: 'Code style pass', text: `\`Submit${i}()\` reads \`mPending\` without the lock that \`Flush()\` takes.` }] : []),
							...(i % 16 === 5 ? [{ tag: 'Read', level: 'read', text: 'Lock-free free list; the ABA handling could not be verified.' }] : []),
							{ tag: 'Duplication', level: i % 3 === 0 ? 'medium' : 'low', text: `\`Parse${i}()\` repeats the loop of \`ParseHeader()\`; call it instead.` },
							{ tag: 'Docs', level: 'low', text: 'The comment still describes the old retry count.' }
						]
					: [],
			level: i % 4 === 1 ? (i % 8 === 1 ? 'critical' : i % 3 === 0 ? 'medium' : i % 16 === 5 ? 'read' : 'low') : null,
			api: s % 4 === 0,
			focus: [
				...(s % 4 === 0 ? ['api'] : []),
				...(i % 16 === 5 ? ['read'] : []),
				...(i % 8 === 1 ? ['critical'] : i % 4 === 1 && i % 3 === 0 ? ['medium'] : []),
				...(s % 4 !== 0 && i % 4 !== 1 && i % 11 === 3 ? ['sample'] : [])
			],
			category: `Category ${c}`,
			nearby: i % 3 === 0 ? 2 : 0
		});
	}
	const done = sections.filter((x) => x.status === 'staged').length;
	const concerns = c % 2 === 0 ? [...(c === 2 ? [{ tag: 'Bug', level: 'critical', text: '`HeapPool::Reset()` frees blocks that `TransientAllocator` still hands out.' }] : []), { tag: 'Performance', level: 'medium', text: '`FindFreeBlock()` scans every block per allocation: O(n²) over a frame with many allocations.' }, { tag: 'Layering', level: 'low', text: '`HeapPool` includes `D3D12Device.h` only for one enum; move the enum to the common header.' }] : [];
	categories.push({ id: `c${c}`, title: `Category ${c}`, oldBehavior: 'Before.', newBehavior: 'After.', concerns, staged: done, total: sections.length, added: sections.reduce((n, x) => n + x.added, 0), removed: sections.reduce((n, x) => n + x.removed, 0), changed: sections.reduce((n, x) => n + x.changed, 0), sections });
}
const noReview = total === 0;
// The sections of high importance of each category come first, and findings are listed from the highest level down.
const LEVELS = ['low', 'read', 'medium', 'critical'];
for (const c of categories) {
	for (const x of c.sections) {
		x.concerns.sort((a, b) => LEVELS.indexOf(b.level) - LEVELS.indexOf(a.level));
	}
	c.sections = [...c.sections.filter((x) => x.focus.length), ...c.sections.filter((x) => !x.focus.length)];
	const first = c.sections.filter((x) => x.focus.length);
	c.focus = { staged: first.filter((x) => x.status === 'staged').length, total: first.length };
}
const state = {
	repo: {
		name: 'Framework',
		root: 'D:/Framework',
		branch: 'staging',
		changes: 40,
		submodules: [
			{ path: 'Platform/PS5', initialized: true, selected: true, changed: true },
			{ path: 'Platform/Switch', initialized: true, selected: false, changed: false },
			{ path: 'External/PhysX', initialized: false, selected: false, changed: false }
		]
	},
	account: { installed: true, loggedIn: true, email: 'user@example.com' },
	codex: { installed: false },
	model: 'claude-sonnet-5-5',
	reviewerMode: 'off',
	passesOn: true,
	canCommit: true,
	focus: { percent: 8 },
	generation: process.env.PREVIEW_FOLLOW_UP ? { running: true, followUp: true, error: null, log: [{ kind: 'status', message: 'Validating review…' }, { kind: 'status', message: '4 change(s) in 2 file(s) have no section; asking the review session to cover them…' }, { kind: 'tool', message: 'Read coverage.md' }] } : null,
	uncovered: [],
	review: noReview ? null : {
		generatedAt: '2026-10-07T14:00:00Z',
		source: { kind: 'session', model: 'claude-sonnet-5-5', costUsd: 1.234 },
		title: 'Transient heap pools and GPU memory aliasing',
		overview: 'Adds transient heap pools.',
		passes: [
			{ name: 'Correctness', findings: 0, level: '', summary: 'I found no correctness bugs in this change set.', error: '', costUsd: 1.74, minutes: 1.6 },
			{ name: 'Architecture and API design', findings: 2, level: 'medium', summary: '`HeapPool` reaches into `D3D12Device`; the rest of the API holds up.', error: '', costUsd: 0.84, minutes: 2.3 },
			{ name: 'Performance', findings: 1, level: 'critical', summary: '`FindFreeBlock()` is quadratic over a frame.', error: '', costUsd: 0.41, minutes: 1.1 },
			{ name: 'Documentation', findings: 10, level: 'low', summary: 'Several comments still describe the old retry count.', error: '', costUsd: 0.37, minutes: 0.9 },
			{ name: 'Code style', findings: 0, level: '', summary: '', error: 'The agent returned no output.', costUsd: 0, minutes: 0 }
		],
		reviewers: [
			{ name: 'GPU backends', files: 12, findings: 5, level: 'critical', summary: 'The pool logic is sound; one race in `Submit()`.', error: '' },
			{ name: 'General', files: 28, findings: 9, level: 'read', summary: 'Mostly mechanical changes.', error: '' }
		],
		staged: categories.reduce((n, c) => n + c.staged, 0),
		total,
		stale: [],
		categories
	}
};

// Dark theme variables the panel uses, with VS Code's default dark values.
const theme = `
body { background: #181818; font-family: 'Segoe UI', sans-serif; --vscode-font-size: 13px; --vscode-foreground: #cccccc;
	--vscode-descriptionForeground: #9d9d9d; --vscode-sideBar-background: #181818; --vscode-panel-border: #2b2b2b;
	--vscode-editorWarning-foreground: #cca700; --vscode-testing-iconPassed: #73c991; --vscode-textLink-foreground: #4daafc;
	--vscode-focusBorder: #0078d4; --vscode-button-background: #0078d4; --vscode-button-foreground: #fff;
	--vscode-badge-background: #616161; --vscode-badge-foreground: #f8f8f8; --vscode-textCodeBlock-background: #2b2b2b;
	--vscode-button-secondaryBackground: #313131; --vscode-button-secondaryForeground: #cccccc; --vscode-toolbar-hoverBackground: #2a2d2e; }`;
const media = path.join(__dirname, '..', 'media');
fs.writeFileSync(
	out,
	`<!DOCTYPE html><html><head><meta charset="utf-8"><style>${theme}</style><style>${fs.readFileSync(path.join(media, 'review.css'), 'utf8')}</style></head>
<body><div id="root"></div>
<script>window.acquireVsCodeApi = () => ({ getState: () => null, setState() {}, postMessage() {} });</script>
<script>${fs.readFileSync(path.join(media, 'review.js'), 'utf8')}</script>
<script>window.postMessage({ type: 'state', state: ${JSON.stringify(state)} }, '*');</script>
${openSubmodules ? "<script>setTimeout(() => document.querySelector('[data-toggle-subs]').click(), 50);</script>" : ''}
${expand ? "<script>setTimeout(() => document.querySelectorAll('details.category')[" + (Number(expandArg) || 1) + "].setAttribute('open', ''), 80);</script>" : ''}
</body></html>`
);
