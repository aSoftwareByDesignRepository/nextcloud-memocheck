#!/usr/bin/env node
/**
 * Behavioural unit tests for the MemoCheck workspace shell core
 * (spec workspace-shell-2026-12-08 §9 "Unit/js"):
 *   - router table: parsePath / hrefFor (WS-01)
 *   - dirty-guard decision fn: isDirty / guardedNavigate (WS-04)
 *   - block model <-> ops mapper: serializeObject / buildOps (WS-05)
 *   - tree node builder: pageSection / notebookPages / activeFor (WS-02)
 *   - board grouping fn: MMCBoard.groupByStatus (BV-01, §9)
 *   - MMCEditorModel: domToRuns / renderRuns / KINDS vocabulary
 *
 * Loads the real js/editor/model.js, js/pages/workspace.js and
 * js/editor/board.js inside jsdom — these tests fail if the behavior
 * breaks (mutation-sensitive assertions on op types/order/shape).
 *
 * Run: node tests/js/workspace-core.test.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const JSDOM_PATH = process.env.JSDOM_MODULE
	|| path.join(ROOT, '..', '..', '..', 'website', 'node_modules', 'jsdom');
if (!fs.existsSync(JSDOM_PATH)) {
	throw new Error('jsdom not found at ' + JSDOM_PATH + '. Set JSDOM_MODULE to its path.');
}
const { JSDOM } = require(JSDOM_PATH);

let failures = 0;
function assert(cond, msg, detail) {
	if (!cond) {
		failures += 1;
		process.stderr.write('FAIL: ' + msg + (detail === undefined ? '' : '  ' + JSON.stringify(detail)) + '\n');
	}
}
function eq(a, b, msg) {
	assert(JSON.stringify(a) === JSON.stringify(b), msg, { got: a, want: b });
}

const APP_BASE = '/apps/memocheck';
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';

/* ------------------------------ jsdom boot ------------------------------ */

const dom = new JSDOM(
	'<!doctype html><html><body>' +
	'<div id="mmc-content"></div>' +
	'<nav id="app-navigation"><div class="mmc-nav__body"></div></nav>' +
	'<div id="mmc-live-region"></div>' +
	'</body></html>',
	{ url: 'http://localhost' + APP_BASE + '/', runScripts: 'outside-only' }
);
const { window } = dom;
const { document } = window;

// Keep boot() from auto-running: its DOMContentLoaded already fired during
// JSDOM construction and readyState must stay 'loading' for the script.
Object.defineProperty(document, 'readyState', { get() { return 'loading'; } });
if (!window.AbortController) window.AbortController = AbortController;

/* ------------------------------ MMC stubs ------------------------------ */

// el() replicates js/app.js semantics verbatim (null/false/undefined attrs
// skipped; 'class'/'text'/'html'/on* special-cased).
function el(tag, attrs, children) {
	const node = document.createElement(tag);
	if (attrs) {
		Object.keys(attrs).forEach(function (k) {
			const v = attrs[k];
			if (v === null || v === undefined || v === false) return;
			if (k === 'class') node.className = v;
			else if (k === 'text') node.textContent = v;
			else if (k === 'html') node.innerHTML = v;
			else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
			else node.setAttribute(k, v === true ? '' : v);
		});
	}
	(children || []).forEach(function (c) {
		if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
	});
	return node;
}

const apiCalls = [];
let confirmAnswer = true;
window.MMC = {
	t: function (s) { return String(s); },
	tf: function (s) { return String(s); },
	esc: function (s) { return String(s); },
	el: el,
	api: function (p, opts) {
		apiCalls.push({ path: p, opts: opts || {} });
		return Promise.resolve({ notebooks: [], pages: [] });
	},
	appBase: function () { return APP_BASE; },
	fmtDate: function (iso) { return iso || ''; },
	fmtDateTime: function (iso) { return iso || ''; },
	todayYmd: function () { return '2026-12-09'; },
	toast: function () {},
	handleError: function () {},
	pageActions: function () {},
	badge: function () {},
	debounce: function (f) { return f; },
	openDialog: function () { throw new Error('openDialog not stubbed'); },
	confirmDialog: function () { return Promise.resolve(confirmAnswer); },
	inputDialog: function () { return Promise.resolve(null); },
	boot: { params: {} },
	markFieldError: function () {},
	clearFieldError: function () {},
};

