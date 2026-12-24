// @ts-check
(function () {
	const vscode = acquireVsCodeApi();
	window.addEventListener('error', (e) => vscode.postMessage({ type: 'error', message: `${e.message} (setup.js:${e.lineno}:${e.colno})` }));
	const root = document.getElementById('root');
	const saved = vscode.getState() ?? {};
	/** @type {any} */
	let state = null;
	const AGENTS = { claude: 'Claude Code', codex: 'Codex' };
	/** Value of the model choice that asks for an id. */
	const OTHER = 'other:';
	/** The page shown: "general", "display", "rules", "pass:<id>", "areas:<repo>" or "reviewer:<repo>|<id>". "+" as id: a new one. */
	let selected = saved.selected ?? 'general';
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
		if (kind === 'general' || kind === 'display') {
			return { kind };
		}
		// The other pages belong to the open repository.
		if (state.root === null) {
			return null;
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
		const personal = `<div class="nav-group">Settings</div>${navItem('general', 'General')}${navItem('display', 'Display and behavior')}`;
		if (state.root === null) {
			return personal;
		}
		const r = repo();
		const own = (item) => (item.origin === 'repository' ? '<span class="own" title="This repository has its own text">✎</span>' : item.origin === 'user' ? '<span class="own" title="From your own file, for all repositories">✎</span>' : '');
		const repoSelect =
			state.repos.length > 1
				? `<select data-repo title="Each repository has its own reviewers and areas">${state.repos.map((x) => `<option value="${esc(x.prefix)}" ${x.prefix === r.prefix ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`
				: '';
		return `${personal}
			<div class="nav-group" title="What is edited below is stored in the .explainyourself folder of this repository">Review in ${esc(state.root)}</div>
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

	const option = (id, name, value) => `<option value="${esc(id)}" ${id === value ? 'selected' : ''}>${esc(name)}</option>`;

	/** The models of an agent, its default, and the chosen one when the list lacks it. */
	function modelSelect(key, agent, value) {
		const models = state.agents.models[agent];
		const known = !value || models.some((m) => m.id === value);
		return `<select data-setting="${key}" data-agent="${agent}" aria-label="${AGENTS[agent]} model">
			${option('', `${AGENTS[agent]} default`, value)}
			${models.map((m) => option(m.id, m.name, value)).join('')}
			${known ? '' : option(value, value, value)}
			<option value="${OTHER}">Other…</option></select>`;
	}

	/** The effort levels of an agent's chosen model; those of its first model when the choice is left to the agent. */
	function effortSelect(key, agent, value, inherit) {
		const models = state.agents.models[agent];
		const model = models.find((m) => m.id === state.settings[agent === 'codex' ? 'codexModel' : 'model']) ?? models[0];
		const efforts = model?.efforts ?? [];
		return `<select data-setting="${key}" aria-label="Effort">
			${option('', inherit, value)}
			${efforts.map((e) => option(e, e, value)).join('')}
			${!value || efforts.includes(value) ? '' : option(value, `${value} (not a level of this model)`, value)}</select>`;
	}

	function agentsTable() {
		const s = state.settings;
		const { installed } = state.agents;
		const missing = (agent) => (installed[agent] ? '' : ' <span class="muted small">not installed</span>');
		return `<table class="agents"><thead><tr><th></th><th>Model</th><th>Effort</th></tr></thead><tbody>
			<tr><th>Claude Code${missing('claude')}</th><td>${modelSelect('model', 'claude', s.model)}</td><td>${effortSelect('effort', 'claude', s.effort, 'Claude Code default')}</td></tr>
			<tr><th>Codex${missing('codex')}</th><td>${modelSelect('codexModel', 'codex', s.codexModel)}</td><td>${effortSelect('codexEffort', 'codex', s.codexEffort, 'Codex default')}</td></tr>
			<tr><th>New agents</th><td><select data-setting="newAgent" aria-label="Agent for new agents">${option('claude', 'Claude Code', s.newAgent)}${option('codex', 'Codex', s.newAgent)}</select></td>
				<td>${effortSelect('newAgentEffort', s.newAgent, s.newAgentEffort, `Same as ${AGENTS[s.newAgent]}`)}</td></tr>
		</tbody></table>
		<p class="muted small">A fork of a coding session runs in the agent of that session, with that agent's model. New agents start without a session: they write a review when you pick no session, and run separate passes and the deep check.</p>`;
	}

	/** The user's own settings: agents, and when the checks run. */
	function general() {
		const s = state.settings;
		const mode = [['off', 'Only when I start it'], ['newReviews', 'After each new review'], ['always', 'After each new review and each update']];
		return `<h2>General</h2>
			<p class="muted small">Your own settings, for all repositories. They apply from the next run.</p>
			<h3>Agents</h3>
			${agentsTable()}
			<h3>Reviews from a coding session</h3>
			<p class="muted small">With the explain-yourself skill, a session can have its changes reviewed, fix what the review finds and update it: "Perform a review, apply meaningful fixes, then update the review." The review shows in the panel as usual.</p>
			<div class="actions">${Object.keys(AGENTS)
				.filter((a) => state.agents.installed[a])
				.map((a) => (state.agents.skills[a] ? `<span class="skill-on">✓ Installed for ${AGENTS[a]}</span>` : `<button class="secondary" data-install-skill="${a}">Install for ${AGENTS[a]}</button>`))
				.join('')}</div>
			<h3>Passes</h3>
			<div class="setting"><label><input type="checkbox" data-setting="passes" ${s.passes ? 'checked' : ''}> Run the passes after each new review</label></div>
			<p class="muted small">One agent checks the code again, one kind of problem per pass. Off: the review checks for the same while it is written, which is cheaper and less thorough.</p>
			${state.root === null ? '' : `<div class="setting">${state.passes.map((p) => `<span class="chip ${p.enabled ? '' : 'off'}">${esc(p.title)}${p.enabled ? '' : ' (off)'}</span>`).join(' ')}</div>`}
			<h3>Deep check</h3>
			<div class="setting"><label>Run it <select data-setting="reviewers">${mode.map(([id, name]) => option(id, name, s.reviewers)).join('')}</select></label></div>
			<p class="muted small">One new agent per area of the code reads its files from scratch. Thorough and independent, but several times the cost of the review.</p>
			${
				state.root === null
					? '<p class="muted small">Open a repository to edit its review rules, passes and reviewers.</p>'
					: `<div class="actions">
				<button class="secondary" data-command="explainYourself.runPasses" ${state.hasReview ? '' : 'disabled'} title="Run the enabled passes again over the current review, in place of what they found before">Run passes now</button>
				<button class="secondary" data-command="explainYourself.runReviewers" ${state.hasReview ? '' : 'disabled'} title="Run the deep check over the current review">Run deep check now</button>
				<button class="secondary" data-command="explainYourself.showPrompt" title="The prompt the last review or update was written from">Show last prompt</button>
			</div>`
			}
			${state.warnings.length ? `<div class="warnings">${state.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('')}</div>` : ''}`;
	}

	/** The on/off settings of the diffs and of staging. */
	function display() {
		return `<h2>Display and behavior</h2>
			<p class="muted small">Your own settings, for all repositories.</p>
			${state.toggles
				.map(
					(t) => `<h3>${esc(t.group)}</h3>${t.items
						.map((i) => `<label class="toggle"><input type="checkbox" data-setting="${esc(i.key)}" ${i.on ? 'checked' : ''}><span>${esc(i.name)}<br><span class="muted small">${esc(i.detail)}</span></span></label>`)
						.join('')}`
				)
				.join('')}
			<p class="small"><a data-all-settings>All settings in VS Code…</a> <span class="muted">Paths of the CLIs, diff algorithm, session search and more.</span></p>`;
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
			selected = 'general';
			return general();
		}
		if (cur.kind === 'general') {
			return general();
		}
		if (cur.kind === 'display') {
			return display();
		}
		if (cur.kind === 'rules') {
			return textPage(selected, cur.item, '.explainyourself/review-rules.md', 'Remove repository rules');
		}
		return cur.kind === 'pass' ? passPage(selected, cur) : cur.kind === 'reviewer' ? reviewerPage(selected, cur) : areasPage(selected, cur);
	}

	/** Reads the fields of the page into its draft, which marks it as not saved. */
	function capture() {
		const cur = current();
		if (!cur || cur.kind === 'general' || cur.kind === 'display' || cur.kind === 'areas') {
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
				if (input.value === OTHER) {
					post('otherModel', { agent: input.dataset.agent });
					return;
				}
				post('setting', { key: input.dataset.setting, value: input.type === 'checkbox' ? input.checked : input.value });
			})
		);
		main.querySelectorAll('[data-install-skill]').forEach((b) => b.addEventListener('click', () => post('installSkill', { agent: /** @type {HTMLElement} */ (b).dataset.installSkill })));
		main.querySelector('[data-all-settings]')?.addEventListener('click', () => post('allSettings'));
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
					selected = 'general';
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
		// The page first: it falls back to the general page when what was selected is gone.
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
