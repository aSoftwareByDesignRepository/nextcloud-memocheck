/**
 * MemoCheck editor — embedded objects (image / file / audio).
 *
 * objectRow(obj, ctx) renders a document object as a real embed
 * (img preview, native audio player, file card) or an unavailable
 * state when its attachment is gone. insertObject(action, row, ctx)
 * opens the native file picker directly and hands a ready object to
 * ctx.insertObject
 * for positioning + autosave (object_create + objects_reorder ops).
 *
 * ctx contract (built by pages/workspace.js):
 *   { t, el, api, toast, uid, pageUuid, readOnly, addGrip(row, obj), insertObject(obj) }
 */
(function () {
	'use strict';
	var t = MMC.t, el = MMC.el, api = MMC.api, toast = MMC.toast;

	function apiUrl(path) {
		return MMC.appBase() + ((MMC.boot && MMC.boot.apiBase) || '/api') + path;
	}
	function contentUrl(pageUuid, attachmentId) {
		return apiUrl('/pages/' + encodeURIComponent(pageUuid) + '/attachments/'
			+ encodeURIComponent(attachmentId) + '/content');
	}
	function fmtBytes(n) {
		n = parseInt(n, 10) || 0;
		if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
		if (n >= 1024) return Math.round(n / 1024) + ' KB';
		return n + ' B';
	}

	function unavailableRow(obj, ctx, what) {
		var row = el('div', { class: 'mmc-block mmc-block--chip mmc-embed mmc-embed--broken', 'data-obj': obj.uuid });
		ctx.addGrip(row, obj);
		row.appendChild(el('span', { class: 'mmc-block__chip-label mmc-error',
			text: (obj.data && (obj.data.displayName || obj.data.altText)) || what }));
		return row;
	}

	// A bare filename (often a UUID) is not a description — it reads as
	// noise to screen readers. Only prose alt text reaches the alt attr;
	// the filename survives as the error body's tooltip instead.
	function imageAlt(d) {
		var a = (d.altText || '').trim();
		if (!a) return '';
		if (/\.[a-z0-9]{2,5}$/i.test(a)) return '';
		if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(a)) return '';
		return a;
	}

	function imageRow(obj, ctx) {
		var d = obj.data || {};
		var row = el('div', { class: 'mmc-block mmc-embed mmc-embed--image', 'data-obj': obj.uuid });
		ctx.addGrip(row, obj);
		if (!d.embeddedAttachmentId) {
			row.appendChild(unavailableBody(obj, t('Linked file — open it in Files')));
			return row;
		}
		function makeImg(eager) {
			var img = el('img', {
				class: 'mmc-embed__img', src: contentUrl(ctx.pageUuid, d.embeddedAttachmentId),
				alt: imageAlt(d), loading: eager ? 'eager' : 'lazy'
			});
			img.addEventListener('error', function () {
				// Recoverable, not a dead end: one tap retries the load
				// (transient network/auth blips heal without a reload).
				// The filename rides as a tooltip, never as visible text.
				var retry = el('button', {
					type: 'button', class: 'mmc-btn mmc-btn--secondary mmc-embed__retry',
					text: t('Image unavailable — retry')
				});
				if (d.altText) retry.title = d.altText;
				retry.addEventListener('click', function () {
					retry.replaceWith(makeImg(true));
				});
				img.replaceWith(retry);
			});
			return img;
		}
		row.appendChild(makeImg(false));
		return row;
	}

	function audioRow(obj, ctx) {
		var d = obj.data || {};
		var row = el('div', { class: 'mmc-block mmc-embed mmc-embed--audio', 'data-obj': obj.uuid });
		ctx.addGrip(row, obj);
		if (!d.embeddedAttachmentId) {
			row.appendChild(unavailableBody(obj, t('Linked audio — open it in Files')));
			return row;
		}
		var label = el('span', { class: 'mmc-embed__name', text: t('Audio') });
		var player = el('audio', { class: 'mmc-embed__audio', controls: 'controls', preload: 'none',
			src: contentUrl(ctx.pageUuid, d.embeddedAttachmentId) });
		player.addEventListener('error', function () {
			label.classList.add('mmc-error');
			label.textContent = t('Audio unavailable');
		});
		row.appendChild(el('div', { class: 'mmc-embed__body' }, [label, player]));
		return row;
	}

	function fileRow(obj, ctx) {
		var d = obj.data || {};
		var row = el('div', { class: 'mmc-block mmc-embed mmc-embed--file', 'data-obj': obj.uuid });
		ctx.addGrip(row, obj);
		var name = d.displayName || t('File');
		var meta = fmtBytes(d.sizeBytes);
		if (!d.embeddedAttachmentId && !d.linkedFileId) {
			row.appendChild(unavailableBody(obj, name));
			return row;
		}
		var href = d.embeddedAttachmentId ? contentUrl(ctx.pageUuid, d.embeddedAttachmentId) : '#';
		var link = el('a', { class: 'mmc-embed__file', href: href, download: name }, [
			el('span', { class: 'mmc-embed__file-icon', 'aria-hidden': 'true', text: '📎' }),
			// Title carries the full name: the visible label is single-line
			// ellipsis (CSS), so the tooltip is how a long name is read.
			el('span', { class: 'mmc-embed__name', text: name, title: name }),
			el('span', { class: 'mmc-muted mmc-embed__meta', text: meta })
		]);
		if (!d.embeddedAttachmentId) {
			link.removeAttribute('download');
			link.addEventListener('click', function (e) { e.preventDefault(); });
			link.setAttribute('aria-disabled', 'true');
		}
		row.appendChild(link);
		return row;
	}

	function unavailableBody(obj, msg) {
		return el('span', { class: 'mmc-block__chip-label mmc-error', text: msg });
	}

	/* -------- table: grid render + single-paragraph cell editing -------- */

	function focusCell(host, r, c) {
		var cell = host.querySelector('.mmc-table__cell[data-cell="' + r + ':' + c + '"]');
		if (!cell) return false;
		cell.focus();
		var sel = window.getSelection();
		var rng = document.createRange();
		rng.selectNodeContents(cell);
		rng.collapse(false);
		sel.removeAllRanges();
		sel.addRange(rng);
		return true;
	}

	function cellKeys(ed, r, c, host, ctx) {
		ed.addEventListener('keydown', function (e) {
			if (e.key === 'Enter') {
				e.preventDefault();
				if (!focusCell(host, r + 1, c)) {
					// Last row: move caret into the next editable block after the table.
					var next = host.nextElementSibling;
					while (next && !next.querySelector('.mmc-block__ed')) next = next.nextElementSibling;
					var ed2 = next && next.querySelector('.mmc-block__ed');
					if (ed2) ed2.focus(); else ed.blur();
				}
			} else if (e.key === 'Tab') {
				e.preventDefault();
				var cols = host.querySelectorAll('.mmc-table__cell[data-cell^="' + r + ':"]').length;
				var target = e.shiftKey ? [r, c - 1] : [r, c + 1];
				if (target[1] >= cols) target = [r + 1, 0];
				if (target[1] < 0) target = [r - 1, cols - 1];
				if (target[0] < 0 || !focusCell(host, target[0], target[1])) ed.blur();
			} else if (e.key === 'Escape') {
				ed.blur();
			}
		});
	}

	function tableRow(obj, ctx) {
		var d = obj.data || {};
		var rows = d.rows || 0, cols = d.cols || 0, cells = d.cells || [];
		var row = el('div', { class: 'mmc-block mmc-embed mmc-embed--table', 'data-obj': obj.uuid });
		// Last-focused cell — the anchor for row/column structure ops.
		row.addEventListener('focusin', function (e) {
			var cell = e.target && e.target.closest ? e.target.closest('.mmc-table__cell') : null;
			if (!cell) return;
			var rc = (cell.getAttribute('data-cell') || '').split(':');
			row._focusCell = { r: +rc[0] || 0, c: +rc[1] || 0 };
		});
		ctx.addGrip(row, obj);
		// Editable cell grid: matrix variant (dense/pivot exemption) — the
		// .mmc-embed--table wrapper scrolls horizontally on narrow screens.
		var table = el('table', { class: 'mmc-table mmc-table--matrix' });
		var makeCell = function (r, c) {
			var cell = (cells[r] && cells[r][c]) || {};
			var b0 = (cell.blocks || [])[0] || { runs: [{ text: '', marks: {} }] };
			var td = el(d.headerRow && r === 0 ? 'th' : 'td', { class: 'mmc-table__td' });
			var ed = el('div', { class: 'mmc-table__cell', 'data-cell': r + ':' + c });
			MMCEditorModel.renderRuns(ed, b0.runs);
			if (!ctx.readOnly) {
				ed.setAttribute('contenteditable', 'true');
				ed.setAttribute('spellcheck', 'false');
				ed.setAttribute('role', 'textbox');
				ed.setAttribute('aria-label', t('Table cell'));
				cellKeys(ed, r, c, row, ctx);
				ed.addEventListener('beforeinput', function (e) {
					if (ctx.pushUndo && (!e.inputType || e.inputType.indexOf('history') !== 0)) ctx.pushUndo();
				});
				ed.addEventListener('input', function () {
					ed.setAttribute('data-dirty', '1');
					ctx.markDirty();
				});
			}
			td.appendChild(ed);
			return td;
		};
		for (var r = 0; r < rows; r++) {
			var tr = el('tr', { class: (d.headerRow && r === 0) ? 'mmc-table__row--head' : '' });
			for (var c = 0; c < cols; c++) tr.appendChild(makeCell(r, c));
			table.appendChild(tr);
		}
		row.appendChild(table);
		return row;
	}

	function insertTable(row, ctx) {
		if (ctx.readOnly) return;
		var rowsIn = el('input', {
			type: 'number', name: 'rows', required: 'required', min: '1', max: '100',
			value: '3', class: 'mmc-input', id: 'mmc-tbl-rows'
		});
		var colsIn = el('input', {
			type: 'number', name: 'cols', required: 'required', min: '1', max: '20',
			value: '3', class: 'mmc-input', id: 'mmc-tbl-cols'
		});
		var headIn = el('input', { type: 'checkbox', name: 'headerRow', value: '1', checked: 'checked', id: 'mmc-tbl-head' });
		MMC.openDialog({
			title: t('Insert table'),
			submitLabel: t('Insert'),
			body: el('div', { class: 'mmc-form' }, [
				el('div', { class: 'mmc-field' }, [
					el('label', { class: 'mmc-label', for: 'mmc-tbl-rows', text: t('Rows') }), rowsIn]),
				el('div', { class: 'mmc-field' }, [
					el('label', { class: 'mmc-label', for: 'mmc-tbl-cols', text: t('Columns') }), colsIn]),
				el('div', { class: 'mmc-field mmc-field--check' }, [
					headIn, el('label', { class: 'mmc-label', for: 'mmc-tbl-head', text: t('First row is a header') })])
			]),
			onSubmit: function (fd) {
				var rn = Math.max(1, Math.min(100, parseInt(fd.get('rows'), 10) || 3));
				var cn = Math.max(1, Math.min(20, parseInt(fd.get('cols'), 10) || 3));
				var cells = [];
				for (var r = 0; r < rn; r++) {
					var rowCells = [];
					for (var c = 0; c < cn; c++) {
						rowCells.push({
							cellId: MMCEditorModel.bid(),
							blocks: [{ blockId: MMCEditorModel.bid(), kind: 'paragraph', indent: 0, runs: [{ text: '', marks: {} }] }]
						});
					}
					cells.push(rowCells);
				}
				var now = new Date().toISOString();
				ctx.insertObject({
					uuid: ctx.uid(), type: 'table', x: 40, y: 40, w: 560, h: rn * 40 + 40,
					rotation: 0, z: 1, createdBy: '', updatedBy: '', createdAt: now, updatedAt: now,
					deleted: false,
					data: { rows: rn, cols: cn, headerRow: !!fd.get('headerRow'), cells: cells }
				});
				toast('success', t('Table added.'));
			}
		});
	}

	var RENDERERS = { image: imageRow, audio: audioRow, file: fileRow, table: tableRow };

	var TYPES = {
		image: {
			accept: 'image/*',
			title: function () { return t('Insert image'); },
			make: function (att) {
				// Fit the frame to the image aspect (server reports real
				// dimensions) instead of forcing every photo into 320x240 —
				// a portrait shot used to crop/overflow its frame.
				var w = 320, h = 240;
				var aw = parseInt(att.width, 10) || 0, ah = parseInt(att.height, 10) || 0;
				if (aw > 0 && ah > 0) {
					var scale = Math.min(480 / aw, 480 / ah, 2);
					if (Math.max(aw, ah) * scale < 160) scale = 160 / Math.max(aw, ah);
					w = Math.max(1, Math.round(aw * scale));
					h = Math.max(1, Math.round(ah * scale));
				}
				return { type: 'image', w: w, h: h,
					data: { embeddedAttachmentId: att.attachmentId, altText: att.name || '', decorative: false } };
			}
		},
		audio: {
			accept: 'audio/*',
			title: function () { return t('Insert audio'); },
			make: function (att) {
				return { type: 'audio', w: 360, h: 100,
					data: { embeddedAttachmentId: att.attachmentId, durationMs: 0, mime: att.mime || 'audio/mp4' } };
			}
		},
		file: {
			accept: '',
			title: function () { return t('Insert file'); },
			make: function (att) {
				return { type: 'file', h: 80,
					data: { embeddedAttachmentId: att.attachmentId, displayName: att.name || '', mime: att.mime || 'application/octet-stream', sizeBytes: att.sizeBytes || 0, previewKind: 'none' } };
			}
		}
	};


	// Direct-picker path (PU-09, simplified): Insert -> Image/File/Audio
	// opens the native file chooser in ONE action — no modal dialog, no
	// second Upload click. Cancelling the chooser leaves nothing behind.
	// Oversize/type errors are caught BEFORE any bytes upload and said
	// in a toast; the inserted object itself is the success confirmation
	// (a lingering "Added." toast box was pure remnant).
	var UPLOAD_MAX = 25 * 1024 * 1024;
	function insertObject(action, row, ctx) {
		if (action === 'table') { insertTable(row, ctx); return; }
		var spec = TYPES[action];
		if (!spec || ctx.readOnly) return;
		var input = el('input', {
			type: 'file', name: 'file',
			class: 'mmc-file-pick__input', tabindex: '-1', id: 'mmc-embed-file',
			'aria-label': spec.title()
		});
		if (spec.accept) input.setAttribute('accept', spec.accept);
		document.body.appendChild(input);
		function restoreFocus() {
			var ed = row && row.querySelector ? row.querySelector('.mmc-block__ed') : null;
			if (ed) { ed.focus(); return; }
			var btn = document.getElementById('mmc-insert-btn');
			if (btn) btn.focus();
		}
		function cleanup() {
			if (input.parentNode) input.parentNode.removeChild(input);
		}
		function fmtSize(n) {
			if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
			if (n >= 1024) return Math.round(n / 1024) + ' KB';
			return n + ' B';
		}
		function validateFile(f) {
			if (!f) return t('Choose a file first.');
			if (f.size > UPLOAD_MAX) return t('%s is %s — the limit is 25 MB.').replace('%s', f.name || t('File')).replace('%s', fmtSize(f.size));
			if (spec.accept && f.type) {
				var ok = spec.accept.split(',').some(function (pat) {
					pat = pat.trim().toLowerCase();
					if (pat.indexOf('/') !== -1) return f.type.toLowerCase().indexOf(pat.replace('*', '')) === 0;
					return false;
				});
				if (!ok && spec.accept.indexOf('/') !== -1) {
					// accept is advisory for some types (e.g. audio/*); only
					// hard-reject obvious mismatches for image inserts.
					if (action === 'image') return t('%s is not an image file.').replace('%s', f.name || t('File'));
				}
			}
			return '';
		}
		input.addEventListener('cancel', function () {
			cleanup();
			restoreFocus();
		});
		input.addEventListener('change', function () {
			var f = input.files && input.files[0];
			if (!f) { cleanup(); restoreFocus(); return; }
			var err = validateFile(f);
			if (err) {
				cleanup();
				toast('error', err);
				restoreFocus();
				return;
			}
			var up = new FormData();
			up.append('file', f);
			up.append('clientAttachmentUuid', ctx.uid());
			api('/pages/' + encodeURIComponent(ctx.pageUuid) + '/attachments', {
				method: 'POST', formData: up
			}).then(function (res) {
				cleanup();
				var att = res.attachment;
				var now = new Date().toISOString();
				var obj = Object.assign({
					uuid: ctx.uid(), x: 40, y: 40, rotation: 0, z: 1,
					createdBy: '', updatedBy: '', createdAt: now, updatedAt: now,
					deleted: false
				}, spec.make(att));
				ctx.insertObject(obj);
			}).catch(function (e) {
				cleanup();
				toast('error', (e && e.message) || t('Upload failed — please try again.'));
				restoreFocus();
			});
		});
		input.click();
	}

	window.MMCEmbeds = {
		objectRow: function (obj, ctx) {
			var fn = RENDERERS[obj && obj.type];
			return fn ? fn(obj, ctx) : null;
		},
		insertObject: insertObject,
		// Pick the object factory for an uploaded attachment (paste/drop
		// ingestion routes through this too — CS-11).
		specFor: function (att) {
			var mime = (att && att.mime) || '';
			if (mime.indexOf('image/') === 0) return TYPES.image;
			if (mime.indexOf('audio/') === 0) return TYPES.audio;
			return TYPES.file;
		}
	};
})();