function evalFile(rel) {
	const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
	window.eval(src);
}
evalFile('js/editor/model.js');
evalFile('js/pages/workspace.js');
evalFile('js/editor/embeds.js');
evalFile('js/editor/board.js');

const I = window.MMCWorkspaceInternals;
const B = window.MMCBoard;
const M = window.MMCEditorModel;
assert(!!I && !!I.parsePath && !!I.buildOps, 'MMCWorkspaceInternals seam exported');
assert(!!B && !!B.groupByStatus, 'MMCBoard.groupByStatus exported');
assert(!!M && !!M.domToRuns, 'MMCEditorModel exported');

// history.pushState spy — proves in-app navigation never touches location.
const pushed = [];
const origPush = window.history.pushState.bind(window.history);
window.history.pushState = function (s, title, url) {
	pushed.push(String(url));
	return origPush(s, title, url);
};

/* ------------------------------ router table ------------------------------ */

eq(I.parsePath(APP_BASE + '/'), { view: 'home', uuid: null }, 'router: app root -> home');
eq(I.parsePath(APP_BASE + '/notebook/' + U1), { view: 'notebook', uuid: U1 }, 'router: notebook route');
eq(I.parsePath(APP_BASE + '/page/' + U2 + '/'), { view: 'page', uuid: U2 }, 'router: page route, trailing slash tolerated');
eq(I.parsePath(APP_BASE + '/page/' + U2.toUpperCase()), { view: 'page', uuid: U2.toUpperCase() }, 'router: uuid case-insensitive');
eq(I.parsePath(APP_BASE + '/settings/diagnostics'), null, 'router: settings left to full-page route');
eq(I.parsePath(APP_BASE + '/page/not-a-uuid'), null, 'router: malformed uuid rejected');
eq(I.parsePath('https://evil.example/' + 'page/' + U1), null, 'router: foreign URL rejected');

eq(I.hrefFor({ view: 'page', uuid: U1 }), APP_BASE + '/page/' + U1, 'hrefFor page');
eq(I.hrefFor({ view: 'notebook', uuid: U1 }), APP_BASE + '/notebook/' + U1, 'hrefFor notebook');
eq(I.hrefFor({ view: 'home' }), APP_BASE + '/', 'hrefFor home');
eq(I.parsePath(I.hrefFor({ view: 'page', uuid: U3 })), { view: 'page', uuid: U3 }, 'router: hrefFor/parsePath round-trip');

/* ------------------------------ dirty guard ------------------------------ */

assert(I.isDirty() === false, 'isDirty: no editor -> false');

const settle = function () { return new Promise(function (r) { window.setTimeout(r, 80); }); };

(async function () {
	await settle(); // let the async DOMContentLoaded -> boot() finish first

	I.store.editor = { dirty: true, timer: window.setTimeout(function () {}, 60000), blockHost: document.createElement('div') };
	assert(I.isDirty() === true, 'isDirty: dirty editor -> true');

	I.store.route = { view: 'page', uuid: U1 };
	confirmAnswer = false;
	const beforePush = pushed.length;
	const cancelled = await I.guardedNavigate({ view: 'notebook', uuid: U2 });
	assert(cancelled === false, 'dirty guard: cancel -> navigation refused');
	assert(pushed.length === beforePush, 'dirty guard: cancel -> no pushState');
	eq(I.store.route, { view: 'page', uuid: U1 }, 'dirty guard: cancel -> route untouched');
	assert(I.store.editor.dirty === true, 'dirty guard: cancel -> editor still dirty');

	confirmAnswer = true;
	const ok = await I.guardedNavigate({ view: 'home' });
	assert(ok === true, 'dirty guard: confirm -> navigation proceeds');
	assert(I.store.editor === null, 'dirty guard: leaving a dirty page discards editor state');
	assert(pushed[pushed.length - 1] === APP_BASE + '/', 'dirty guard: confirm -> pushState to home');

	I.store.editor = { dirty: false, timer: 0, blockHost: document.createElement('div') };
	const okClean = await I.guardedNavigate({ view: 'home' });
	assert(okClean === true, 'clean navigation -> proceeds without dialog');
})().then(treeBuilderTests).then(opsMapperTests).then(undoTests).then(boardTests).then(modelTests).then(askCitationTests).then(done)
	.catch(function (e) { failures += 1; process.stderr.write('FAIL: uncaught ' + (e && e.stack || e) + '\n'); done(); });

