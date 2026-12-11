(function () {
	'use strict';

	var DURATIONS = { success: 4000, warn: 5000, error: 7000 };

	function live(id, text) {
		var el = document.getElementById(id);
		if (el) {
			el.textContent = text;
		}
	}

	function ensureContainer() {
		var c = document.getElementById('mmc-toasts');
		if (!c) {
			c = document.createElement('div');
			c.id = 'mmc-toasts';
			c.className = 'mmc-toasts';
			document.body.appendChild(c);
		}
		return c;
	}

	/**
	 * Dedup on kind+text with timer reset: an identical toast already showing
	 * gets its dismiss timer reset instead of stacking a duplicate (rapid
	 * retries, repeated API failures).
	 */
	function show(kind, regionId, message) {
		live(regionId, message);
		var container = ensureContainer();
		var dedupKey = kind + '|' + String(message);
		var existing = typeof container.querySelectorAll === 'function'
			? container.querySelectorAll('.mmc-toast[data-mmc-toast-key]')
			: Array.prototype.slice.call(container.childNodes || []);
		for (var i = 0; i < existing.length; i++) {
			var prev = existing[i];
			var prevKey = typeof prev.getAttribute === 'function'
				? prev.getAttribute('data-mmc-toast-key')
				: prev._mmcToastKey;
			if (prevKey === dedupKey || prev._mmcToastKey === dedupKey) {
				if (prev._mmcDismissTimer) {
					window.clearTimeout(prev._mmcDismissTimer);
				}
				prev._mmcDismissTimer = window.setTimeout(function () {
					if (prev.parentNode) {
						prev.parentNode.removeChild(prev);
					}
				}, DURATIONS[kind]);
				return;
			}
		}
		var toast = document.createElement('div');
		toast.className = 'mmc-toast mmc-toast--' + kind;
		toast.setAttribute('role', kind === 'error' ? 'alert' : 'status');
		toast.setAttribute('data-mmc-toast-key', dedupKey);
		toast._mmcToastKey = dedupKey;
		var text = document.createElement('span');
		text.className = 'mmc-toast__text';
		text.textContent = String(message);
		var close = document.createElement('button');
		close.type = 'button';
		close.className = 'mmc-toast__close';
		close.setAttribute('aria-label', t('memocheck', 'Dismiss'));
		close.textContent = '✕';
		close.addEventListener('click', function () {
			if (toast._mmcDismissTimer) {
				window.clearTimeout(toast._mmcDismissTimer);
			}
			toast.remove();
		});
		toast.appendChild(text);
		if (kind === 'error') {
			// Family contract (_shared/app-feedback): error toasts offer a
			// "Report this problem" mailto next to the message.
			try {
				var feedback = window.SbdAppFeedback;
				if (feedback && typeof feedback.buildMailto === 'function') {
					var link = document.createElement('a');
					link.className = 'mmc-toast__feedback';
					link.href = feedback.buildMailto('problem', {});
					link.textContent = t('memocheck', 'Report this problem');
					toast.appendChild(link);
				}
			} catch (e) { /* never break the toast */ }
		}
		toast.appendChild(close);
		container.appendChild(toast);
		toast._mmcDismissTimer = window.setTimeout(function () {
			if (toast.parentNode) {
				toast.parentNode.removeChild(toast);
			}
		}, DURATIONS[kind]);
	}

	window.MMCToasts = {
		success: function (message) {
			show('success', 'mmc-live-region', message);
		},
		warn: function (message) {
			show('warn', 'mmc-live-region', message);
		},
		error: function (message) {
			show('error', 'mmc-alert-region', message);
		},
		// Back-compat aliases (contractcheck-era call sites).
		showSuccess: function (message) {
			show('success', 'mmc-live-region', message);
		},
		showError: function (message) {
			show('error', 'mmc-alert-region', message);
		}
	};
})();
