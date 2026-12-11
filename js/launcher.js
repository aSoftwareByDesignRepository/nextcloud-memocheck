/**
 * Ctrl/Cmd+K jump launcher — one shared combobox dialog on every page.
 * ARIA combobox contract per design-system §3.
 */
(function () {
	'use strict';
	var t = MMC.t, el = MMC.el, api = MMC.api;
	var dlg = document.getElementById('mmc-launcher');
	if (!dlg) return;

	var base = MMC.appBase();
	var input = document.getElementById('mmc-launcher-input');
	var list = document.getElementById('mmc-launcher-list');
	var invoker = null;
	var items = [];
	var active = -1;
	var nbTitleCache = null;

	async function notebookTitle(uuid) {
		if (!nbTitleCache) {
			var d = await api('/notebooks').catch(function () { return { notebooks: [] }; });
			nbTitleCache = {};
			(d.notebooks || []).forEach(function (n) { nbTitleCache[n.uuid] = n.title; });
		}
		return nbTitleCache[uuid] || '';
	}

	function render() {
		list.innerHTML = '';
		items.forEach(function (it, i) {
			var li = el('li', {
				class: 'mmc-picker__result' + (i === active ? ' mmc-picker__result--active' : ''),
				role: 'option', id: 'mmc-launcher-opt-' + i,
				'aria-selected': i === active ? 'true' : 'false',
				tabindex: '-1'
			});
			li.appendChild(el('span', { class: 'mmc-launcher__title', text: it.label }));
			if (it.context) li.appendChild(el('span', { class: 'mmc-launcher__ctx', text: it.context }));
			li.addEventListener('mousedown', function (e) { e.preventDefault(); choose(i); });
			list.appendChild(li);
		});
		input.setAttribute('aria-activedescendant', active >= 0 ? 'mmc-launcher-opt-' + active : '');
	}

	async function search(q) {
		items = [];
		active = -1;
		var data = await api('/pages/picker?q=' + encodeURIComponent(q)).catch(function () { return { pages: [] }; });
		for (var i = 0; i < (data.pages || []).length; i++) {
			var p = data.pages[i];
			items.push({
				kind: 'page', uuid: p.uuid,
				label: p.title || p.uuid,
				context: await notebookTitle(p.notebookUuid)
			});
		}
		if (q.trim() !== '') {
			items.push({ kind: 'create', label: t('Create page "{q}"').replace('{q}', q.trim()), context: t('Daily notebook') });
		}
		render();
	}

	async function choose(i) {
		var it = items[i];
		if (!it) return;
		dlg.close();
		if (it.kind === 'page') {
			go(base + '/page/' + encodeURIComponent(it.uuid));
		} else if (it.kind === 'create') {
			var title = (input.value || '').trim() || it.label;
			var data = await api('/daily', { method: 'POST', json: {} }).catch(function () { return null; });
			var nbUuid = data && data.page && data.page.notebookUuid;
			if (nbUuid) {
				var c = await api('/pages', {
					method: 'POST',
					json: { title: title, notebookUuid: nbUuid }
				}).catch(function () { return null; });
				var dest = c && c.page && c.page.uuid;
				if (dest) go(base + '/page/' + encodeURIComponent(dest));
			}
		}
	}

	function open() {
		if (dlg.open) return;
		invoker = document.activeElement;
		dlg.showModal();
		input.value = '';
		input.focus();
		search('');
	}

	document.addEventListener('keydown', function (e) {
		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
			e.preventDefault();
			open();
		}
	});
	dlg.addEventListener('close', function () {
		if (invoker && typeof invoker.focus === 'function') invoker.focus();
		invoker = null;
	});
	document.getElementById('mmc-launcher-close').addEventListener('click', function () { dlg.close(); });
	document.getElementById('mmc-launcher-today').addEventListener('click', async function () {
		dlg.close();
		var data = await api('/daily', { method: 'POST', json: {} }).catch(function () { return null; });
		if (data && data.page && data.page.uuid) {
			go(base + '/page/' + encodeURIComponent(data.page.uuid));
		}
	});
	var debounce = null;
	input.addEventListener('input', function () {
		clearTimeout(debounce);
		debounce = setTimeout(function () { search(input.value); }, 150);
	});
	input.addEventListener('keydown', function (e) {
		if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, items.length - 1); render(); }
		else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); render(); }
		else if (e.key === 'Enter') {
			e.preventDefault();
			if (active >= 0) choose(active);
			else if (items.length) choose(0);
		}
	});
})();
