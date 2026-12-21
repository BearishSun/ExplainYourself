// @ts-check
(function () {
	const vscode = acquireVsCodeApi();
	window.addEventListener('error', (e) => vscode.postMessage({ type: 'error', message: `${e.message} (setup.js:${e.lineno}:${e.colno})` }));
	const root = document.getElementById('root');
	const saved = vscode.getState() ?? {};
	/** @type {any} */
	let state = null;
	/** The page shown: "overview", "rules", "pass:<id>", "areas:<repo>" or "reviewer:<repo>|<id>". "+" as id: a new one. */
	let selected = saved.selected ?? 'overview';
	/** The repository whose deep check is shown: "" for the root, else the path of a submodule with a trailing slash. */
	let repoPrefix = saved.repo ?? '';
	/** Edits that are not saved yet, by page. They survive re-renders and a hidden tab. @type {Record<string, any>} */
	const drafts = saved.drafts ?? {};
	/** The button that asks to be clicked again before it deletes something. */
	let confirming = '';

	const post = (type, extra = {}) => vscode.postMessage({ type, ...extra });
	const persist = () => vscode.setState({ selected, repo: repoPrefix, drafts });

	function esc(s) {
		return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
	}

	const repo = () => state.repos.find((r) => r.prefix === repoPrefix) ?? state.repos[0];
	const reviewerKey = (id) => `reviewer:${repo().prefix}|${id}`;
	const areasKey = () => `areas:${repo().prefix}`;

	/** What the selected page edits, as stored. Null when it no longer exists. */
	function current() {
		const [kind, rest = ''] = selected.split(/:(.*)/s);
		if (kind === 'overview') {
			return { kind };
		}
		if (kind === 'rules') {
			return { kind, item: state.rules };
		}
		if (kind === 'pass') {
			const item = rest === '+' ? { id: '', title: '', description: '', text: state.templates.pass, origin: 'new', enabled: true, fixed: false } : state.passes.find((p) => p.id === rest);
			return item ? { kind, item, isNew: rest === '+' } : null;
		}
		if (kind === 'areas') {
			return rest === repo().prefix ? { kind, areas: repo().areas } : null;
		}
		if (kind === 'reviewer') {
			const [prefix, id] = rest.split(/\|(.*)/s);
			if (prefix !== repo().prefix) {
				return null;
			}
			const item = id === '+' ? { id: '', title: '', description: '', text: state.templates.reviewer, origin: 'new' } : repo().reviewers.find((r) => r.id === id);
			return item ? { kind, item, isNew: id === '+' } : null;
		}
		return null;
	}

	const dirty = (key) => key in drafts;

	function navItem(key, label, extra = '') {
		return `<div class="nav-item ${key === selected ? 'selected' : ''}" data-select="${esc(key)}">${extra}<span class="nav-label">${esc(label)}</span>${dirty(key) ? '<span class="dot" title="Not saved">●</span>' : ''}</div>`;
	}

	function renderNav() {
		const r = repo();
		const own = (item) => (item.origin === 'repository' ? '<span class="own" title="This repository has its own text">✎</span>' : item.origin === 'user' ? '<span class="own" title="From your own file, for all repositories">✎</span>' : '');
		const repoSelect =
			state.repos.length > 1
				? `<select data-repo title="Each repository has its own reviewers and areas">${state.repos.map((x) => `<option value="${esc(x.prefix)}" ${x.prefix === r.prefix ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`
				: '';
		return `${navItem('overview', 'Overview')}
			<div class="nav-group">Review</div>
			${navItem('rules', 'Review rules', own(state.rules))}
			<div class="nav-group">Passes</div>
			${state.passes
				.map((p) => navItem(`pass:${p.id}`, p.title, `<input type="checkbox" data-pass-enabled="${esc(p.id)}" ${p.enabled ? 'checked' : ''} title="Run this pass after each new review">`))
				.join('')}
			${navItem('pass:+', '+ Add pass')}
			<div class="nav-group">Deep check ${repoSelect}</div>
			${navItem(areasKey(), 'Areas and scrutiny')}
			${r.reviewers.map((x) => navItem(reviewerKey(x.id), x.title)).join('')}
			${navItem(reviewerKey('+'), '+ Add reviewer')}`;
	}

	function origin(item, where) {
		const link = item.path ? `<a data-open="${esc(item.path)}" title="Open the file in an editor">${esc(item.file)}</a>` : '';
		if (item.origin === 'builtin') {
			return `Built-in text. Saving a change stores it in <code>${esc(where)}</code> of this repository.`;
		}
		if (item.origin === 'user') {
			return `From your own file ${link}, which applies to every repository without its own. Saving stores a copy in <code>${esc(where)}</code> of this repository.`;
		}
		return item.origin === 'new' ? `Stored in <code>${esc(where)}</code> of this repository.` : `Stored in ${link}.`;
	}

	function deleteButton(id, label, title) {
		return `<button class="secondary danger" data-confirm="${id}" title="${esc(title)}">${confirming === id ? 'Click again to confirm' : label}</button>`;
	}

	function actions(key, more = '') {
		return `<div class="actions"><button data-save ${dirty(key) ? '' : 'disabled'} title="Ctrl+S">Save</button><button class="secondary" data-discard ${dirty(key) ? '' : 'disabled'}>Discard changes</button><span class="spacer"></span>${more}</div>`;
	}

	const textarea = (text) => `<textarea id="text" spellcheck="false">${esc(text)}</textarea>`;

	function overview() {
		const s = state.settings;
		const mode = [['off', 'Only when I start it'], ['newReviews', 'After each new review'], ['always', 'After each new review and each update']];
		return `<h2>Review setup <span class="muted">${esc(state.root)}</span></h2>
			<p>A review is written in steps. Each can be set up here, and everything you save goes to the <code>.explainyourself</code> folder of the repository, so that it can be committed and shared.</p>
			<ol class="steps">
				<li><b>The review.</b> One agent explains the changes and reports what it notices against the <a data-select="rules">review rules</a>. A fork of the session that wrote the code does this best.</li>
				<li><b>Passes.</b> The code is then checked again, one kind of problem per pass, all by one agent: a new one after a review by a fork of the coding session, which would be checking its own work, and the review's own agent when a new agent wrote the review. Rules for one kind of problem belong in its pass.
					<div class="setting"><label><input type="checkbox" data-setting="passes" ${s.passes ? 'checked' : ''} title="Off: the review checks for the same kinds of problems while it is written, in one turn. Cheaper and less thorough."> Run the enabled passes as separate turns after each new review</label></div>
					<div class="setting">${state.passes.map((p) => `<span class="chip ${p.enabled ? '' : 'off'}">${esc(p.title)}${p.enabled ? '' : ' (off)'}</span>`).join(' ')}</div>
				</li>
				<li><b>Deep check.</b> One new agent per area of the code reads its files from scratch, with the instructions of that area's reviewer. Thorough and independent, but several times the cost of the review itself.
					<div class="setting"><label>Run it <select data-setting="reviewers">${mode.map(([id, name]) => `<option value="${id}" ${s.reviewers === id ? 'selected' : ''}>${name}</option>`).join('')}</select></label></div>
				</li>
			</ol>
			<div class="actions">
				<button class="secondary" data-command="explainYourself.runPasses" ${state.hasReview ? '' : 'disabled'} title="Run the enabled passes again over the current review, in place of what they found before">Run passes now</button>
				<button class="secondary" data-command="explainYourself.runReviewers" ${state.hasReview ? '' : 'disabled'} title="Run the deep check over the current review">Run deep check now</button>
				<button class="secondary" data-command="explainYourself.showPrompt" title="The prompt the last review or update was written from">Show last prompt</button>
			</div>
			<p class="muted small">The two switches above are your own settings and apply to all repositories. Everything else on this screen belongs to this repository.</p>
			${state.warnings.length ? `<div class="warnings">${state.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('')}</div>` : ''}`;
	}

	function textPage(key, item, where, resetLabel) {
		const d = drafts[key];
		const canReset = item.origin === 'repository' && item.builtin !== undefined;
		return `<h2>${esc(item.title)}</h2>
			<p class="muted">${esc(item.description)}</p>
			<p class="muted small">${origin(item, where)}</p>
			${textarea(d ? d.text : item.text)}
			${actions(key, canReset ? deleteButton('reset', resetLabel, 'Removes the text of this repository') : '')}`;
	}

	function passPage(key, cur) {
		const { item, isNew } = cur;
		const d = drafts[key] ?? {};
		const id = isNew ? (d.id ?? '') : item.id;
		const where = `.explainyourself/passes/${id || '<id>'}.md`;
		const more = isNew ? '' : item.fixed ? (item.origin === 'repository' ? deleteButton('reset', 'Use built-in text', 'Removes the instructions of this repository') : '') : deleteButton('delete', 'Delete pass', 'Removes the pass and its instructions file');
		return `<h2>${isNew ? 'New pass' : esc(item.title)}</h2>
			<p class="muted">${isNew ? 'A pass checks the whole change set for one kind of problem, after the review is written, and adds its findings to the review.' : esc(item.description)}</p>
			<div class="fields">
				${isNew ? `<label>Id <input type="text" id="id" value="${esc(id)}" placeholder="security" title="Names the file of the pass: lower-case letters, digits and dashes"></label>` : ''}
				${item.fixed ? '' : `<label>Name <input type="text" id="name" value="${esc(d.name ?? item.title)}" placeholder="Security"></label>`}
			</div>
			<p class="muted small">${origin(item, where)}</p>
			${textarea(d.text ?? item.text)}
			${actions(key, more)}`;
	}

	function reviewerPage(key, cur) {
		const { item, isNew } = cur;
		const d = drafts[key] ?? {};
		const id = isNew ? (d.id ?? '') : item.id;
		return `<h2>${isNew ? 'New reviewer' : esc(item.title)} <span class="muted">${esc(repo().name)}</span></h2>
			<p class="muted">A reviewer knows one area of the code: its main types, the rules every change has to keep, and what typically goes wrong. In the deep check, an agent of its own reviews the files of the area with these instructions. The passes read them as notes on the area.</p>
			<div class="fields">
				${isNew ? `<label>Id <input type="text" id="id" value="${esc(id)}" placeholder="renderer" title="Names the reviewer in the areas and in its file"></label>` : ''}
				<label>Name <input type="text" id="name" value="${esc(d.name ?? item.title)}" placeholder="Renderer"></label>
			</div>
			<p class="muted small">${origin(item, `.explainyourself/reviewers/${id || '<id>'}.md`)}${isNew ? '' : ` Assign files to it under <a data-select="${esc(areasKey())}">Areas and scrutiny</a>.`}</p>
			${textarea(d.text ?? item.text)}
			${actions(key, isNew ? '' : deleteButton('delete', 'Delete reviewer', 'Removes the reviewer from the config and from its areas. Its instructions file stays.'))}`;
	}

	function areasPage(key, cur) {
		const r = repo();
		const areas = drafts[key]?.areas ?? cur.areas;
		const reviewers = ['general', 'none', ...r.reviewers.map((x) => x.id).filter((id) => id !== 'general')];
		const row = (a, i) => `<tr data-row="${i}">
				<td class="num muted">${i + 1}</td>
				<td><textarea rows="1" spellcheck="false" data-field="paths" placeholder="Source/Core, **/Tests">${esc(a.paths.join(', '))}</textarea></td>
				<td><select data-field="scrutiny">${[['', '—'], ['low', 'low'], ['medium', 'medium'], ['high', 'high']].map(([v, n]) => `<option value="${v}" ${a.scrutiny === v ? 'selected' : ''}>${n}</option>`).join('')}</select></td>
				<td><select data-field="reviewer"><option value="" ${a.reviewer ? '' : 'selected'}>—</option>${[...new Set([...reviewers, ...(a.reviewer ? [a.reviewer] : [])])]
					.map((id) => `<option value="${esc(id)}" ${a.reviewer === id ? 'selected' : ''}>${esc(id === 'none' ? 'none (no reviewer)' : id)}</option>`)
					.join('')}</select></td>
				<td class="row-actions"><button class="secondary small" data-move="-1" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button><button class="secondary small" data-move="1" ${i === areas.length - 1 ? 'disabled' : ''} title="Move down">↓</button><button class="secondary small" data-remove title="Remove">✕</button></td>
			</tr>`;
		return `<h2>Areas and scrutiny <span class="muted">${esc(r.name)}</span></h2>
			<p class="muted">An area gives folders and files a scrutiny, a reviewer, or both. Scrutiny says how much the code matters: the passes and reviewers look deeper into <b>high</b>, and report only critical findings in <b>low</b>. The reviewer's instructions serve the passes as notes on the area, and the deep check runs one agent per reviewer.</p>
			<p class="muted small">Paths are relative to the repository and match a file or a folder with everything below it; <code>*</code> matches inside one name, <code>**</code> across folders. For each file the <b>last</b> row that matches decides, separately for scrutiny and reviewer: list a folder before its sub-folders, and name patterns such as <code>**/CMakeLists.txt</code> last. Files without a row are medium and go to the general reviewer.</p>
			${r.error ? `<p class="warn">${esc(r.file)} is not valid JSON (${esc(r.error)}). <a data-open="${esc(r.path)}">Open it</a> and fix it by hand; it cannot be saved from here until then.</p>` : ''}
			<table class="areas"><thead><tr><th></th><th>Paths, separated by commas</th><th>Scrutiny</th><th>Reviewer</th><th></th></tr></thead>
			<tbody>${areas.map(row).join('')}</tbody></table>
			<div class="actions"><button class="secondary" data-add-area>+ Add area</button></div>
			<p class="muted small">Stored in ${r.exists ? `<a data-open="${esc(r.path)}">${esc(r.file)}</a>` : `<code>${esc(r.file)}</code>`}.</p>
			${actions(key)}`;
	}

	function renderMain() {
		const cur = current();
		if (!cur) {
			selected = 'overview';
			return overview();
		}
		if (cur.kind === 'overview') {
			return overview();
		}
		if (cur.kind === 'rules') {
			return textPage(selected, cur.item, '.explainyourself/review-rules.md', 'Remove repository rules');
		}
		return cur.kind === 'pass' ? passPage(selected, cur) : cur.kind === 'reviewer' ? reviewerPage(selected, cur) : areasPage(selected, cur);
	}

	/** Reads the fields of the page into its draft, which marks it as not saved. */
	function capture() {
		const cur = current();
		if (!cur || cur.kind === 'overview' || cur.kind === 'areas') {
			return;
		}
		const value = (id) => /** @type {HTMLInputElement | null} */ (document.getElementById(id))?.value;
		drafts[selected] = { text: value('text') ?? '', name: value('name'), id: value('id') };
		touched();
	}

	/** After an edit: the page counts as not saved. Updates the buttons and the list without rebuilding the fields. */
	function touched() {
		persist();
		root.querySelectorAll('[data-save], [data-discard]').forEach((b) => (/** @type {HTMLButtonElement} */ (b).disabled = false));
		const nav = root.querySelector('nav');
		if (nav) {
			nav.innerHTML = renderNav();
			bindNav();
		}
	}

	function areaDraft() {
		const cur = current();
		drafts[selected] ??= { areas: JSON.parse(JSON.stringify(cur.areas)) };
		return drafts[selected].areas;
	}

	function save() {
		const cur = current();
		const d = drafts[selected];
		if (!cur || !d) {
			return;
		}
		const key = selected;
		if (cur.kind === 'rules') {
			post('saveRules', { text: d.text });
		} else if (cur.kind === 'pass') {
			const id = cur.isNew ? (d.id ?? '').trim() : cur.item.id;
			post('savePass', { id, name: cur.item.fixed ? undefined : (d.name ?? ''), text: d.text });
			selected = `pass:${id}`;
		} else if (cur.kind === 'reviewer') {
			const id = cur.isNew ? (d.id ?? '').trim() : cur.item.id;
			post('saveReviewer', { repo: repo().prefix, id, name: d.name ?? '', text: d.text });
			selected = reviewerKey(id);
		} else if (cur.kind === 'areas') {
			post('saveAreas', { repo: repo().prefix, areas: d.areas });
		}
		delete drafts[key];
		persist();
	}

	function bindNav() {
		root.querySelectorAll('[data-select]').forEach((el) =>
			el.addEventListener('click', (e) => {
				if (/** @type {HTMLElement} */ (e.target).closest('input, select')) {
					return;
				}
				selected = /** @type {HTMLElement} */ (el).dataset.select;
				confirming = '';
				persist();
				render();
			})
		);
		root.querySelectorAll('[data-pass-enabled]').forEach((el) =>
			el.addEventListener('change', () => post('savePass', { id: /** @type {HTMLElement} */ (el).dataset.passEnabled, enabled: /** @type {HTMLInputElement} */ (el).checked }))
		);
		root.querySelector('[data-repo]')?.addEventListener('change', (e) => {
			repoPrefix = /** @type {HTMLSelectElement} */ (e.target).value;
			selected = areasKey();
			persist();
			render();
		});
	}

	function bindMain() {
		const main = root.querySelector('main');
		main.querySelectorAll('#text, #name, #id').forEach((el) => el.addEventListener('input', capture));
		main.querySelector('[data-save]')?.addEventListener('click', save);
		main.querySelector('[data-discard]')?.addEventListener('click', () => {
			delete drafts[selected];
			persist();
			render();
		});
		main.querySelectorAll('[data-open]').forEach((a) => a.addEventListener('click', () => post('open', { path: /** @type {HTMLElement} */ (a).dataset.open })));
		main.querySelectorAll('[data-command]').forEach((b) => b.addEventListener('click', () => post('command', { command: /** @type {HTMLElement} */ (b).dataset.command })));
		main.querySelectorAll('[data-setting]').forEach((el) =>
			el.addEventListener('change', () => {
				const input = /** @type {HTMLInputElement} */ (el);
				post('setting', { key: input.dataset.setting, value: input.type === 'checkbox' ? input.checked : input.value });
			})
		);
		main.querySelectorAll('[data-confirm]').forEach((b) =>
			b.addEventListener('click', () => {
				const id = /** @type {HTMLElement} */ (b).dataset.confirm;
				if (confirming !== id) {
					confirming = id;
					b.textContent = 'Click again to confirm';
					setTimeout(() => {
						if (confirming === id) {
							confirming = '';
							render();
						}
					}, 4000);
					return;
				}
				confirming = '';
				const cur = current();
				const key = selected;
				delete drafts[key];
				if (cur.kind === 'rules') {
					post('saveRules', { text: '' });
				} else if (cur.kind === 'pass' && id === 'reset') {
					post('savePass', { id: cur.item.id, text: '' });
				} else if (cur.kind === 'pass') {
					post('deletePass', { id: cur.item.id });
					selected = 'overview';
				} else if (cur.kind === 'reviewer') {
					post('deleteReviewer', { repo: repo().prefix, id: cur.item.id });
					selected = areasKey();
				}
				persist();
			})
		);
		// The areas table edits its draft in place; only adding, removing and moving rows rebuilds it.
		main.querySelectorAll('tr[data-row]').forEach((tr) => {
			const i = Number(/** @type {HTMLElement} */ (tr).dataset.row);
			tr.querySelectorAll('[data-field]').forEach((el) =>
				el.addEventListener('input', () => {
					const input = /** @type {HTMLInputElement} */ (el);
					const area = areaDraft()[i];
					if (input.dataset.field === 'paths') {
						area.paths = input.value.split(/[,\n]/).map((p) => p.trim()).filter(Boolean);
					} else {
						area[input.dataset.field] = input.value;
					}
					touched();
				})
			);
			tr.querySelectorAll('[data-move]').forEach((b) =>
				b.addEventListener('click', () => {
					const areas = areaDraft();
					const j = i + Number(/** @type {HTMLElement} */ (b).dataset.move);
					[areas[i], areas[j]] = [areas[j], areas[i]];
					persist();
					render();
				})
			);
			tr.querySelector('[data-remove]')?.addEventListener('click', () => {
				areaDraft().splice(i, 1);
				persist();
				render();
			});
		});
		main.querySelector('[data-add-area]')?.addEventListener('click', () => {
			areaDraft().push({ paths: [], scrutiny: '', reviewer: '' });
			persist();
			render();
			const rows = root.querySelectorAll('tr[data-row]');
			/** @type {HTMLInputElement | null} */ (rows[rows.length - 1]?.querySelector('[data-field="paths"]'))?.focus();
		});
	}

	function render() {
		if (!state) {
			root.innerHTML = '<p class="muted">Loading…</p>';
			return;
		}
		// The page first: it falls back to the overview when what was selected is gone.
		const main = renderMain();
		root.innerHTML = `<div class="layout"><nav>${renderNav()}</nav><main>${main}</main></div>`;
		bindNav();
		bindMain();
	}

	window.addEventListener('keydown', (e) => {
		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
			e.preventDefault();
			save();
		}
	});

	window.addEventListener('message', (e) => {
		if (e.data.type !== 'state') {
			return;
		}
		state = e.data.state;
		if (e.data.select) {
			selected = e.data.select === 'reviewers' ? areasKey() : e.data.select;
			// A page of the deep check belongs to one repository: show that one.
			const prefix = /^(?:areas:|reviewer:)([^|]*)/.exec(selected)?.[1];
			if (prefix !== undefined && state.repos.some((r) => r.prefix === prefix)) {
				repoPrefix = prefix;
			}
			persist();
		}
		// A page with unsaved edits keeps its fields, with the caret where it is; only the list is rebuilt.
		const nav = root.querySelector('nav');
		if (nav && dirty(selected) && current() && !e.data.select) {
			nav.innerHTML = renderNav();
			bindNav();
		} else {
			render();
		}
	});

	render();
	post('ready');
})();
