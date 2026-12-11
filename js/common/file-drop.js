/**
 * File upload controls — self-wiring helper.
 * Shared component: apps/_shared/file-drop (synced — do not edit in-app).
 *
 * Contract (DESIGN-SYSTEM file-upload recipe):
 *   <div class="mmc-file-drop" data-file-drop data-file-drop-input="ID"
 *        role="button" tabindex="0" aria-labelledby="LBL" aria-describedby="NAME">
 *     <span class="mmc-file-drop__title">Click to choose …</span>
 *     <span class="mmc-file-drop__subtitle" id="NAME" data-file-drop-name
 *           role="status" aria-live="polite">or drag and drop here</span>
 *   </div>
 *   <input id="ID" type="file" class="mmc-visually-hidden" tabindex="-1">
 *
 * Compact variant: any element with data-file-drop containing a
 * [data-file-drop-trigger] button + [data-file-drop-name] span. A <label>
 * wrapping the input needs no activation wiring — the browser forwards
 * label activation to the clipped input, which stays keyboard-focusable.
 *
 * The app's own `change` listeners keep working — this helper only
 * forwards .click(), assigns .files on drop, and echoes filenames.
 */
(function () {
	'use strict';
	function names(input) {
		var out = [];
		for (var i = 0; i < input.files.length; i++) out.push(input.files[i].name);
		return out.join(', ');
	}
	function attach(zone) {
		if (!zone || zone.dataset.fileDropBound === '1') return;
		var input = null;
		var id = zone.getAttribute('data-file-drop-input');
		if (id) input = document.getElementById(id);
		if (!input) input = zone.querySelector('input[type="file"]');
		if (!input) return;
		zone.dataset.fileDropBound = '1';
		var nameEl = zone.querySelector('[data-file-drop-name]');
		var emptyText = nameEl ? nameEl.textContent : '';
		var isLabel = zone.tagName === 'LABEL' && zone.contains(input);
		function syncName() {
			var has = input.files && input.files.length > 0;
			if (nameEl) nameEl.textContent = has ? names(input) : emptyText;
			zone.classList.toggle('is-filled', !!has);
		}
		if (!isLabel) {
			var trigger = zone.querySelector('[data-file-drop-trigger]') || zone;
			trigger.addEventListener('click', function (e) {
				if (e.target === input) return; // label-forwarded activation
				input.click();
			});
			// A real <button> trigger fires click on Enter/Space natively —
			// only the role="button" zone needs the keydown bridge.
			if (trigger === zone) {
				trigger.addEventListener('keydown', function (e) {
					if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
				});
			}
		}
		['dragenter', 'dragover'].forEach(function (ev) {
			zone.addEventListener(ev, function (e) {
				e.preventDefault();
				zone.classList.add('is-dragover');
			});
		});
		['dragleave', 'drop'].forEach(function (ev) {
			zone.addEventListener(ev, function (e) {
				e.preventDefault();
				zone.classList.remove('is-dragover');
			});
		});
		zone.addEventListener('drop', function (e) {
			var dt = e.dataTransfer;
			if (!dt || !dt.files || !dt.files.length) return;
			// input.files assignment is supported in current engines; on one
			// that refuses, files.length stays 0 and the picker hint remains.
			try { input.files = dt.files; } catch (err) { /* noop */ }
			if (input.files && input.files.length) input.dispatchEvent(new Event('change'));
		});
		input.addEventListener('change', syncName);
		syncName();
	}
	window.CheckFileDrop = { attach: attach };
	function boot() {
		var zones = document.querySelectorAll('[data-file-drop]');
		for (var i = 0; i < zones.length; i++) attach(zones[i]);
		// A file dropped outside a zone would navigate the page away.
		['dragover', 'drop'].forEach(function (ev) {
			document.addEventListener(ev, function (e) { e.preventDefault(); });
		});
	}
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot);
	} else {
		boot();
	}
})();
