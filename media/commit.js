// @ts-check
(function () {
	const vscode = acquireVsCodeApi();
	window.addEventListener('error', (e) => vscode.postMessage({ type: 'error', message: `${e.message} (commit.js:${e.lineno}:${e.colno})` }));
	const root = document.getElementById('root');
	/** @type {any} */
	let state = null;
	/** The message as typed; survives re-renders and a hidden tab. */
	let message = vscode.getState()?.message ?? '';
	/** Whether the user changed the message by hand, so a new suggestion must not replace it. */
	let edited = vscode.getState()?.edited ?? false;
	/** The suggestion last put into the message box. */
	let applied = '';
	/** How much of the change the user read. Chosen for every commit: nothing is preselected or remembered. */
	let level = '';

	const post = (type, extra = {}) => vscode.postMessage({ type, ...extra });

	function esc(s) {
		return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
	}

	const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed', U: 'conflict', '?': 'new' };
	const PINS = {
		commit: 'gets a commit now',
		staged: 'new commit already staged',
		moved: 'moved to another commit earlier; staged with this commit'
	};

	/** The first line as it will be committed, with the review tag. */
	function firstLine() {
		const line = message.trim().split('\n')[0].replace(/[ \t]*\[review:[^\]\n]*\]/gi, '').trimEnd();
		return line ? `${line} [review: ${level || '…'}]` : '';
	}

	function files(repo, list, staged) {
		return list
			.map(
				(f) =>
					`<div class="file"><span class="st st-${esc(f.status === '?' ? 'new' : f.status)}" title="${STATUS[f.status] ?? f.status}">${esc(f.status)}</span><a data-open="${esc(f.path)}" data-repo="${esc(repo.path)}" data-staged="${staged ? '1' : ''}">${esc(f.path)}</a></div>`
			)
			.join('');
	}

	function render() {
		if (!state) {
			root.innerHTML = '<p class="muted">Loading…</p>';
			return;
		}
		const s = state;
		const sug = s.suggestion;
		// A new suggestion fills the box unless the user wrote something of their own.
		if (sug.text && sug.text !== applied && (!edited || !message.trim())) {
			message = sug.text;
			applied = sug.text;
			edited = false;
			persist();
		}

		const committing = s.repos.filter((r) => r.commits);
		const unstaged = s.repos.filter((r) => r.unstaged.length);
		const left = unstaged.reduce((n, r) => n + r.unstaged.length, 0);
		const name = (r) => (r.path ? esc(r.path) : esc(s.root));
		const suggestLine = sug.running
			? `<span class="spinner"></span> Writing a message in your style… <span class="muted">${esc(sug.status ?? '')}</span>`
			: sug.error
				? `<span class="warn">No suggestion: ${esc(sug.error)}</span> <a data-act="regenerate">Try again</a>`
				: sug.text && sug.text !== applied
					? `The review agent suggests another message. <a data-act="use">Use it</a> · <a data-act="regenerate">Write a new one</a>`
					: sug.stale
						? `<span class="warn">The staged changes are not the ones this message was written for.</span> <a data-act="regenerate">Write a new one</a>`
						: committing.length
							? `<a data-act="regenerate">Write a new suggestion</a>`
							: '';

		const repos = s.repos
			.filter((r) => r.commits || r.unstaged.length)
			.map(
				(r) => `<div class="repo ${r.commits ? '' : 'idle'}">
				<div class="repo-head"><b>${name(r)}</b>${r.path ? ' <span class="muted">submodule</span>' : ''}${r.branch ? ` <span class="muted">on ${esc(r.branch)}</span>` : ' <span class="warn">detached HEAD</span>'}
					${r.commits ? '<span class="badge">gets a commit</span>' : '<span class="muted">nothing staged: no commit</span>'}</div>
				${r.pins.map((p) => `<div class="pin"><span class="st st-M" title="submodule">S</span>${esc(p.path)} <span class="muted">submodule: ${PINS[p.reason]}</span></div>`).join('')}
				${files(r, r.staged, true)}
				${
					r.unstaged.length
						? `<div class="unstaged"><div class="unstaged-head"><span class="warn">${r.unstaged.length === 1 ? '1 file has' : `${r.unstaged.length} files have`} changes that are not staged. They stay out of the commit.</span>
						<button class="small secondary" data-stage-all="${esc(r.path)}" ${s.committing ? 'disabled' : ''}>Stage all</button></div>${files(r, r.unstaged, false)}</div>`
						: ''
				}
			</div>`
			)
			.join('');

		const failed = (s.results ?? []).find((x) => x.error);
		const done = (s.results ?? []).filter((x) => x.commit);
		const result = failed
			? `<div class="result error"><b>The commit failed in ${failed.path ? esc(failed.path) : esc(s.root)}.</b>${done.length ? ` Committed before that: ${done.map((x) => `${x.path ? esc(x.path) : esc(s.root)} ${esc(x.commit)}`).join(', ')}.` : ' Nothing was committed.'}<pre class="err">${esc(failed.error)}</pre></div>`
			: '';

		root.innerHTML = `<h2>Commit${committing.length > 1 ? ` <span class="muted">${committing.length} repositories, one message</span>` : ''}</h2>
			${result}
			<textarea id="message" rows="7" placeholder="${sug.running ? 'The review agent is writing a message. You can also type one.' : 'Commit message'}" ${s.committing ? 'disabled' : ''}></textarea>
			<div class="suggest small">${suggestLine}</div>
			<div class="level-row" role="radiogroup" aria-label="Reviewed by you"><span>Reviewed by you</span>
				<span class="levels">${s.levels.map((l) => `<label title="${esc(l.detail)}"><input type="radio" name="level" value="${l.id}" ${l.id === level ? 'checked' : ''} ${s.committing ? 'disabled' : ''}>${esc(l.label)}</label>`).join('')}</span>
				<span class="small" id="level-detail"></span></div>
			<div class="preview small"><span class="muted">First line:</span> <code id="first-line"></code></div>
			${left ? `<div class="warn left"><b>${left === 1 ? '1 file' : `${left} files`}</b> in ${unstaged.map(name).join(', ')} ${left === 1 ? 'has' : 'have'} unstaged changes and will not be committed. See below.</div>` : ''}
			${s.review && s.review.pending ? `<div class="muted small">${s.review.pending} of ${s.review.total} review sections are not staged yet.</div>` : ''}
			<div class="actions"><button id="commit">${s.committing ? '<span class="spinner"></span> Committing…' : committing.length > 1 ? `Commit ${committing.length} repositories` : 'Commit'}</button>
				<button class="secondary" data-act="cancel" ${s.committing ? 'disabled' : ''}>Cancel</button> <a data-act="refresh" class="small">Refresh</a></div>
			${committing.length ? '' : '<p class="warn">Nothing is staged, and no submodule has a new commit to record.</p>'}
			<h3>What the commit takes</h3>
			${repos || '<p class="muted">No changes.</p>'}`;

		const box = /** @type {HTMLTextAreaElement} */ (document.getElementById('message'));
		box.value = message;
		const update = () => {
			/** @type {HTMLElement} */ (document.getElementById('first-line')).textContent = firstLine() || '(no message)';
			/** @type {HTMLButtonElement} */ (document.getElementById('commit')).disabled = s.committing || !committing.length || !message.trim() || !level;
			const detail = /** @type {HTMLElement} */ (document.getElementById('level-detail'));
			detail.textContent = level ? s.levels.find((l) => l.id === level)?.detail : 'Choose how much of this change you read to commit it.';
			detail.classList.toggle('muted', !!level);
			detail.classList.toggle('warn', !level);
		};
		update();
		box.addEventListener('input', () => {
			message = box.value;
			edited = true;
			persist();
			update();
		});
		root.querySelectorAll('[name="level"]').forEach((r) =>
			r.addEventListener('change', () => {
				level = /** @type {HTMLInputElement} */ (r).value;
				update();
			})
		);
		document.getElementById('commit')?.addEventListener('click', () => post('commit', { message, level }));
		root.querySelectorAll('[data-act]').forEach((a) =>
			a.addEventListener('click', () => {
				const act = /** @type {HTMLElement} */ (a).dataset.act;
				if (act === 'use') {
					message = sug.text;
					applied = sug.text;
					edited = false;
					persist();
					render();
				} else {
					post(act);
				}
			})
		);
		root.querySelectorAll('[data-stage-all]').forEach((b) => b.addEventListener('click', () => post('stageAll', { repo: /** @type {HTMLElement} */ (b).dataset.stageAll })));
		root.querySelectorAll('[data-open]').forEach((a) =>
			a.addEventListener('click', () => {
				const d = /** @type {HTMLElement} */ (a).dataset;
				post('open', { repo: d.repo, path: d.open, staged: !!d.staged });
			})
		);
	}

	function persist() {
		vscode.setState({ message, edited });
	}

	window.addEventListener('message', (e) => {
		if (e.data.type === 'state') {
			// Typing must survive the re-render: keep focus and the caret.
			const box = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('message'));
			const focused = box && document.activeElement === box ? [box.selectionStart, box.selectionEnd] : null;
			state = e.data.state;
			render();
			if (focused) {
				const next = /** @type {HTMLTextAreaElement} */ (document.getElementById('message'));
				next.focus();
				next.setSelectionRange(focused[0], focused[1]);
			}
		}
	});

	render();
	post('ready');
})();
