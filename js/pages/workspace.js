/**
 * MemoCheck workspace — single-shell client router + sidebar tree + block editor.
 *
 * - #app-navigation hosts the live notebook tree (notebooks → sections → pages)
 *   mounted after the Workspace nav group; inline create/rename/delete via
 *   kernel dialogs and popover menus.
 * - #mmc-content swaps home/notebook/page states in place; in-app navigation
 *   never reloads the document (History API). Settings/diagnostics stay real
 *   routes — meta surfaces, not the writing workspace.
 * - The page editor renders every document object as an editable row
 *   (text blocks, checklist items) or a read-only chip; writes go through the
 *   existing operations contract (object_payload_update keeps block order,
 *   page_meta_update, object_create/object_delete) with debounced autosave.
 */
(function () {
	'use strict';
	var t = MMC.t, n = MMC.n, el = MMC.el, api = MMC.api, toast = MMC.toast;
	// Pure document-model helpers live in js/editor/model.js.
	var M = window.MMCEditorModel;
	var uid = M.uid, bid = M.bid, who = M.who, pageHref = M.pageHref,
		KINDS = M.KINDS, renderRuns = M.renderRuns, domToRuns = M.domToRuns,
		caretOffset = M.caretOffset;

	/* ------------------------------ utils ------------------------------ */

	function field(label, control, hint) {
		var kids = [el('label', { class: 'mmc-label', for: control.id, text: label }), control];
		if (hint) kids.push(el('p', { class: 'mmc-field-hint', text: hint }));
		return el('div', { class: 'mmc-field' }, kids);
	}
	// CS-08 NFR: polite live-region announcements throttled ≥300 ms apart —
	// rapid nudges/saves must not spam the screen-reader buffer.
	var lastAnnounceAt = 0;
	function announce(msg) {
		var live = document.getElementById('mmc-live-region');
		if (!live) return;
		var now = Date.now();
		if (now - lastAnnounceAt < 300) return;
		lastAnnounceAt = now;
		live.textContent = ''; live.textContent = msg;
	}
	function notebookHref(u) { return MMC.appBase() + '/notebook/' + encodeURIComponent(u); }

	function fmtDate(iso) {
		if (!iso) return '';
		try { return new Date(iso).toLocaleDateString(); } catch (e) { return iso; }
	}

	// PU-06: catalog SVG via generated icons.js (window.MMCIcon); fallback is
	// an aria-hidden empty span so unit-test stubs without icons.js never crash.
	function icon(name, sizeClass) {
		if (window.MMCIcon) return window.MMCIcon(name, sizeClass);
		if (window.MMC && MMC.icon) return MMC.icon(name, sizeClass);
		return el('span', { class: 'mmc-icon mmc-icon--missing', 'aria-hidden': 'true', 'data-icon': name || '' });
	}

	// DD-01 citation whitelist (R-02 layer 3): split an Ask answer on
	// memocheck:page/<uuid> tokens; a token becomes a linkable cite ONLY
	// when its uuid is in the retrieved source set — anything else is an
	// unverified segment, rendered as plain text, never a link.
	function splitAskCitations(answer, sources) {
		var out = [];
		var re = /memocheck:page\/([0-9a-fA-F-]{36})/g;
		var last = 0, m;
		while ((m = re.exec(answer)) !== null) {
			if (m.index > last) out.push({ kind: 'text', text: answer.slice(last, m.index) });
			if (sources && sources[m[1]] !== undefined) {
				out.push({ kind: 'cite', uuid: m[1], title: sources[m[1]] });
			} else {
				out.push({ kind: 'unverified', uuid: m[1] });
			}
			last = m.index + m[0].length;
		}
		if (last < answer.length) out.push({ kind: 'text', text: answer.slice(last) });
		return out;
	}

	/* ------------------------------ state ------------------------------ */

	var store = {
		notebooks: [],
		pages: [],
		sectionsByNb: {},   // notebookUuid -> [{uuid,title,path}] | undefined (unloaded)
		treeLoaded: false,
		route: { view: 'home' },
		editor: null        // {uuid, doc, revision, readOnly, dirty, saving, timer, rows}
	};
	var content = document.getElementById('mmc-content');
	var navBody = document.querySelector('#app-navigation .mmc-nav__body');
	var treeSection = null;
	var abortCtl = null;

	function isDirty() { return !!(store.editor && store.editor.dirty); }
	window.addEventListener('pagehide', function () {
		if (isDirty() && !store.editor.saving) saveEditor(true);
	});
	window.addEventListener('beforeunload', function (e) {
		if (isDirty()) { e.preventDefault(); e.returnValue = ''; }
	});

	/* ------------------------------ chrome ------------------------------ */

	function setChrome(title, help, actions) {
		var h1 = document.getElementById('mmc-page-title');
		if (h1) h1.textContent = title;
		var crumb = document.querySelector('.mmc-breadcrumb__current');
		if (crumb) crumb.textContent = title;
		var lead = document.querySelector('.mmc-page-header__lead');
		if (lead) { lead.textContent = help || ''; lead.hidden = !help; }
		document.title = title + ' - MemoCheck';
		MMC.pageActions(actions || []);
	}

	/* ------------------------------ router ------------------------------ */

	var ROUTES = [
		{ re: /^\/notebook\/([0-9a-f-]{36})\/?$/i, view: 'notebook' },
		{ re: /^\/page\/([0-9a-f-]{36})\/?$/i, view: 'page' },
		{ re: /^\/inbox\/?$/i, view: 'inbox' },
		{ re: /^\/upcoming\/?$/i, view: 'upcoming' },
		{ re: /^\/?$/, view: 'home' }
	];

	function parsePath(path) {
		var base = MMC.appBase();
		// appBase may be the pretty (/apps/x) form while the actual request
		// path still carries /index.php — both are valid prefixes; a bare
		// replace() would match mid-path and leave a bogus remainder.
		var rel = (path.indexOf(base) === 0) ? path.slice(base.length)
			: (path.indexOf('/index.php' + base) === 0) ? path.slice(base.length + 10)
			: path.replace(base, '');
		for (var i = 0; i < ROUTES.length; i++) {
			var m = rel.match(ROUTES[i].re);
			if (m) return { view: ROUTES[i].view, uuid: m[1] || null };
		}
		return null;
	}
	function hrefFor(route) {
		if (route.view === 'page') return pageHref(route.uuid);
		if (route.view === 'notebook') return notebookHref(route.uuid);
		if (route.view === 'inbox') return MMC.appBase() + '/inbox';
		if (route.view === 'upcoming') return MMC.appBase() + '/upcoming';
		return MMC.appBase() + '/';
	}

	async function guardedNavigate(route, opts) {
		opts = opts || {};
		// Same-route clicks (e.g. the open page's own tree label) must not
		// refetch + re-render — that flashes the view and destroys in-flight
		// inline edits. Also skips the pointless unsaved-changes confirm.
		if (store.route && route.view === store.route.view
			&& (route.uuid || '') === (store.route.uuid || '')
			&& (route.notebookUuid || '') === (store.route.notebookUuid || '')) {
			return true;
		}
		if (isDirty()) {
			var ok = await MMC.confirmDialog(
				t('Unsaved changes'),
				t('You have unsaved changes. Leave anyway?'),
				{ confirmLabel: t('Leave'), danger: true });
			if (!ok) return false;
			clearTimeout(store.editor.timer);
			store.editor.dirty = false;
		}
		if (route.view === 'page' || route.view === 'notebook' || route.view === 'home' || route.view === 'inbox' || route.view === 'upcoming') {
			store.route = route;
			if (!opts.pop) history.pushState({ route: route }, '', hrefFor(route));
			renderRoute(route);
			return true;
		}
		return false;
	}
	window.addEventListener('popstate', function () {
		var route = parsePath(window.location.pathname);
		if (route) guardedNavigate(route, { pop: true });
	});

	// Intercept in-app links (tree, cards, breadcrumbs, wikilinks) — the shell
	// swaps state instead of reloading. Anything outside workspace routes is
	// left to the browser (settings, diagnostics, external).
	document.addEventListener('click', function (e) {
		var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
		if (!a || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
		var href = a.getAttribute('href') || '';
		var base = MMC.appBase();
		if (href.indexOf(base) !== 0) return;
		var route = parsePath(href);
		if (!route) return;
		e.preventDefault();
		guardedNavigate(route);
	});

	/* ------------------------------ tree ------------------------------ */

	// AC-10.2: a rename input armed while navigation re-renders the tree —
	// consumed once at the next renderTree pass (uuid + expiry).
	var pendingRename = null;
	function startTreeRename(uuid) {
		var a = treeSection && treeSection.querySelector('.mmc-tree__label[href*="' + uuid + '"]');
		if (a && a._mmcRename) a._mmcRename();
	}

	var COLLAPSE_KEY = 'mmc-tree-collapsed';
	function collapsed() {
		try { return JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]'); } catch (e) { return []; }
	}
	function setCollapsed(list) {
		try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(list)); } catch (e) {}
	}
	function isCollapsed(id) { return collapsed().indexOf(id) !== -1; }
	function toggleCollapsed(id) {
		var c = collapsed();
		var i = c.indexOf(id);
		if (i === -1) c.push(id); else c.splice(i, 1);
		setCollapsed(c);
	}

	async function loadTree() {
		var data = await Promise.all([api('/notebooks'), api('/pages')]);
		store.notebooks = data[0].notebooks || [];
		store.pages = data[1].pages || [];
		store.treeLoaded = true;
	}
	var secInflight = {};
	var secQueue = [];
	var secRunning = 0;
	var secRequested = {};
	// Sections are only fetched for rows the user can actually see. With a
	// large library every notebook used to be expanded and fetched at once
	// (measured: 344 notebooks → 80 s of "Loading…" rows). The observer
	// keeps the same UI but loads on demand as rows scroll into view.
	var treeLoadObserver = null;
	function requestSections(nbUuid) {
		if (store.sectionsByNb[nbUuid] !== undefined || secRequested[nbUuid]) return;
		secRequested[nbUuid] = true;
		loadSections(nbUuid).then(scheduleRenderTree).catch(function () {
			secFailed[nbUuid] = true;
			delete secRequested[nbUuid];
			scheduleRenderTree();
		});
	}
	function loadSectionsWhenVisible(li, nbUuid) {
		if (typeof IntersectionObserver === 'undefined') { requestSections(nbUuid); return; }
		if (!treeLoadObserver) {
			treeLoadObserver = new IntersectionObserver(function (entries) {
				entries.forEach(function (entry) {
					if (!entry.isIntersecting) return;
					treeLoadObserver.unobserve(entry.target);
					var uuid = entry.target.getAttribute('data-tree-nb');
					if (uuid) requestSections(uuid);
				});
			}, { rootMargin: '240px 0px' });
		}
		li.setAttribute('data-tree-nb', nbUuid);
		treeLoadObserver.observe(li);
	}
	// DS §12.8: a failed section load must surface a visible Try again,
	// never a forever "Loading…" (the old catch(()=>{}) swallowed it).
	var secFailed = {};
	var renderTreeTimer = null;
	function scheduleRenderTree() {
		if (renderTreeTimer) return;
		renderTreeTimer = setTimeout(function () { renderTreeTimer = null; renderTree(); }, 30);
	}
	function pumpSections() {
		while (secRunning < 3 && secQueue.length) {
			var job = secQueue.shift();
			secRunning++;
			api('/notebooks/' + encodeURIComponent(job.nbUuid) + '/sections')
				.then(function (data) {
					store.sectionsByNb[job.nbUuid] = data.sections || [];
					job.resolve(store.sectionsByNb[job.nbUuid]);
				})
				.catch(function (e) { job.reject(e); })
				.finally(function () { secRunning--; pumpSections(); });
		}
	}
	function loadSections(nbUuid) {
		if (store.sectionsByNb[nbUuid]) return Promise.resolve(store.sectionsByNb[nbUuid]);
		if (secInflight[nbUuid]) return secInflight[nbUuid];
		secInflight[nbUuid] = new Promise(function (resolve, reject) {
			secQueue.push({ nbUuid: nbUuid, resolve: resolve, reject: reject });
			pumpSections();
		}).finally(function () { delete secInflight[nbUuid]; });
		return secInflight[nbUuid];
	}
	// Sections a page belongs to: prefer sectionUuid, else match page path
	// segments against section paths (deepest wins).
	function pageSection(nb, page) {
		var sections = store.sectionsByNb[nb.uuid] || [];
		if (page.sectionUuid) {
			var hit = sections.filter(function (s) { return s.uuid === page.sectionUuid; })[0];
			if (hit) return hit;
		}
		var best = null;
		var p = (page.path || '').replace(/\.mmpage$/, '');
		sections.forEach(function (s) {
			var sp = (s.path || '');
			if (sp && p.indexOf(sp + '/') === 0 && (!best || sp.length > best.path.length)) best = s;
		});
		return best;
	}
	function notebookPages(nbUuid) {
		return store.pages.filter(function (p) { return p.notebookUuid === nbUuid; });
	}

	// PU-07 menu component: items {icon?,label,hint?,danger?,checked?,
	// disabled?,disabledReason?,separator?,onClick}. Legacy separator rows
	// ({label:'—',disabled:true} without onClick) render as real separators.
	// Tab closes the menu (focus moves on naturally) — locked by PU-07 tests.
	function isSeparatorItem(it) {
		return it && (it.separator === true || (it.disabled && !it.onClick && !it.disabledReason && (it.label === '—' || it.label === '' || !it.label)));
	}
	function menuFor(target, items) {
		var r = target.getBoundingClientRect();
		return openMenu(items, { x: r.left, y: r.bottom + 4, anchor: target });
	}
	function menuForAt(x, y, items, anchor) {
		return openMenu(items, { x: x, y: y, anchor: anchor || document.activeElement });
	}
	function openMenu(items, opts) {
		var anchor = opts.anchor;
		var old = document.querySelector('.mmc-menu-pop');
		if (old) { if (old._mmcMenuClose) old._mmcMenuClose(false); else old.remove(); }
		var menu = el('div', { class: 'mmc-menu-pop', role: 'menu' });
		// Danger zone: danger items render after a real separator.
		var hasDanger = items.some(function (i) { return i && i.danger && !isSeparatorItem(i); });
		var sepInserted = false;
		items.forEach(function (it) {
			if (!it) return;
			if (it.group) {
				menu.appendChild(el('h3', { class: 'mmc-menu-pop__group', text: it.group }));
				return;
			}
			if (isSeparatorItem(it)) {
				menu.appendChild(el('hr', { class: 'mmc-menu-pop__sep-rule', role: 'separator' }));
				sepInserted = true;
				return;
			}
			if (it.danger && hasDanger && !sepInserted && items.indexOf(it) > 0 && !items[items.indexOf(it) - 1].danger) {
				// Only insert when previous item was not itself a separator.
				var prev = menu.lastChild;
				if (prev && !(prev.classList && prev.classList.contains('mmc-menu-pop__sep-rule'))) {
					menu.appendChild(el('hr', { class: 'mmc-menu-pop__sep-rule', role: 'separator' }));
				}
				sepInserted = true;
			}
			var disabled = !!it.disabled;
			var kids = [];
			if (it.checked) kids.push(icon('check', 'mmc-icon--sm'));
			else if (it.icon) kids.push(icon(it.icon, 'mmc-icon--sm'));
			else kids.push(el('span', { class: 'mmc-menu-pop__icon-slot', 'aria-hidden': 'true' }));
			kids.push(el('span', { class: 'mmc-menu-pop__label', text: it.label || '' }));
			if (it.hint) kids.push(el('span', { class: 'mmc-menu-pop__hint', text: it.hint }));
			var b = el('button', {
				type: 'button', role: 'menuitem',
				class: 'mmc-menu-pop__item' + (it.danger ? ' mmc-menu-pop__item--danger' : '') + (disabled ? ' is-disabled' : '') + (it.hint ? ' mmc-menu-pop__item--has-hint' : '')
			}, kids);
			if (it.checked) b.setAttribute('aria-checked', 'true');
			if (disabled) {
				b.setAttribute('aria-disabled', 'true');
				if (it.disabledReason) b.title = it.disabledReason;
			} else if (it.onClick) {
				b.addEventListener('click', function () { close(false); it.onClick(); });
			}
			menu.appendChild(b);
		});
		menu.style.position = 'fixed';
		// WB-03: clamp against the shared --mmc-menu-w token, not a fudge
		// constant — every menu surface is exactly this wide.
		var menuW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--mmc-menu-w'), 10) || 260;
		menu.style.left = Math.max(4, Math.min(opts.x, window.innerWidth - menuW - 12)) + 'px';
		menu.style.top = Math.max(4, Math.min(opts.y, window.innerHeight - 48)) + 'px';
		document.body.appendChild(menu);
		// Clamp both axes after layout (menu height unknown before paint).
		var mr = menu.getBoundingClientRect();
		var nx = Math.max(4, Math.min(parseFloat(menu.style.left) || 0, window.innerWidth - mr.width - 4));
		var ny = Math.max(4, Math.min(parseFloat(menu.style.top) || 0, window.innerHeight - mr.height - 4));
		menu.style.left = nx + 'px';
		menu.style.top = ny + 'px';
		if (anchor && anchor.setAttribute) anchor.setAttribute('aria-expanded', 'true');
		function close(refocus) {
			if (!menu.isConnected) return;
			menu.remove();
			if (anchor && anchor.setAttribute) anchor.setAttribute('aria-expanded', 'false');
			document.removeEventListener('click', outside, true);
			document.removeEventListener('keydown', docKeys, true);
			if (refocus && anchor && anchor.focus) anchor.focus();
		}
		function outside(e) { if (!menu.contains(e.target) && anchor && !anchor.contains(e.target)) close(false); }
		function docKeys(e) {
			if (e.key === 'Escape') { e.stopPropagation(); close(true); }
			else if (e.key === 'Tab') { close(false); }
		}
		document.addEventListener('click', outside, true);
		document.addEventListener('keydown', docKeys, true);
		menu._mmcMenuClose = close;
		menu.addEventListener('keydown', function (e) {
			var items2 = Array.prototype.slice.call(menu.querySelectorAll('button[role="menuitem"]:not([aria-disabled="true"])'));
			if (!items2.length) return;
			var i = items2.indexOf(document.activeElement);
			var next = null;
			if (e.key === 'ArrowDown') next = items2[(i + 1 + items2.length) % items2.length];
			else if (e.key === 'ArrowUp') next = items2[(i - 1 + items2.length) % items2.length];
			else if (e.key === 'Home') next = items2[0];
			else if (e.key === 'End') next = items2[items2.length - 1];
			if (next) { e.preventDefault(); next.focus(); }
		});
		var first = menu.querySelector('button[role="menuitem"]:not([aria-disabled="true"])');
		if (first) first.focus();
		return menu;
	}

	/* WB-05: notebook colour/icon. Colour is stored on the notebook marker
	   (shared, syncs) and always renders as dot + icon + name — never as
	   colour alone. Legacy notebooks read as colour 'none', no icon. */
	var NOTEBOOK_COLORS = ['none', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'];
	var NOTEBOOK_ICONS = ['', 'home', 'library', 'layers', 'layout-grid', 'calendar', 'check-circle', 'file-text', 'graduation-cap', 'heart-handshake', 'inbox', 'map-pin', 'scroll-text', 'sparkles', 'trophy', 'users'];
	function notebookColorOf(nb) {
		return nb && NOTEBOOK_COLORS.indexOf(nb.color) !== -1 ? nb.color : 'none';
	}
	function notebookBadge(nb) {
		// Sidebar simplification (2026-12-11): a notebook with no colour and
		// no icon draws NOTHING — an inert slot of the same 36px width keeps
		// every label on the same x without a hollow dot noising up each row.
		if (!nb || (!nb.icon && notebookColorOf(nb) === 'none')) {
			return el('span', { class: 'mmc-tree__badge-slot', 'aria-hidden': 'true' });
		}
		var wrap = el('span', {
			class: 'mmc-note-badge mmc-note-color--' + notebookColorOf(nb),
			'aria-hidden': 'true'
		});
		wrap.appendChild(el('span', { class: 'mmc-note-dot' }));
		// Render any well-formed catalog name the server validated — gating
		// on the picker subset would silently drop icons set by other
		// clients (DS principle 23). icon() falls back for unknown names.
		if (nb && nb.icon && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(nb.icon)) {
			wrap.appendChild(icon(nb.icon, 'mmc-icon--sm'));
		}
		return wrap;
	}

	function treeRow(opts) {
		var row = el('div', { class: 'mmc-tree__row' + (opts.active ? ' is-active' : ''), role: 'treeitem' });
		if (opts.active) row.setAttribute('aria-current', 'page');
		// Only expandable rows get a real <button> twist. Page rows used to
		// render an aria-hidden empty <button> as a spacer — core/theme
		// repaints turned it into a pale square on every page row. An inert
		// span slot keeps the 24px column (label alignment) with zero pixels
		// and no phantom tab stop.
		var twist;
		if (opts.expandable) {
			twist = el('button', {
				type: 'button', class: 'mmc-tree__twist',
				'aria-label': opts.expanded ? t('Collapse') : t('Expand'),
				title: opts.expanded ? t('Collapse') : t('Expand'),
				'aria-expanded': opts.expanded ? 'true' : 'false'
			});
			twist.appendChild(icon(opts.expanded ? 'chevron-down' : 'chevron-right', 'mmc-icon--sm'));
			twist.addEventListener('click', function (e) { e.stopPropagation(); opts.onToggle(); });
		} else {
			twist = el('span', { class: 'mmc-tree__twist mmc-tree__twist--slot', 'aria-hidden': 'true' });
		}
		var link = el('a', {
			href: opts.href, class: 'mmc-tree__label', title: opts.title,
			text: opts.title
		});
		// AC-10.2: rename inline — an <input> replaces the label, committed
		// on Enter/blur, cancelled on Escape. Triggered by dblclick and by
		// the row's Rename action (link._mmcRename).
		if (opts.onRename) {
			link._mmcRename = function () {
				if (!link.isConnected) return;
				var input = el('input', {
					class: 'mmc-input mmc-tree__rename', type: 'text',
					value: opts.title, maxlength: '200', 'aria-label': t('Rename')
				});
				link.replaceWith(input);
				input.focus(); input.select();
				var done = false;
				var commit = function (save) {
					if (done) return;
					done = true;
					pendingRename = null;
					var v = input.value.trim();
					input.replaceWith(link);
					if (save && v !== '' && v !== opts.title) opts.onRename(v);
				};
				input.addEventListener('keydown', function (ev) {
					if (ev.key === 'Enter') { ev.preventDefault(); commit(true); }
					else if (ev.key === 'Escape') { ev.preventDefault(); commit(false); }
				});
				input.addEventListener('blur', function () { commit(true); });
			};
			link.addEventListener('dblclick', function (e) {
				e.preventDefault();
				// The dblclick's first click may have navigated away and
				// re-rendered the tree — the flag re-arms the input on the
				// next renderTree pass if this swap dies with the old DOM.
				if (opts.uuid) pendingRename = { uuid: opts.uuid, until: Date.now() + 4000 };
				link._mmcRename();
			});
		}
		row.appendChild(twist);
		if (opts.leading) row.appendChild(opts.leading);
		row.appendChild(link);
		(opts.actions || []).forEach(function (a) {
			var b = el('button', {
				type: 'button', class: 'mmc-tree__btn' + (a.labelled ? ' mmc-tree__btn--labelled' : ''),
				'aria-label': a.label, title: a.label
			});
			var iconName = a.icon || (a.glyph === '+' ? 'plus' : (a.glyph === '' ? 'more-horizontal' : null));
			if (iconName) b.appendChild(icon(iconName, 'mmc-icon--sm'));
			else b.textContent = a.glyph || '';
			// Labelled actions show their text (header "New notebook").
			// Row actions are icon-only but always visible + aria-labelled;
			// the visible-text formulation lives on the foot-of-list add-row.
			if (a.labelled) b.appendChild(el('span', { text: a.label }));
			b.addEventListener('click', function (e) {
				e.stopPropagation();
				if (a.menu) menuFor(b, a.menu); else a.onClick();
			});
			row.appendChild(b);
		});
		return row;
	}

	function activeFor(view, uuid) {
		return store.route.view === view && store.route.uuid === uuid;
	}

	/* Sidebar simplification (2026-12-11): creating a page from a known
	   notebook/section is ONE click with zero typing — the page is created
	   untitled (renamable inline everywhere, including the editor title)
	   and opens straight away. The full dialog remains for context-free
	   entry points (Home/header) where notebook/template must be picked. */
	async function createPageInstant(nbUuid, secUuid) {
		if (!nbUuid) { openPageDialog(); return; }
		try {
			var res = await api('/pages', {
				method: 'POST',
				json: {
					notebookUuid: nbUuid,
					sectionUuid: secUuid || '',
					templateUuid: '',
					// Server requires 1–200 chars; "Untitled" is the forgiving
					// default — rename inline in the editor title or tree.
					title: t('Untitled')
				}
			});
			if (res.page && res.page.uuid) {
				await refreshTree();
				guardedNavigate({ view: 'page', uuid: res.page.uuid });
			} else {
				MMC.handleError(new Error(t('Could not create the page.')));
			}
		} catch (e) { MMC.handleError(e); }
	}

	/* Quiet visible-text "+ New page" row at the foot of an expanded
	   notebook/section list — the always-visible teaching affordance that
	   replaces both the per-row labelled pill and the empty-state giant
	   primary button. role=treeitem wrapper per the axe ownership rule
	   (role=none <li> is transparent to ARIA). */
	function treeAddRow(nbUuid, secUuid) {
		var b = el('button', { type: 'button', class: 'mmc-tree__add' }, [
			icon('plus', 'mmc-icon--sm'),
			el('span', { text: t('New page') })
		]);
		b.addEventListener('click', function (e) {
			e.stopPropagation();
			createPageInstant(nbUuid, secUuid || null);
		});
		return el('li', { role: 'none', class: 'mmc-tree__node mmc-tree__node--add' }, [
			el('div', { class: 'mmc-tree__addrow', role: 'treeitem' }, [b])
		]);
	}

	function renderTree() {
		if (!navBody) return;
		if (treeLoadObserver) treeLoadObserver.disconnect();
		if (!treeSection) {
			treeSection = el('section', { class: 'mmc-nav__group mmc-tree', 'aria-labelledby': 'mmc-tree-h' });
			var groups = navBody.querySelectorAll('.mmc-nav__group');
			if (groups[0] && groups[0].nextSibling) navBody.insertBefore(treeSection, groups[0].nextSibling);
			else navBody.appendChild(treeSection);
		}
		treeSection.innerHTML = '';
		var head = el('div', { class: 'mmc-tree__head' }, [
			el('h3', { class: 'mmc-nav__group-label', id: 'mmc-tree-h', text: t('Notebooks') })
		]);
		// DS §12.9 granny test: the tree head action is labelled text, not a
		// bare "+" only an expert would decode (same defect class as WB-04).
		var addNb = el('button', {
			type: 'button', class: 'mmc-tree__btn mmc-tree__btn--labelled'
		});
		addNb.appendChild(icon('plus', 'mmc-icon--sm'));
		addNb.appendChild(el('span', { text: t('New notebook') }));
		addNb.addEventListener('click', openNotebookDialog);
		head.appendChild(addNb);
		treeSection.appendChild(head);

		var hadFocus = document.activeElement && document.activeElement.classList &&
			document.activeElement.classList.contains('mmc-tree__filter');
		var filter = el('input', {
			class: 'mmc-input mmc-tree__filter', type: 'search', value: store.treeFilter || '',
			placeholder: t('Filter…'), 'aria-label': t('Filter notebooks and pages')
		});
		filter.addEventListener('input', function () { store.treeFilter = filter.value; renderTree(); });
		treeSection.appendChild(filter);
		var q = (store.treeFilter || '').trim().toLowerCase();
		if (hadFocus) {
			filter.focus();
			try { filter.setSelectionRange(filter.value.length, filter.value.length); } catch (e2) {}
		}

		if (!store.treeLoaded) {
			treeSection.appendChild(el('p', { class: 'mmc-muted mmc-tree__msg', text: t('Loading…') }));
			return;
		}
		if (!store.notebooks.length) {
			treeSection.appendChild(el('p', { class: 'mmc-muted mmc-tree__msg', text: t('No notebooks yet.') }));
			return;
		}
		var list = el('ul', { class: 'mmc-tree__list', role: 'tree' });
		var shown = 0;
		store.notebooks.forEach(function (nb) {
			var expanded = q !== '' ? true : !isCollapsed(nb.uuid);
			var nbPages = notebookPages(nb.uuid);
			var nbActive = activeFor('notebook', nb.uuid) || nbPages.some(function (p) { return activeFor('page', p.uuid); });
			var li = el('li', { role: 'none', class: 'mmc-tree__node' });
			var row = treeRow({
				title: nb.title || t('Notebook'),
				href: notebookHref(nb.uuid),
				uuid: nb.uuid,
				active: nbActive,
				expandable: true, expanded: expanded,
				onToggle: function () { toggleCollapsed(nb.uuid); renderTree(); },
				onRename: function (name) { applyRenameNotebook(nb, name); },
				leading: notebookBadge(nb),
				actions: [
					{ label: t('New page'), glyph: '+', onClick: function () { createPageInstant(nb.uuid); } },
					{ label: t('Notebook actions'), glyph: '', menu: [
						{ label: t('New section'), onClick: function () { openSectionDialog(nb.uuid); } },
						{ label: t('Color and icon'), onClick: function () { openNotebookStyleDialog(nb); } },
						{ label: t('Rename notebook'), onClick: function () { renameNotebook(nb); } },
						{ label: t('Delete notebook'), danger: true, onClick: function () { deleteNotebook(nb); } }
					] }
				]
			});
			li.appendChild(row);
			if (expanded) {
				var child = el('ul', { class: 'mmc-tree__sub', role: 'group' });
				var sections = store.sectionsByNb[nb.uuid];
				if (sections === undefined) {
					if (secFailed[nb.uuid]) {
						var retryBtn = el('button', {
							type: 'button', class: 'mmc-btn mmc-btn--secondary', text: t('Try again')
						});
						(function (uuid) {
							retryBtn.addEventListener('click', function () {
								delete secFailed[uuid];
								delete secRequested[uuid];
								requestSections(uuid);
								renderTree();
							});
						})(nb.uuid);
						// role=treeitem: the <li role=none> wrappers are
						// transparent to ARIA ownership, so a bare button
						// here would be owned directly by tree/group and
						// fail axe aria-required-children (2026-12-11 audit).
						li.appendChild(el('div', { class: 'mmc-tree__msg', role: 'treeitem' }, [
							el('span', { class: 'mmc-muted', text: t('Couldn\'t load sections.') }), retryBtn
						]));
					} else {
						li.appendChild(el('div', { class: 'mmc-muted mmc-tree__msg', text: t('Loading…') }));
						// The open notebook loads immediately (deep links must
						// show their page); everything else loads when seen.
						if (nbActive) requestSections(nb.uuid);
						else loadSectionsWhenVisible(li, nb.uuid);
					}
				} else {
					var bySec = {};
					var loose = [];
					nbPages.forEach(function (p) {
						var sec = pageSection(nb, p);
						if (sec) { (bySec[sec.uuid] = bySec[sec.uuid] || []).push(p); } else loose.push(p);
					});
					sections.forEach(function (s) {
						var sExpanded = q !== '' ? true : !isCollapsed(s.uuid);
						var sLi = el('li', { role: 'none', class: 'mmc-tree__node mmc-tree__node--section' });
						// Ghost "+" icon on the row (44px, aria-labelled); the
						// visible-text job lives on the add-row at the foot of
						// the expanded section (2026-12-11 simplification).
						var secActions = [];
						secActions.push({ label: t('New page'), glyph: '+', onClick: function () { createPageInstant(nb.uuid, s.uuid); } });
						secActions.push({ label: t('Section actions'), glyph: '', menu: [
							{ label: t('Rename section'), onClick: function () { renameSection(s); } },
							{ label: t('Delete section'), danger: true, onClick: function () { deleteSection(s); } }
						] });
						sLi.appendChild(treeRow({
							title: s.title || t('Section'),
							href: notebookHref(nb.uuid) + '#s-' + s.uuid,
							uuid: s.uuid,
							active: (bySec[s.uuid] || []).some(function (p) { return activeFor('page', p.uuid); }),
							expandable: true, expanded: sExpanded,
							onToggle: function () { toggleCollapsed(s.uuid); renderTree(); },
							onRename: function (name) { applyRenameSection(s, name); },
							actions: secActions
						}));
						if (sExpanded) {
							var spList = el('ul', { class: 'mmc-tree__sub', role: 'group' });
							(bySec[s.uuid] || []).forEach(function (p) { spList.appendChild(pageNode(p)); });
							// The quiet add-row is also the empty-section state:
							// an empty section teaches the next action instead
							// of dead-ending on muted text (no giant primary
							// pill crowding the next row).
							spList.appendChild(treeAddRow(nb.uuid, s.uuid));
							sLi.appendChild(spList);
						}
						child.appendChild(sLi);
					});
					loose.forEach(function (p) { child.appendChild(pageNode(p)); });
					// Foot-of-list quiet "+ New page" row (loose page in this
					// notebook) — visible-text companion to the row "+" icon.
					child.appendChild(treeAddRow(nb.uuid, null));
				}
				li.appendChild(child);
			}
			var match = q === ''
				|| (nb.title || '').toLowerCase().indexOf(q) !== -1
				|| nbPages.some(function (p) { return (p.title || '').toLowerCase().indexOf(q) !== -1; });
			if (match) { list.appendChild(li); shown++; }
		});
		if (!shown && q !== '') {
			// DS §12.4/§12.9: no keyboard-jargon dead end — offer the job.
			var noMatchBtn = el('button', {
				type: 'button', class: 'mmc-btn mmc-btn--primary', text: t('New page')
			});
			noMatchBtn.addEventListener('click', function () { openPageDialog(); });
			// Outside ul[role=tree] for the same axe-ownership reason as above.
			treeSection.appendChild(el('div', { class: 'mmc-tree__msg' }, [
				el('span', { class: 'mmc-muted', text: t('No match') }), noMatchBtn
			]));
		}
		treeSection.appendChild(list);
		updateInboxChip();
		// AC-10.2: if a rename was armed before a navigation tore the tree
		// down, re-open the input on the freshly rendered label.
		if (pendingRename) {
			var pr = pendingRename;
			pendingRename = null;
			if (pr.until > Date.now()) {
				var ra = treeSection.querySelector('.mmc-tree__label[href*="' + pr.uuid + '"]');
				if (ra && ra._mmcRename) ra._mmcRename();
			}
		}
	}

	function pageNode(p) {
		var li = el('li', { role: 'none', class: 'mmc-tree__node mmc-tree__node--page' });
		li.appendChild(treeRow({
			title: p.title || t('Untitled'),
			href: pageHref(p.uuid),
			uuid: p.uuid,
			active: activeFor('page', p.uuid),
			expandable: false, expanded: false,
			onRename: function (name) { applyRenamePage(p, name); },
			actions: [
				{ label: t('Page actions'), glyph: '', menu: [
					{ label: t('Rename'), onClick: function () { renamePage(p); } },
					{ label: t('Delete page'), danger: true, onClick: function () { deletePage(p); } }
				] }
			]
		}));
		return li;
	}

	/* --------------------------- dialogs --------------------------- */

	function notebookSelect(id) {
		var sel = el('select', { class: 'mmc-select', id: id, name: 'notebookUuid' });
		store.notebooks.forEach(function (nb) { sel.appendChild(new Option(nb.title, nb.uuid)); });
		return sel;
	}
	function sectionSelect(id) {
		return el('select', { class: 'mmc-select', id: id, name: 'sectionUuid' });
	}
	async function fillSections(nbSelect, secSelect) {
		secSelect.innerHTML = '';
		secSelect.appendChild(new Option(t('Notebook root'), ''));
		if (!nbSelect.value) return;
		try {
			var sections = await loadSections(nbSelect.value);
			sections.forEach(function (s) { secSelect.appendChild(new Option(s.title, s.uuid)); });
		} catch (e) { /* root only */ }
	}

	/* WB-05: colour swatches (44px targets, dot + text label, selected by
	   outline) + icon select. Shared by create and restyle dialogs. */
	function notebookColorPicker(current) {
		var wrap = el('div', { class: 'mmc-note-picker' });
		var hidden = el('input', { type: 'hidden', name: 'color', value: current || 'none' });
		var opts = el('div', { class: 'mmc-note-picker__options', role: 'group', 'aria-label': t('Color') });
		NOTEBOOK_COLORS.forEach(function (c) {
			var label = t(c === 'none' ? 'None' : c.charAt(0).toUpperCase() + c.slice(1));
			var b = el('button', {
				type: 'button',
				class: 'mmc-note-picker__swatch mmc-note-color--' + c + (c === (current || 'none') ? ' is-sel' : ''),
				'aria-pressed': c === (current || 'none') ? 'true' : 'false'
			}, [el('span', { class: 'mmc-note-dot', 'aria-hidden': 'true' }), el('span', { text: label })]);
			b.addEventListener('click', function () {
				hidden.value = c;
				opts.querySelectorAll('.mmc-note-picker__swatch').forEach(function (x) {
					x.classList.remove('is-sel'); x.setAttribute('aria-pressed', 'false');
				});
				b.classList.add('is-sel'); b.setAttribute('aria-pressed', 'true');
			});
			opts.appendChild(b);
		});
		wrap.appendChild(hidden);
		wrap.appendChild(opts);
		return wrap;
	}

	function notebookIconSelect(current) {
		var sel = el('select', { class: 'mmc-select', name: 'icon', id: 'mmc-notebook-icon' });
		NOTEBOOK_ICONS.forEach(function (n) {
			var opt = new Option(n === '' ? t('None') : n.replace(/-/g, ' '), n);
			if (n === (current || '')) opt.selected = true;
			sel.appendChild(opt);
		});
		return sel;
	}

	async function openNotebookStyleDialog(nb) {
		MMC.openDialog({
			title: t('Color and icon'),
			body: el('div', { class: 'mmc-form' }, [
				field(t('Color'), notebookColorPicker(notebookColorOf(nb))),
				field(t('Icon'), notebookIconSelect(nb.icon || ''))
			]),
			submitLabel: t('Save'),
			onSubmit: async function (fd) {
				await api('/notebooks/' + encodeURIComponent(nb.uuid), {
					method: 'PATCH',
					json: {
						color: String(fd.get('color') || 'none'),
						icon: String(fd.get('icon') || '')
					}
				});
				toast('success', t('Notebook updated.'));
				await refreshTree();
				if (activeFor('notebook', nb.uuid)) renderRoute(store.route);
			}
		});
	}

	async function openNotebookDialog() {
		var title = el('input', {
			class: 'mmc-input', type: 'text', id: 'mmc-new-notebook', name: 'title',
			required: 'required', maxlength: '200', autocomplete: 'off'
		});
		var sel = el('select', { class: 'mmc-select', id: 'mmc-blueprint', name: 'blueprint' });
		[
			['blank', t('Blank notebook')],
			['second-brain', t('Second brain — inbox, projects, archive')],
			['team', t('Team — shared sections')]
		].forEach(function (bp) { sel.appendChild(new Option(bp[1], bp[0])); });
		MMC.openDialog({
			title: t('New notebook'),
			// DS §12.5: create dialogs carry ≤2 primary fields — Name only
			// here. Colour/icon/blueprint are progressive disclosure; the
			// restyle dialog (edit context) keeps them primary by design.
			body: el('div', { class: 'mmc-form' }, [
				field(t('Name'), title),
				el('details', { class: 'mmc-details' }, [
					el('summary', { text: t('More options') }),
					el('div', { class: 'mmc-details__body' }, [
						field(t('Blueprint'), sel, t('A blueprint scaffolds starter sections and pages.')),
						field(t('Color'), notebookColorPicker('none'), t('A color and icon make notebooks easy to tell apart — shared with everyone who can see this notebook.')),
						field(t('Icon'), notebookIconSelect(''))
					])
				])
			]),
			submitLabel: t('Create notebook'),
			onSubmit: async function (fd) {
				var res = await api('/notebooks', {
					method: 'POST',
					json: {
						title: String(fd.get('title') || '').trim(),
						blueprint: String(fd.get('blueprint') || 'blank'),
						color: String(fd.get('color') || 'none'),
						icon: String(fd.get('icon') || '')
					}
				});
				toast('success', t('Notebook created.'));
				await refreshTree();
				if (res.notebook && res.notebook.startPageUuid) {
					guardedNavigate({ view: 'page', uuid: res.notebook.startPageUuid });
				} else if (res.notebook && res.notebook.uuid) {
					guardedNavigate({ view: 'notebook', uuid: res.notebook.uuid });
				}
			}
		});
	}

	function openPageDialog(nbUuid, secUuid) {
		if (!store.notebooks.length) { openNotebookDialog(); return; }
		var title = el('input', {
			class: 'mmc-input', type: 'text', id: 'mmc-new-page-title', name: 'title',
			required: 'required', maxlength: '200', autocomplete: 'off'
		});
		var nbSel = notebookSelect('mmc-page-notebook');
		var secSel = sectionSelect('mmc-page-section');
		var tplSel = el('select', { class: 'mmc-select', id: 'mmc-page-template', name: 'templateUuid' });
		tplSel.appendChild(new Option(t('Blank page'), ''));
		if (nbUuid) nbSel.value = nbUuid;
		nbSel.addEventListener('change', function () { fillSections(nbSel, secSel); });
		// AC-10.1: context-known launch ("+" on a notebook) shows exactly one
		// required field — title; the notebook is pre-resolved and folded into
		// More options with the rest.
		var primary = [field(t('Title'), title)];
		var more = [field(t('Section'), secSel), field(t('Template'), tplSel, t('Recipes fill in placeholders like {{date}} and {{title}}.'))];
		if (nbUuid) more.unshift(field(t('Notebook'), nbSel));
		else primary.push(field(t('Notebook'), nbSel));
		MMC.openDialog({
			title: t('New page'),
			body: el('div', { class: 'mmc-form' }, primary.concat([
				el('details', { class: 'mmc-details' }, [
					el('summary', { text: t('More options') }),
					el('div', { class: 'mmc-details__body' }, more)
				])
			])),
			submitLabel: t('Create page'),
			onOpen: function () {
				fillSections(nbSel, secSel).then(function () { if (secUuid) secSel.value = secUuid; });
				api('/templates').then(function (res) {
					(res.templates || []).forEach(function (tpl) {
						tplSel.appendChild(new Option(tpl.title, tpl.uuid));
					});
				}).catch(function () { /* picker stays at Blank page */ });
			},
			onSubmit: async function (fd) {
				var res = await api('/pages', {
					method: 'POST',
					json: {
						notebookUuid: String(fd.get('notebookUuid') || ''),
						sectionUuid: String(fd.get('sectionUuid') || ''),
						templateUuid: String(fd.get('templateUuid') || ''),
						title: String(fd.get('title') || '').trim()
					}
				});
				if (res.page && res.page.uuid) {
					toast('success', t('Page created.'));
					await refreshTree();
					guardedNavigate({ view: 'page', uuid: res.page.uuid });
				}
			}
		});
	}

	function openSectionDialog(nbUuid) {
		MMC.inputDialog(t('New section'), t('Section name')).then(async function (name) {
			if (name === null) return;
			try {
				await api('/notebooks/' + encodeURIComponent(nbUuid) + '/sections', {
					method: 'POST', json: { title: String(name).trim() }
				});
				toast('success', t('Section created.'));
				delete store.sectionsByNb[nbUuid];
				delete secRequested[nbUuid];
				await refreshTree();
			} catch (e) { MMC.handleError(e); }
		});
	}

	function renameNotebook(nb) { startTreeRename(nb.uuid); }
	// Renames CAS the page file — the page's own in-flight autosave can
	// change the etag mid-request (409). One retry converges; still honest:
	// a second conflict surfaces the real error.
	async function apiRenameRetry(path, json) {
		try {
			return await api(path, { method: 'PATCH', json: json });
		} catch (e) {
			if (e && e.status === 409) {
				await new Promise(function (r) { setTimeout(r, 600); });
				return await api(path, { method: 'PATCH', json: json });
			}
			throw e;
		}
	}
	async function applyRenameNotebook(nb, name) {
		if (name === nb.title) return;
		try {
			await apiRenameRetry('/notebooks/' + encodeURIComponent(nb.uuid), { title: name });
			toast('success', t('Renamed.'));
			await refreshTree();
			if (activeFor('notebook', nb.uuid)) renderRoute(store.route);
		} catch (e) { MMC.handleError(e); }
	}
	function deleteNotebook(nb) {
		var count = notebookPages(nb.uuid).length;
		MMC.confirmDialog(t('Delete notebook'),
			t('Delete "%s"? Its %d pages will be deleted too.').replace('%s', nb.title).replace('%d', String(count)),
			{ confirmLabel: t('Delete'), danger: true }).then(async function (ok) {
			if (!ok) return;
			try {
				await api('/notebooks/' + encodeURIComponent(nb.uuid), { method: 'DELETE' });
				toast('success', t('Notebook deleted.'));
				await refreshTree();
				if (activeFor('notebook', nb.uuid)) guardedNavigate({ view: 'home' });
			} catch (e) { MMC.handleError(e); }
		});
	}
	function renameSection(s) { startTreeRename(s.uuid); }
	async function applyRenameSection(s, name) {
		if (name === s.title) return;
		try {
			await apiRenameRetry('/sections/' + encodeURIComponent(s.uuid), { title: name });
			toast('success', t('Renamed.'));
			Object.keys(store.sectionsByNb).forEach(function (k) {
				store.sectionsByNb[k] = store.sectionsByNb[k].map(function (x) {
					return x.uuid === s.uuid ? Object.assign({}, x, { title: name }) : x;
				});
			});
			renderTree();
		} catch (e) { MMC.handleError(e); }
	}
	function deleteSection(s) {
		MMC.confirmDialog(t('Delete section'), t('Delete "%s"? Pages inside move to the notebook root.').replace('%s', s.title),
			{ confirmLabel: t('Delete'), danger: true }).then(async function (ok) {
			if (!ok) return;
			try {
				await api('/sections/' + encodeURIComponent(s.uuid), { method: 'DELETE' });
				toast('success', t('Section deleted.'));
				Object.keys(store.sectionsByNb).forEach(function (k) { delete store.sectionsByNb[k]; });
				secRequested = {};
				await refreshTree();
			} catch (e) { MMC.handleError(e); }
		});
	}
	function renamePage(p) { startTreeRename(p.uuid); }
	async function applyRenamePage(p, name) {
		if (name === p.title) return;
		try {
			await apiRenameRetry('/pages/' + encodeURIComponent(p.uuid), { title: name });
			toast('success', t('Renamed.'));
			await refreshTree();
			if (activeFor('page', p.uuid)) renderRoute(store.route);
		} catch (e) { MMC.handleError(e); }
	}
	function deletePage(p) {
		MMC.confirmDialog(t('Delete page'), t('Delete "%s"? This cannot be undone.').replace('%s', p.title || t('Untitled')),
			{ confirmLabel: t('Delete'), danger: true }).then(async function (ok) {
			if (!ok) return;
			try {
				await api('/pages/' + encodeURIComponent(p.uuid), { method: 'DELETE' });
				toast('success', t('Page deleted.'));
				await refreshTree();
				if (activeFor('page', p.uuid)) guardedNavigate({ view: 'home' });
			} catch (e) { MMC.handleError(e); }
		});
	}

	function openImportDialog() {
		if (!store.notebooks.length) { openNotebookDialog(); return; }
		var title = el('input', {
			class: 'mmc-input', type: 'text', id: 'mmc-import-title', name: 'title',
			maxlength: '200', autocomplete: 'off', placeholder: t('Imported note')
		});
		var nbSel = notebookSelect('mmc-import-notebook');
		var secSel = sectionSelect('mmc-import-section');
		var contentIn = el('textarea', {
			class: 'mmc-textarea', id: 'mmc-import-content', name: 'content', rows: '8',
			required: 'required', placeholder: t('Paste Markdown or plain text…')
		});
		nbSel.addEventListener('change', function () { fillSections(nbSel, secSel); });
		MMC.openDialog({
			title: t('Import note'),
			body: el('div', { class: 'mmc-form' }, [
				field(t('Content'), contentIn),
				field(t('Notebook'), nbSel),
				el('details', { class: 'mmc-details' }, [
					el('summary', { text: t('More options') }),
					el('div', { class: 'mmc-details__body' }, [
						field(t('Title'), title), field(t('Section'), secSel)
					])
				])
			]),
			submitLabel: t('Import'),
			onOpen: function () { fillSections(nbSel, secSel); },
			onSubmit: async function (fd) {
				var res = await api('/imports/markdown', {
					method: 'POST',
					json: {
						notebookUuid: String(fd.get('notebookUuid') || ''),
						sectionUuid: String(fd.get('sectionUuid') || ''),
						title: String(fd.get('title') || '').trim(),
						content: String(fd.get('content') || '')
					}
				});
				toast('success', t('Note imported.'));
				await refreshTree();
				if (res.page && res.page.uuid) guardedNavigate({ view: 'page', uuid: res.page.uuid });
			}
		});
	}

	function openWikilinkDialog(insert) {
		var input = el('input', {
			class: 'mmc-input', type: 'text', id: 'mmc-wikilink-q',
			role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'mmc-wikilink-list',
			'aria-autocomplete': 'list', autocomplete: 'off',
			placeholder: t('Search pages…')
		});
		var chips = el('div', { class: 'mmc-picker__chips' });
		var list = el('ul', { class: 'mmc-picker__results', id: 'mmc-wikilink-list', role: 'listbox' });
		var picked = null;
		MMC.initPicker({
			input: input, results: list, chips: chips,
			search: function (term, signal) {
				return api('/pages/picker?q=' + encodeURIComponent(term || ''), { signal: signal })
					.then(function (d) {
						return (d.pages || []).slice(0, 8).map(function (p) {
							return { id: p.uuid, label: p.title || t('Untitled'), hint: p.path || '' };
						});
					});
			},
			onChange: function (ids) { picked = ids[0] || null; },
			emptyText: t('No pages found.')
		});
		MMC.openDialog({
			title: t('Link a page'),
			body: el('div', { class: 'mmc-form' }, [
				el('div', { class: 'mmc-field' }, [
					el('label', { class: 'mmc-label', for: 'mmc-wikilink-q', text: t('Page') }),
					el('div', { class: 'mmc-picker' }, [chips, input, list])
				])
			]),
			submitLabel: t('Insert link'),
			onSubmit: async function () {
				if (!picked) return;
				var p = store.pages.filter(function (x) { return x.uuid === picked; })[0];
				insert(p ? (p.title || t('Untitled')) : t('Untitled'), picked);
			}
		});
	}

	/* ------------------------------ home ------------------------------ */

	function renderHome() {
		var frag = el('div', { class: 'mmc-dashboard mmc-home' });

		/* PU-03 zone 1: primary actions (full width). */
		var actions = el('div', { class: 'mmc-home__actions', role: 'group', 'aria-label': t('Quick actions') });
		var newPageBtn = el('button', {
			type: 'button', class: 'mmc-btn mmc-btn--primary', id: 'mmc-home-new-page', text: t('New page')
		});
		newPageBtn.addEventListener('click', function () { openPageDialog(); });
		actions.appendChild(newPageBtn);

		var today = store.pages.filter(function (p) {
			return (p.properties && p.properties['daily-note'] === '1')
				|| (p.title || '').indexOf(new Date().toISOString().slice(0, 10)) === 0;
		})[0];
		var todayLink = el('a', {
			class: 'mmc-btn mmc-btn--secondary', id: 'mmc-home-today',
			href: today ? pageHref(today.uuid) : MMC.appBase() + '/'
		}, [icon('calendar', 'mmc-icon--sm'), el('span', { text: today ? t("Open today's note") : t("Today's note") })]);
		actions.appendChild(todayLink);

		var inboxN = inboxCount();
		if (inboxN > 0) {
			var inboxLink = el('a', {
				class: 'mmc-btn mmc-btn--secondary', id: 'mmc-home-inbox',
				href: MMC.appBase() + '/inbox'
			}, [icon('inbox', 'mmc-icon--sm'), el('span', { text: t('Process inbox') }),
				el('span', { class: 'mmc-nav__count', 'aria-label': t('%d waiting').replace('%d', String(inboxN)), text: String(inboxN) })]);
			actions.appendChild(inboxLink);
		}
		frag.appendChild(actions);

		var grid = el('ul', { class: 'mmc-card-grid mmc-card-grid--flat' });
		var search = el('input', {
			class: 'mmc-input mmc-filter-field__control', type: 'search', id: 'mmc-search',
			placeholder: t('Search pages…'), 'aria-label': t('Search pages')
		});
		var results = el('div', { class: 'mmc-dash-results', id: 'mmc-search-results' });
		var deb = null;
		search.addEventListener('input', function () {
			clearTimeout(deb);
			deb = setTimeout(async function () {
				var q = search.value.trim();
				results.innerHTML = '';
				if (q.length < 2) return;
				try {
					var d = await api('/search?q=' + encodeURIComponent(q));
					var ul = el('ul', { class: 'mmc-list-cards' });
					(d.results || d.pages || []).slice(0, 12).forEach(function (r) {
						ul.appendChild(el('li', {}, [el('a', {
							class: 'mmc-list-link', href: pageHref(r.uuid)
						}, [
							el('span', { class: 'mmc-list-link__title', text: r.title || r.uuid }),
							el('span', { class: 'mmc-list-link__meta mmc-muted', text: r.snippet || r.path || '' })
						])]));
					});
					results.appendChild(ul);
					if (!ul.children.length) {
						results.appendChild(el('p', { class: 'mmc-muted', text: t('Nothing matches — create it with “New page”.') }));
					}
				} catch (e) { results.appendChild(el('p', { class: 'mmc-error', text: t('Search failed.') })); }
			}, 250);
		});

		if (!store.notebooks.length) {
			frag.appendChild(el('div', { class: 'mmc-empty-state' }, [
				el('h2', { class: 'mmc-empty-state__title', text: t('Your second brain starts here') }),
				el('p', { class: 'mmc-empty-state__text', text: t('Notebooks hold sections and pages — create one to start writing.') }),
				el('button', {
					type: 'button', class: 'mmc-btn mmc-btn--primary', id: 'mmc-empty-create',
					text: t('Create your first notebook')
				})
			]));
			frag.querySelector('.mmc-empty-state .mmc-btn').addEventListener('click', openNotebookDialog);
		} else {
			/* PU-03 zone 2: Continue (≤8 most recently updated). */
			var recent = store.pages.slice().sort(function (a, b) {
				return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
			}).slice(0, 8);
			if (recent.length) {
				var contList = el('ul', { class: 'mmc-card-grid mmc-card-grid--flat mmc-home__continue' });
				recent.forEach(function (pg) {
					var nb = store.notebooks.filter(function (n) { return n.uuid === pg.notebookUuid; })[0];
					contList.appendChild(el('li', {}, [el('a', {
						class: 'mmc-note-tile' + (nb ? ' mmc-note-color--' + notebookColorOf(nb) : ''), href: pageHref(pg.uuid)
					}, [
						nb ? notebookBadge(nb) : el('span', { hidden: 'hidden' }),
						el('span', { class: 'mmc-note-tile__title', text: pg.title || t('Untitled') }),
						el('span', { class: 'mmc-note-tile__meta', text: ((nb && (nb.title || '')) || '') + (pg.updatedAt ? ' · ' + fmtDate(pg.updatedAt) : '') })
					])]));
				});
				frag.appendChild(el('section', { class: 'mmc-home__zone', 'aria-labelledby': 'mmc-home-continue-h' }, [
					el('h2', { class: 'mmc-home__zone-title', id: 'mmc-home-continue-h', text: t('Continue') }),
					contList
				]));
			}

			/* PU-03 zone 3: Due soon — hidden entirely when empty/failing. */
			var dueMount = el('div', { class: 'mmc-home__due-mount' });
			frag.appendChild(dueMount);
			api('/upcoming').then(function (d) {
				var soon = ((d && d.items) || []).filter(function (i) {
					return i.lane === 'overdue' || i.lane === 'today' || i.lane === 'week';
				});
				if (!soon.length) return;
				var dueList = el('ul', { class: 'mmc-list-cards' });
				soon.slice(0, 8).forEach(function (i) {
					dueList.appendChild(el('li', {}, [el('a', {
						class: 'mmc-list-link', href: pageHref(i.uuid)
					}, [
						el('span', { class: 'mmc-list-link__title', text: i.title || t('Untitled') }),
						el('span', { class: 'mmc-muted', text: fmtDate(i.due) })
					])]));
				});
				dueMount.appendChild(el('section', { class: 'mmc-home__zone mmc-home__due', 'aria-labelledby': 'mmc-home-due-h' }, [
					el('h2', { class: 'mmc-home__zone-title', id: 'mmc-home-due-h', text: t('Due soon') }),
					dueList
				]));
			}).catch(function () { /* zone stays absent — Upcoming surface owns errors */ });

			/* PU-03 zone 4: all notebooks (no silent truncation). */
			var card = el('section', { class: 'mmc-card' }, [
				el('div', { class: 'mmc-card__header' }, [
					el('div', { class: 'mmc-card__header-text' }, [
						el('h2', { class: 'mmc-card__title', text: t('Notebooks') }),
						el('p', { class: 'mmc-card__lead', text: t('Everything you capture lives in a notebook.') })
					])
				]),
				el('div', { class: 'mmc-card__body' }, [search, results, grid])
			]);
			store.notebooks.forEach(function (nb) {
				var nbPageCount = store.pages.filter(function (p) { return p.notebookUuid === nb.uuid; }).length;
				grid.appendChild(el('li', {}, [el('a', {
					class: 'mmc-note-tile mmc-note-color--' + notebookColorOf(nb), href: notebookHref(nb.uuid)
				}, [
					notebookBadge(nb),
					el('span', { class: 'mmc-note-tile__title', text: nb.title || t('Notebook') }),
					el('span', { class: 'mmc-note-tile__meta', text: countNoun(nbPageCount, 'Page', 'pages') + (nb.updatedAt ? ' · ' + fmtDate(nb.updatedAt) : '') })
				])]));
			});
			frag.appendChild(card);
		}
		setChrome(t('Home'), t('Capture notes, link ideas, keep everything in Nextcloud Files.'), [
			{ id: 'mmc-new-notebook-btn', label: t('New notebook'), primary: true, onClick: openNotebookDialog },
			{ id: 'mmc-new-page-btn', label: t('New page'), onClick: function () { openPageDialog(); } },
			{ id: 'mmc-import-btn', label: t('Import note'), onClick: openImportDialog }
		]);
		mount(frag);
	}

	/* ----------------------------- notebook ----------------------------- */

	// Count + noun using the catalog's existing singular/plural entries, so a
	// one-item notebook never reads "1 pages". Zero sections are not worth a
	// vanity counter and are only shown when they exist.
	function countNoun(count, one, many) {
		return String(count) + ' ' + t(count === 1 ? one : many);
	}

	async function renderNotebook(uuid, signal) {
		var nb = store.notebooks.filter(function (n) { return n.uuid === uuid; })[0];
		if (!nb) {
			await loadTree().catch(function () {});
			nb = store.notebooks.filter(function (n) { return n.uuid === uuid; })[0];
		}
		if (!nb) { renderMissing(t('This notebook does not exist or was deleted.')); return; }
		var sections = await loadSections(uuid).catch(function () { return []; });
		var pages = notebookPages(uuid);
		var frag = el('div', { class: 'mmc-notebook-page' });

		frag.appendChild(el('section', { class: 'mmc-card' }, [
			el('div', { class: 'mmc-card__header' }, [
				el('div', { class: 'mmc-card__header-text' }, [
					el('h2', { class: 'mmc-card__title' }, [notebookBadge(nb), el('span', { text: nb.title })]),
					el('p', { class: 'mmc-card__lead mmc-notebook-meta',
						text: countNoun(pages.length, 'Page', 'pages') + (sections.length ? ' · ' + countNoun(sections.length, 'Section', 'sections') : '') })
				])
			])
		]));

		var list = el('ul', { class: 'mmc-list-cards' });
		var any = false;
		sections.forEach(function (s) {
			var sPages = pages.filter(function (p) { return pageSection(nb, p) === s; });
			if (!sPages.length) return;
			any = true;
			sPages.forEach(function (p) {
				list.appendChild(el('li', {}, [el('a', { class: 'mmc-list-link', href: pageHref(p.uuid) }, [
					el('span', { class: 'mmc-list-link__title', text: (s.title ? s.title + ' / ' : '') + (p.title || t('Untitled')) }),
					el('span', { class: 'mmc-list-link__meta mmc-muted', text: p.path || '' })
				])]));
			});
		});
		pages.filter(function (p) { return !pageSection(nb, p); }).forEach(function (p) {
			any = true;
			list.appendChild(el('li', {}, [el('a', { class: 'mmc-list-link', href: pageHref(p.uuid) }, [
				el('span', { class: 'mmc-list-link__title', text: p.title || t('Untitled') }),
				el('span', { class: 'mmc-list-link__meta mmc-muted', text: p.path || '' })
			])]));
		});
		var viewKey = 'mmc-nb-view:' + uuid;
		var view = 'list';
		try { view = localStorage.getItem(viewKey) === 'board' ? 'board' : 'list'; } catch (e) {}
		var listBtn = el('button', {
			type: 'button', class: 'mmc-chip mmc-chip--filter' + (view === 'list' ? ' is-active' : ''),
			text: t('List'), 'aria-pressed': view === 'list' ? 'true' : 'false'
		});
		var boardBtn = el('button', {
			type: 'button', class: 'mmc-chip mmc-chip--filter' + (view === 'board' ? ' is-active' : ''),
			text: t('Board'), 'aria-pressed': view === 'board' ? 'true' : 'false'
		});
		listBtn.addEventListener('click', function () {
			try { localStorage.setItem(viewKey, 'list'); } catch (e) {}
			renderNotebook(uuid, signal);
		});
		boardBtn.addEventListener('click', function () {
			try { localStorage.setItem(viewKey, 'board'); } catch (e) {}
			renderNotebook(uuid, signal);
		});
		var head = el('div', { class: 'mmc-list-head' }, [
			el('h2', { class: 'mmc-list-head__title', text: t('Pages') }),
			el('div', { class: 'mmc-view-toggle', role: 'group', 'aria-label': t('View') }, [listBtn, boardBtn]),
			el('span', { class: 'mmc-list-head__count', text: String(pages.length) })
		]);
		frag.appendChild(head);
		if (view === 'board' && window.MMCBoard) {
			frag.appendChild(MMCBoard.render({
				pages: pages,
				open: function (u) { guardedNavigate({ view: 'page', uuid: u }); },
				onMoved: function () {}
			}));
		} else {
			frag.appendChild(list);
		}
		if (!any) {
			frag.appendChild(el('div', { class: 'mmc-empty-state' }, [
				el('h3', { class: 'mmc-empty-state__title', text: t('Empty notebook') }),
				el('p', { class: 'mmc-empty-state__text', text: t('Add your first page — it opens ready to type.') }),
				el('button', { type: 'button', class: 'mmc-btn mmc-btn--primary', text: t('New page') })
			]));
			frag.lastChild.querySelector('.mmc-btn').addEventListener('click', function () { openPageDialog(uuid); });
		}
		setChrome(nb.title, '', [
			{ id: 'mmc-notebook-new-page', label: t('New page'), primary: true, onClick: function () { openPageDialog(uuid); } },
			{ id: 'mmc-notebook-new-section', label: t('New section'), onClick: function () { openSectionDialog(uuid); } },
			{ id: 'mmc-notebook-color-icon', label: t('Color and icon'), onClick: function () { openNotebookStyleDialog(nb); } },
			{ id: 'mmc-rename-notebook', label: t('Rename'), onClick: function () { renameNotebook(nb); } },
			{ id: 'mmc-delete-notebook', label: t('Delete'), danger: true, onClick: function () { deleteNotebook(nb); } }
		]);
		mount(frag);
		announce(nb.title + ' — ' + countNoun(pages.length, 'Page', 'pages'));
	}

	/* --------------------------- inbox triage (DD-02) --------------------------- */

	var inboxState = null; // {inbox, queue, idx, processed, revision}

	function inboxNotebook() {
		return store.notebooks.filter(function (n) { return (n.title || '') === 'Inbox'; })[0] || null;
	}
	// Untriaged = inbox page without the `triaged` property flag. Tag is a
	// terminal decision: it sets tags + the flag, so the chip drains to 0.
	function inboxQueue(nbUuid) {
		return notebookPages(nbUuid)
			.filter(function (p) { return !p.properties || p.properties.triaged !== '1'; })
			.sort(function (a, b) { return String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')); });
	}
	function inboxCount() {
		var inbox = inboxNotebook();
		return inbox ? inboxQueue(inbox.uuid).length : 0;
	}
	// Count chip on the "Process inbox" nav item — hidden when zero.
	function updateInboxChip() {
		var link = navBody && navBody.querySelector('a[href$="/inbox"]');
		if (!link) return;
		var chip = link.querySelector('.mmc-nav__count');
		var n = inboxCount();
		if (!n) { if (chip) chip.remove(); return; }
		if (!chip) {
			chip = el('span', { class: 'mmc-nav__count' });
			link.appendChild(chip);
		}
		chip.textContent = String(n);
	}

	async function renderInbox(signal) {
		var inbox = inboxNotebook();
		if (!inbox) {
			setChrome(t('Process inbox'), '', [
				{ id: 'mmc-inbox-home', label: t('Back to Home'), primary: true, onClick: function () { guardedNavigate({ view: 'home' }); } }
			]);
			mount(el('div', { class: 'mmc-empty-state' }, [
				el('h2', { class: 'mmc-empty-state__title', text: t('No inbox yet') }),
				el('p', { class: 'mmc-empty-state__text', text: t('Pages captured from the mobile app or the web clipper land in a notebook called Inbox.') }),
				el('a', { class: 'mmc-btn mmc-btn--primary', href: MMC.appBase() + '/', text: t('Back to Home') })
			]));
			return;
		}
		var queue = inboxQueue(inbox.uuid);
		inboxState = { inbox: inbox, queue: queue, idx: 0, processed: 0 };
		renderInboxItem(signal);
	}

	function inboxPreview(doc) {
		var parts = [];
		((doc && doc.page && doc.page.objects) || []).forEach(function (o) {
			var blocks = (o.data && (o.data.blocks || o.data.items)) || [];
			blocks.forEach(function (b) {
				var txt = (b.runs || []).map(function (r) { return r.text || ''; }).join('').trim();
				if (txt) parts.push(txt);
			});
		});
		return parts.join('\n').slice(0, 800);
	}

	async function renderInboxItem(signal) {
		var st = inboxState;
		if (!st) return;
		if (st.idx >= st.queue.length) {
			setChrome(t('Process inbox'), '', [
				{ id: 'mmc-inbox-home', label: t('Back to Home'), primary: true, onClick: function () { guardedNavigate({ view: 'home' }); } }
			]);
			mount(el('div', { class: 'mmc-empty-state' }, [
				el('h2', { class: 'mmc-empty-state__title', text: t('Inbox zero') }),
				el('p', {
					class: 'mmc-empty-state__text',
					text: st.processed === 0
						? t('Nothing was waiting — your inbox is already empty.')
						: n('Done — %d page processed.', 'Done — %d pages processed.', st.processed).replace('%d', String(st.processed))
				}),
				el('a', { class: 'mmc-btn mmc-btn--primary', href: MMC.appBase() + '/', text: t('Back to Home') })
			]));
			announce(t('Inbox processed.'));
			return;
		}
		var page = st.queue[st.idx];
		var frag = el('div', { class: 'mmc-triage' });
		var preview = el('div', { class: 'mmc-triage__preview' }, [el('p', { class: 'mmc-muted', text: t('Loading…') })]);
		frag.appendChild(el('p', { class: 'mmc-triage__progress mmc-muted', text: t('Page %d of %d').replace('%d', String(st.idx + 1)).replace('%d', String(st.queue.length)) }));
		frag.appendChild(el('section', { class: 'mmc-card' }, [
			el('div', { class: 'mmc-card__header' }, [
				el('div', { class: 'mmc-card__header-text' }, [
					el('h2', { class: 'mmc-card__title' }, [el('a', { href: pageHref(page.uuid), text: page.title || t('Untitled') })]),
					el('p', { class: 'mmc-card__lead', text: t('Updated') + ' ' + fmtDate(page.updatedAt) + (page.tags && page.tags.length ? ' · ' + page.tags.join(', ') : '') })
				])
			]),
			preview
		]));
		var btn = function (id, label, cls, key, fn) {
			var b = el('button', { type: 'button', class: 'mmc-btn ' + cls, id: id, text: label + ' (' + key + ')' });
			b.addEventListener('click', fn);
			return b;
		};
		frag.appendChild(el('div', { class: 'mmc-triage__actions', role: 'group', 'aria-label': t('Triage actions') }, [
			btn('mmc-triage-file', t('File to…'), 'mmc-btn--primary', 'F', function () { inboxFile(page); }),
			btn('mmc-triage-tag', t('Tag'), 'mmc-btn--secondary', 'T', function () { inboxTag(page); }),
			btn('mmc-triage-skip', t('Skip'), 'mmc-btn--secondary', 'S', function () { inboxState.idx++; renderInboxItem(); }),
			btn('mmc-triage-trash', t('Trash'), 'mmc-btn--secondary mmc-btn--danger', 'D', function () { inboxTrash(page); })
		]));
		setChrome(t('Process inbox'), t('File, tag, or clear captured pages — one at a time.'), [
			{ id: 'mmc-inbox-open', label: t('Open page'), onClick: function () { guardedNavigate({ view: 'page', uuid: page.uuid }); } }
		]);
		mount(frag);

		try {
			var data = await api('/pages/' + encodeURIComponent(page.uuid) + '/state', { signal: signal });
			if (signal && signal.aborted) return;
			st.revision = data.revision || 0;
			var text = inboxPreview(data.document);
			preview.innerHTML = '';
			preview.appendChild(el('div', { class: 'mmc-card__body' }, [
				text
					? el('pre', { class: 'mmc-triage__text', text: text })
					: el('p', { class: 'mmc-muted', text: t('Empty page — no text content.') })
			]));
		} catch (e) {
			if (e && e.name === 'AbortError') return;
			if (e && e.status === 404) {
				// Deleted elsewhere mid-triage — one-line notice, then move on.
				toast('error', t('That page no longer exists — skipped.'));
				await inboxAdvance(false);
				return;
			}
			preview.innerHTML = '';
			var triRetry = el('button', { type: 'button', class: 'mmc-btn mmc-btn--secondary', id: 'mmc-triage-retry', text: t('Retry') });
			triRetry.addEventListener('click', function () { renderInboxItem(); });
			preview.appendChild(el('div', { class: 'mmc-card__body' }, [
				el('p', { class: 'mmc-error', text: t('Could not load this page — try again or skip it.') }),
				triRetry
			]));
		}
	}

	async function inboxAdvance(processed) {
		if (processed) inboxState.processed++;
		inboxState.idx++;
		await refreshTree();
		renderInboxItem();
		updateInboxChip();
	}

	function inboxFile(page) {
		var nbSel = notebookSelect('mmc-triage-notebook');
		for (var i = nbSel.options.length - 1; i >= 0; i--) {
			if (nbSel.options[i].value === inboxState.inbox.uuid) nbSel.remove(i);
		}
		var secSel = sectionSelect('mmc-triage-section');
		var hint = el('p', { class: 'mmc-field-hint', id: 'mmc-triage-sec-hint' });
		nbSel.addEventListener('change', async function () {
			secSel.innerHTML = '';
			hint.textContent = '';
			var sections = await loadSections(nbSel.value).catch(function () { return []; });
			// Sections the user cannot create pages in are filtered out —
			// never offered, never post-denied.
			sections = sections.filter(function (s) { return s.canCreate !== false; });
			sections.forEach(function (s) { secSel.appendChild(new Option(s.title, s.uuid)); });
			if (!sections.length) hint.textContent = t('This notebook has no writable sections yet — pick another one.');
		});
		MMC.openDialog({
			title: t('File page'),
			body: el('div', { class: 'mmc-form' }, [
				field(t('Notebook'), nbSel),
				field(t('Section'), secSel), hint
			]),
			submitLabel: t('Move'),
			onOpen: function () { nbSel.dispatchEvent(new Event('change')); },
			onSubmit: async function (fd) {
				var sec = String(fd.get('sectionUuid') || '');
				if (!sec) { toast('error', t('Pick a section to file into.')); return false; }
				await api('/pages/' + encodeURIComponent(page.uuid) + '/move', {
					method: 'POST', json: { targetSectionUuid: sec }
				});
				toast('success', t('Page filed.'));
				await inboxAdvance(true);
			}
		});
	}

	// Design-system chips editor for the Tag decision.
	function tagChipsEditor(initial) {
		var tags = (initial || []).slice();
		var wrap = el('div', { class: 'mmc-chips' });
		var list = el('div', { class: 'mmc-chips__list' });
		var input = el('input', {
			class: 'mmc-input mmc-chips__input', type: 'text',
			placeholder: t('Add tag…'), 'aria-label': t('Add tag'), maxlength: '64'
		});
		function redraw() {
			list.innerHTML = '';
			tags.forEach(function (tag, i) {
				var chip = el('span', { class: 'mmc-chip' }, [
					el('span', { class: 'mmc-chip__label', text: tag }),
					el('button', { type: 'button', class: 'mmc-chip__x', 'aria-label': t('Remove tag'), text: '×' })
				]);
				chip.querySelector('.mmc-chip__x').addEventListener('click', function () {
					tags.splice(i, 1); redraw(); input.focus();
				});
				list.appendChild(chip);
			});
		}
		function commit() {
			var v = input.value.trim().replace(/,+$/, '');
			if (v && tags.indexOf(v) === -1) { tags.push(v); redraw(); }
			input.value = '';
		}
		input.addEventListener('keydown', function (e) {
			if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); e.stopPropagation(); commit(); }
			else if (e.key === 'Backspace' && input.value === '' && tags.length) { tags.pop(); redraw(); }
		});
		input.addEventListener('blur', commit);
		redraw();
		wrap.appendChild(list);
		wrap.appendChild(input);
		return { el: wrap, tags: function () { commit(); return tags.slice(); }, input: input };
	}

	function inboxTag(page) {
		var editor = tagChipsEditor(page.tags || []);
		MMC.openDialog({
			title: t('Tag page'),
			body: el('div', { class: 'mmc-form' }, [
				field(t('Tags'), editor.el, t('Press Enter to add each tag.'))
			]),
			submitLabel: t('Tag'),
			onOpen: function () { editor.input.focus(); },
			onSubmit: async function () {
				var tags = editor.tags();
				var cur = (page.tags || []);
				var rev = inboxState.revision;
				if (rev === undefined || rev === null) {
					var st = await api('/pages/' + encodeURIComponent(page.uuid) + '/state');
					rev = st.revision || 0;
				}
				var meta = { opUuid: uid(), type: 'page_meta_update' };
				if (JSON.stringify(tags) !== JSON.stringify(cur)) meta.tags = tags;
				var props = Object.assign({}, page.properties || {}, { triaged: '1' });
				if (JSON.stringify(props) !== JSON.stringify(page.properties || {})) meta.properties = props;
				await api('/pages/' + encodeURIComponent(page.uuid) + '/operations', {
					method: 'POST',
					json: { batchUuid: uid(), baseRevision: rev, ops: [meta] }
				});
				page.tags = tags;
				page.properties = props;
				toast('success', t('Tagged.'));
				await inboxAdvance(true);
			}
		});
	}

	function inboxTrash(page) {
		MMC.confirmDialog(t('Delete page'),
			t('Delete "%s"? This cannot be undone.').replace('%s', page.title || t('Untitled')),
			{ confirmLabel: t('Delete'), danger: true }).then(async function (ok) {
			if (!ok) return;
			try {
				await api('/pages/' + encodeURIComponent(page.uuid), { method: 'DELETE' });
				toast('success', t('Page deleted.'));
				await inboxAdvance(true);
			} catch (e) { MMC.handleError(e); }
		});
	}

	// Single-key triage: F file, T tag, S skip, D trash — only while the
	// inbox view is active and no dialog/input has focus.
	document.addEventListener('keydown', function (e) {
		if (!inboxState || store.route.view !== 'inbox' || inboxState.idx >= inboxState.queue.length) return;
		if (document.querySelector('dialog[open]')) return;
		var tgt = e.target;
		if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) return;
		var k = e.key.toLowerCase();
		var page = inboxState.queue[inboxState.idx];
		if (k === 'f') { e.preventDefault(); inboxFile(page); }
		else if (k === 't') { e.preventDefault(); inboxTag(page); }
		else if (k === 's' || k === 'arrowright') { e.preventDefault(); inboxState.idx++; renderInboxItem(); }
		else if (k === 'd' || k === 'delete') { e.preventDefault(); inboxTrash(page); }
	});

	/* --------------------------- Upcoming (DD-03) ---------------------------
	 * Lanes over the property-index read: overdue / today / this week /
	 * later. Cards open their page; the empty state is one sentence. */

	var UPCOMING_LANES = [
		['overdue', t('Overdue')],
		['today', t('Today')],
		['week', t('This week')],
		['later', t('Later')]
	];


	async function renderUpcoming(signal) {
		setChrome(t('Upcoming'), t('Add a "due" date in a page\'s properties to see it here.'), []);
		var frag = el('div', { class: 'mmc-upcoming mmc-upcoming--loading' });
		// PU-04 skeleton while loading (never a dead-end sentence).
		var skel = el('div', { class: 'mmc-upcoming__skeleton', 'aria-busy': 'true', 'aria-label': t('Loading upcoming pages') }, [
			el('div', { class: 'mmc-skeleton-card' }), el('div', { class: 'mmc-skeleton-card' }), el('div', { class: 'mmc-skeleton-card' })
		]);
		frag.appendChild(skel);
		mount(frag);
		var items = [], skipped = 0;
		try {
			var data = await api('/upcoming', { signal: signal });
			if (signal && signal.aborted) return;
			items = (data && data.items) || [];
			skipped = parseInt((data && data.skipped) || 0, 10) || 0;
		} catch (e) {
			if (e && e.name === 'AbortError') return;
			frag.innerHTML = '';
			frag.classList.remove('mmc-upcoming--loading');
			var retryBtn = el('button', { type: 'button', class: 'mmc-btn mmc-btn--primary', id: 'mmc-upcoming-retry', text: t('Retry') });
			retryBtn.addEventListener('click', function () { renderUpcoming(signal); });
			var report = el('a', { class: 'mmc-btn mmc-btn--secondary', href: 'mailto:?subject=' + encodeURIComponent(t('MemoCheck: upcoming pages failed to load')), text: t('Report this problem') });
			frag.appendChild(el('div', { class: 'mmc-callout mmc-callout--error', role: 'alert' }, [
				el('p', { text: t('Could not load upcoming pages.') }),
				el('p', { class: 'mmc-field-hint', text: t('Your connection or the server didn\'t answer.') }),
				retryBtn, report
			]));
			return;
		}
		frag.innerHTML = '';
		frag.classList.remove('mmc-upcoming--loading');
		if (skipped > 0) {
			frag.appendChild(el('p', { class: 'mmc-muted mmc-upcoming__skipped', role: 'status',
				text: n('%d page couldn\'t be loaded and is not shown.', '%d pages couldn\'t be loaded and are not shown.', skipped).replace('%d', String(skipped)) }));
		}
		if (!items.length) {
			var dueBtn = el('button', { type: 'button', class: 'mmc-btn mmc-btn--primary', id: 'mmc-upcoming-add-due', text: t('Add a due date to a page') });
			dueBtn.addEventListener('click', function () { openDuePickerDialog(); });
			frag.appendChild(el('div', { class: 'mmc-empty-state' }, [
				el('h2', { class: 'mmc-empty-state__title', text: t('Nothing is due') }),
				el('p', { class: 'mmc-empty-state__text', text: t('When a page carries a "due" date it shows up here.') }),
				dueBtn
			]));
			return;
		}
		UPCOMING_LANES.forEach(function (lane) {
			var inLane = items.filter(function (i) { return i.lane === lane[0]; });
			if (!inLane.length) return;
			var cards = el('ul', { class: 'mmc-list-cards mmc-upcoming__cards' });
			inLane.forEach(function (i) {
				var nb = store.notebooks.filter(function (n) { return n.uuid === i.notebookUuid; })[0];
				var cardKids = [
					el('span', { class: 'mmc-list-link__title', text: i.title || t('Untitled') }),
					el('span', { class: 'mmc-muted', text: fmtDate(i.due) + (nb ? ' · ' + nb.title : '') })
				];
				// PU-12c: Send-to… on due cards (Calendar only on web cards).
				var hasCal = MMC.boot && MMC.boot.features && MMC.boot.features.calendar;
				var hasTasks = MMC.boot && MMC.boot.features && MMC.boot.features.tasks;
				if (hasCal || hasTasks) {
					var sendBtn = el('button', { type: 'button', class: 'mmc-btn mmc-btn--secondary mmc-upcoming__send', 'aria-haspopup': 'menu', text: t('Send to…') });
					sendBtn.addEventListener('click', function (ev) {
						ev.preventDefault(); ev.stopPropagation();
						menuFor(sendBtn, sendToItems(i.uuid, i.due));
					});
					cardKids.push(sendBtn);
				}
				cards.appendChild(el('li', {}, [el('a', {
					class: 'mmc-list-link', href: pageHref(i.uuid),
					'data-due': i.due
				}, cardKids)]));
			});
			frag.appendChild(el('section', { class: 'mmc-upcoming__lane mmc-upcoming__lane--' + lane[0], 'aria-labelledby': 'mmc-lane-' + lane[0] }, [
				el('h2', { class: 'mmc-upcoming__lane-title', id: 'mmc-lane-' + lane[0], text: lane[1] }),
				cards
			]));
		});
	}

	// PU-04 (BQ-4): permission-filtered due-date picker. Server filters
	// writable pages (?writable=1); write goes through page_meta_update.
	function openDuePickerDialog() {
		var input = el('input', {
			class: 'mmc-input', type: 'text', id: 'mmc-due-q',
			role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'mmc-due-list',
			'aria-autocomplete': 'list', autocomplete: 'off', placeholder: t('Search pages…')
		});
		var chips = el('div', { class: 'mmc-picker__chips' });
		var list = el('ul', { class: 'mmc-picker__results', id: 'mmc-due-list', role: 'listbox' });
		var dateInput = el('input', { class: 'mmc-input', type: 'date', id: 'mmc-due-date' });
		try { dateInput.value = MMC.todayYmd ? MMC.todayYmd() : new Date().toISOString().slice(0, 10); } catch (e) {}
		var picked = null;
		MMC.initPicker({
			input: input, results: list, chips: chips,
			search: function (term, signal) {
				return api('/pages/picker?q=' + encodeURIComponent(term || '') + '&writable=1', { signal: signal })
					.then(function (d) {
						return (d.pages || []).slice(0, 8).map(function (pg) {
							return { id: pg.uuid, label: pg.title || t('Untitled'), hint: pg.path || '' };
						});
					});
			},
			onChange: function (ids) { picked = ids[0] || null; },
			emptyText: t('No writable pages found.')
		});
		MMC.openDialog({
			title: t('Add a due date to a page'),
			body: el('div', { class: 'mmc-form' }, [
				el('div', { class: 'mmc-field' }, [
					el('label', { class: 'mmc-label', for: 'mmc-due-q', text: t('Page') }),
					el('div', { class: 'mmc-picker' }, [chips, input, list])
				]),
				el('div', { class: 'mmc-field' }, [
					el('label', { class: 'mmc-label', for: 'mmc-due-date', text: t('Due date') }),
					dateInput
				])
			]),
			submitLabel: t('Set due date'),
			onSubmit: async function () {
				if (!picked) { toast('error', t('Choose a page first.')); return false; }
				var due = dateInput.value;
				if (!due) { toast('error', t('Choose a due date.')); return false; }
				var pg = (store.pages || []).filter(function (x) { return x.uuid === picked; })[0] || { properties: {} };
				var st = await api('/pages/' + encodeURIComponent(picked) + '/state');
				var props = Object.assign({}, pg.properties || {}, { due: due });
				await api('/pages/' + encodeURIComponent(picked) + '/operations', {
					method: 'POST',
					json: { batchUuid: uid(), baseRevision: st.revision || 0, ops: [{ opUuid: uid(), type: 'page_meta_update', properties: props }] }
				});
				if (pg) pg.properties = props;
				toast('success', t('Due date set.'));
				renderUpcoming();
			}
		});
	}

	// PU-12c: "Send to…" items shared by page actions + Upcoming cards.
	function sendToItems(pageUuid, due) {
		var items = [];
		var feats = (MMC.boot && MMC.boot.features) || {};
		var duePage = due || null;
		if (!duePage) {
			var row = (store.pages || []).filter(function (x) { return x.uuid === pageUuid; })[0];
			duePage = row && row.properties && row.properties.due ? String(row.properties.due) : null;
			if (!duePage && store.editor && store.editor.uuid === pageUuid && store.editor.doc) {
				var pr = store.editor.doc.page && store.editor.doc.page.properties;
				duePage = pr && pr.due ? String(pr.due) : null;
			}
		}
		if (feats.tasks) {
			items.push({ icon: 'check', label: t('Send to Tasks'), onClick: async function () {
				try { await api('/pages/' + encodeURIComponent(pageUuid) + '/task', { method: 'POST', json: {} }); toast('success', t('Task created in Tasks.')); }
				catch (e) { MMC.handleError(e); }
			} });
		}
		if (feats.calendar) {
			if (duePage) {
				items.push({ icon: 'calendar', label: t('Add to Calendar'), onClick: function () { sendPageToCalendarFlow(pageUuid); } });
			} else {
				items.push({ icon: 'calendar', label: t('Add to Calendar'), disabled: true, disabledReason: t('Add a due date first') });
			}
		}
		return items;
	}

	async function sendPageToCalendarFlow(pageUuid) {
		try {
			var res = await api('/pages/' + encodeURIComponent(pageUuid) + '/calendar', { method: 'POST', json: {} });
			if (res && res.needCalendarChoice && res.calendars && res.calendars.length) {
				openCalendarPickerDialog(pageUuid, res.calendars);
				return;
			}
			toast('success', res && res.alreadyLinked ? t('Already in your calendar.') : t('Added to calendar.'));
		} catch (e) {
			// needCalendarChoice may surface as an ApiError body on non-2xx in some stacks.
			var body = e && e.body;
			if (body && body.needCalendarChoice && body.calendars) { openCalendarPickerDialog(pageUuid, body.calendars); return; }
			MMC.handleError(e);
		}
	}

	function openCalendarPickerDialog(pageUuid, calendars) {
		var bodyKids = [el('p', { class: 'mmc-field-hint', text: t('Choose a calendar.') })];
		var radios = [];
		calendars.forEach(function (c, idx) {
			var rid = 'mmc-cal-' + idx;
			var radio = el('input', { type: 'radio', name: 'mmc-calendar', id: rid, value: c.id });
			if (idx === 0) radio.checked = true;
			radios.push(radio);
			bodyKids.push(el('label', { class: 'mmc-label', for: rid, text: c.label || c.id }, [radio]));
		});
		MMC.openDialog({
			title: t('Add to Calendar'),
			body: el('div', { class: 'mmc-form' }, bodyKids),
			submitLabel: t('Add to Calendar'),
			onSubmit: async function () {
				var sel = radios.filter(function (r) { return r.checked; })[0];
				if (!sel) return false;
				var res = await api('/pages/' + encodeURIComponent(pageUuid) + '/calendar', { method: 'POST', json: { calendarId: sel.value } });
				toast('success', res && res.alreadyLinked ? t('Already in your calendar.') : t('Added to calendar.'));
			}
		});
	}

	/* --------------------------- block editor --------------------------- */

	function describeObject(obj) {
		var d = (obj && obj.data) || {};
		switch (obj && obj.type) {
			case 'text': return t('Text block');
			case 'checklist': return t('Checklist');
			case 'attachment': return d.displayName || t('Attachment');
			case 'file-link': case 'filelink': return d.displayName || t('Linked file');
			case 'ink': return t('Ink drawing');
			case 'refcard': return d.displayLabel || t('Reference card');
			case 'audio': return d.displayName || t('Audio');
			case 'image': return d.displayName || t('Image');
			default: return (obj && obj.type) || '';
		}
	}

	function docObjects(doc) {
		return (((doc && doc.page && doc.page.objects) || []))
			.filter(function (o) { return !o.deleted; });
	}

	function setStatus(msg) {
		var s = document.getElementById('mmc-ed-status');
		if (s) s.textContent = msg;
	}

	function markDirty() {
		var ed = store.editor;
		if (!ed || ed.readOnly || !ed.doc) return;
		ed.dirty = true;
		setStatus(t('Unsaved changes…'));
		clearTimeout(ed.timer);
		ed.timer = setTimeout(saveEditor, 1200);
	}

	/* -------- undo/redo (FM-04): page-session snapshot stack --------
	 * Snapshots capture the effective state (serialized DOM + meta +
	 * object array) before a mutation; restore re-renders the block
	 * host and marks dirty, so every undo travels through the normal
	 * ops pipeline as fresh ops — history is never rewritten.
	 * Cap: 200 entries or ~25 MiB of JSON, whichever hits first. */

	var UNDO_MAX = 200;
	var UNDO_MAX_BYTES = 25 * 1024 * 1024;

	function snapshotState() {
		var ed = store.editor;
		var titleEl = document.getElementById('mmc-ed-title');
		var tagsEl = document.getElementById('mmc-ed-tags');
		var propsEl = document.getElementById('mmc-ed-props');
		var staged = ed.deletedObjects || [];
		var objects = (ed.doc.page.objects || []).map(function (o) {
			var copy = JSON.parse(JSON.stringify(o));
			if (ed.shellUuids && ed.shellUuids[o.uuid]) copy._shell = true;
			if (staged.indexOf(o.uuid) !== -1) {
				copy._staged = true;
				return copy;
			}
			var ser = serializeObject(o);
			var pend = ed.pendingPayload && ed.pendingPayload[o.uuid];
			if (pend) copy.data = JSON.parse(JSON.stringify(pend));
			else if (ser !== null) copy.data = ser;
			return copy;
		});
		var snap = {
			title: titleEl ? titleEl.value : (ed.doc.page.title || ''),
			tags: tagsEl ? tagsEl.value : '',
			props: propsEl ? propsEl.value : '',
			objects: objects,
			reordered: !!ed.reordered,
			canvasBg: ed.canvasBg || 'blank',
			inkJournal: (ed.inkJournal || []).slice()
		};
		snap._bytes = JSON.stringify(snap).length;
		return snap;
	}

	function rerenderBlocks() {
		var ed = store.editor;
		var host = ed.blockHost;
		if (!host) return;
		var focusKey = document.activeElement && document.activeElement.getAttribute
			? document.activeElement.getAttribute('data-block') : null;
		if (ed.canvasCtl) {
			ed.canvasCtl.render();
		} else {
			host.innerHTML = '';
			docObjects(ed.doc).forEach(function (obj) {
				if ((ed.deletedObjects || []).indexOf(obj.uuid) !== -1) return;
				renderObjectContent(host, obj);
			});
		}
		if (focusKey) {
			var tgt = host.querySelector('.mmc-block[data-block="' + focusKey + '"]');
			if (tgt) focusBlock(tgt, false);
		}
	}

	function restoreSnapshot(snap) {
		var ed = store.editor;
		if (!ed) return;
		ed.doc.page.objects = snap.objects.map(function (o) {
			var copy = JSON.parse(JSON.stringify(o));
			delete copy._staged;
			delete copy._shell;
			return copy;
		});
		ed.doc.page.title = snap.title;
		ed.deletedObjects = snap.objects
			.filter(function (o) { return o._staged; })
			.map(function (o) { return o.uuid; });
		ed.shellUuids = {};
		snap.objects.forEach(function (o) { if (o._shell) ed.shellUuids[o.uuid] = true; });
		ed.pendingPayload = {};
		ed.reordered = !!snap.reordered;
		ed.canvasBg = snap.canvasBg || 'blank';
		ed.inkJournal = (snap.inkJournal || []).slice();
		if (ed.canvasCtl) ed.canvasCtl.applyBackground();
		var titleEl = document.getElementById('mmc-ed-title');
		if (titleEl) titleEl.value = snap.title;
		var tagsEl = document.getElementById('mmc-ed-tags');
		if (tagsEl) tagsEl.value = snap.tags;
		var propsEl = document.getElementById('mmc-ed-props');
		if (propsEl) propsEl.value = snap.props;
		rerenderBlocks();
		markDirty();
		updateUndoBar();
	}

	function pushSnapshot(snap) {
		var ed = store.editor;
		if (!ed || ed.readOnly) return;
		ed.undoStack = ed.undoStack || [];
		ed.redoStack = [];
		ed.undoStack.push(snap);
		while (ed.undoStack.length > UNDO_MAX) ed.undoStack.shift();
		var bytes = 0, cut = -1;
		for (var i = ed.undoStack.length - 1; i >= 0; i--) {
			bytes += ed.undoStack[i]._bytes || JSON.stringify(ed.undoStack[i]).length;
			if (bytes > UNDO_MAX_BYTES) { cut = i; break; }
		}
		if (cut >= 0) ed.undoStack = ed.undoStack.slice(cut + 1);
		updateUndoBar();
	}
	function pushUndo() { pushSnapshot(snapshotState()); }

	// Typing groups into one undo step per ~1.5s burst; beforeinput fires
	// before the DOM mutates so the snapshot holds the pre-edit state.
	function coalescedUndo() {
		var ed = store.editor;
		if (!ed || ed.readOnly) return;
		if (!ed._coalOpen) { pushUndo(); ed._coalOpen = true; }
		clearTimeout(ed._coalTimer);
		ed._coalTimer = setTimeout(function () { ed._coalOpen = false; }, 1500);
	}

	function undoEdit() {
		var ed = store.editor;
		if (!ed || ed.readOnly || !ed.undoStack || !ed.undoStack.length) return;
		ed.redoStack = ed.redoStack || [];
		ed.redoStack.push(snapshotState());
		restoreSnapshot(ed.undoStack.pop());
		announce(t('Undone'));
	}
	function redoEdit() {
		var ed = store.editor;
		if (!ed || ed.readOnly || !ed.redoStack || !ed.redoStack.length) return;
		ed.undoStack.push(snapshotState());
		restoreSnapshot(ed.redoStack.pop());
		announce(t('Redone'));
	}
	function clearHistory(msg) {
		var ed = store.editor;
		if (!ed) return;
		ed.undoStack = [];
		ed.redoStack = [];
		updateUndoBar();
		if (msg) toast('error', msg);
	}

	function updateUndoBar() {
		var ed = store.editor;
		var u = document.getElementById('mmc-undo-btn');
		var r = document.getElementById('mmc-redo-btn');
		if (u) u.disabled = !ed || !ed.undoStack || !ed.undoStack.length;
		if (r) r.disabled = !ed || !ed.redoStack || !ed.redoStack.length;
	}

	function editorKeys(e) {
		if (!(e.ctrlKey || e.metaKey)) return;
		var k = e.key.toLowerCase();
		if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoEdit(); }
		else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redoEdit(); }
	}
	// Undo must also work when re-rendering dropped focus to <body>.
	document.addEventListener('keydown', function (e) {
		if (!store.editor || store.editor.readOnly) return;
		if (document.querySelector('dialog[open]')) return;
		editorKeys(e);
	});

	/* -------- table structure ops (row/column add/remove) --------
	 * Structural edits stage into ed.pendingPayload[obj.uuid] — the
	 * serialize path diffs against obj.data so the change ships as an
	 * object_payload_update op through the normal pipeline. */
	function tableStructure(obj, action) {
		var ed = store.editor;
		if (!ed || ed.readOnly) return;
		var rowEl = ed.blockHost.querySelector('.mmc-block[data-obj="' + obj.uuid + '"]');
		var base = (ed.pendingPayload && ed.pendingPayload[obj.uuid])
			? ed.pendingPayload[obj.uuid] : obj.data;
		var d = JSON.parse(JSON.stringify(base || {}));
		d.cells = d.cells || [];
		var rows = d.rows || d.cells.length || 0;
		var cols = d.cols || (d.cells[0] ? d.cells[0].length : 0) || 0;
		var fc = (rowEl && rowEl._focusCell) || { r: Math.max(0, rows - 1), c: Math.max(0, cols - 1) };
		var blank = function () {
			return { cellId: bid(), blocks: [{ blockId: bid(), kind: 'paragraph', indent: 0, runs: [{ text: '', marks: {} }] }] };
		};
		var blankRow = function (n) { var r = []; for (var i = 0; i < n; i++) r.push(blank()); return r; };
		if (action === 'header') {
			d.headerRow = !d.headerRow;
		} else if (action === 'row-above' || action === 'row-below') {
			d.cells.splice(action === 'row-above' ? fc.r : fc.r + 1, 0, blankRow(cols));
		} else if (action === 'col-left' || action === 'col-right') {
			d.cells.forEach(function (r) { r.splice(action === 'col-left' ? fc.c : fc.c + 1, 0, blank()); });
		} else if (action === 'row-del' || action === 'col-del') {
			if ((action === 'row-del' && rows <= 1) || (action === 'col-del' && cols <= 1)) {
				toast('error', t('A table needs at least one row and one column.'));
				return;
			}
			if (action === 'row-del') d.cells.splice(fc.r, 1);
			else d.cells.forEach(function (r) { r.splice(fc.c, 1); });
		}
		d.rows = d.cells.length;
		d.cols = d.cells[0] ? d.cells[0].length : 0;
		pushUndo();
		// Fold unsaved cell edits from the DOM into the staged payload
		// before the row re-renders, so typed text survives restructure.
		if (rowEl) {
			rowEl.querySelectorAll('.mmc-table__cell[data-cell]').forEach(function (cellEl) {
				var rc = cellEl.getAttribute('data-cell').split(':');
				var cell = d.cells[+rc[0]] && d.cells[+rc[0]][+rc[1]];
				if (cell && cellEl.getAttribute('data-dirty') === '1') {
					var b0 = (cell.blocks || [])[0] || { blockId: bid(), kind: 'paragraph', indent: 0 };
					b0.runs = domToRuns(cellEl);
					cell.blocks = [b0].concat((cell.blocks || []).slice(1));
				}
			});
		}
		ed.pendingPayload = ed.pendingPayload || {};
		ed.pendingPayload[obj.uuid] = d;
		if (rowEl && window.MMCEmbeds) {
			var renderObj = Object.assign({}, obj, { data: d });
			var nr = MMCEmbeds.objectRow(renderObj, embedCtx(rowEl));
			if (nr) rowEl.replaceWith(nr);
		}
		markDirty();
	}

	function serializeObject(obj) {
		var ed = store.editor;
		var rows = ed.blockHost.querySelectorAll('.mmc-block[data-obj="' + obj.uuid + '"]');
		if (obj.type === 'text') {
			var blocks = [];
			rows.forEach(function (row) {
				var kind = row.getAttribute('data-kind') || 'paragraph';
				var textEl = row.querySelector('.mmc-block__ed');
				var orig = (obj.data.blocks || []).filter(function (b) {
					return b.blockId === row.getAttribute('data-block');
				})[0];
				var b = {
					blockId: row.getAttribute('data-block'),
					kind: kind,
					indent: parseInt(row.getAttribute('data-indent') || '0', 10) || 0,
					runs: (orig && row.getAttribute('data-dirty') !== '1')
						? orig.runs
						: (textEl ? domToRuns(textEl) : [{ text: '', marks: {} }])
				};
				var icon = row.getAttribute('data-icon');
				if (icon) b.icon = icon;
				if (row.getAttribute('data-collapsed') === '1') b.collapsed = true;
				blocks.push(b);
			});
			return { blocks: blocks };
		}
		if (obj.type === 'checklist') {
			var items = [];
			rows.forEach(function (row) {
				var textEl = row.querySelector('.mmc-block__ed');
				var orig = (obj.data.items || []).filter(function (it) {
					return it.blockId === row.getAttribute('data-block');
				})[0];
				var checked = row.querySelector('.mmc-block__box').checked;
				items.push({
					blockId: row.getAttribute('data-block'),
					indent: parseInt(row.getAttribute('data-indent') || '0', 10) || 0,
					checked: checked,
					runs: (orig && row.getAttribute('data-dirty') !== '1')
						? orig.runs
						: (textEl ? domToRuns(textEl) : [{ text: '', marks: {} }])
				});
			});
			return { items: items };
		}
		if (obj.type === 'table') {
			var next2 = (ed.pendingPayload && ed.pendingPayload[obj.uuid])
				? JSON.parse(JSON.stringify(ed.pendingPayload[obj.uuid]))
				: JSON.parse(JSON.stringify(obj.data));
			var tblRow = rows[0];
			if (!tblRow) return next2;
			tblRow.querySelectorAll('.mmc-table__cell[data-cell]').forEach(function (cellEl) {
				var rc = cellEl.getAttribute('data-cell').split(':');
				var cell = next2.cells && next2.cells[+rc[0]] && next2.cells[+rc[0]][+rc[1]];
				if (!cell) return;
				var orig0 = (cell.blocks || [])[0];
				if (cellEl.getAttribute('data-dirty') !== '1' && orig0) return;
				cell.blocks = [{
					blockId: orig0 && orig0.blockId ? orig0.blockId : bid(),
					indent: 0, kind: 'paragraph',
					runs: cellEl.getAttribute('data-dirty') === '1'
						? domToRuns(cellEl)
						: [{ text: '', marks: {} }]
				}].concat((cell.blocks || []).slice(1));
			});
			return next2;
		}
		if (obj.type === 'frame' || obj.type === 'connector' || obj.type === 'shape') {
			// WB-06/WB-07 payloads + shape style (stroke/fill/width):
			// staged edits (frame rename, canvas recolour) ride
			// pendingPayload like table structure; otherwise the data is
			// unchanged and the diff in buildOps emits nothing. Shapes
			// were missing here entirely (null), so recolouring a
			// PERSISTED shape silently never reached the server — only
			// in-session creations (object_create) carried the colours.
			var pend = ed.pendingPayload && ed.pendingPayload[obj.uuid];
			return JSON.parse(JSON.stringify(pend || obj.data));
		}
		return null;
	}

	function parseTags(str) {
		return String(str || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
	}
	// DD-03 reserved property keys carry a format contract; the server
	// enforces the same rule — this is the inline mirror (same regexes).
	var PROP_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
	var PROP_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:?\d{2})?$/;
	// Schema keys stay ASCII; display names are l10n (DD-03).
	function propLabel(key) {
		if (key === 'due') return t('Due');
		if (key === 'remind') return t('Remind me');
		return key;
	}
	function reservedPropError(props) {
		if (props.due !== undefined && !PROP_DATE_RE.test(props.due)) {
			return t('Due dates use the format YYYY-MM-DD (for example %s).').replace('%s', MMC.todayYmd());
		}
		if (props.remind !== undefined && !PROP_DATE_RE.test(props.remind) && !PROP_DATETIME_RE.test(props.remind)) {
			return t('Reminders use the format YYYY-MM-DD or a full date-time (for example %s).').replace('%s', MMC.todayYmd() + 'T09:00Z');
		}
		return '';
	}

	function parseProps(str) {
		var props = {};
		String(str || '').split('\n').forEach(function (line) {
			var i = line.indexOf(':');
			if (i <= 0) return;
			var k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
			if (/^[a-z0-9][a-z0-9-]*$/.test(k) && k.length <= 32 && v.length <= 256) props[k] = v;
		});
		return props;
	}

	function buildOps() {
		var ed = store.editor;
		// CS-09 emission order: creates → strokes → transforms → payloads →
		// reorder → deletes → meta. The server tolerates any order, but the
		// spec pins this sequence so replays and journal tails are predictable.
		var creates = [], strokes = [], transforms = [], payloads = [], deletes = [], reorder = null, metaOp = null;
		var meta = {};
		var title = document.getElementById('mmc-ed-title');
		var titleVal = title ? title.value.trim() : '';
		if (titleVal !== (ed.doc.page.title || '')) meta.title = titleVal || t('Untitled');
		var tagsIn = document.getElementById('mmc-ed-tags');
		var tags = parseTags(tagsIn ? tagsIn.value : '');
		if (JSON.stringify(tags) !== JSON.stringify(ed.doc.page.tags || [])) meta.tags = tags;
		var propsIn = document.getElementById('mmc-ed-props');
		var props = parseProps(propsIn ? propsIn.value : '');
		var propErr = reservedPropError(props);
		if (propErr) {
			if (propsIn) MMC.markFieldError(propsIn, propErr);
			return null;
		}
		if (propsIn) MMC.clearFieldError(propsIn);
		if (JSON.stringify(props) !== JSON.stringify(ed.doc.page.properties || {})) meta.properties = props;
		var bgNow = (ed.doc.page.canvas && ed.doc.page.canvas.background) || 'blank';
		if ((ed.canvasBg || 'blank') !== bgNow) meta.canvasBackground = ed.canvasBg;
		if (Object.keys(meta).length) {
			meta.opUuid = uid(); meta.type = 'page_meta_update';
			metaOp = meta;
		}
		docObjects(ed.doc).forEach(function (obj) {
			// Staged deletes keep deleted:false locally — skip their payload/
			// transform ops entirely (serializing removed rows would emit
			// empty payload_updates). objects_reorder below still lists
			// them: CS-09 emits reorder BEFORE deletes, so at reorder time
			// the server still counts them live (WB-07 cascade batches).
			if ((ed.deletedObjects || []).indexOf(obj.uuid) !== -1) return;
			var next = serializeObject(obj);
			if (ed.shellUuids && ed.shellUuids[obj.uuid]) {
				var create = Object.assign({}, obj, { data: next === null ? obj.data : next });
				creates.push({ opUuid: uid(), type: 'object_create', object: create });
				return;
			}
			// Geometry moves travel as object_transform — the saved-geometry
			// baseline lives in ed.geomBase so undo (snapshot restore) and
			// migration (flow layout) both emit exactly what changed.
			var gbase = ed.geomBase && ed.geomBase[obj.uuid];
			if (gbase) {
				var tr = { opUuid: uid(), type: 'object_transform', objectUuid: obj.uuid };
				var changed = false;
				['x', 'y', 'w', 'h', 'rotation', 'z'].forEach(function (k) {
					var v = obj[k] || 0;
					if (v !== (gbase[k] || 0)) { tr[k] = v; changed = true; }
				});
				if (changed) transforms.push(tr);
			}
			if (next === null) return;
			var cur = obj.type === 'text' ? { blocks: obj.data.blocks || [] }
				: obj.type === 'checklist' ? { items: obj.data.items || [] }
				: obj.data;
			if (JSON.stringify(next) !== JSON.stringify(cur)) {
				payloads.push({ opUuid: uid(), type: 'object_payload_update', objectUuid: obj.uuid, data: next });
			}
		});
		// Ink strokes travel as journal ops — append/delete merges cleanly
		// across devices, unlike a whole-payload replace. Entries for objects
		// not yet created on the server ride inside object_create instead.
		var inkUuids = {};
		docObjects(ed.doc).forEach(function (o) { if (o.type === 'ink') inkUuids[o.uuid] = true; });
		(ed.inkJournal || []).forEach(function (j) {
			if (ed.shellUuids && ed.shellUuids[j.objectUuid]) return;
			if (!inkUuids[j.objectUuid]) return;
			if (j.kind === 'add') {
				strokes.push({ opUuid: uid(), type: 'ink_stroke_add', objectUuid: j.objectUuid, stroke: j.stroke });
			} else {
				strokes.push({ opUuid: uid(), type: 'ink_stroke_delete', objectUuid: j.objectUuid, strokeIds: j.strokeIds });
			}
		});
		// An object created and deleted inside one unsaved batch (e.g. a
		// connector cascade-deleted with its endpoint, WB-07) never reached
		// the server: its create is skipped above as staged-deleted, so its
		// delete must be skipped too and reorder must not list it — the
		// pair nets out to nothing.
		var shellDeleted = {};
		(ed.deletedObjects || []).forEach(function (ou) {
			if (ed.shellUuids && ed.shellUuids[ou]) { shellDeleted[ou] = true; return; }
			deletes.push({ opUuid: uid(), type: 'object_delete', objectUuid: ou });
		});
		if (ed.reordered) {
			reorder = {
				opUuid: uid(), type: 'objects_reorder',
				// Every then-live object exactly once: staged deletes of
				// persisted objects are still live when reorder applies
				// (their object_delete ops follow); shell-deleted pairs
				// above never existed server-side and are excluded.
				order: docObjects(ed.doc)
					.filter(function (o) { return !shellDeleted[o.uuid]; })
					.map(function (o) { return o.uuid; })
			};
		}
		var ops = creates.concat(strokes, transforms, payloads);
		if (reorder) ops.push(reorder);
		ops = ops.concat(deletes);
		if (metaOp) ops.push(metaOp);
		return ops;
	}

	async function saveEditor(silent) {
		var ed = store.editor;
		if (!ed || !ed.doc || ed.readOnly || ed.saving) return;
		clearTimeout(ed.timer);
		var ops = buildOps();
		if (ops === null) { setStatus(t('Fix the highlighted field, then try again.')); return; }
		if (!ops.length) { ed.dirty = false; setStatus(t('Saved')); return; }
		ed.saving = true;
		setStatus(t('Saving…'));
		try {
			// CS-09/AC-7: the schema caps batches at 100 ops — a >100-object
			// migration (or busy edit session) emits sequential batches, each
			// chained on the previous response's revision.
			var data = null;
			for (var off = 0; off < ops.length; off += 100) {
				data = await api('/pages/' + encodeURIComponent(ed.uuid) + '/operations', {
					method: 'POST',
					json: { batchUuid: uid(), baseRevision: data ? data.revision : (ed.revision || 0), ops: ops.slice(off, off + 100) }
				});
			}
			ed.doc = JSON.parse(data.canonical);
			ed.revision = data.revision;
			ed.deletedObjects = [];
			ed.shellUuids = {};
			ed.pendingPayload = {};
			ed.reordered = false;
			ed.inkJournal = [];
			ed.canvasBg = (ed.doc.page.canvas && ed.doc.page.canvas.background) || 'blank';
			ed.geomBase = {};
			docObjects(ed.doc).forEach(function (o) {
				ed.geomBase[o.uuid] = { x: o.x || 0, y: o.y || 0, w: o.w || 0, h: o.h || 0, rotation: o.rotation || 0, z: o.z || 0 };
			});
			ed.blockHost.querySelectorAll('[data-dirty]').forEach(function (r) { r.removeAttribute('data-dirty'); });
			ed.dirty = false;
			setStatus(t('Saved'));
			// merged=true: another writer's ops were folded into the
			// canonical baseline — local history no longer maps to it.
			if (data.merged === true) {
				clearHistory();
				toast('error', t('This page was updated from elsewhere — undo history was reset.'));
			}
		} catch (e) {
			if (e && e.status === 409) {
				clearHistory();
				setStatus(t('Someone else changed this page — reload it to merge.'));
				toast('error', t('This page changed on another device. Reload to keep editing safely.'));
			} else {
				setStatus(t('Saving failed — retrying on next change.'));
				// AC-5.5: a rejected op (e.g. schema/ink limits) must surface —
				// the journal/pending ops stay queued and the user hears why.
				MMC.handleError(e);
			}
		} finally { ed.saving = false; }
	}

	/* -------- conflict tray (FM-07): per-page conflict copies --------
	 * listConflicts returns open copies (objects with conflictOf set);
	 * resolution travels through the ops pipeline as conflict_resolve. */
	function loadConflictTray(ed, mount) {
		api('/pages/' + encodeURIComponent(ed.uuid) + '/conflicts').then(function (d) {
			if (store.editor !== ed) return;
			renderConflictTray(ed, mount, (d && d.conflicts) || []);
		}).catch(function () { /* tray stays empty on fetch failure */ });
	}
	function renderConflictTray(ed, mount, conflicts) {
		mount.innerHTML = '';
		if (!conflicts.length) return;
		var card = el('section', { class: 'mmc-card mmc-conflict', 'aria-label': t('Sync conflicts') });
		card.appendChild(el('div', { class: 'mmc-card__header' }, [
			el('div', { class: 'mmc-card__header-text' }, [
				el('h2', { class: 'mmc-card__title', text: t('Sync conflicts') }),
				el('p', {
					class: 'mmc-card__lead',
					text: conflicts.length === 1
						? t('A copy of one block was saved from another device. Choose what to keep.')
						: t('Copies of %d blocks were saved from another device. Choose what to keep.').replace('%d', String(conflicts.length))
				})
			])
		]));
		var list = el('ul', { class: 'mmc-conflict__list' });
		conflicts.forEach(function (c) {
			var item = el('li', { class: 'mmc-conflict__item' });
			item.appendChild(el('span', {
				class: 'mmc-conflict__label',
				text: t('Copy of a %s block').replace('%s', c.type || t('unknown')) + ' · ' + fmtDate(c.createdAt)
			}));
			if (!c.readOnly && !ed.readOnly) {
				var btnWrap = el('div', { class: 'mmc-conflict__actions' });
				[
					['keepCurrent', t('Keep mine'), t('Keep the version on this page; the copy is removed.')],
					['keepCopy', t('Keep the copy'), t('Replace this page’s block with the copy.')],
					['keepBoth', t('Keep both'), t('The copy stays as a normal block.')]
				].forEach(function (r) {
					var b = el('button', {
						type: 'button', class: 'mmc-btn mmc-btn--secondary mmc-conflict__btn',
						text: r[1], title: r[2]
					});
					b.addEventListener('click', function () { resolveConflict(ed, mount, c, r[0]); });
					btnWrap.appendChild(b);
				});
				item.appendChild(btnWrap);
			}
			list.appendChild(item);
		});
		card.appendChild(list);
		mount.appendChild(card);
	}
	async function resolveConflict(ed, mount, c, resolution) {
		if (ed.dirty) await saveEditor();
		try {
			var data = await api('/pages/' + encodeURIComponent(ed.uuid) + '/operations', {
				method: 'POST',
				json: {
					batchUuid: uid(), baseRevision: ed.revision || 0,
					ops: [{ opUuid: uid(), type: 'conflict_resolve', objectUuid: c.conflictUuid, resolution: resolution }]
				}
			});
			ed.doc = JSON.parse(data.canonical);
			ed.revision = data.revision;
			clearHistory();
			rerenderBlocks();
			toast('success', t('Conflict resolved.'));
			loadConflictTray(ed, mount);
		} catch (e) {
			if (e && e.status === 409) {
				toast('error', t('This page changed on another device. Reload to keep editing safely.'));
			} else {
				MMC.handleError(e);
			}
		}
	}

	function blockMenu(row, obj) {
		var items = [];
		var kindIcons = { heading1: 'type', heading2: 'type', heading3: 'type', paragraph: 'type', bulletItem: 'list', orderedItem: 'list', checklist: 'check', toggle: 'chevron-right', quote: 'type', code: 'type' };
		if (obj.type === 'text') {
			KINDS.forEach(function (k) {
				items.push({
					icon: kindIcons[k[0]] || 'type',
					label: t(k[1]),
					checked: row.getAttribute('data-kind') === k[0],
					onClick: function () {
						pushUndo();
						row.setAttribute('data-kind', k[0]);
						row.querySelector('.mmc-block__ed').className =
							'mmc-block__ed mmc-block__ed--' + k[0];
						markDirty();
					}
				});
			});
			items.push({ separator: true });
		}
		if (obj.type === 'table') {
			[
				['row-above', t('Insert row above')],
				['row-below', t('Insert row below')],
				['col-left', t('Insert column left')],
				['col-right', t('Insert column right')],
				['header', t('Toggle header row')],
				['row-del', t('Delete row')],
				['col-del', t('Delete column')]
			].forEach(function (a) {
				items.push({ icon: 'table', label: a[1], onClick: function () { tableStructure(obj, a[0]); } });
			});
			items.push({ separator: true });
		}
		if (!(store.editor && store.editor.readOnly) && obj.type === 'text') {
			items.push({
				icon: 'copy', label: t('Duplicate block'),
				onClick: function () { duplicateBlock(row, obj); }
			});
		}
		items.push({
			icon: 'link', label: t('Copy link to block'),
			onClick: function () { copyLinkText(pageHref(obj.uuid) + '#block=' + (row.getAttribute('data-block') || '')); }
		});
		items.push({ separator: true });
		items.push({
			icon: 'trash-2',
			label: obj.type === 'checklist' ? t('Delete item') : (obj.type === 'text' ? t('Delete block') : t('Delete object')),
			danger: true,
			onClick: function () {
				pushUndo();
				if (obj.type !== 'text' && obj.type !== 'checklist' && store.editor.canvasCtl) {
					deleteObject(obj);
					return;
				}
				if (obj.type !== 'text' && obj.type !== 'checklist') {
					(store.editor.deletedObjects = store.editor.deletedObjects || []).push(obj.uuid);
				}
				row.remove();
				markDirty();
			}
		});
		return items;
	}

	function copyLinkText(href) {
		var url = (window.location.origin || '') + href;
		var done = function () { toast('success', t('Link copied.')); };
		if (navigator.clipboard && navigator.clipboard.writeText) {
			navigator.clipboard.writeText(url).then(done, function () { toast('error', t('Could not copy the link.')); });
		} else {
			toast('error', t('Could not copy the link.'));
		}
	}

	function duplicateBlock(row, obj) {
		var ed = store.editor;
		if (!ed || obj.type !== 'text') return;
		pushUndo();
		var sel = row.querySelector('.mmc-block__ed');
		var runs = sel ? domToRuns(sel) : [];
		var nb = { blockId: bid(), kind: row.getAttribute('data-kind') || 'paragraph', indent: parseInt(row.getAttribute('data-indent') || '0', 10) || 0, runs: runs };
		var idx = (obj.data.blocks || []).indexOf(obj.data.blocks.filter(function (b) { return b.blockId === row.getAttribute('data-block'); })[0]);
		if (idx < 0) idx = (obj.data.blocks || []).length - 1;
		obj.data.blocks.splice(idx + 1, 0, nb);
		rerenderBlocks();
		markDirty();
	}

	function duplicateObject(obj) {
		var ed = store.editor;
		if (!ed || ed.readOnly) return;
		pushUndo();
		var clone = JSON.parse(JSON.stringify(obj));
		clone.uuid = uid();
		clone.x = (clone.x || 0) + 24;
		clone.y = (clone.y || 0) + 24;
		if (clone.data) {
			(clone.data.blocks || []).forEach(function (b) { b.blockId = bid(); });
			(clone.data.items || []).forEach(function (b) { b.blockId = bid(); });
		}
		ed.doc.page.objects.push(clone);
		if (ed.canvasCtl) ed.canvasCtl.renderObject(clone);
		markDirty();
	}

	function focusBlock(row, atStart) {
		var ed = row && row.querySelector('.mmc-block__ed');
		if (!ed) return;
		ed.focus();
		var range = document.createRange();
		var sel = window.getSelection();
		range.selectNodeContents(ed);
		range.collapse(!!atStart);
		sel.removeAllRanges();
		sel.addRange(range);
	}

	function setIndent(row, n) {
		n = Math.max(0, Math.min(8, n));
		row.setAttribute('data-indent', String(n));
		row.style.setProperty('--mmc-ind', String(n));
	}

	function blockRow(obj, item, type) {
		var row = el('div', {
			class: 'mmc-block mmc-block--' + (type === 'text' ? 'text' : type === 'checklist' ? 'check' : 'chip'),
			'data-obj': obj.uuid, 'data-block': item.blockId || '',
			'data-kind': item.kind || ''
		});
		setIndent(row, item.indent || 0);
		if (item.collapsed) row.setAttribute('data-collapsed', '1');
		if (item.icon) row.setAttribute('data-icon', item.icon);
		addGrip(row, obj, true);
		if (type === 'checklist') {
			var box = el('input', { type: 'checkbox', class: 'mmc-block__box' });
			box.checked = !!item.checked;
			// axe 'label': a checkbox needs an accessible name (WB smoke).
			var syncBoxLabel = function () {
				box.setAttribute('aria-label', box.checked ? t('Mark as not done') : t('Mark as done'));
			};
			syncBoxLabel();
			box.addEventListener('pointerdown', pushUndo);
			box.addEventListener('keydown', function (e) { if (e.key === ' ') pushUndo(); });
			box.addEventListener('change', function () { syncBoxLabel(); markDirty(); });
			row.appendChild(box);
		}
		if (type === 'text' && item.kind === 'toggle') {
			var collapsed = row.getAttribute('data-collapsed') === '1';
			var caret = el('button', {
				type: 'button',
				class: 'mmc-block__caret' + (collapsed ? ' is-collapsed' : ''),
				'aria-label': collapsed ? t('Expand') : t('Collapse'),
				title: collapsed ? t('Expand') : t('Collapse'),
				'aria-expanded': collapsed ? 'false' : 'true'
			});
			caret.appendChild(icon('chevron-right', 'mmc-icon--sm'));
			caret.addEventListener('click', function (e) { e.preventDefault(); toggleCollapse(row); });
			row.appendChild(caret);
		}
		var edDiv = el('div', {
			class: 'mmc-block__ed' + (type === 'text' ? ' mmc-block__ed--' + (item.kind || 'paragraph') : '')
		});
		renderRuns(edDiv, item.runs);
		if (!store.editor.readOnly) edDiv.setAttribute('contenteditable', 'true');
		edDiv.setAttribute('spellcheck', 'true');
		edDiv.setAttribute('role', 'textbox');
		edDiv.setAttribute('aria-multiline', 'false');
		edDiv.setAttribute('aria-label', type === 'checklist' ? t('Checklist item') : t('Text block'));
		edDiv.addEventListener('beforeinput', function (e) {
			if (!e.inputType || e.inputType.indexOf('history') !== 0) coalescedUndo();
			mdShortcut(e, row, edDiv, obj);
		});
		edDiv.addEventListener('input', function () {
			row.setAttribute('data-dirty', '1');
			slashSync(row, edDiv, obj);
			markDirty();
		});
		edDiv.addEventListener('mouseup', function () { setTimeout(updateFmtBar, 0); });
		edDiv.addEventListener('keyup', function (e) {
			if (e.key !== 'Shift' && e.key !== 'Escape') setTimeout(updateFmtBar, 0);
		});
		edDiv.addEventListener('paste', function (e) {
			e.preventDefault();
			var text = (e.clipboardData || window.clipboardData).getData('text/plain') || '';
			document.execCommand('insertText', false, text);
		});
		edDiv.addEventListener('keydown', function (e) { blockKeys(e, row, obj); });
		row.appendChild(edDiv);
		return row;
	}

	function blockKeys(e, row, obj) {
		var ed = e.target;
		if (slash && slash.ed === ed) {
			if (e.key === 'Escape') { e.preventDefault(); closeSlash(); return; }
			if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
				e.preventDefault();
				var n = slash.items.length;
				if (!n) return;
				slash.idx = (slash.idx + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
				Array.prototype.forEach.call(slash.box.children, function (c, i) {
					c.classList.toggle('is-sel', i === slash.idx);
					c.setAttribute('aria-selected', i === slash.idx ? 'true' : 'false');
				});
				return;
			}
			if (e.key === 'Enter') { e.preventDefault(); slashPick(slash.idx); return; }
		}
		if ((e.ctrlKey || e.metaKey) && !e.shiftKey && /^[biu]$/i.test(e.key)) {
			setTimeout(function () { row.setAttribute('data-dirty', '1'); markDirty(); updateFmtBar(); }, 0);
		}
		if (e.key === 'Escape') hideFmt();
		if (e.key === 'Tab') {
			e.preventDefault();
			if (slash && slash.ed === ed) { closeSlash(); return; }
			var cur = parseInt(row.getAttribute('data-indent') || '0', 10) || 0;
			var nextInd = e.shiftKey ? cur - 1 : cur + 1;
			if (nextInd !== Math.max(0, Math.min(8, nextInd))) return;
			pushUndo();
			setIndent(row, nextInd);
			row.setAttribute('data-dirty', '1');
			applyToggleVisibility(row.parentElement);
			markDirty();
			return;
		}
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			pushUndo();
			var pos = caretOffset(ed);
			var text = ed.textContent;
			var before = text.slice(0, pos), after = text.slice(pos);
			ed.textContent = before;
			row.setAttribute('data-dirty', '1');
			var ind = parseInt(row.getAttribute('data-indent') || '0', 10) || 0;
			var kind = row.getAttribute('data-kind') || 'paragraph';
			var newKind = 'paragraph', newIndent = ind;
			if ((kind === 'bulletItem' || kind === 'orderedItem') && text.trim() !== '') newKind = kind;
			if (kind === 'toggle' && row.getAttribute('data-collapsed') !== '1') { newKind = 'paragraph'; newIndent = ind + 1; }
			var newItem = { blockId: bid(), kind: newKind, indent: newIndent, runs: [{ text: after, marks: {} }] };
			if (obj.type === 'checklist') newItem = { blockId: bid(), indent: ind, checked: false, runs: [{ text: after, marks: {} }] };
			var nr = blockRow(obj, newItem, obj.type);
			nr.setAttribute('data-dirty', '1');
			row.after(nr);
			focusBlock(nr, true);
			markDirty();
		} else if (e.key === 'Backspace') {
			var pos2 = caretOffset(ed);
			if (pos2 === 0) {
				var curInd = parseInt(row.getAttribute('data-indent') || '0', 10) || 0;
				if (curInd > 0) {
					e.preventDefault();
					setIndent(row, curInd - 1);
					row.setAttribute('data-dirty', '1');
					applyToggleVisibility(row.parentElement);
					markDirty();
					return;
				}
				var prev = row.previousElementSibling;
				if (prev && prev.classList.contains('mmc-block')) {
					e.preventDefault();
					pushUndo();
					var prevEd = prev.querySelector('.mmc-block__ed');
					var text2 = ed.textContent;
					if (prevEd && prev.getAttribute('data-obj') === obj.uuid && prev.getAttribute('data-kind') !== undefined) {
						var end = prevEd.textContent.length;
						prevEd.textContent += text2;
						prev.setAttribute('data-dirty', '1');
						row.remove();
						focusBlock(prev);
						var sel = window.getSelection();
						var range = document.createRange();
						range.selectNodeContents(prevEd);
						range.collapse(true);
						// move caret to merge point
						try {
							range.setStart(prevEd.firstChild || prevEd, Math.min(end, (prevEd.firstChild || prevEd).length || 0));
							range.collapse(true);
						} catch (er) {}
						sel.removeAllRanges(); sel.addRange(range);
					} else if (text2 === '' ) {
						row.remove();
						if (prevEd) focusBlock(prev);
					}
					markDirty();
				}
			}
		} else if (e.key === 'ArrowUp' && caretOffset(ed) === 0) {
			var prev2 = row.previousElementSibling;
			if (prev2 && prev2.classList.contains('mmc-block')) { e.preventDefault(); focusBlock(prev2); }
		} else if (e.key === 'ArrowDown') {
			var next = row.nextElementSibling;
			var edLen = ed.textContent.length;
			if (next && next.classList.contains('mmc-block') && caretOffset(ed) === edLen) { e.preventDefault(); focusBlock(next, true); }
		}
	}

	/* -------- markdown shortcut: prefix + space converts block kind -------- */
	function mdShortcut(e, row, edDiv, obj) {
		if (store.editor.readOnly || !e || e.inputType !== 'insertText' || e.data !== ' ') return;
		if (obj.type !== 'text') return;
		var pos = caretOffset(edDiv);
		var tx = edDiv.textContent || '';
		var pre = tx.slice(0, pos);
		var kind = null;
		if (pre === '#') kind = 'heading1';
		else if (pre === '##') kind = 'heading2';
		else if (pre === '###') kind = 'heading3';
		else if (pre === '-' || pre === '*') kind = 'bulletItem';
		else if (pre === '1.') kind = 'orderedItem';
		else if (pre === '>') kind = 'quote';
		if (!kind) return;
		e.preventDefault();
		edDiv.textContent = tx.slice(pos).replace(/^\s+/, '');
		row.setAttribute('data-kind', kind);
		row.setAttribute('data-dirty', '1');
		edDiv.className = 'mmc-block__ed mmc-block__ed--' + kind;
		focusBlock(row, true);
		markDirty();
	}

	/* -------- toggles: collapse children of toggle blocks -------- */
	function toggleCollapse(row) {
		pushUndo();
		var collapsed = row.getAttribute('data-collapsed') === '1';
		var caret = row.querySelector('.mmc-block__caret');
		if (collapsed) row.removeAttribute('data-collapsed');
		else row.setAttribute('data-collapsed', '1');
		if (caret) {
			caret.classList.toggle('is-collapsed', !collapsed);
			caret.setAttribute('aria-expanded', collapsed ? 'true' : 'false');
			caret.setAttribute('aria-label', collapsed ? t('Collapse') : t('Expand'));
			caret.setAttribute('title', collapsed ? t('Collapse') : t('Expand'));
		}
		row.setAttribute('data-dirty', '1');
		applyToggleVisibility(row.parentElement);
		markDirty();
	}
	function applyToggleVisibility(host) {
		if (!host) return;
		var hiddenBelow = null; // {obj, indent} — deeper rows of the same object are children
		Array.prototype.forEach.call(host.children, function (row) {
			if (!row.classList || !row.classList.contains('mmc-block')) return;
			var ind = parseInt(row.getAttribute('data-indent') || '0', 10) || 0;
			var objId = row.getAttribute('data-obj');
			var hide = !!(hiddenBelow && objId === hiddenBelow.obj && ind > hiddenBelow.indent);
			if (!hide) hiddenBelow = null;
			row.classList.toggle('is-collapsed-hidden', hide);
			if (!hide && row.getAttribute('data-kind') === 'toggle' && row.getAttribute('data-collapsed') === '1') {
				hiddenBelow = { obj: objId, indent: ind };
			}
		});
	}

	/* -------- drag to reorder + indent (same object only) -------- */
	function startBlockDrag(e, row, obj) {
		if (store.editor.readOnly || e.button !== 0) return;
		e.preventDefault();
		var preSnap = snapshotState();
		var objId = row.getAttribute('data-obj');
		var host = row.parentElement;
		var startX = e.clientX, moved = false;
		row.classList.add('is-dragging');
		var move = function (ev) {
			var under = document.elementFromPoint(ev.clientX, ev.clientY);
			var tgt = under && under.closest ? under.closest('.mmc-block') : null;
			if (tgt && tgt !== row && tgt.parentElement === host && tgt.getAttribute('data-obj') === objId) {
				var rc = tgt.getBoundingClientRect();
				if (ev.clientY < rc.top + rc.height / 2) tgt.before(row); else tgt.after(row);
				moved = true;
			}
		};
		var up = function (ev) {
			document.removeEventListener('pointermove', move);
			document.removeEventListener('pointerup', up);
			row.classList.remove('is-dragging');
			var dx = ev.clientX - startX;
			var ind = parseInt(row.getAttribute('data-indent') || '0', 10) || 0;
			if (dx >= 28 && ind < 8) { setIndent(row, ind + 1); moved = true; }
			else if (dx <= -28 && ind > 0) { setIndent(row, ind - 1); moved = true; }
			if (moved) {
				pushSnapshot(preSnap);
				row.setAttribute('data-dirty', '1');
				applyToggleVisibility(host);
				markDirty();
			}
		};
		document.addEventListener('pointermove', move);
		document.addEventListener('pointerup', up);
	}

	/* -------- "/" slash menu (kind switch + page link) -------- */
	var slash = null;
	var SLASH_ITEMS = [
		{ label: 'Text', sub: t('Paragraph'), kind: 'paragraph' },
		{ label: 'Heading 1', sub: t('Heading 1'), kind: 'heading1' },
		{ label: 'Heading 2', sub: t('Heading 2'), kind: 'heading2' },
		{ label: 'Heading 3', sub: t('Heading 3'), kind: 'heading3' },
		{ label: 'Bulleted list', sub: t('Bullet'), kind: 'bulletItem' },
		{ label: 'Numbered list', sub: t('Numbered'), kind: 'orderedItem' },
		{ label: 'Quote', sub: t('Quote'), kind: 'quote' },
		{ label: 'Callout', sub: t('Callout'), kind: 'callout' },
		{ label: 'Toggle list', sub: t('Toggle list'), kind: 'toggle' },
		{ label: 'To-do list', sub: t('Checklist'), action: 'checklist' },
		{ label: 'Image', sub: t('Upload an image'), action: 'image' },
		{ label: 'File', sub: t('Upload a file'), action: 'file' },
		{ label: 'Audio', sub: t('Upload audio'), action: 'audio' },
		{ label: 'Table', sub: t('Insert table'), action: 'table' },
		{ label: 'Page link', sub: t('Insert page link'), action: 'wikilink' }
	];
	function closeSlash() {
		if (slash && slash.box) slash.box.remove();
		slash = null;
	}
	function slashSync(row, edDiv, obj) {
		var tx = edDiv.textContent || '';
		if (obj.type !== 'text' || tx.charAt(0) !== '/' || tx.indexOf('\n') !== -1) { if (slash) closeSlash(); return; }
		var q = tx.slice(1).toLowerCase();
		var items = SLASH_ITEMS.filter(function (it) {
			return it.label.toLowerCase().indexOf(q) !== -1 || (it.sub || '').indexOf(tx.slice(1)) !== -1;
		});
		if (!slash) slash = { idx: 0 };
		slash.row = row; slash.ed = edDiv; slash.obj = obj; slash.items = items;
		slash.idx = items.length ? Math.min(slash.idx || 0, items.length - 1) : -1;
		if (!slash.box) {
			slash.box = el('div', { class: 'mmc-slash', role: 'listbox', 'aria-label': t('Insert') });
			document.body.appendChild(slash.box);
		}
		var r = edDiv.getBoundingClientRect();
		slash.box.style.top = (r.bottom + 4) + 'px';
		// WB-03: same shared width/clamp as every other menu surface.
		var slashW = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--mmc-menu-w'), 10) || 260;
		slash.box.style.left = Math.max(4, Math.min(r.left, window.innerWidth - slashW - 8)) + 'px';
		slash.box.innerHTML = '';
		if (!items.length) {
			slash.box.appendChild(el('div', { class: 'mmc-slash__empty', text: t('No match') }));
			return;
		}
		items.forEach(function (it, i) {
			var b = el('button', {
				type: 'button', role: 'option',
				class: 'mmc-slash__item' + (i === slash.idx ? ' is-sel' : ''),
				'aria-selected': i === slash.idx ? 'true' : 'false'
			}, [
				el('span', { class: 'mmc-slash__label', text: it.label }),
				el('span', { class: 'mmc-slash__sub', text: it.sub || '' })
			]);
			b.addEventListener('mousedown', function (e2) { e2.preventDefault(); slashPick(i); });
			slash.box.appendChild(b);
		});
	}
	function slashPick(i) {
		if (!slash || !slash.items[i]) return;
		var it = slash.items[i];
		var row = slash.row, edDiv = slash.ed;
		pushUndo();
		edDiv.textContent = (edDiv.textContent || '').replace(/^\/\S*/, '');
		closeSlash();
		row.setAttribute('data-dirty', '1');
		if (it.kind) {
			row.setAttribute('data-kind', it.kind);
			edDiv.className = 'mmc-block__ed mmc-block__ed--' + it.kind;
			if (it.kind === 'toggle' && !row.querySelector('.mmc-block__caret')) {
				var caret = el('button', {
					type: 'button', class: 'mmc-block__caret', 'aria-label': t('Collapse'),
					title: t('Collapse'),
					'aria-expanded': 'true', text: ''
				});
				caret.appendChild(icon('chevron-right', 'mmc-icon--sm'));
				caret.addEventListener('click', function (e2) { e2.preventDefault(); toggleCollapse(row); });
				row.insertBefore(caret, edDiv);
			}
			markDirty();
			focusBlock(row, true);
		} else if (it.action === 'wikilink') {
			openWikilinkDialog(function (title2, uuid2) { insertLinkToken(row, title2, uuid2); });
		} else if (it.action === 'checklist') {
			insertChecklist(row);
		} else if (window.MMCEmbeds) {
			MMCEmbeds.insertObject(it.action, row, embedCtx(row));
		}
	}

	function embedCtx(row, pos) {
		return {
			pageUuid: store.editor.uuid,
			readOnly: store.editor.readOnly,
			insertObject: function (obj) {
				if (row) insertObjectAfterRow(obj, row);
				else insertObjectAt(obj, pos || null);
			},
			addGrip: function (r, obj) {
				// On the canvas the frame chrome already carries the object
				// menu — suppress the row grip for single-row embeds.
				var onCanvas = !!(store.editor && store.editor.canvasCtl);
				var frameOwned = ['image', 'audio', 'file', 'refcard', 'attachment', 'filelink', 'file-link'].indexOf(obj.type) !== -1;
				if (onCanvas && frameOwned) return;
				addGrip(r, obj, false);
			},
			markDirty: markDirty,
			pushUndo: coalescedUndo,
			toast: toast, t: t, api: api, el: el, uid: uid
		};
	}

	/* -------- canvas surface helpers (CS-01..CS-11) --------
	 * Objects are positioned frames; the objects array stays append-ordered
	 * (visual order derives from y,x geometry — never the array). */

	function canvasSpot(size) {
		var ed = store.editor;
		return (ed && ed.canvasCtl) ? ed.canvasCtl.spot(size) : { x: 40, y: 40 };
	}

	function posBelowRow(row) {
		var ed = store.editor;
		var srcId = row && row.getAttribute ? row.getAttribute('data-obj') : null;
		var src = null;
		if (srcId) {
			docObjects(ed.doc).forEach(function (o) { if (o.uuid === srcId) src = o; });
		}
		if (src) return { x: src.x || 0, y: (src.y || 0) + (src.h || 100) + 16 };
		return canvasSpot();
	}

	// Place a new object on the canvas: geometry from `pos` (or the insert
	// spot), z on top, rendered as a frame. Slash-menu inserts land below
	// the source object; toolbar/paste/drop inserts land at the pointer.
	function insertObjectAt(obj, pos) {
		var ed = store.editor;
		if (!ed) return null;
		pushUndo();
		if (!obj.w) obj.w = 360;
		if (!obj.h) obj.h = 120;
		// No explicit position: find a spot that clears existing objects
		// for THIS object's real footprint (not a fixed guess) — the
		// previous blind spot stacked inserts on top of each other.
		pos = pos || canvasSpot({ w: obj.w, h: obj.h });
		obj.x = Math.round(pos.x);
		obj.y = Math.round(pos.y);
		if (window.MMCCanvas && ed.blockHost) {
			window.MMCCanvas.clampToCanvas(obj, Math.max(280, ed.blockHost.clientWidth || 760));
		}
		obj.z = window.MMCCanvas ? window.MMCCanvas.maxZ(docObjects(ed.doc)) + 1 : 1;
		ed.doc.page.objects.push(obj);
		ed.shellUuids[obj.uuid] = true;
		ed.reordered = true;
		var frame = ed.canvasCtl ? ed.canvasCtl.renderObject(obj) : null;
		if (!frame && ed.blockHost) {
			renderObjectContent(ed.blockHost, obj);
			frame = ed.blockHost;
		}
		var row = frame ? frame.querySelector('.mmc-block') : null;
		if (row) focusBlock(row, true);
		markDirty();
		return frame;
	}

	function insertObjectAfterRow(obj, row) {
		insertObjectAt(obj, posBelowRow(row));
	}

	function insertChecklist(row) {
		insertChecklistAt(posBelowRow(row));
	}

	function insertChecklistAt(pos) {
		var ed = store.editor;
		var now = new Date().toISOString();
		var w = who();
		var obj = {
			uuid: uid(), type: 'checklist',
			x: 0, y: 0, w: 420, h: 80, rotation: 0, z: 1,
			createdBy: w, updatedBy: w,
			createdAt: now, updatedAt: now,
			deleted: false,
			data: { items: [{ blockId: bid(), indent: 0, checked: false, runs: [{ text: '', marks: {} }] }] }
		};
		var frame = insertObjectAt(obj, pos);
		var r = frame ? frame.querySelector('.mmc-block') : null;
		if (r) r.setAttribute('data-dirty', '1');
	}

	function createTextAt(x, y, opts) {
		var ed = store.editor;
		if (!ed) return null;
		var obj = createTextObjectShell(x, y, 280, 44);
		if (window.MMCCanvas && ed.blockHost) {
			window.MMCCanvas.clampToCanvas(obj, Math.max(280, ed.blockHost.clientWidth || 760));
		}
		obj.data.blocks = [{ blockId: bid(), kind: 'paragraph', indent: 0, runs: [{ text: '', marks: {} }] }];
		ed.doc.page.objects.push(obj);
		ed.shellUuids[obj.uuid] = true;
		var frame = ed.canvasCtl ? ed.canvasCtl.renderObject(obj) : null;
		if (frame && (!opts || !opts.silent)) {
			var row = frame.querySelector('.mmc-block');
			if (row) focusBlock(row, true);
		}
		markDirty();
		return frame;
	}

	// WB-06: frame object around a selection rect. z=0 keeps it beneath its
	// members (paint order also partitions frames first in canvas render).
	var FRAME_COLOR_CYCLE = ['blue', 'purple', 'green', 'orange', 'pink', 'red', 'yellow', 'gray'];
	function createFrameAt(rect, title) {
		var ed = store.editor;
		if (!ed || ed.readOnly) return null;
		pushUndo();
		var now = new Date().toISOString();
		var w = who();
		var frames = docObjects(ed.doc).filter(function (o) { return o.type === 'frame' && !o.deleted; });
		var obj = {
			uuid: uid(), type: 'frame',
			x: Math.round(Math.max(0, rect.x)), y: Math.round(Math.max(0, rect.y)),
			w: Math.max(40, Math.round(rect.w || 320)), h: Math.max(40, Math.round(rect.h || 240)),
			rotation: 0, z: 0,
			createdBy: w, updatedBy: w, createdAt: now, updatedAt: now,
			deleted: false,
			data: { title: String(title || '').slice(0, 120), color: FRAME_COLOR_CYCLE[frames.length % FRAME_COLOR_CYCLE.length] }
		};
		ed.doc.page.objects.push(obj);
		ed.shellUuids[obj.uuid] = true;
		ed.reordered = true;
		var frame = ed.canvasCtl ? ed.canvasCtl.renderObject(obj) : null;
		if (!frame && ed.blockHost) { renderObjectContent(ed.blockHost, obj); frame = ed.blockHost; }
		markDirty();
		return frame;
	}

	// WB-07: attached connector between two objects. Anchors/colour/width
	// arrive from the canvas (which owns the shape style); geometry is the
	// endpoint-anchor bbox and recomputes on every endpoint change.
	function createConnectorBetween(fromObj, toObj, style) {
		var ed = store.editor;
		// WB-07 degenerate endpoints (defence in depth behind the canvas
		// finishConnect guard): no self-connections, no connector/ink ends.
		if (!ed || ed.readOnly || !fromObj || !toObj || fromObj.uuid === toObj.uuid) return null;
		if (fromObj.type === 'connector' || fromObj.type === 'ink'
			|| toObj.type === 'connector' || toObj.type === 'ink') return null;
		pushUndo();
		var now = new Date().toISOString();
		var w = who();
		var style2 = style || {};
		var objs = docObjects(ed.doc);
		var g = (window.MMCCanvas && window.MMCCanvas.connectorGeometry)
			? window.MMCCanvas.connectorGeometry(objs, {
				data: {
					fromUuid: fromObj.uuid, toUuid: toObj.uuid,
					fromAnchor: style2.fromAnchor || 'right', toAnchor: style2.toAnchor || 'left'
				}
			}) : null;
		var bbox = g ? g.bbox : { x: fromObj.x || 0, y: fromObj.y || 0, w: 2, h: 2 };
		var obj = {
			uuid: uid(), type: 'connector',
			x: bbox.x, y: bbox.y, w: bbox.w, h: bbox.h,
			rotation: 0, z: window.MMCCanvas ? window.MMCCanvas.maxZ(objs) + 1 : 1,
			createdBy: w, updatedBy: w, createdAt: now, updatedAt: now,
			deleted: false,
			data: {
				fromUuid: fromObj.uuid, toUuid: toObj.uuid,
				fromAnchor: style2.fromAnchor || 'right', toAnchor: style2.toAnchor || 'left',
				color: (style2.color && /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(style2.color)) ? style2.color : '#222222',
				width: (style2.width > 0 && style2.width <= 100) ? style2.width : 2
			}
		};
		ed.doc.page.objects.push(obj);
		ed.shellUuids[obj.uuid] = true;
		ed.reordered = true;
		var frame = ed.canvasCtl ? ed.canvasCtl.renderObject(obj) : null;
		if (!frame && ed.blockHost) { renderObjectContent(ed.blockHost, obj); frame = ed.blockHost; }
		markDirty();
		announce(t('Connector added.'));
		return frame;
	}

	function deleteObject(obj) {
		var ed = store.editor;
		if (!ed) return;
		// WB-07 cascade: deleting an endpoint also stages its connectors
		// (the server applies the same rule in object_delete, so a direct
		// API delete from another client converges identically). Deleting
		// a frame keeps its members — membership is computed, not stored.
		var staged = ed.deletedObjects = ed.deletedObjects || [];
		if (staged.indexOf(obj.uuid) === -1) staged.push(obj.uuid);
		docObjects(ed.doc).forEach(function (o) {
			if (o.type !== 'connector' || o.deleted) return;
			if (staged.indexOf(o.uuid) !== -1) return;
			if ((o.data.fromUuid === obj.uuid || o.data.toUuid === obj.uuid)) {
				staged.push(o.uuid);
				var cf = ed.blockHost && ed.blockHost.querySelector('.mmc-obj[data-obj="' + o.uuid + '"]');
				if (cf) cf.remove();
			}
		});
		var f = ed.blockHost && ed.blockHost.querySelector('.mmc-obj[data-obj="' + obj.uuid + '"]');
		// CS-08: deleting a focused frame hands focus to the next frame in
		// reading order, else the page title — never loses it to <body>.
		var wasFocused = f && f.contains(document.activeElement);
		var nxt = f ? f.nextElementSibling : null;
		while (nxt && !nxt.classList.contains('mmc-obj')) nxt = nxt.nextElementSibling;
		if (f) f.remove();
		if (wasFocused) {
			var target = nxt || (ed.blockHost && ed.blockHost.querySelector('.mmc-obj'));
			if (target) target.focus();
			else {
				var ti = document.getElementById('mmc-ed-title');
				if (ti) ti.focus();
			}
		}
		if (ed.canvasCtl) { ed.canvasCtl.fitHeight(); if (ed.canvasCtl.syncOutline) ed.canvasCtl.syncOutline(); }
		markDirty();
	}

	function frameMenuItems(obj, frame) {
		var ed = store.editor;
		var items = [
			{
				label: t('Bring forward'),
				onClick: function () {
					pushUndo();
					obj.z = window.MMCCanvas ? window.MMCCanvas.maxZ(docObjects(ed.doc)) + 1 : 1;
					if (ed.canvasCtl) ed.canvasCtl.renderObject(obj);
					markDirty();
				}
			},
			{
				label: t('Send backward'),
				onClick: function () {
					pushUndo();
					obj.z = 0;
					docObjects(ed.doc).forEach(function (o) {
						if (o.uuid !== obj.uuid && (o.z || 0) === 0) o.z = 1;
					});
					if (ed.canvasCtl) ed.canvasCtl.renderObject(obj);
					markDirty();
				}
			}
		];
		if (['shape', 'image', 'audio', 'file', 'refcard'].indexOf(obj.type) !== -1) {
			items.push({
				label: t('Rotate 90°'),
				onClick: function () {
					pushUndo();
					obj.rotation = ((obj.rotation || 0) + 90) % 360;
					if (ed.canvasCtl) ed.canvasCtl.renderObject(obj);
					markDirty();
				}
			});
		}
		if (obj.type === 'text' || obj.type === 'checklist') {
			items.push({
				icon: 'type', label: obj.type === 'text' ? t('Convert to checklist') : t('Convert to text'),
				onClick: function () { convertObjectKind(obj); }
			});
		}
		if (obj.type === 'frame' && !ed.readOnly) {
			items.push({
				icon: 'type', label: t('Rename frame'),
				onClick: function () {
					// inputDialog renders synchronously (shared kernel) —
					// prefill after the call instead of extending its opts
					// (js/app.js is a synced copy; keep it byte-identical).
					var dlgPromise = MMC.inputDialog(t('Rename frame'), t('Frame title'));
					var dlgInput = document.getElementById('mmc-input-dlg-v');
					if (dlgInput) dlgInput.value = obj.data.title || '';
					dlgPromise.then(function (title) {
						if (title === null || title === undefined) return;
						pushUndo();
						var d = JSON.parse(JSON.stringify(obj.data));
						d.title = String(title).slice(0, 120);
						ed.pendingPayload = ed.pendingPayload || {};
						ed.pendingPayload[obj.uuid] = d;
						var f = ed.blockHost && ed.blockHost.querySelector('.mmc-obj[data-obj="' + obj.uuid + '"]');
						var body = f && f.querySelector('.mmc-obj__body');
						if (body) {
							body.innerHTML = '';
							renderObjectContent(body, Object.assign({}, obj, { data: d }));
						}
						markDirty();
					});
				}
			});
		}
		if (!ed.readOnly && obj.type !== 'ink' && obj.type !== 'connector') {
			items.push({
				icon: 'arrow-right', label: t('Connect to another object'),
				onClick: function () {
					if (ed.canvasCtl && ed.canvasCtl.armConnect) ed.canvasCtl.armConnect(obj.uuid);
				}
			});
		}
		if (!ed.readOnly) {
			items.push({ icon: 'copy', label: t('Duplicate object'), onClick: function () { duplicateObject(obj); } });
		}
		items.push({ icon: 'link', label: t('Copy link to object'), onClick: function () { copyLinkText(pageHref(obj.uuid)); } });
		items.push({ separator: true });
		items.push({
			icon: 'trash-2',
			label: t('Delete object'),
			danger: true,
			onClick: function () {
				pushUndo();
				deleteObject(obj);
			}
		});
		return items;
	}

	// CS-02 object menu "Convert": text ⇄ checklist — block rows and
	// checklist items share {blockId, indent, runs} so conversion is a
	// payload shape change plus the checked flag, both undoable and saved
	// through object_payload_update.
	function convertObjectKind(obj) {
		var ed = store.editor;
		if (!ed) return;
		pushUndo();
		if (obj.type === 'text') {
			var items = (obj.data.blocks || []).map(function (b) {
				return { blockId: b.blockId || bid(), indent: b.indent || 0, checked: false, runs: b.runs || [] };
			});
			if (!items.length) items = [{ blockId: bid(), indent: 0, checked: false, runs: [{ text: '', marks: {} }] }];
			obj.data = { items: items };
			obj.type = 'checklist';
		} else {
			obj.data = { blocks: (obj.data.items || []).map(function (it) {
				return { blockId: it.blockId || bid(), kind: 'paragraph', indent: it.indent || 0, runs: it.runs || [] };
			}) };
			obj.type = 'text';
		}
		if (ed.canvasCtl) ed.canvasCtl.renderObject(obj);
		markDirty();
	}

	function setCanvasBg(bg) {
		var ed = store.editor;
		if (!ed || ed.readOnly) return;
		pushUndo();
		ed.canvasBg = bg;
		markDirty();
	}
	function canvasBg() {
		var ed = store.editor;
		return (ed && ed.canvasBg) || 'blank';
	}

	function journalAdd(objectUuid, stroke) {
		var ed = store.editor;
		(ed.inkJournal = ed.inkJournal || []).push({ kind: 'add', objectUuid: objectUuid, stroke: stroke });
	}
	function journalDelete(objectUuid, strokeIds) {
		var ed = store.editor;
		(ed.inkJournal = ed.inkJournal || []).push({ kind: 'del', objectUuid: objectUuid, strokeIds: strokeIds });
	}

	function ensureInkObject() {
		var ed = store.editor;
		var ink = null;
		docObjects(ed.doc).forEach(function (o) { if (o.type === 'ink' && !ink) ink = o; });
		if (ink) return ink;
		var now = new Date().toISOString();
		var w = who();
		ink = {
			uuid: uid(), type: 'ink',
			x: 0, y: 0,
			w: Math.max(280, ed.blockHost ? (ed.blockHost.clientWidth || 760) : 760),
			h: 1500, rotation: 0, z: 0,
			createdBy: w, updatedBy: w, createdAt: now, updatedAt: now,
			deleted: false, data: { strokes: [] }
		};
		ed.doc.page.objects.push(ink);
		ed.shellUuids[ink.uuid] = true;
		return ink;
	}


	/* PU-09 unified ingest: one pipeline for dialog/paste/drop/from-Files.
	 * 25 MiB client pre-check (no bytes sent when oversize); per-file tray
	 * rows with progress + Retry retaining the File/blob; partial batches
	 * insert successes and list failures — never all-or-nothing. */
	var INGEST_MAX = 25 * 1024 * 1024;
	var ingestSeq = 0;
	function ingestTray() {
		var tray = document.querySelector('.mmc-ingest-tray');
		if (!tray) {
			tray = el('div', { class: 'mmc-ingest-tray', role: 'status', 'aria-label': t('Adding files') });
			document.body.appendChild(tray);
		}
		return tray;
	}
	function ingestRow(name, label) {
		var tray = ingestTray();
		var barFill = el('span');
		var bar = el('span', { class: 'mmc-ingest-tray__bar' }, [barFill]);
		var text = el('span', { class: 'mmc-ingest-tray__text', text: (name ? name + ' — ' : '') + label });
		var row = el('div', { class: 'mmc-ingest-tray__item', 'data-ingest-name': name || '' }, [text, bar]);
		tray.appendChild(row);
		return { row: row, text: text, barFill: barFill };
	}
	function ingestDone(row, okCount, total) {
		setTimeout(function () {
			if (row.row.parentNode) row.row.remove();
			var tray = document.querySelector('.mmc-ingest-tray');
			if (tray && !tray.children.length) tray.remove();
		}, okCount > 0 ? 3500 : 0);
	}
	function ingestFiles(files, x, y) {
		var ed = store.editor;
		if (!ed || ed.readOnly || !files || !files.length) return;
		pushUndo();
		var list = Array.prototype.slice.call(files);
		var added = 0;
		list.forEach(function (f, i) {
			var name = f.name || t('Pasted image');
			if (!f.name && f.type && f.type.indexOf('image/') === 0) {
				try { f = new File([f], 'pasted-image-' + (++ingestSeq) + '.' + (f.type.split('/')[1] || 'png'), { type: f.type }); } catch (e) {}
				name = f.name;
			}
			var ui = ingestRow(name, t('Adding…'));
			var clientUuid = uid();
			function attempt() {
				if (f.size > INGEST_MAX) {
					ui.text.textContent = name + ' — ' + t('Too large (%s MB) — the limit is 25 MB.').replace('%s', (f.size / 1048576).toFixed(1));
					ui.row.classList.add('is-error');
					var rb = el('button', { type: 'button', class: 'mmc-btn mmc-btn--secondary', text: t('Retry') });
					rb.addEventListener('click', function () { attempt(); });
					ui.row.appendChild(rb);
					return;
				}
				ui.barFill.style.width = '40%';
				var up = new FormData();
				up.append('file', f);
				up.append('clientAttachmentUuid', clientUuid);
				api('/pages/' + encodeURIComponent(ed.uuid) + '/attachments', { method: 'POST', formData: up })
					.then(function (res) {
						var att = res.attachment || {};
						var spec = window.MMCEmbeds && window.MMCEmbeds.specFor ? window.MMCEmbeds.specFor(att) : null;
						if (!spec) throw new Error(t('Could not add this file.'));
						var now = new Date().toISOString();
						var w = who();
						var obj = Object.assign({
							uuid: uid(), x: x + i * 24, y: y + i * 24, rotation: 0, z: 1,
							createdBy: w, updatedBy: w, createdAt: now, updatedAt: now, deleted: false
						}, spec.make(att));
						insertObjectAt(obj, { x: x + i * 24, y: y + i * 24 });
						ui.barFill.style.width = '100%';
						ui.text.textContent = name + ' — ' + t('Added.');
						added++;
						if (added === list.length) toast('success', n('%d file added', '%d files added', added).replace('%d', String(added)));
						ingestDone(ui, 1, list.length);
					})
					.catch(function (e) {
						ui.row.classList.add('is-error');
						ui.text.textContent = name + ' — ' + ((e && e.message) || t('Could not add this file.'));
						var rb = el('button', { type: 'button', class: 'mmc-btn mmc-btn--secondary', text: t('Retry') });
						rb.addEventListener('click', function () { attempt(); });
						ui.row.appendChild(rb);
						if (window.MMCCanvas && window.MMCCanvas.canvasError) window.MMCCanvas.canvasError('ingest', e && e.message);
					});
			}
			attempt();
		});
	}

	// PU-12a: copy existing Files nodes into this page (same tray rules).
	function ingestFromFiles(picks, x, y) {
		var ed = store.editor;
		if (!ed || ed.readOnly || !picks || !picks.length) return;
		pushUndo();
		var added = 0;
		picks.forEach(function (pick, i) {
			var name = pick.name || t('File');
			var ui = ingestRow(name, t('Copying from Files…'));
			var clientUuid = uid();
			function attempt() {
				ui.barFill.style.width = '40%';
				api('/pages/' + encodeURIComponent(ed.uuid) + '/attachments/from-file', {
					method: 'POST', json: { fileId: pick.fileId, clientAttachmentUuid: clientUuid }
				}).then(function (res) {
					var att = res.attachment || {};
					var spec = window.MMCEmbeds && window.MMCEmbeds.specFor ? window.MMCEmbeds.specFor(att) : null;
					if (!spec) throw new Error(t('Could not add this file.'));
					var now = new Date().toISOString(); var w = who();
					var obj = Object.assign({
						uuid: uid(), x: x + i * 24, y: y + i * 24, rotation: 0, z: 1,
						createdBy: w, updatedBy: w, createdAt: now, updatedAt: now, deleted: false
					}, spec.make(att));
					insertObjectAt(obj, { x: x + i * 24, y: y + i * 24 });
					ui.barFill.style.width = '100%';
					ui.text.textContent = name + ' — ' + t('Added.');
					added++;
					if (added === picks.length) toast('success', n('%d file added', '%d files added', added).replace('%d', String(added)));
					ingestDone(ui, 1, picks.length);
				}).catch(function (e) {
					ui.row.classList.add('is-error');
					ui.text.textContent = name + ' — ' + ((e && e.message) || t('Could not copy this file.'));
					var rb = el('button', { type: 'button', class: 'mmc-btn mmc-btn--secondary', text: t('Retry') });
					rb.addEventListener('click', function () { attempt(); });
					ui.row.appendChild(rb);
				});
			}
			attempt();
		});
	}

	// PU-12a picker: shared Files picker (multi-select), tray via ingestFromFiles.
	function openFromFilesDialog(pos) {
		var spot = pos || canvasSpot();
		if (!window.CheckFilesPicker) { toast('error', t('The Files picker is unavailable.')); return; }
		window.CheckFilesPicker.pickFiles({ appId: 'memocheck', title: t('Insert from Files'), multiSelect: true }).then(function (rows) {
			if (!rows || !rows.length) return;
			ingestFromFiles(rows, spot.x, spot.y);
		});
		// Empty-picker fallback lives in embeds dialog path; toast keeps context.
		setTimeout(function () {}, 0);
	}

	// PU-12d: reference-card creation (existing POST /refcards).
	// Lookup, never a raw ID field (owner rule, 2026-12-11): the dialog is
	// a search combobox over the SIBLING app's own API (its ACLs apply —
	// MemoCheck never queries sibling tables itself). The picked entity's
	// name becomes the display label automatically.
	function refToken() {
		try { if (window.OC && OC.requestToken) return OC.requestToken; } catch (e) {}
		var m = document.querySelector('meta[name="requesttoken"]');
		return (m && m.content) || '';
	}
	function siblingJson(path, signal) {
		return fetch(path, {
			headers: { 'Accept': 'application/json', 'requesttoken': refToken() },
			credentials: 'same-origin', signal: signal
		}).then(function (r) {
			return r.json().catch(function () { return null; }).then(function (b) {
				if (!r.ok) { var e = new Error(t('Search failed')); e.status = r.status; throw e; }
				return b;
			});
		});
	}
	var deckCardsCache = null;
	var refcardListCache = {};
	function refcardSearch(cardType, term, signal) {
		var q = encodeURIComponent(term || '');
		var has = function (s) { return String(s || '').toLocaleLowerCase().indexOf(String(term || '').toLocaleLowerCase()) !== -1; };
		if (cardType === 'customercheck-company') {
			return siblingJson('/index.php/apps/customercheck/api/v1/companies?q=' + q + '&limit=20', signal)
				.then(function (b) {
					return ((b && b.data) || []).map(function (c) {
						return { id: String(c.id), label: c.name || String(c.id), hint: c.status || '' };
					});
				});
		}
		if (cardType === 'customercheck-contact') {
			// CC has no global person search: persons live under their
			// company. The typed name is a PERSON name, so companies are
			// scanned (name-matched first, then a recent list) and their
			// persons filtered by name. Company of the person is the hint.
			var byCompany = {};
			var scan = function (url) {
				return siblingJson(url, signal).then(function (b) {
					var rows = (b && b.data) || [];
					rows.forEach(function (co) { byCompany[co.id] = co; });
					return rows.length;
				}).catch(function () { return 0; });
			};
			return scan('/index.php/apps/customercheck/api/v1/companies?q=' + q + '&limit=5')
				.then(function () { return scan('/index.php/apps/customercheck/api/v1/companies?limit=100&offset=0'); })
				.then(function (firstPageCount) {
					/* Companies sort by name (CustomerCheck CompanyMapper),
					 * so a fixed first-20 window silently misses any person
					 * whose company sorts later (found live 2026-12-11: the
					 * 21st+ "PU12D Probe Co" fixture). Page through up to
					 * 500 companies; the persons chain below still stops
					 * as soon as 8 matches are collected. */
					var nextPage = function (offset) {
						if (offset > 400 || firstPageCount < 100) return Promise.resolve();
						return scan('/index.php/apps/customercheck/api/v1/companies?limit=100&offset=' + offset)
							.then(function (count) {
								firstPageCount = count;
								if (count >= 100) return nextPage(offset + 100);
							});
					};
					return nextPage(100);
				})
				.then(function () {
					var companies = Object.keys(byCompany).map(function (k) { return byCompany[k]; }).slice(0, 500);
					var chain = Promise.resolve([]);
					companies.forEach(function (co) {
						chain = chain.then(function (acc) {
							if (acc.length >= 8) return acc;
							return siblingJson('/index.php/apps/customercheck/api/v1/companies/' + encodeURIComponent(co.id) + '/persons', signal)
								.then(function (pb) {
									((pb && pb.data) || []).forEach(function (p) {
										if (has(p.name)) acc.push({ id: String(p.id), label: p.name || String(p.id), hint: co.name || '' });
									});
									return acc;
								}).catch(function () { return acc; });
						});
					});
					return chain;
				});
		}
		if (cardType === 'ticketcheck-ticket' || cardType === 'projectcheck-project') {
			// Whole-list endpoints (user-scoped server-side); fetch once per
			// page session and filter in memory — no refetch per keystroke.
			if (!refcardListCache[cardType]) {
				var url = cardType === 'ticketcheck-ticket'
					? '/index.php/apps/ticketcheck/api/tickets'
					: '/index.php/apps/projectcheck/api/projects';
				refcardListCache[cardType] = siblingJson(url, signal).then(function (b) {
					if (cardType === 'ticketcheck-ticket') {
						var trows = Array.isArray(b) ? b : ((b && b.tickets) || []);
						return trows.map(function (x) {
							return { id: String(x.id), label: x.title || x.ticket_number || String(x.id), hint: [x.ticket_number, x.status].filter(Boolean).join(' · '), hay: (x.title || '') + ' ' + (x.ticket_number || '') };
						});
					}
					var prows = (b && b.projects) || [];
					return prows.map(function (x) {
						return { id: String(x.id), label: x.name || String(x.id), hint: x.customerName || '', hay: (x.name || '') + ' ' + (x.customerName || '') };
					});
				}).catch(function () { return []; });
			}
			return refcardListCache[cardType].then(function (all) {
				return all.filter(function (x) { return has(x.hay); }).slice(0, 8)
					.map(function (x) { return { id: x.id, label: x.label, hint: x.hint }; });
			});
		}
		if (cardType === 'deck-card') {
			if (!deckCardsCache) {
				deckCardsCache = siblingJson('/index.php/apps/deck/api/v1.0/boards', signal)
					.then(function (boards) {
						var list = (Array.isArray(boards) ? boards : []).filter(function (b) { return !b.archived; }).slice(0, 10);
						var chain = Promise.resolve([]);
						list.forEach(function (board) {
							chain = chain.then(function (acc) {
								return siblingJson('/index.php/apps/deck/api/v1.0/boards/' + encodeURIComponent(board.id) + '/stacks', signal)
									.then(function (stacks) {
										(Array.isArray(stacks) ? stacks : []).forEach(function (st) {
											(st.cards || []).forEach(function (card) {
												acc.push({ id: String(card.id), label: card.title || String(card.id), hint: board.title || '' });
											});
										});
										return acc;
									}).catch(function () { return acc; });
							});
						});
						return chain;
					}).catch(function () { return []; });
			}
			return deckCardsCache.then(function (all) {
				return all.filter(function (x) { return has(x.label); }).slice(0, 8);
			});
		}
		// tasks-task / calendar-event: those apps are not present/verifiable
		// in every install (menu items stay disabled-by-flag when absent).
		// Honest empty state over a raw ID field — never resurrect the ID box.
		return Promise.resolve([]);
	}

	function openRefcardDialog(cardType, label) {
		var ed = store.editor;
		if (!ed || ed.readOnly) return;
		var input = el('input', {
			class: 'mmc-input', type: 'text', id: 'mmc-ref-q',
			role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'mmc-ref-list',
			'aria-autocomplete': 'list', autocomplete: 'off',
			placeholder: t('Search…')
		});
		var chips = el('div', { class: 'mmc-picker__chips' });
		var list = el('ul', { class: 'mmc-picker__results', id: 'mmc-ref-list', role: 'listbox' });
		var picked = null;
		var byId = {};
		MMC.initPicker({
			input: input, results: list, chips: chips,
			search: function (term, signal) {
				return refcardSearch(cardType, term, signal).then(function (items) {
					items.forEach(function (it) { byId[it.id] = it; });
					return items;
				});
			},
			onChange: function (ids) { picked = ids[0] ? (byId[ids[0]] || null) : null; },
			emptyText: t('No matches found.'),
			errorText: t('Search failed')
		});
		MMC.openDialog({
			title: t('Link to: %s').replace('%s', label || cardType),
			body: el('div', { class: 'mmc-form' }, [
				el('div', { class: 'mmc-field' }, [
					el('label', { class: 'mmc-label', for: 'mmc-ref-q', text: label || cardType }),
					el('div', { class: 'mmc-picker' }, [chips, input, list])
				])
			]),
			submitLabel: t('Insert link'),
			onSubmit: async function () {
				if (!picked) { toast('error', t('Pick a result first.')); return false; }
				// Placement is the client's call (it knows the viewport):
				// claim a free spot for the server's 280x72 card footprint
				// instead of accepting the API default (40,40) — which is
				// exactly where the first text object already sits, so the
				// card rendered underneath it (owner report 2026-12-11).
				// The server recomputes a free spot itself when x/y absent.
				var spot = canvasSpot({ w: 280, h: 72 });
				await api('/pages/' + encodeURIComponent(ed.uuid) + '/refcards', {
					method: 'POST', json: { cardType: cardType, foreignId: picked.id, displayLabel: picked.label, x: spot.x, y: spot.y }
				});
				toast('success', t('Link added.'));
				renderRoute(store.route);
			}
		});
	}

	// Fill a frame body with the object's content — the same rows the linear
	// editor rendered, now inside a positioned .mmc-obj shell.
	function renderObjectContent(body, obj) {
		if (obj.type === 'text') {
			(obj.data.blocks || []).forEach(function (b) { body.appendChild(blockRow(obj, b, 'text')); });
			applyToggleVisibility(body);
		} else if (obj.type === 'checklist') {
			(obj.data.items || []).forEach(function (it) { body.appendChild(blockRow(obj, it, 'checklist')); });
		} else if (obj.type === 'ink') {
			if (window.MMCInk) body.appendChild(window.MMCInk.svgFor(obj));
		} else if (obj.type === 'shape') {
			if (window.MMCShapes) body.appendChild(window.MMCShapes.svgFor(obj));
		} else if (obj.type === 'frame') {
			// WB-06: titled container chrome — dot + title (never colour
			// alone, WCAG 1.4.1); members are sibling frames painted above.
			var fcol = (obj.data && obj.data.color) || 'blue';
			var head = el('div', { class: 'mmc-frame__head mmc-frame-color--' + fcol });
			head.appendChild(el('span', { class: 'mmc-frame__dot', 'aria-hidden': 'true' }));
			head.appendChild(el('span', {
				class: 'mmc-frame__title',
				text: (obj.data && obj.data.title) || t('Untitled frame')
			}));
			body.appendChild(head);
		} else if (obj.type === 'connector') {
			// WB-07: geometry comes from the endpoint frames, recomputed on
			// every render (canvas owns the pure geometry helper). A
			// connector whose endpoint is gone (written by another client,
			// or left dangling by a payload edit) renders a visible orphan
			// label instead of an invisible empty frame.
			var connObjs = store.editor ? docObjects(store.editor.doc) : [];
			var connG = (window.MMCCanvas && window.MMCCanvas.connectorGeometry)
				? window.MMCCanvas.connectorGeometry(connObjs, obj) : null;
			if (connG) {
				body.appendChild(window.MMCCanvas.connectorSvg(obj, connObjs));
			} else {
				body.appendChild(el('span', { class: 'mmc-connector__orphan', text: t('Connector (missing object)') }));
			}
		} else if (['text', 'checklist', 'table', 'ink', 'shape', 'image', 'file', 'audio', 'refcard'].indexOf(obj.type) === -1) {
			// BQ-1 preserve-and-placeholder: unknown future types render inert
			// and round-trip untouched (serializeObject returns null), never
			// dropped by an older client.
			body.appendChild(el('span', { class: 'mmc-obj__unknown', text: t('Unsupported object') }));
		} else {
			var r = objectRow(obj);
			if (r) body.appendChild(r);
		}
	}

	// CS-04 Page extras: start-page + delete live next to the background
	// radio so the canvas toolbar owns the whole page-level surface.
	function pageMenuExtras(page, uuid) {
		var items = [];
		// PU-12c Send-to… group (Tasks existing + Calendar new).
		sendToItems(uuid, null).forEach(function (it) { items.push(it); });
		if (items.length) items.push({ separator: true });
		// doc.page has no notebookUuid — resolve via the index row.
		var pageRow = store.pages.filter(function (p) { return p.uuid === uuid; })[0];
		var nbUuid = (pageRow && pageRow.notebookUuid) || page.notebookUuid || page.notebook || '';
		var nb = store.notebooks.filter(function (n) { return n.uuid === nbUuid; })[0];
		var isStart = nb && nb.startPageUuid === uuid;
		if (nbUuid) {
			items.push({
				icon: 'home', label: isStart ? t('Unset start page') : t('Set as start page'),
				onClick: function () { setStartPage(nbUuid, uuid, isStart, nb); }
			});
		}
		items.push({ icon: 'trash-2', label: t('Delete page'), danger: true, onClick: function () { deletePage(page); } });
		return items;
	}

	async function setStartPage(nbUuid, uuid, isStart, nb) {
		try {
			await api('/notebooks/' + encodeURIComponent(nbUuid) + '/startpage', {
				method: 'POST', json: { pageUuid: isStart ? null : uuid }
			});
			if (nb) nb.startPageUuid = isStart ? null : uuid;
			toast('success', isStart ? t('Start page removed.') : t('This page is now the notebook start page.'));
			renderRoute(store.route);
		} catch (e) { MMC.handleError(e); }
	}

	function canvasCtx(ed, extra) {
		return {
			ed: ed, readOnly: ed.readOnly,
			t: t, el: el, toast: toast, uid: uid, bid: bid, who: who,
			markDirty: markDirty, pushUndo: pushUndo, announce: announce,
			setStatus: setStatus,
			menuFor: menuFor,
			pageMenuExtra: extra || [],
			renderContent: renderObjectContent,
			focusFirstBlock: function (frame) {
				var r = frame.querySelector('.mmc-block');
				if (r) focusBlock(r, true);
			},
			createFrameAt: createFrameAt,
			createConnectorBetween: createConnectorBetween,
			frameMenuItems: frameMenuItems,
			deleteObject: deleteObject,
			createTextAt: createTextAt,
			insertObjectAt: insertObjectAt,
			insertChecklistAt: insertChecklistAt,
			insertTableAt: function (pos) {
				if (window.MMCEmbeds) window.MMCEmbeds.insertObject('table', null, embedCtx(null, pos));
			},
			insertFromFiles: function (pos) { openFromFilesDialog(pos); },
			openRefcard: openRefcardDialog,
			insertEmbedAt: function (type, pos) {
				if (window.MMCEmbeds) window.MMCEmbeds.insertObject(type, null, embedCtx(null, pos));
			},
			ingestFiles: ingestFiles,
		openFromFilesDialog: openFromFilesDialog,
		openRefcardDialog: openRefcardDialog,
		sendToItems: sendToItems,
			openWikilink: function () {
				pushUndo();
				var frame = createTextAt(canvasSpot().x, canvasSpot().y, { silent: true });
				// The link lands in this row after the dialog — keep the
				// still-empty object alive while focus is in the dialog.
				if (frame) frame.setAttribute('data-keep-empty', '1');
				var row = frame ? frame.querySelector('.mmc-block') : null;
				if (row) openWikilinkDialog(function (title2, puuid) { insertLinkToken(row, title2, puuid); });
			},
			setCanvasBg: setCanvasBg,
			canvasBg: canvasBg,
			journalAdd: journalAdd,
			journalDelete: journalDelete,
			ensureInkObject: ensureInkObject
		};
	}

	// Render one document object as rows: text/checklist get block rows,
	// embeddable types delegate to MMCEmbeds, everything else is a chip.
	function objectRow(obj) {
		if (window.MMCEmbeds) {
			var r = MMCEmbeds.objectRow(obj, embedCtx(null));
			if (r) return r;
		}
		return chipRow(obj);
	}

	/* -------- floating format toolbar -------- */
	var fmtBar = null, fmtTarget = null, savedRange = null;
	function fmtBarEl() {
		if (fmtBar) return fmtBar;
		fmtBar = el('div', { class: 'mmc-fmtbar', role: 'toolbar', 'aria-label': t('Text formatting') });
		[
			['B', 'bold', t('Bold')], ['I', 'italic', t('Italic')], ['S', 'strikeThrough', t('Strikethrough')],
			['U', 'underline', t('Underline')], ['</>', 'code', t('Code')],
			[t('Link'), 'link', t('Add link')], [t('Clear'), 'clear', t('Remove formatting')]
		].forEach(function (d) {
			var b = el('button', { type: 'button', class: 'mmc-fmtbar__btn', title: d[2], 'aria-label': d[2], text: d[0] });
			b.addEventListener('mousedown', function (e2) { e2.preventDefault(); fmtCmd(d[1]); });
			fmtBar.appendChild(b);
		});
		document.body.appendChild(fmtBar);
		return fmtBar;
	}
	function fmtDirty() {
		if (fmtTarget) {
			var row = fmtTarget.closest('.mmc-block');
			if (row) row.setAttribute('data-dirty', '1');
		}
		markDirty();
	}
	function fmtCmd(cmd) {
		if (!fmtTarget) return;
		pushUndo();
		if (cmd === 'link') {
			var rng = savedRange;
			MMC.inputDialog(t('Add link'), 'URL', { placeholder: 'https://' }).then(function (url) {
				if (url === null || String(url).trim() === '') return;
				// Forgiving input: a bare domain ("example.com", "www.x.de")
				// is a web link — add the scheme instead of failing later.
				url = String(url).trim();
				if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && /^[^\s/]+\.[^\s/]+/.test(url)) url = 'https://' + url;
				if (rng) {
					var s2 = window.getSelection();
					s2.removeAllRanges();
					s2.addRange(rng);
				}
				document.execCommand('createLink', false, url);
				fmtDirty();
			});
			return;
		}
		if (cmd === 'code') {
			var sel = window.getSelection();
			if (sel.rangeCount && !sel.isCollapsed) {
				var txt = sel.toString().replace(/&/g, '&amp;').replace(/</g, '&lt;');
				document.execCommand('insertHTML', false, '<code>' + txt + '</code>');
			}
			fmtDirty();
			return;
		}
		if (cmd === 'clear') {
			document.execCommand('unlink');
			document.execCommand('removeFormat');
			fmtDirty();
			return;
		}
		document.execCommand(cmd, false, null);
		fmtDirty();
	}
	function updateFmtBar() {
		var sel = window.getSelection();
		if (!sel || !sel.rangeCount || sel.isCollapsed) { hideFmt(); return; }
		var node = sel.anchorNode;
		var edEl = node && (node.nodeType === 1 ? node : node.parentElement);
		edEl = edEl && edEl.closest ? edEl.closest('.mmc-block__ed') : null;
		if (!edEl || (store.editor && store.editor.readOnly)) { hideFmt(); return; }
		var rect = sel.getRangeAt(0).getBoundingClientRect();
		var bar = fmtBarEl();
		bar.style.display = 'flex';
		var top = rect.top - 46;
		if (top < 4) top = rect.bottom + 6;
		bar.style.top = top + 'px';
		bar.style.left = Math.max(4, rect.left + rect.width / 2 - bar.offsetWidth / 2) + 'px';
		fmtTarget = edEl;
		savedRange = sel.getRangeAt(0).cloneRange();
	}
	function hideFmt() {
		if (fmtBar) fmtBar.style.display = 'none';
		fmtTarget = null;
	}
	document.addEventListener('mousedown', function (e) {
		if (fmtBar && !fmtBar.contains(e.target)) {
			var inEd = e.target && e.target.closest ? e.target.closest('.mmc-block__ed') : null;
			if (!inEd) hideFmt();
		}
	});

	function insertLinkToken(row, title2, uuid2) {
		var edEl = row && row.querySelector ? row.querySelector('.mmc-block__ed') : null;
		if (!edEl) return;
		pushUndo();
		var a = el('a', { class: 'mmc-wikilink', href: pageHref(uuid2), text: title2 });
		if (edEl.childNodes.length) edEl.appendChild(document.createTextNode(' '));
		edEl.appendChild(a);
		edEl.appendChild(document.createTextNode(' '));
		row.setAttribute('data-dirty', '1');
		markDirty();
	}

	// DD-05: turn the first verbatim occurrence of `title` into a wikilink
	// run — one ordinary text_blocks_upsert through the save pipeline.
	function insertMentionLink(title, puuid) {
		var ed = store.editor;
		if (!ed || !ed.doc) return false;
		var needle = title.toLowerCase();
		var objs = docObjects(ed.doc);
		for (var oi = 0; oi < objs.length; oi++) {
			var obj = objs[oi];
			if (obj.type !== 'text' || !obj.data || !Array.isArray(obj.data.blocks)) continue;
			for (var bi = 0; bi < obj.data.blocks.length; bi++) {
				var runs = obj.data.blocks[bi].runs || [];
				for (var ri = 0; ri < runs.length; ri++) {
					var txt = String(runs[ri].text || '');
					var at = txt.toLowerCase().indexOf(needle);
					if (at < 0 || runs[ri].link) continue;
					pushUndo();
					var match = txt.slice(at, at + title.length);
					var linkRun = { text: match, marks: runs[ri].marks || {}, link: { href: 'memocheck:page/' + puuid } };
					var repl = [];
					if (at > 0) repl.push({ text: txt.slice(0, at), marks: runs[ri].marks || {} });
					repl.push(linkRun);
					if (at + title.length < txt.length) repl.push({ text: txt.slice(at + title.length), marks: runs[ri].marks || {} });
					Array.prototype.splice.apply(obj.data.blocks[bi].runs, [ri, 1].concat(repl));
					rerenderBlocks();
					markDirty();
					toast('success', t('Linked “{title}”.').replace('{title}', match));
					return true;
				}
			}
		}
		return false;
	}

	// Grip button shared by block rows, chips and embed rows; `drag` enables
	// block-level pointer drag (text/checklist rows only — embeds move via
	// the objects array, not per-block reorder).
	function addGrip(row, obj, drag) {
		var grip = el('button', {
			type: 'button', class: 'mmc-block__grip',
			'aria-label': drag ? t('Block menu') : t('Object menu'),
			'aria-haspopup': 'menu',
			title: drag ? t('Drag to move · Click for menu') : t('Object menu')
		});
		// One handle language everywhere: six-dot grip = drag + menu
		// (Lucide grip-vertical), matching the canvas frame grip.
		grip.appendChild(icon('grip-vertical', 'mmc-icon--sm'));
		grip.addEventListener('click', function (e) { e.stopPropagation(); menuFor(grip, blockMenu(row, obj)); });
		if (drag) grip.addEventListener('pointerdown', function (e) { startBlockDrag(e, row, obj); });
		row.appendChild(grip);
	}

	function chipRow(obj) {
		var d = obj.data || {};
		var label = obj.type + (d.displayName ? ' — ' + d.displayName : (d.displayLabel ? ' — ' + d.displayLabel : ''));
		var row = el('div', { class: 'mmc-block mmc-block--chip', 'data-obj': obj.uuid });
		addGrip(row, obj, false);
		row.appendChild(el('span', { class: 'mmc-block__chip-label', text: label }));
		return row;
	}

	async function renderPage(uuid, signal) {
		var data;
		try {
			data = await api('/pages/' + encodeURIComponent(uuid) + '/state', { signal: signal });
		} catch (e) {
			if (e && e.name === 'AbortError') return;
			renderMissing(t('This page does not exist or was deleted.'));
			return;
		}
		if (signal && signal.aborted) return;
		var doc = data.document;
		if (!doc || !doc.page) { renderMissing(t('This page does not exist or was deleted.')); return; }

		if (store.editor && store.editor.canvasCtl && store.editor.canvasCtl.destroy) {
			store.editor.canvasCtl.destroy();
		}
		store.editor = {
			uuid: uuid, doc: doc, revision: data.revision || 0,
			readOnly: !!data.readOnly, dirty: false, saving: false,
			timer: null, blockHost: null, deletedObjects: [], shellUuids: {},
			pendingPayload: {}, undoStack: [], redoStack: [],
			canvasCtl: null, canvasBg: 'blank', inkJournal: [], geomBase: {}
		};
		var ed = store.editor;
		var page = doc.page;
		var frag = el('div', { class: 'mmc-ed' });

		var status = el('p', { class: 'mmc-editor-status', id: 'mmc-ed-status', role: 'status', text: '' });
		var title = el('input', {
			class: 'mmc-ed__title', id: 'mmc-ed-title', type: 'text',
			value: page.title || '', maxlength: '200', 'aria-label': t('Page title'),
			placeholder: t('Untitled')
		});
		if (ed.readOnly) title.readOnly = true;
		title.addEventListener('beforeinput', function () { coalescedUndo(); });
		title.addEventListener('input', markDirty);
		title.addEventListener('keydown', function (e) {
			if (e.key === 'Enter') {
				e.preventDefault();
				var first = frag.querySelector('.mmc-block .mmc-block__ed');
				if (first) focusBlock(first.parentElement, true);
			}
		});
		frag.appendChild(status);
		frag.appendChild(title);

		// Conflict tray mount — populated async when the page has open
		// conflict copies (FM-07). Empty otherwise.
		var trayMount = el('div', { class: 'mmc-ed__tray', id: 'mmc-conflict-tray' });
		frag.appendChild(trayMount);

		// Positioned canvas (CS-01): each object is a frame at obj.{x,y,w,h}.
		// ed.blockHost stays the canvas element — block rows live inside
		// .mmc-obj__body and every querySelectorAll-based consumer keeps working.
		var host = el('div', { class: 'mmc-ed__canvas', id: 'mmc-ed-blocks', role: 'group', 'aria-label': t('Page canvas') });
		ed.blockHost = host;
		ed.canvasBg = (page.canvas && page.canvas.background) || 'blank';
		ed.inkJournal = [];
		ed.geomBase = {};
		docObjects(doc).forEach(function (o) {
			ed.geomBase[o.uuid] = { x: o.x || 0, y: o.y || 0, w: o.w || 0, h: o.h || 0, rotation: o.rotation || 0, z: o.z || 0 };
		});

		var canvasCtl = null;
		if (window.MMCCanvas) {
			canvasCtl = window.MMCCanvas.mount(host, canvasCtx(ed, ed.readOnly ? [] : pageMenuExtras(page, uuid)));
			ed.canvasCtl = canvasCtl;
			if (!ed.readOnly && canvasCtl.toolbar) {
				var undoEl = canvasCtl.toolbar.querySelector('#mmc-undo-btn');
				var redoEl = canvasCtl.toolbar.querySelector('#mmc-redo-btn');
				if (undoEl) undoEl.addEventListener('click', undoEdit);
				if (redoEl) redoEl.addEventListener('click', redoEdit);
				frag.appendChild(canvasCtl.toolbar);
			}
		} else {
			docObjects(doc).forEach(function (obj) { renderObjectContent(host, obj); });
		}
		frag.appendChild(host);

		if (!docObjects(doc).length && !ed.readOnly) {
			var textObj = createTextObjectShell(40, 40, 560, 140);
			textObj.data.blocks = [
				{ blockId: bid(), kind: 'heading1', indent: 0, runs: [{ text: page.title || '', marks: { bold: true } }] },
				{ blockId: bid(), kind: 'paragraph', indent: 0, runs: [{ text: '', marks: {} }] }
			];
			doc.page.objects.push(textObj);
			ed.shellUuids[textObj.uuid] = true;
			if (canvasCtl) canvasCtl.renderObject(textObj);
			markDirty();
		}
		// CS-07: legacy pages (all objects at one placeholder point) get a
		// one-shot flow layout; geometry diffs persist via object_transform.
		if (canvasCtl && !ed.readOnly) {
			requestAnimationFrame(function () {
				if (store.editor === ed) canvasCtl.migrateIfNeeded();
			});
		}

		// Page info — tags, properties, backlinks, objects, link file.
		var tagsIn = el('input', { class: 'mmc-input', id: 'mmc-ed-tags', type: 'text', value: (page.tags || []).join(', ') });
		tagsIn.addEventListener('beforeinput', function () { coalescedUndo(); });
		tagsIn.addEventListener('input', markDirty);
		var propsIn = el('textarea', {
			class: 'mmc-textarea', id: 'mmc-ed-props', rows: '3',
			text: Object.keys(page.properties || {}).map(function (k) { return k + ': ' + page.properties[k]; }).join('\n')
		});
		propsIn.addEventListener('beforeinput', function () { coalescedUndo(); });
		propsIn.addEventListener('input', markDirty);
		var backlinks = el('div', { class: 'mmc-ed__backlinks' }, [el('p', { class: 'mmc-muted', text: t('Loading…') })]);
		api('/pages/' + encodeURIComponent(uuid) + '/backlinks').then(function (d) {
			backlinks.innerHTML = '';
			var rows = d.backlinks || [];
			if (!rows.length) { backlinks.appendChild(el('p', { class: 'mmc-muted', text: t('No pages link here yet.') })); return; }
			var ul = el('ul', { class: 'mmc-list-cards' });
			rows.forEach(function (r) {
				ul.appendChild(el('li', {}, [el('a', { class: 'mmc-list-link', href: pageHref(r.pageUuid || r.uuid) }, [
					el('span', { class: 'mmc-list-link__title', text: r.title || r.pageUuid || r.uuid })
				])]));
			});
			backlinks.appendChild(ul);
		}).catch(function () { backlinks.innerHTML = ''; });

		// DD-05: unlinked-mention suggestions — titles that appear in this
		// page's text but aren't linked yet. Suggestions never auto-apply;
		// dismissals are client-local per (page,title).
		var mentionDismissKey = 'mmc-mentions-dismissed';
		var dismissed = {};
		try { dismissed = JSON.parse(localStorage.getItem(mentionDismissKey) || '{}') || {}; } catch (e) { dismissed = {}; }
		var mentions = el('div', { class: 'mmc-ed__mentions' });
		var mentionRows = [];
		var paintMentions = function () {
			mentions.innerHTML = '';
			var rows = mentionRows.filter(function (m) { return !dismissed[uuid + '|' + m.uuid]; });
			if (!rows.length) return;
			var ul = el('ul', { class: 'mmc-mentions__list' });
			rows.forEach(function (m) {
				var ins = el('button', {
					type: 'button', class: 'mmc-btn mmc-btn--ghost mmc-mentions__apply',
					text: t('Link'), 'aria-label': t('Link “{title}”').replace('{title}', m.title)
				});
				ins.addEventListener('click', function () {
					if (insertMentionLink(m.title, m.uuid)) {
						// Remove locally — do NOT refetch: a fresh mentions GET
						// holds a file lock for its whole (multi-second) run and
						// the pending save would 409 on LockedException.
						dismissed[uuid + '|' + m.uuid] = 1;
						localStorage.setItem(mentionDismissKey, JSON.stringify(dismissed));
						paintMentions();
					}
				});
				var dis = el('button', {
					type: 'button', class: 'mmc-btn mmc-btn--ghost mmc-mentions__dismiss',
					text: '×', 'aria-label': t('Dismiss suggestion for “{title}”').replace('{title}', m.title)
				});
				dis.addEventListener('click', function () {
					dismissed[uuid + '|' + m.uuid] = 1;
					localStorage.setItem(mentionDismissKey, JSON.stringify(dismissed));
					paintMentions();
				});
				ul.appendChild(el('li', { class: 'mmc-mentions__item' }, [
					el('a', { class: 'mmc-list-link', href: pageHref(m.uuid), text: m.title }), ins, dis
				]));
			});
			mentions.appendChild(el('p', { class: 'mmc-field-hint', text: t('Titles mentioned but not linked:') }));
			mentions.appendChild(ul);
		};
		api('/pages/' + encodeURIComponent(uuid) + '/mentions').then(function (d) {
			mentionRows = d.mentions || [];
			paintMentions();
		}).catch(function () { mentions.innerHTML = ''; });

		var linkBtn = el('button', { type: 'button', class: 'mmc-btn mmc-btn--secondary', text: t('Link a file from Files') });
		var linkStatus = el('p', { class: 'mmc-field-hint' });
		linkBtn.addEventListener('click', async function () {
			if (!window.CheckFilesPicker || typeof window.CheckFilesPicker.pickFile !== 'function') {
				linkStatus.textContent = t('The Files picker is unavailable.');
				return;
			}
			var picked = null;
			try { picked = await window.CheckFilesPicker.pickFile({ appId: 'memocheck', title: t('Choose a file to link') }); }
			catch (e) { linkStatus.textContent = t('Could not link that file.'); return; }
			if (!picked || !picked.fileId) return;
			try {
				await api('/pages/' + encodeURIComponent(uuid) + '/file-links', { method: 'POST', json: { fileId: picked.fileId } });
				linkStatus.textContent = t('Linked:') + ' ' + (picked.name || '');
				toast('success', t('File linked.'));
			} catch (e) { linkStatus.textContent = (e && e.message) || t('Could not link that file.'); }
		});

		var outline = el('ul', { class: 'mmc-object-outline', id: 'mmc-object-outline' });
		docObjects(doc).forEach(function (obj) {
			var li = el('li', {});
			li.setAttribute('data-object-uuid', obj.uuid);
			var linked = !!(obj.data && obj.data.linkedFileId);
			var label = [obj.type, linked ? t('Linked file') : describeObject(obj)].filter(Boolean).join(' — ');
			li.appendChild(el('span', { text: label }));
			outline.appendChild(li);
			var d = obj.data || {};
			if (d.linkedFileId) {
				var state = el('span', { class: 'mmc-muted', text: ' · ' + t('Checking file access…') });
				li.appendChild(state);
				api('/pages/' + encodeURIComponent(uuid) + '/file-links/' + encodeURIComponent(obj.uuid)).then(function (data) {
					if (data && data.available) state.textContent = ' · ' + (data.displayName || t('Linked original:'));
					else { state.textContent = ' · ' + ((data && data.message) || t('Linked file unavailable')); state.classList.add('mmc-error'); }
				}).catch(function (e) {
					state.textContent = ' · ' + ((e && e.message) || t('Linked file unavailable'));
					state.classList.add('mmc-error');
				});
			}
		});
		if (!outline.children.length) outline.appendChild(el('li', { class: 'mmc-muted', text: t('Text only — no attachments yet.') }));

		// Reserved keys render with localized display names (schema keys stay ASCII).
		var propLabels = el('p', { class: 'mmc-field-hint', id: 'mmc-ed-props-labels' });
		var renderPropLabels = function () {
			var p = parseProps(propsIn.value);
			var parts = [];
			if (p.due) parts.push(propLabel('due') + ': ' + fmtDate(p.due));
			if (p.remind) parts.push(propLabel('remind') + ': ' + p.remind);
			propLabels.textContent = parts.join(' · ');
			propLabels.hidden = parts.length === 0;
		};
		renderPropLabels();
		propsIn.addEventListener('input', renderPropLabels);
		var propsField = field(t('Properties'), propsIn, t('One key: value per line. Reserved keys: due (Due, YYYY-MM-DD) and remind (Remind me, date or date-time).'));
		propsField.appendChild(propLabels);
		// First-run teaching (DD-03 §5.16): the property panel is the
		// teacher — one dismissible hint, stored per device, never a modal.
		var TEACH_KEY = 'mmc-props-date-hint';
		var teachSeen = false;
		try { teachSeen = localStorage.getItem(TEACH_KEY) === '1'; } catch (e) {}
		if (!teachSeen) {
			var teachBtn = el('button', { type: 'button', class: 'mmc-btn mmc-btn--tertiary', text: t('Got it') });
			var teach = el('p', { class: 'mmc-field-hint', id: 'mmc-ed-props-teach' }, [
				document.createTextNode(t('Tip: add a date here — due or remind.') + ' '),
				teachBtn
			]);
			teachBtn.addEventListener('click', function () {
				try { localStorage.setItem(TEACH_KEY, '1'); } catch (e) {}
				teach.remove();
			});
			propsField.appendChild(teach);
		}
		var infoBody = el('div', { class: 'mmc-details__body' }, [
			field(t('Tags'), tagsIn, t('Comma-separated.')),
			propsField,
			el('div', { class: 'mmc-field' }, [el('span', { class: 'mmc-label', text: t('Objects on this page') }), outline]),
			el('div', { class: 'mmc-field' }, [el('span', { class: 'mmc-label', text: t('Backlinks') }), backlinks]),
			el('div', { class: 'mmc-field' }, [el('span', { class: 'mmc-label', text: t('Possible links') }), mentions]),
			el('div', { class: 'mmc-field' }, [linkBtn, linkStatus])
		]);
		var infoDetails = el('details', { class: 'mmc-details mmc-ed__info', id: 'mmc-objects-details' }, [
			el('summary', { text: t('Page info — tags, properties, links') }), infoBody
		]);
		frag.appendChild(infoDetails);

		// DD-01: Ask your notes — same panel slot as page info. The
		// gauntlet runs server-side BEFORE any context assembly; this
		// panel only renders the honest states it returns. Citation pills
		// are whitelisted against the ask's returned source set — a cited
		// uuid that wasn't in the packet renders as unverified text,
		// never a link, never a navigation (R-02 containment layer 3).
		var askSources = {}; // client-local session state, cleared with the view
		var askBusy = false;
		var askOut = el('div', { class: 'mmc-ask__out', id: 'mmc-ask-out' });
		var askStatus = el('p', { class: 'mmc-field-hint', id: 'mmc-ask-status', role: 'status' });
		var askInput = el('textarea', {
			class: 'mmc-textarea', id: 'mmc-ask-input', rows: '3', maxlength: '2000',
			placeholder: t('Ask a question in your own words…')
		});
		var askBtn = el('button', { type: 'button', id: 'mmc-ask-send', class: 'mmc-btn mmc-btn--primary', text: t('Ask') });
		var ASK_GATE = {
			ai_disabled: t('AI is off on this instance — an admin can enable it in Settings → AI.'),
			ai_ack_required: t('AI needs an admin acknowledgement first — see Settings → AI.'),
			ai_feature_disabled: t('Ask is off — an admin can enable it in Settings → AI.'),
			ai_provider_unavailable: t('No AI provider is installed on this instance.'),
			ai_user_cap: t('You have reached today\'s AI limit — try again tomorrow.'),
			ai_instance_budget: t('This instance reached today\'s AI budget — try again tomorrow.'),
			ai_role_required: t('Your role cannot use AI features.'),
			invalid_question: t('That question is empty or too long — keep it under 2000 characters.'),
			not_found: t('That could not be found.')
		};
		var askGateMsg = function (code) {
			return ASK_GATE[code] || (code && code.indexOf('license') === 0
				? t('AI needs a license seat — see Settings → License.')
				: t('The ask could not run right now — try again.'));
		};
		var renderAskAnswer = function (answer) {
			askOut.innerHTML = '';
			var wrap = el('div', { class: 'mmc-ask__answer' });
			// Split answer text on citation tokens; verify each against the
			// packet's uuid set — whitelist, never pattern trust.
			splitAskCitations(answer, askSources).forEach(function (seg) {
				if (seg.kind === 'text') {
					wrap.appendChild(document.createTextNode(seg.text));
				} else if (seg.kind === 'cite') {
					wrap.appendChild(el('a', {
						class: 'mmc-chip mmc-ask__cite', href: pageHref(seg.uuid),
						text: seg.title || seg.uuid
					}));
				} else {
					wrap.appendChild(el('span', { class: 'mmc-muted mmc-ask__cite-unverified',
						text: t('(unverified citation)') }));
				}
			});
			askOut.appendChild(wrap);
			var srcNote = el('p', { class: 'mmc-field-hint',
				text: n('%d page used as source.', '%d pages used as sources.', Object.keys(askSources).length).replace('%d', String(Object.keys(askSources).length)) });
			askOut.appendChild(srcNote);
			if (!ed.readOnly) {
				var insBtn = el('button', { type: 'button', id: 'mmc-ask-insert', class: 'mmc-btn mmc-btn--secondary',
					text: t('Insert into page') });
				insBtn.addEventListener('click', function () {
					pushUndo();
					var textObj = docObjects(ed.doc).filter(function (o) { return o.type === 'text'; })[0];
					if (!textObj) {
						textObj = createTextObjectShell();
						ed.doc.page.objects.push(textObj);
						ed.shellUuids[textObj.uuid] = true;
					}
					answer.split(/\n+/).forEach(function (ln) {
						ln = ln.trim();
						if (ln) textObj.data.blocks.push({ blockId: bid(), kind: 'paragraph', indent: 0, runs: [{ text: ln, marks: {} }] });
					});
					textObj.data.blocks.push({ blockId: bid(), kind: 'paragraph', indent: 0,
						runs: [{ text: t('Generated by Ask'), marks: { italic: true } }] });
					rerenderBlocks();
					markDirty();
					toast('success', t('Answer inserted at the end of the page.'));
				});
				askOut.appendChild(insBtn);
			}
		};
		var pollAskJob = async function (jobId) {
			for (var i = 0; i < 40; i++) {
				var res = await api('/ai/jobs/' + jobId);
				var j = res && res.job;
				if (j && j.status === 'done') return j.result || '';
				if (j && j.status === 'failed') throw Object.assign(new Error('failed'), { error: j.errorCode || 'provider_failed' });
				await new Promise(function (r) { setTimeout(r, 1500); });
			}
			throw Object.assign(new Error('timeout'), { error: 'provider_failed' });
		};
		askBtn.addEventListener('click', async function () {
			var q = askInput.value.trim();
			if (!q || q.length > 2000 || askBusy) return;
			askBusy = true; askBtn.disabled = true;
			askOut.innerHTML = ''; askStatus.textContent = t('Checking your notes…');
			try {
				var res = await api('/ai/jobs', { method: 'POST', json: { feature: 'ask', question: q } });
				askSources = {};
				(res.sources || []).forEach(function (s) { askSources[s.uuid] = s.title || ''; });
				if (res.empty) {
					askStatus.textContent = '';
					askOut.appendChild(el('div', { class: 'mmc-empty-state' }, [
						el('p', { class: 'mmc-empty-state__text', text: t('Nothing in your notes answers that.') }),
						el('a', { class: 'mmc-btn mmc-btn--secondary', href: MMC.appBase() + '/', text: t('Search your notes') })
					]));
					return;
				}
				askStatus.textContent = t('Asking…');
				var answer = await pollAskJob(res.job.id);
				askStatus.textContent = '';
				renderAskAnswer(answer);
				if (res.sourcesStale > 0) {
					askOut.appendChild(el('p', { class: 'mmc-field-hint',
						text: t('Note: some source pages may lag the latest edits — the index is catching up.') }));
				}
			} catch (e) {
				askStatus.textContent = askGateMsg(e && e.error);
			} finally {
				askBusy = false; askBtn.disabled = false;
			}
		});
		var askPanel = el('details', { class: 'mmc-details mmc-ask', id: 'mmc-ask' }, [
			el('summary', {}, [icon('sparkles', 'mmc-icon--sm'), el('span', { text: t('Ask your notes') })]),
			el('div', { class: 'mmc-details__body' }, [
				el('p', { class: 'mmc-field-hint', text: t('Ask a question in your own words — answers cite the pages they came from.') }),
				askInput, askBtn, askStatus, askOut
			])
		]);
		// Absent, not disabled: when AI cannot run on this instance
		// (master off / feature off / no provider / status failed)
		// the panel must not exist at all. A visible form whose only
		// output is "an admin could enable this" is a dead end for
		// every non-admin user — same rule as the Calendar/Tasks
		// actions below: absent → hidden, never an error. Inserted
		// right after Page info (its original slot) only once status
		// proves the ask can actually run; the server gauntlet
		// re-checks every rung at submit time regardless, and
		// runtime denials (cap/budget/license) still surface inline.
		api('/ai/status').then(function (s) {
			var st = s && s.features && s.features.ask;
			if (!s || !s.masterEnabled || !st || !st.featureEnabled || !st.providerAvailable) return;
			if (infoDetails.parentNode) {
				infoDetails.parentNode.insertBefore(askPanel, infoDetails.nextSibling);
			}
		}).catch(function () {});

		var pageRow2 = store.pages.filter(function (p) { return p.uuid === uuid; })[0];
		var nbUuid = (pageRow2 && pageRow2.notebookUuid) || page.notebookUuid || page.notebook || '';
		var nb = store.notebooks.filter(function (n) { return n.uuid === nbUuid; })[0];
		var isStart = nb && nb.startPageUuid === uuid;
		var actions = [
			{ id: 'mmc-wikilink-btn', label: t('Insert page link'), onClick: function () {
				var focused = document.activeElement;
				var target = (focused && focused.classList && focused.classList.contains('mmc-block__ed'))
					? focused.closest('.mmc-block')
					: (function () {
						var rows = host.querySelectorAll('.mmc-block');
						return rows.length ? rows[rows.length - 1] : null;
					})();
				openWikilinkDialog(function (title2, puuid) { insertLinkToken(target, title2, puuid); });
			} }
		];
		if (nbUuid) {
			actions.push({
				id: 'mmc-set-startpage',
				label: isStart ? t('Unset start page') : t('Set as start page'),
				onClick: function () { setStartPage(nbUuid, uuid, isStart, nb); }
			});
		}
		// DD-03: link-out to Nextcloud Tasks — offered only when Tasks is
		// enabled for this user (boot feature flag); absent → hidden, never
		// an error. Creates a VTODO titled after the page with a link back.
		if (MMC.boot && MMC.boot.features && MMC.boot.features.calendar) {
			actions.push({
				id: 'mmc-send-calendar',
				label: t('Add to Calendar'),
				onClick: function () { sendPageToCalendarFlow(uuid); }
			});
		}
		if (MMC.boot && MMC.boot.features && MMC.boot.features.tasks) {
			actions.push({
				id: 'mmc-send-tasks',
				label: t('Send to Tasks'),
				onClick: async function () {
					try {
						await api('/pages/' + encodeURIComponent(uuid) + '/task', { method: 'POST', json: {} });
						toast('success', t('Task created in Tasks.'));
					} catch (e) { MMC.handleError(e); }
				}
			});
		}
		actions.push({ id: 'mmc-delete-page', label: t('Delete page'), danger: true, onClick: function () { deletePage(page); } });
		setChrome(page.title || t('Untitled'), ed.readOnly ? t('Read-only') : t('Write — everything saves automatically.'), actions);
		mount(frag);
		loadConflictTray(ed, trayMount);
		if (ed.readOnly) setStatus(t('Read-only — this file is not writable for you.'));
		else setStatus(t('Saved'));
		announce((page.title || t('Untitled')));
		var h1el = frag.querySelector('.mmc-block__ed');
		if (h1el) h1el.setAttribute('tabindex', '-1');
		var titleEl = document.getElementById('mmc-ed-title');
		if (titleEl) titleEl.focus({ preventScroll: true });
	}

	function createTextObjectShell(x, y, w, h) {
		var now = new Date().toISOString();
		var w0 = who();
		return {
			uuid: uid(), type: 'text',
			x: x !== undefined ? x : 40, y: y !== undefined ? y : 40,
			w: w !== undefined ? w : 560, h: h !== undefined ? h : 140,
			rotation: 0, z: 1,
			createdBy: w0, updatedBy: w0, createdAt: now, updatedAt: now,
			deleted: false, data: { blocks: [] }
		};
	}

	function renderMissing(msg) {
		if (store.editor && store.editor.canvasCtl && store.editor.canvasCtl.destroy) {
			store.editor.canvasCtl.destroy();
		}
		store.editor = null;
		setChrome(t('Not found'), '', [
			{ id: 'mmc-home-btn', label: t('Back to Home'), primary: true, onClick: function () { guardedNavigate({ view: 'home' }); } }
		]);
		mount(el('div', { class: 'mmc-empty-state' }, [
			el('h2', { class: 'mmc-empty-state__title', text: t('Nothing here') }),
			el('p', { class: 'mmc-empty-state__text', text: msg }),
			el('a', { class: 'mmc-btn mmc-btn--primary', href: MMC.appBase() + '/', text: t('Back to Home') })
		]));
	}

	/* --------------------- PU-07 context menus (core) --------------------- */

	function findObjectByUuid(objUuid) {
		var ed = store.editor;
		if (!ed || !ed.doc) return null;
		return docObjects(ed.doc).filter(function (o) { return o.uuid === objUuid; })[0] || null;
	}

	function canvasContextItems(host, e) {
		var ed = store.editor;
		var items = [];
		if (!ed || ed.readOnly) {
			items.push({ icon: 'info', label: t('Read-only page'), disabled: true, disabledReason: t('Read-only page') });
			return items;
		}
		var rect = host.getBoundingClientRect();
		var px = Math.max(0, e.clientX - rect.left), py = Math.max(0, e.clientY - rect.top);
		items.push({ icon: 'type', label: t('New text here'), onClick: function () { createTextAt(px, py); } });
		var cctx = canvasCtx(ed, pageMenuExtras(ed.doc.page, ed.uuid));
		[
			['image', t('Image'), 'image'], ['file', t('File'), 'file'], ['audio', t('Audio'), 'audio']
		].forEach(function (it) {
			items.push({ icon: it[2], label: t('Insert %s').replace('%s', it[1]), onClick: function () { cctx.insertEmbedAt(it[0], { x: px, y: py }); } });
		});
		items.push({ icon: 'check', label: t('Checklist'), onClick: function () { insertChecklistAt({ x: px, y: py }); } });
		items.push({ icon: 'table', label: t('Table'), onClick: function () { cctx.insertTableAt({ x: px, y: py }); } });
		items.push({ separator: true });
		['blank', 'ruled', 'grid'].forEach(function (bg) {
			items.push({
				checked: canvasBg() === bg,
				label: t('Canvas background: %s').replace('%s', t(bg === 'blank' ? 'Blank' : bg === 'ruled' ? 'Ruled' : 'Grid')),
				onClick: function () { setCanvasBg(bg); }
			});
		});
		items.push({ separator: true });
		items.push({ icon: 'undo', label: t('Undo'), hint: 'Ctrl+Z', onClick: function () { undoEdit(); } });
		items.push({ icon: 'redo', label: t('Redo'), hint: 'Ctrl+Shift+Z', onClick: function () { redoEdit(); } });
		return items;
	}

	function handleContextMenu(e) {
		if (!e.target || !e.target.closest) return;
		var ed = store.editor;
		// Text/block rows first (most specific), then frames, then canvas.
		var blockRowEl = e.target.closest('.mmc-block');
		if (blockRowEl && ed && ed.doc) {
			var buuid = blockRowEl.getAttribute('data-obj');
			var bobj = buuid ? findObjectByUuid(buuid) : null;
			if (bobj) {
				e.preventDefault();
				menuForAt(e.clientX, e.clientY, blockMenu(blockRowEl, bobj), blockRowEl);
				return;
			}
		}
		var frameEl = e.target.closest('.mmc-obj');
		if (frameEl && ed && ed.doc) {
			var fobj = findObjectByUuid(frameEl.getAttribute('data-obj'));
			if (fobj) {
				e.preventDefault();
				menuForAt(e.clientX, e.clientY, frameMenuItems(fobj, frameEl), frameEl);
				return;
			}
		}
		var tile = e.target.closest('.mmc-note-tile');
		if (tile) {
			var thref = tile.getAttribute('href') || '#';
			e.preventDefault();
			menuForAt(e.clientX, e.clientY, [
				{ icon: 'external-link', label: t('Open'), onClick: function () { window.location.href = thref; } },
				{ icon: 'link', label: t('Copy link'), onClick: function () { copyLinkText(thref); } }
			], tile);
			return;
		}
		var listLink = e.target.closest('.mmc-list-link');
		if (listLink && listLink.getAttribute('href')) {
			var lhref = listLink.getAttribute('href');
			e.preventDefault();
			menuForAt(e.clientX, e.clientY, [
				{ icon: 'external-link', label: t('Open'), onClick: function () { window.location.href = lhref; } },
				{ icon: 'link', label: t('Copy link'), onClick: function () { copyLinkText(lhref); } }
			], listLink);
			return;
		}
		var treeRowEl = e.target.closest('.mmc-tree__row');
		if (treeRowEl) {
			var tlink = treeRowEl.querySelector('.mmc-tree__label');
			var thref2 = tlink ? (tlink.getAttribute('href') || '#') : '#';
			var titems = [
				{ icon: 'external-link', label: t('Open'), onClick: function () { window.location.href = thref2; } },
				{ icon: 'link', label: t('Copy link'), onClick: function () { copyLinkText(thref2); } }
			];
			if (tlink && tlink._mmcRename) {
				titems.push({ icon: 'edit', label: t('Rename'), onClick: function () { tlink._mmcRename(); } });
			}
			e.preventDefault();
			menuForAt(e.clientX, e.clientY, titems, treeRowEl);
			return;
		}
		var host = e.target.closest('.mmc-ed__canvas');
		if (host && ed) {
			e.preventDefault();
			menuForAt(e.clientX, e.clientY, canvasContextItems(host, e), host);
			return;
		}
		// Everywhere else: native browser menu stays (PU-07 negative case).
	}

	function handleMenuKey(e) {
		var isMenuKey = e.key === 'ContextMenu' || (e.shiftKey && (e.key === 'F10' || e.key === 'f10'));
		if (!isMenuKey || !e.target || !e.target.closest) return;
		var blockRowEl = e.target.closest('.mmc-block');
		var frameEl = e.target.closest('.mmc-obj');
		var ed = store.editor;
		if (blockRowEl && ed && ed.doc) {
			var bobj = findObjectByUuid(blockRowEl.getAttribute('data-obj'));
			if (bobj) { e.preventDefault(); menuFor(blockRowEl, blockMenu(blockRowEl, bobj)); return; }
		}
		if (frameEl && ed && ed.doc) {
			var fobj = findObjectByUuid(frameEl.getAttribute('data-obj'));
			if (fobj) { e.preventDefault(); menuFor(frameEl, frameMenuItems(fobj, frameEl)); }
		}
	}

	/* ----------------------------- dispatch ----------------------------- */

	function mount(frag) {
		content.innerHTML = '';
		content.appendChild(frag);
	}
	function renderLoading() {
		mount(el('div', { class: 'mmc-loading', role: 'status' }, [
			el('span', { class: 'mmc-spinner', 'aria-hidden': 'true' }),
			el('span', { text: t('Loading…') })
		]));
	}

	function renderRoute(route) {
		if (abortCtl) abortCtl.abort();
		abortCtl = new AbortController();
		var signal = abortCtl.signal;
		store.route = route;
		renderTree();
		if (route.view !== 'page' && store.editor) {
			if (store.editor.canvasCtl && store.editor.canvasCtl.destroy) store.editor.canvasCtl.destroy();
			store.editor = null;
		}
		renderLoading();
		if (route.view === 'page') renderPage(route.uuid, signal);
		else if (route.view === 'notebook') renderNotebook(route.uuid, signal);
		else if (route.view === 'inbox') renderInbox(signal);
		else if (route.view === 'upcoming') renderUpcoming(signal);
		else renderHome();
}

	async function refreshTree() {
		await loadTree();
		renderTree();
	}

	/* ------------------------------- boot ------------------------------- */

	var booted = false;
	async function boot() {
		if (booted) return;
		booted = true;
		if (content) content.addEventListener('contextmenu', handleContextMenu);
		if (navBody) navBody.addEventListener('contextmenu', handleContextMenu);
		document.addEventListener('keydown', handleMenuKey);
		setChrome(t('Loading…'), '', []);
		try {
			await loadTree();
		} catch (e) {
			renderMissing(t('Could not load your workspace. Check the connection and retry.'));
			return;
		}
		renderTree();
		var params = (MMC.boot && MMC.boot.params) || {};
		var route = parsePath(window.location.pathname)
			|| (params.view === 'page' && params.pageUuid ? { view: 'page', uuid: params.pageUuid }
				: params.view === 'notebook' && params.notebookUuid ? { view: 'notebook', uuid: params.notebookUuid }
				: { view: 'home' });
		history.replaceState({ route: route }, '', window.location.href);
		renderRoute(route);
	}

	// Launcher (Ctrl+K) and any future in-app navigators route through the shell.
	window.MMCWorkspace = {
		navigate: function (url) {
			var r = parsePath(url);
			if (r) guardedNavigate(r); else window.location.href = url;
		},
		refresh: refreshTree
	};

	// Unit-test seam (tests/js/workspace-core.test.cjs, spec §9): pure router
	// table, dirty-guard decision, tree-builder and ops-mapper internals.
	// Not part of the app surface API — tests only.
	window.MMCWorkspaceInternals = {
		ROUTES: ROUTES,
		parsePath: parsePath,
		hrefFor: hrefFor,
		isDirty: isDirty,
		guardedNavigate: guardedNavigate,
		store: store,
		pageSection: pageSection,
		notebookPages: notebookPages,
		activeFor: activeFor,
		docObjects: docObjects,
		serializeObject: serializeObject,
		buildOps: buildOps,
		snapshotState: snapshotState,
		pushUndo: pushUndo,
		pushSnapshot: pushSnapshot,
		undoEdit: undoEdit,
		redoEdit: redoEdit,
		clearHistory: clearHistory,
		tableStructure: tableStructure,
		rerenderBlocks: rerenderBlocks,
		restoreSnapshot: restoreSnapshot,
		splitAskCitations: splitAskCitations,
		createTextObjectShell: createTextObjectShell,
		insertObjectAt: insertObjectAt,
		insertChecklistAt: insertChecklistAt,
		createTextAt: createTextAt,
		deleteObject: deleteObject,
		frameMenuItems: frameMenuItems,
		posBelowRow: posBelowRow,
		canvasSpot: canvasSpot,
		renderObjectContent: renderObjectContent,
		ensureInkObject: ensureInkObject,
		journalAdd: journalAdd,
		journalDelete: journalDelete,
		canvasCtx: canvasCtx,
		setCanvasBg: setCanvasBg,
		menuForAt: menuForAt,
		icon: icon,
		handleContextMenu: handleContextMenu
	};

	document.addEventListener('DOMContentLoaded', boot);
	if (document.readyState !== 'loading') boot();
})();