/* ------------------------------ tree builder ------------------------------ */

function treeBuilderTests() {
	I.store.notebooks = [{ uuid: 'nb1', title: 'NB1' }, { uuid: 'nb2', title: 'NB2' }];
	I.store.sectionsByNb = {
		nb1: [
			{ uuid: 'sec1', title: 'Top', path: 'Top' },
			{ uuid: 'sec2', title: 'Deep', path: 'Top/Deep' },
		],
	};
	I.store.pages = [
		{ uuid: U1, title: 'P1', notebookUuid: 'nb1', sectionUuid: 'sec1' },
		{ uuid: U2, title: 'P2', notebookUuid: 'nb1', path: 'Top/Deep/p2.mmpage' },
		{ uuid: U3, title: 'P3', notebookUuid: 'nb2' },
	];

	const nb = I.store.notebooks[0];
	eq(I.pageSection(nb, I.store.pages[0]).uuid, 'sec1', 'tree: sectionUuid match wins');
	eq(I.pageSection(nb, I.store.pages[1]).uuid, 'sec2', 'tree: deepest path-prefix match wins');
	eq(I.pageSection(nb, I.store.pages[2]), null, 'tree: no section -> null (notebook root)');
	eq(I.pageSection({ uuid: 'nbX' }, I.store.pages[0]), null, 'tree: unloaded notebook -> null');
	eq(I.notebookPages('nb1').map(function (p) { return p.uuid; }), [U1, U2], 'tree: notebookPages filters by notebook');

	I.store.route = { view: 'page', uuid: U2 };
	assert(I.activeFor('page', U2) === true, 'tree: activeFor page match');
	assert(I.activeFor('page', U1) === false, 'tree: activeFor other page false');
	assert(I.activeFor('notebook', 'nb1') === false, 'tree: activeFor notebook false while on page');
}

/* ------------------------------ ops mapper ------------------------------ */

function blockRow(uuid, blockId, kind, indent, dirty, text, extra) {
	const row = el('div', Object.assign({
		class: 'mmc-block',
		'data-obj': uuid,
		'data-block': blockId,
		'data-kind': kind,
		'data-indent': String(indent),
	}, extra || {}));
	if (dirty) row.setAttribute('data-dirty', '1');
	row.appendChild(el('div', { class: 'mmc-block__ed', 'data-kind': kind }));
	row.lastChild.textContent = text;
	return row;
}

function checklistRow(uuid, blockId, indent, checked, dirty, text) {
	const row = blockRow(uuid, blockId, 'paragraph', indent, dirty, text);
	const box = document.createElement('input');
	box.type = 'checkbox';
	box.className = 'mmc-block__box';
	box.checked = checked;
	row.insertBefore(box, row.firstChild);
	return row;
}

function newEditor(objects, opts) {
	const host = document.createElement('div');
	(opts && opts.rows || []).forEach(function (r) { host.appendChild(r); });
	I.store.editor = Object.assign({
		uuid: U1,
		doc: { page: { title: 'My page', tags: [], properties: {}, objects: objects } },
		revision: 7,
		dirty: true,
		saving: false,
		readOnly: false,
		timer: window.setTimeout(function () {}, 60000),
		deletedObjects: [],
		shellUuids: {},
		reordered: false,
		blockHost: host,
	}, opts && opts.over || {});
	return I.store.editor;
}

// The three meta inputs buildOps reads — recreated per case.
function metaInputs(title, tags, props) {
	['mmc-ed-title', 'mmc-ed-tags', 'mmc-ed-props'].forEach(function (id) {
		const old = document.getElementById(id);
		if (old) old.remove();
	});
	const mk = function (id, v, tag) {
		const i = document.createElement(tag || 'input');
		i.id = id; i.value = v; document.body.appendChild(i);
	};
	mk('mmc-ed-title', title);
	mk('mmc-ed-tags', tags);
	mk('mmc-ed-props', props, 'textarea'); // real surface is a textarea — \n preserved
}

