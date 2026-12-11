/**
 * MemoCheck — board view (per-notebook kanban over pages).
 *
 * Groups pages into columns by the value of their `status` property.
 * Cards are draggable between columns AND movable by keyboard
 * (ArrowLeft/Right on a focused card) — both paths write
 * page_meta_update {properties:{…,status}} through the ops contract.
 *
 * ctx contract (built by pages/workspace.js):
 *   { pages:[{uuid,title,tags,properties,updatedAt,readOnly}],
 *     open(uuid), onMoved(uuid, properties) }
 */
(function () {
	'use strict';
	var t = MMC.t, el = MMC.el, api = MMC.api, toast = MMC.toast;
	var UNCATEGORIZED = ''; // sentinel for "no status set"
	var SEED_STATUSES = ['To do', 'Doing', 'Done']; // only when no page has a status yet

	function statusOf(p) {
		var props = p.properties || {};
		var v = props.status;
		return (typeof v === 'string' && v.trim() !== '') ? v : UNCATEGORIZED;
	}

	function groupByStatus(pages) {
		var cols = {};
		// Uncategorized first; named statuses follow in first-seen order.
		var order = [UNCATEGORIZED];
		var anyStatus = pages.some(function (p) { return statusOf(p) !== UNCATEGORIZED; });
		if (!anyStatus) SEED_STATUSES.forEach(function (s) { order.push(s); });
		pages.forEach(function (p) {
			var s = statusOf(p);
			if (s !== UNCATEGORIZED && order.indexOf(s) === -1) order.push(s);
			(cols[s] = cols[s] || []).push(p);
		});
		return order.map(function (s) { return { status: s, pages: cols[s] || [] }; });
	}

	async function setStatus(ctx, pageUuid, status, busyEl) {
		var page = ctx.pages.filter(function (p) { return p.uuid === pageUuid; })[0];
		if (!page || page.readOnly) { toast('error', t('This page is read-only.')); return false; }
		try {
			var state = await api('/pages/' + encodeURIComponent(pageUuid) + '/state');
			var props = Object.assign({}, (state.document && state.document.page && state.document.page.properties) || {});
			if (status === UNCATEGORIZED) delete props.status;
			else props.status = status;
			await api('/pages/' + encodeURIComponent(pageUuid) + '/operations', {
				method: 'POST',
				json: {
					batchUuid: MMCEditorModel.uid(), baseRevision: state.revision || 0,
					ops: [{ opUuid: MMCEditorModel.uid(), type: 'page_meta_update', properties: props }]
				}
			});
			page.properties = props;
			if (ctx.onMoved) ctx.onMoved(pageUuid, props);
			return true;
		} catch (e) {
			if (e && e.status === 409) toast('error', t('This page changed on another device — reload and try again.'));
			else MMC.handleError(e);
			return false;
		}
	}

	function cardEl(ctx, p) {
		var card = el('article', {
			class: 'mmc-board__card', tabindex: '0', role: 'button',
			'data-page': p.uuid,
			'aria-label': (p.title || t('Untitled'))
		});
		card.appendChild(el('span', { class: 'mmc-board__card-title', text: p.title || t('Untitled') }));
		var meta = [];
		(p.tags || []).slice(0, 3).forEach(function (tag) {
			meta.push(el('span', { class: 'mmc-chip', text: tag }));
		});
		if (p.updatedAt) meta.push(el('span', { class: 'mmc-muted', text: MMC.fmtDate(p.updatedAt) }));
		if (meta.length) card.appendChild(el('div', { class: 'mmc-board__card-meta' }, meta));
		card.addEventListener('click', function () { ctx.open(p.uuid); });
		card.addEventListener('keydown', function (e) {
			if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ctx.open(p.uuid); return; }
			if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
				var col = card.closest('.mmc-board__col');
				var cols = Array.prototype.slice.call(col.parentElement.children);
				var ni = cols.indexOf(col) + (e.key === 'ArrowRight' ? 1 : -1);
				if (!cols[ni]) return;
				e.preventDefault();
				moveCard(ctx, card, cols[ni]);
			}
		});
		card.setAttribute('draggable', 'true');
		card.addEventListener('dragstart', function (e) {
			e.dataTransfer.setData('text/plain', p.uuid);
			e.dataTransfer.effectAllowed = 'move';
			card.classList.add('is-dragging');
		});
		card.addEventListener('dragend', function () { card.classList.remove('is-dragging'); });
		return card;
	}

	async function moveCard(ctx, card, colEl) {
		var status = colEl.getAttribute('data-status') || UNCATEGORIZED;
		var ok = await setStatus(ctx, card.getAttribute('data-page'), status);
		if (!ok) return;
		var list = colEl.querySelector('.mmc-board__cards');
		list.appendChild(card);
		// recount all columns after the DOM move
		var board = colEl.closest('.mmc-board');
		Array.prototype.forEach.call(board.querySelectorAll('.mmc-board__col'), function (c) {
			c.querySelector('.mmc-board__count').textContent =
				String(c.querySelector('.mmc-board__cards').children.length);
		});
		card.focus();
		toast('success', status === UNCATEGORIZED ? t('Status cleared.') : t('Moved to') + ' ' + status);
	}

	function columnEl(ctx, col) {
		var label = col.status === UNCATEGORIZED ? t('No status') : col.status;
		var colEl = el('section', { class: 'mmc-board__col', 'data-status': col.status, 'aria-label': label }, [
			el('header', { class: 'mmc-board__col-head' }, [
				el('span', { class: 'mmc-board__col-title', text: label }),
				el('span', { class: 'mmc-board__count', text: String(col.pages.length) })
			])
		]);
		var cards = el('div', { class: 'mmc-board__cards', role: 'list', 'aria-label': label });
		col.pages.forEach(function (p) { cards.appendChild(cardEl(ctx, p)); });
		colEl.appendChild(cards);
		colEl.addEventListener('dragover', function (e) {
			if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types, 'text/plain') !== -1) {
				e.preventDefault();
				e.dataTransfer.dropEffect = 'move';
				colEl.classList.add('is-drop-target');
			}
		});
		colEl.addEventListener('dragleave', function (e) {
			if (!colEl.contains(e.relatedTarget)) colEl.classList.remove('is-drop-target');
		});
		colEl.addEventListener('drop', function (e) {
			e.preventDefault();
			colEl.classList.remove('is-drop-target');
			var uuid = e.dataTransfer.getData('text/plain');
			var card = colEl.closest('.mmc-board').querySelector('.mmc-board__card[data-page="' + uuid + '"]');
			if (card && card.parentElement !== cards) moveCard(ctx, card, colEl);
		});
		return colEl;
	}

	window.MMCBoard = {
		// Exposed for tests/js/workspace-core.test.cjs (§9 board grouping fn).
		groupByStatus: groupByStatus,
		render: function (ctx) {
			var cols = groupByStatus(ctx.pages || []);
			var board = el('div', { class: 'mmc-board', role: 'region', 'aria-label': t('Board') });
			cols.forEach(function (c) { board.appendChild(columnEl(ctx, c)); });
			return board;
		}
	};
})();
