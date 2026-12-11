/* DD-03: nudges settings — resurface digest toggle (opt-in, default off).
 * Deferred init: this script can be registered before the MMC kernel —
 * window.MMC exists by DOMContentLoaded (same readiness as workspace.js).
 */
(function () {
	'use strict';
	var tries = 0;
	function init() {
		// Deferred scripts execute in document order — this file precedes
		// app.js, so window.MMC may not exist yet; retry briefly.
		if (!window.MMC) {
			if (++tries < 100) setTimeout(init, 50);
			return;
		}
		var box = document.getElementById('mmc-resurface-digest');
		if (!box) return;
		var status = document.getElementById('mmc-nudges-status');
		var t = window.MMC.t;
		var api = window.MMC.api;

		api('/preferences').then(function (res) {
			box.checked = !!(res.preferences && res.preferences.resurfaceDigest);
		}).catch(function () {});

		box.addEventListener('change', function () {
			box.disabled = true;
			api('/preferences', { method: 'PUT', json: { resurfaceDigest: box.checked } }).then(function (res) {
				box.checked = !!(res.preferences && res.preferences.resurfaceDigest);
				if (status) status.textContent = box.checked ? t('Digest is on — one notification per week.') : t('Digest is off.');
			}).catch(function (e) {
				if (window.MMC.handleError) window.MMC.handleError(e);
			}).finally(function () {
				box.disabled = false;
			});
		});
	}
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init);
	} else {
		init();
	}
})();