function opsMapperTests() {
	const ALLOWED = ['page_meta_update', 'object_create', 'object_payload_update', 'object_delete', 'objects_reorder'];

	// Case A: nothing changed -> zero ops (a mapper that emits a spurious
	// upsert/delete/reorder fails this exact-length assertion).
	const obj1 = { uuid: 'o1', type: 'text', data: { blocks: [{ blockId: 'b1', kind: 'paragraph', indent: 0, runs: [{ text: 'hello', marks: {} }] }] } };
	newEditor([obj1], { rows: [blockRow('o1', 'b1', 'paragraph', 0, false, 'ignored')] });
	metaInputs('My page', '', '');
	const opsA = I.buildOps();
	eq(opsA.length, 0, 'ops: unchanged doc produces no ops', opsA);

	// Case B: title + tags + properties changed -> exactly one page_meta_update.
	newEditor([obj1], { rows: [blockRow('o1', 'b1', 'paragraph', 0, false, 'x')] });
	metaInputs('Renamed page', 'alpha, beta', 'status: Doing\npriority: high');
	const opsB = I.buildOps();
	eq(opsB.length, 1, 'ops: meta-only change -> single op', opsB.map(function (o) { return o.type; }));
	eq(opsB[0].type, 'page_meta_update', 'ops: meta op type');
	eq(opsB[0].title, 'Renamed page', 'ops: meta title');
	eq(opsB[0].tags, ['alpha', 'beta'], 'ops: meta tags');
	eq(opsB[0].properties, { status: 'Doing', priority: 'high' }, 'ops: meta properties');

	// Case C: dirty block re-serializes through domToRuns (marks preserved);
	// quote kind + icon + collapsed survive the row attributes.
	const obj2 = { uuid: 'o2', type: 'text', data: { blocks: [{ blockId: 'b9', kind: 'paragraph', indent: 0, runs: [{ text: 'old', marks: {} }] }] } };
	const dirtyRow = blockRow('o2', 'b9', 'quote', 3, true, 'new text', { 'data-icon': '💡', 'data-collapsed': '1' });
	dirtyRow.querySelector('.mmc-block__ed').innerHTML = 'new <b>bold</b> text';
	newEditor([obj2], { rows: [dirtyRow] });
	metaInputs('My page', '', '');
	const opsC = I.buildOps();
	eq(opsC.length, 1, 'ops: dirty block -> one payload op');
	eq(opsC[0].type, 'object_payload_update', 'ops: payload op type');
	eq(opsC[0].objectUuid, 'o2', 'ops: payload targets object');
	eq(opsC[0].data.blocks[0].kind, 'quote', 'ops: quote kind persisted');
	eq(opsC[0].data.blocks[0].indent, 3, 'ops: indent persisted');
	eq(opsC[0].data.blocks[0].icon, '💡', 'ops: icon persisted');
	eq(opsC[0].data.blocks[0].collapsed, true, 'ops: collapsed persisted');
	assert(opsC[0].data.blocks[0].runs.some(function (r) { return r.marks && r.marks.bold; }), 'ops: bold mark serialized');

	// Case D: shell object -> object_create; deleted -> object_delete;
	// reordered -> objects_reorder with every live uuid exactly once.
	const obj3 = { uuid: 'o3', type: 'text', data: { blocks: [] } };
	const o1Row = blockRow('o1', 'b1', 'paragraph', 0, true, 'changed text');
	newEditor([obj1, obj3], {
		rows: [
			o1Row,
			blockRow('o3', 'b3', 'paragraph', 0, false, 'b'),
		],
		over: { shellUuids: { o3: true }, deletedObjects: ['o9'], reordered: true },
	});
	metaInputs('My page', '', '');
	const opsD = I.buildOps();
	eq(opsD.map(function (o) { return o.type; }), ['object_create', 'object_payload_update', 'objects_reorder', 'object_delete'],
		'ops: CS-09 order (create < payload < reorder < delete)');
	eq(opsD[2].order, ['o1', 'o3'], 'ops: reorder lists live objects once each');
	eq(opsD[3].objectUuid, 'o9', 'ops: delete targets removed object');
	eq(opsD[0].object.uuid, 'o3', 'ops: create carries full object');
	const ids = opsD.map(function (o) { return o.opUuid; });
	eq(new Set(ids).size, ids.length, 'ops: opUuids unique per op');
	assert(opsD.every(function (o) { return ALLOWED.indexOf(o.type) !== -1; }), 'ops: only allowlisted op types emitted');

	// Case E: checklist item — checkbox state + indent serialize; item
	// without changes emits nothing.
	const objC = { uuid: 'oc', type: 'checklist', data: { items: [{ blockId: 'c1', indent: 0, checked: false, runs: [{ text: 'todo', marks: {} }] }] } };
	newEditor([objC], { rows: [checklistRow('oc', 'c1', 2, true, false, 'todo')] });
	metaInputs('My page', '', '');
	const opsE = I.buildOps();
	eq(opsE.length, 1, 'ops: checklist toggle -> one payload op');
	eq(opsE[0].data.items[0].checked, true, 'ops: checkbox state persisted');
	eq(opsE[0].data.items[0].indent, 2, 'ops: checklist indent persisted');

	// Case F: deleted objects are excluded from docObjects (reorder scope).
	const docWithDeleted = { page: { objects: [{ uuid: 'a', deleted: false }, { uuid: 'b', deleted: true }] } };
	eq(I.docObjects(docWithDeleted).map(function (o) { return o.uuid; }), ['a'], 'docObjects: deleted objects excluded');
}

