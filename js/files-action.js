/**
 * Files open action for .mmpage pages (SPEC.md FM-12).
 *
 * Modern NC registers file actions by pushing action objects into
 * window._nc_fileactions (the same registry @nextcloud/files'
 * registerFileAction() writes to). The exec() navigates to the
 * server-side fileId resolver, which maps the node to its page uuid
 * with uniform-404 semantics.
 */
(function () {
	'use strict';

	var ACTION_ID = 'memocheck-open';

	function isPageNode(node) {
		if (!node) {
			return false;
		}
		var name = String(node.basename || (node.attributes && node.attributes.filename) || '');
		if (name.indexOf('/') === 0) {
			name = name.substring(name.lastIndexOf('/') + 1);
		}
		return name.slice(-7) === '.mmpage';
	}

	function canRead(node) {
		if (!node || typeof node.permissions !== 'number') {
			return true;
		}
		// PERMISSION_READ === 1
		return (node.permissions & 1) !== 0;
	}

	var action = {
		id: ACTION_ID,
		displayName: function () {
			return window.t ? window.t('memocheck', 'Open in MemoCheck') : 'Open in MemoCheck';
		},
		iconSvgInline: function () {
			return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2m0 16H5V5h14v14M7 7h10v2H7V7m0 4h10v2H7v-2m0 4h7v2H7v-2"/></svg>';
		},
		order: -50,
		enabled: function (nodes) {
			return nodes.length > 0 && nodes.every(function (node) {
				return isPageNode(node) && canRead(node);
			});
		},
		exec: function (node) {
			var fileId = node && (node.fileid || (node.attributes && node.attributes.fileid));
			if (!fileId) {
				return Promise.resolve(false);
			}
			var base = window.OC && window.OC.generateUrl
				? window.OC.generateUrl('/apps/memocheck/file/' + encodeURIComponent(fileId))
				: '/apps/memocheck/file/' + encodeURIComponent(fileId);
			window.location.href = base;
			return Promise.resolve(null);
		},
		execBatch: function (nodes) {
			if (nodes.length === 0) {
				return Promise.resolve([]);
			}
			return this.exec(nodes[0]).then(function () {
				return nodes.map(function () { return null; });
			});
		},
	};

	function register() {
		if (!Array.isArray(window._nc_fileactions)) {
			window._nc_fileactions = [];
		}
		var exists = window._nc_fileactions.some(function (a) {
			return a && a.id === ACTION_ID;
		});
		if (!exists) {
			window._nc_fileactions.push(action);
		}
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', register);
	} else {
		register();
	}
})();
