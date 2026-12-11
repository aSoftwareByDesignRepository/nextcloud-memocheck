/**
 * Settings: access door pickers (kernel initPicker), AI switches, diagnostics.
 */
(function () {
	'use strict';
	var t = MMC.t, el = MMC.el, api = MMC.api, toast = MMC.toast;
	var section = (MMC.boot.params && MMC.boot.params.section) || '';

	function $(id) { return document.getElementById(id); }

	/* ------------------------------ access ------------------------------ */

	function pickers() {
		var specs = [
			{ q: 'mmc-access-users-q', list: 'mmc-access-users-list', chips: 'mmc-access-users', kind: 'users' },
			{ q: 'mmc-access-groups-q', list: 'mmc-access-groups-list', chips: 'mmc-access-groups', kind: 'groups' },
			{ q: 'mmc-access-admins-q', list: 'mmc-access-admins-list', chips: 'mmc-access-admins', kind: 'users' }
		];
		return specs.map(function (s) {
			var input = $(s.q), results = $(s.list), chips = $(s.chips);
			if (!input || !results || !chips) return null;
			return MMC.initPicker({
				input: input,
				results: results,
				chips: chips,
				search: async function (term) {
					var url = s.kind === 'groups' ? '/admin/groups?q=' : '/admin/users?q=';
					var data = await api(url + encodeURIComponent(term));
					var rows = s.kind === 'groups' ? (data.groups || []) : (data.users || []);
					return rows.map(function (row) {
						var id = row.gid || row.userId || row.uid || row.id;
						return { id: id, label: (row.displayName || id) + (row.hasSeat ? ' ✓' : '') };
					});
				}
			});
		}).filter(Boolean);
	}

	async function loadAccess() {
		if (!$('mmc-access-mode')) return;
		var controls = pickers();
		try {
			var data = await api('/admin/access');
			var door = data.accessDoor || {};
			$('mmc-access-mode').value = door.mode || 'open';
			var map = [
				[controls[0], door.allowedUserIds],
				[controls[1], door.allowedGroupIds],
				[controls[2], door.appAdminUserIds]
			];
			map.forEach(function (m) {
				if (!m[0]) return;
				m[0].setSelected((m[1] || []).map(function (id) { return { id: id, label: id }; }));
			});
		} catch (e) {
			var s = $('mmc-access-status');
			if (s) s.textContent = (e && e.message) || '';
			MMC.handleError(e);
		}
		$('mmc-access-save').addEventListener('click', async function () {
			var btn = $('mmc-access-save');
			var guard = MMC.busyGuard(btn);
			if (!guard.tryStart()) return;
			try {
				await api('/admin/access', {
					method: 'PUT',
					json: {
						mode: $('mmc-access-mode').value,
						allowedUserIds: controls[0] ? controls[0].getSelected() : [],
						allowedGroupIds: controls[1] ? controls[1].getSelected() : [],
						appAdminUserIds: controls[2] ? controls[2].getSelected() : []
					}
				});
				toast('success', t('Access settings saved.'));
			} catch (e) {
				MMC.handleError(e);
			} finally {
				guard.end();
			}
		});
	}

	/* -------------------------------- AI -------------------------------- */

	async function loadAi() {
		if (!$('mmc-ai-master')) return;
		try {
			var s = await api('/ai/status');
			$('mmc-ai-master').checked = !!s.masterEnabled;
			$('mmc-ai-ack').checked = !!s.acknowledged;
			var ft = s.features || {};
			var summary = $('mmc-ai-feat-summary'), transcribe = $('mmc-ai-feat-transcribe'), ask = $('mmc-ai-feat-ask');
			if (summary) summary.checked = !!(ft.summary && ft.summary.featureEnabled);
			if (transcribe) transcribe.checked = !!(ft.transcribe && ft.transcribe.featureEnabled);
			if (ask) ask.checked = !!(ft.ask && ft.ask.featureEnabled);
			$('mmc-ai-user-cap').value = s.userDailyCap;
			$('mmc-ai-instance-cap').value = s.instanceDailyBudget;
			var ul = $('mmc-ai-providers');
			ul.innerHTML = '';
			Object.keys(ft).forEach(function (feat) {
				var info = ft[feat];
				ul.appendChild(el('span', {
					class: 'mmc-chip' + (info.providerAvailable ? '' : ' mmc-chip--broken'),
					text: feat + ' — ' + (info.providerAvailable ? t('provider installed') : t('no provider installed'))
				}));
			});
			var missing = Object.keys(ft).filter(function (f) { return !ft[f].providerAvailable; });
			$('mmc-ai-provider-hint').textContent = missing.length === 0
				? t('All task types have a provider on this server.')
				: t('No provider for: {list}. Install a TaskProcessing provider app to enable them.').replace('{list}', missing.join(', '));
		} catch (e) {
			var st = $('mmc-ai-status');
			if (st) st.textContent = (e && e.message) || '';
			MMC.handleError(e);
		}
		$('mmc-ai-save').addEventListener('click', async function () {
			var btn = $('mmc-ai-save');
			var guard = MMC.busyGuard(btn);
			if (!guard.tryStart()) return;
			try {
				await api('/admin/ai', {
					method: 'PUT',
					json: {
						masterEnabled: $('mmc-ai-master').checked,
						acknowledge: $('mmc-ai-ack').checked,
						features: {
							transcribe: transcribe ? transcribe.checked : false,
							summary: summary ? summary.checked : false,
							ask: ask ? ask.checked : false
						},
						userDailyCap: parseInt($('mmc-ai-user-cap').value || '50', 10),
						instanceDailyBudget: parseInt($('mmc-ai-instance-cap').value || '500', 10)
					}
				});
				toast('success', t('AI settings saved.'));
			} catch (e) {
				MMC.handleError(e);
			} finally {
				guard.end();
			}
		});
	}

	/* ---------------------------- diagnostics ---------------------------- */

	async function renderUnfiled() {
		var container = $('mmc-unfiled');
		if (!container) return;
		container.innerHTML = '';
		try {
			var data = await api('/unfiled');
			var pages = data.pages || [];
			if (!pages.length) {
				container.appendChild(el('p', { class: 'mmc-muted', text: t('No unfiled pages.') }));
				return;
			}
			var ul = el('ul', { class: 'mmc-list-cards' });
			pages.forEach(function (p) {
				ul.appendChild(el('li', {}, [
					el('span', { text: p.uuid }),
					el('span', { class: 'mmc-badge mmc-badge--warn', text: p.state || t('missing') })
				]));
			});
			container.appendChild(ul);
		} catch (e) {
			container.appendChild(el('p', { class: 'mmc-muted', text: (e && e.message) || '' }));
		}
	}

	function wireReindex() {
		var btn = $('mmc-reindex');
		var out = $('mmc-reindex-output');
		if (!btn || !out) return;
		btn.addEventListener('click', async function () {
			var guard = MMC.busyGuard(btn);
			if (!guard.tryStart()) return;
			out.textContent = t('Rebuilding…');
			try {
				var data = await api('/reindex', { method: 'POST', json: {} });
				out.textContent = JSON.stringify(data.stats, null, 2);
				await renderUnfiled();
			} catch (e) {
				out.textContent = (e && e.message) || t('Reindex failed.');
				MMC.handleError(e);
			} finally {
				guard.end();
			}
		});
		renderUnfiled();
	}

	/* ------------------------------- boot ------------------------------- */

	if (section === 'access') loadAccess();
	if (section === 'ai') loadAi();
	if (section === 'diagnostics') wireReindex();
})();