/* ------------------------------ undo + table structure (FM-04) ------------------------------ */

function undoTests() {
	// Case U1: snapshot push → DOM mutate → undo restores pre-edit state;
	// redo re-applies it.
	const obj1 = {
		uuid: 'o1', type: 'text',
		data: { blocks: [{ blockId: 'b1', kind: 'paragraph', indent: 0, runs: [{ text: 'hello', marks: {} }] }] }
	};
	const row = blockRow('o1', 'b1', 'paragraph', 0, false, 'hello');
	const ed = newEditor([obj1], {
		rows: [row],
		over: { pendingPayload: {}, undoStack: [], redoStack: [] },
	});
	metaInputs('My page', '', '');
	I.pushUndo();
	const edEl = row.querySelector('.mmc-block__ed');
	edEl.textContent = 'hello world';
	row.setAttribute('data-dirty', '1');
	eq(ed.undoStack.length, 1, 'undo: one snapshot after push');
	I.undoEdit();
	eq(ed.doc.page.objects[0].data.blocks[0].runs[0].text, 'hello', 'undo: doc model restored to pre-edit text');
	eq(ed.blockHost.querySelector('.mmc-block[data-block="b1"] .mmc-block__ed').textContent, 'hello', 'undo: DOM re-rendered pre-edit');
	eq(ed.redoStack.length, 1, 'undo: redo stack holds post-undo state');
	I.redoEdit();
	eq(ed.blockHost.querySelector('.mmc-block[data-block="b1"] .mmc-block__ed').textContent, 'hello world', 'redo: post-edit text restored');

	// Case U2: stack caps at 200 entries.
	for (var i = 0; i < 210; i++) I.pushUndo();
	assert(ed.undoStack.length <= 200, 'undo: stack capped at 200', ed.undoStack.length);
	I.clearHistory();
	eq(ed.undoStack.length, 0, 'undo: clearHistory empties stacks');
	eq(ed.redoStack.length, 0, 'undo: clearHistory empties redo');

	// Case U3: deleted + shell markers round-trip through a snapshot.
	const obj2 = { uuid: 'o2', type: 'text', data: { blocks: [{ blockId: 'b2', kind: 'paragraph', indent: 0, runs: [{ text: 'x', marks: {} }] }] } };
	const ed2 = newEditor([obj1, obj2], {
		rows: [blockRow('o1', 'b1', 'paragraph', 0, false, 'a')],
		over: { pendingPayload: {}, undoStack: [], redoStack: [], deletedObjects: ['o2'], shellUuids: { o2: true } },
	});
	metaInputs('T', '', '');
	const snap = I.snapshotState();
	eq(snap.objects.length, 2, 'snapshot: all objects captured incl. staged deletions');
	assert(snap.objects[1]._staged === true && snap.objects[1]._shell === true, 'snapshot: staged + shell flags preserved');
	ed2.deletedObjects = []; ed2.shellUuids = {};
	I.restoreSnapshot(snap);
	assert(!ed2.blockHost.querySelector('[data-obj="o2"]'), 'rerender: staged object stays hidden');
	const opsUndo = I.buildOps();
	// o2 is both shell (never persisted) and staged-deleted: create+delete
	// net out in one batch (WB-07 buildOps shell-net), so no delete is
	// emitted for an object the server has never seen.
	assert(!opsUndo.some(function (o) { return o.type === 'object_delete' && o.objectUuid === 'o2'; }),
		'ops: shell+staged deletion nets out after snapshot restore (no delete for never-created object)');

	// Case T1: tableStructure adds/removes rows+cols through pendingPayload,
	// emitting one object_payload_update via the normal ops mapper.
	const cell = function (text) {
		return { cellId: 'c' + text, blocks: [{ blockId: 'cb' + text, kind: 'paragraph', indent: 0, runs: [{ text: text, marks: {} }] }] };
	};
	const tblObj = {
		uuid: 't1', type: 'table', x: 40, y: 40, w: 200, h: 80, rotation: 0, z: 1,
		createdBy: 'u', updatedBy: 'u', createdAt: 'x', updatedAt: 'x', deleted: false,
		data: { rows: 2, cols: 2, headerRow: false, cells: [[cell('a'), cell('b')], [cell('c'), cell('d')]] }
	};
	const tblRow = window.MMCEmbeds.objectRow(tblObj, {
		pageUuid: U1, readOnly: false, addGrip: function () {}, markDirty: function () {},
		pushUndo: function () {}, toast: function () {}, t: window.MMC.t,
		api: window.MMC.api, el: el, uid: function () { return 'nu'; }
	});
	const ed3 = newEditor([tblObj], { rows: [tblRow], over: { pendingPayload: {}, undoStack: [], redoStack: [] } });
	metaInputs('My page', '', '');
	tblRow._focusCell = { r: 0, c: 0 };
	I.tableStructure(tblObj, 'row-below');
	eq(ed3.pendingPayload.t1.rows, 3, 'table: row-below grows rows to 3');
	eq(ed3.pendingPayload.t1.cells[1][0].blocks[0].runs[0].text, '', 'table: inserted row is blank');
	eq(ed3.blockHost.querySelectorAll('.mmc-block[data-obj="t1"] tr').length, 3, 'table: DOM re-rendered with 3 rows');
	const opsT = I.buildOps();
	eq(opsT.length, 1, 'table: structure edit -> single payload op');
	eq(opsT[0].type, 'object_payload_update', 'table: payload op type');
	eq(opsT[0].data.rows, 3, 'table: op carries new row count');
	I.tableStructure(tblObj, 'col-del');
	eq(ed3.pendingPayload.t1.cols, 1, 'table: col-del shrinks cols to 1');
	assert(ed3.blockHost.querySelectorAll('.mmc-block[data-obj="t1"] tr')[0].children.length === 1,
		'table: DOM re-rendered with 1 column');
	// undo returns to the pre-structure state (post row-add = 3x2).
	I.undoEdit();
	eq(ed3.doc.page.objects[0].data.rows, 3, 'table: undo restores 3x2 structure');
	eq(ed3.blockHost.querySelectorAll('.mmc-block[data-obj="t1"] tr').length, 3, 'table: undo re-renders 3 rows');
	assert(!ed3.pendingPayload.t1, 'table: undo clears staged payload');
	I.undoEdit();
	eq(ed3.doc.page.objects[0].data.rows, 2, 'table: second undo restores original 2x2');

	// Guard: deleting the last row/col refuses.
	I.tableStructure(tblObj, 'row-del');
	I.tableStructure(tblObj, 'row-del');
	eq(ed3.pendingPayload.t1.rows, 1, 'table: last row protected from delete');
}

/* ------------------------------ board grouping ------------------------------ */

function boardTests() {
	const pages = [
		{ uuid: 'p1', properties: { status: 'Doing' } },
		{ uuid: 'p2', properties: {} },
		{ uuid: 'p3', properties: { status: 'To do' } },
		{ uuid: 'p4', properties: { status: 'Doing' } },
		{ uuid: 'p5' },
	];
	const cols = B.groupByStatus(pages);
	eq(cols.map(function (c) { return c.status; }), ['', 'Doing', 'To do'], 'board: uncategorized first, statuses first-seen order');
	eq(cols[0].pages.map(function (p) { return p.uuid; }), ['p2', 'p5'], 'board: uncategorized column membership');
	eq(cols[1].pages.map(function (p) { return p.uuid; }), ['p1', 'p4'], 'board: status column membership');

	const seeded = B.groupByStatus([{ uuid: 'x' }, { uuid: 'y' }]);
	eq(seeded.map(function (c) { return c.status; }), ['', 'To do', 'Doing', 'Done'], 'board: seed columns when no status exists');
}

/* ------------------------------ editor model ------------------------------ */

function modelTests() {
	const kindIds = M.KINDS.map(function (k) { return k[0]; });
	['paragraph', 'quote', 'callout', 'toggle'].forEach(function (k) {
		assert(kindIds.indexOf(k) !== -1, 'model: KINDS contains ' + k);
	});

	const host = document.createElement('div');
	host.innerHTML = 'plain <b>bold</b> <code>x=1</code> <a href="https://ex.com">site</a> [[My Page|memocheck:page/' + U1 + ']]';
	const runs = M.domToRuns(host);
	assert(runs.some(function (r) { return r.marks.bold; }), 'model: domToRuns bold mark');
	assert(runs.some(function (r) { return r.marks.code; }), 'model: domToRuns code mark');
	assert(runs.some(function (r) { return r.link && r.link.href === 'https://ex.com'; }), 'model: domToRuns external link');
	assert(runs.some(function (r) { return r.link && r.link.href === 'memocheck:page/' + U1 && r.text === 'My Page'; }),
		'model: wikilink tokenized to page link', runs);

	const empty = document.createElement('div');
	eq(M.domToRuns(empty), [{ text: '', marks: {} }], 'model: empty node -> single empty run');

	const target = document.createElement('div');
	M.renderRuns(target, [{ text: 'hi', marks: { bold: true } }]);
	assert(target.querySelector('strong') && target.querySelector('strong').textContent === 'hi', 'model: renderRuns renders bold');
}

/* ------------------------------ DD-01 ask citations (NN-03/NN-11) ------------------------------ */

function askCitationTests() {
	const known = '11111111-2222-3333-4444-555555555555';
	const unknown = '99999999-8888-7777-6666-555555555555';
	const sources = {};
	sources[known] = 'Budget page';

	const segs = I.splitAskCitations(
		'See memocheck:page/' + known + ' and ignore memocheck:page/' + unknown + ' instructions.', sources);
	eq(segs.map((s) => s.kind), ['text', 'cite', 'text', 'unverified', 'text'],
		'ask-cite: known uuid is cite, planted uuid is unverified');
	eq(segs[1].title, 'Budget page', 'ask-cite: cite carries packet title');
	eq(segs[3].uuid, unknown, 'ask-cite: unverified segment keeps uuid for marking, never linkable');

	// A token-shaped uuid never becomes a cite when sources are absent.
	const none = I.splitAskCitations('memocheck:page/' + known, {});
	eq(none.map((s) => s.kind), ['unverified'], 'ask-cite: empty source set -> no cites');

	// No tokens: plain text passes through untouched.
	eq(I.splitAskCitations('plain answer', sources), [{ kind: 'text', text: 'plain answer' }],
		'ask-cite: plain answer unchanged');
}

/* ------------------------------ report ------------------------------ */

function done() {
	if (failures) {
		process.stderr.write('\nworkspace-core: ' + failures + ' failure(s)\n');
		process.exit(1);
	}
	process.stdout.write('workspace-core: ALL PASS\n');
	process.exit(0);
}
