#!/usr/bin/env node
/**
 * Behavioural unit tests for the MemoCheck positioned-canvas surface
 * (spec canvas-surface-2026-12-10):
 *   - MMCCanvas pure helpers: reading-order sort, degenerate-layout
 *     detection, flow migration, canvas clamping, insert freeSpot (CS-01,
 *     CS-02, CS-07, CS-11)
 *   - MMCInk pure helpers: variable-width stroke outline, eraser hit-test
 *     (CS-05)
 *   - MMCShapes.makeObject: drag geometry, line/arrow rotation encoding
 *     (CS-06)
 *   - workspace ops: object_transform geometry diffs, ink_stroke_* journal
 *     ops, canvasBackground meta, staged-delete exclusions (CS-09)
 *   - canvas mount in jsdom: frames at obj geometry, DOM order = (y,x)
 *     reading order, ink aria-hidden (CS-01, CS-08)
 *
 * Run: node tests/js/canvas-core.test.cjs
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
Object.defineProperty(document, 'readyState', { get() { return 'loading'; } });
if (!window.AbortController) window.AbortController = AbortController;
if (!window.requestAnimationFrame) {
	window.requestAnimationFrame = function (fn) { return window.setTimeout(fn, 0); };
}

/* ------------------------------ MMC stubs ------------------------------ */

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

window.MMC = {
	t: function (s) { return String(s); },
	tf: function (s) { return String(s); },
	esc: function (s) { return String(s); },
	el: el,
	api: function () { return Promise.resolve({ notebooks: [], pages: [] }); },
	appBase: function () { return APP_BASE; },
	fmtDate: function (iso) { return iso || ''; },
	fmtDateTime: function (iso) { return iso || ''; },
	todayYmd: function () { return '2026-12-10'; },
	toast: function () {},
	handleError: function () {},
	pageActions: function () {},
	badge: function () {},
	debounce: function (f) { return f; },
	openDialog: function () { throw new Error('openDialog not stubbed'); },
	confirmDialog: function () { return Promise.resolve(true); },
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
evalFile('js/editor/shapes.js');
evalFile('js/editor/ink.js');
evalFile('js/editor/canvas.js');
evalFile('js/pages/workspace.js');
evalFile('js/editor/embeds.js');

const I = window.MMCWorkspaceInternals;
const C = window.MMCCanvas;
const K = window.MMCInk;
const S = window.MMCShapes;
assert(!!I && !!I.buildOps, 'workspace internals seam exported');
assert(!!C && !!C.mount && !!C.sortForReading, 'MMCCanvas exported');
assert(!!K && !!K.strokeOutline && !!K.hitStroke, 'MMCInk exported');
assert(!!S && !!S.makeObject && !!S.svgFor, 'MMCShapes exported');

/* ------------------------- MMCCanvas pure helpers ------------------------- */

(function () {
	const a = { uuid: 'a', x: 40, y: 40 };
	const b = { uuid: 'b', x: 200, y: 10 };
	const c = { uuid: 'c', x: 10, y: 10 };
	eq(C.sortForReading([a, b, c]).map(function (o) { return o.uuid; }), ['c', 'b', 'a'],
		'canvas: reading order is (y,x)');

	// Degenerate-layout detection: 4/5 objects on one point -> legacy page.
	const legacy = [
		{ uuid: '1', x: 40, y: 40 }, { uuid: '2', x: 40, y: 40 },
		{ uuid: '3', x: 40, y: 40 }, { uuid: '4', x: 40, y: 40 },
		{ uuid: '5', x: 500, y: 500 },
	];
	assert(C.isDegenerateLayout(legacy) === true, 'canvas: >=80% same point is degenerate');
	assert(C.isDegenerateLayout([{ uuid: '1', x: 0, y: 0 }, { uuid: '2', x: 100, y: 100 }]) === false,
		'canvas: spread objects are not degenerate');
	assert(C.isDegenerateLayout([{ uuid: '1', x: 40, y: 40 }]) === false,
		'canvas: single object never migrates');

	// Second clause (CS-07): a majority of object pairs overlapping more
	// than half of the smaller rect also marks a collapsed/legacy layout.
	const piled = [
		{ uuid: 'p1', x: 0, y: 0, w: 200, h: 100 },
		{ uuid: 'p2', x: 12, y: 12, w: 200, h: 100 },
		{ uuid: 'p3', x: 24, y: 24, w: 200, h: 100 },
	];
	assert(C.isDegenerateLayout(piled) === true,
		'canvas: pairwise-overlap majority is degenerate');
	assert(C.isDegenerateLayout([
		{ uuid: 'q1', x: 0, y: 0, w: 200, h: 100 },
		{ uuid: 'q2', x: 12, y: 12, w: 200, h: 100 },
		{ uuid: 'q3', x: 400, y: 400, w: 100, h: 50 },
		{ uuid: 'q4', x: 600, y: 600, w: 100, h: 50 },
	]) === false, 'canvas: one overlapping pair of six is not degenerate');

	// Flow layout stacks objects in array order with 16px gaps.
	const fl = [
		{ uuid: 'f1', x: 40, y: 40, w: 0, h: 0, type: 'text' },
		{ uuid: 'f2', x: 40, y: 40, w: 0, h: 0, type: 'image' },
	];
	C.flowLayout(fl, 760, function (o) { return o.uuid === 'f1' ? 100 : 240; });
	eq([fl[0].x, fl[0].y], [24, 16], 'canvas: flow layout starts at (24,16)');
	eq(fl[0].h, 100, 'canvas: flow layout honours measured height');
	eq(fl[1].y, 16 + 100 + 16, 'canvas: second object stacks below first + gap');
	eq(fl[1].h, 240, 'canvas: non-flow type keeps measured height');

	// Clamp keeps objects inside the bounded column.
	const o = { type: 'text', x: -50, y: -20, w: 50, h: 10 };
	C.clampToCanvas(o, 760);
	eq([o.x, o.y], [0, 0], 'canvas: negative coords clamp to origin');
	assert(o.w >= 160, 'canvas: text min width enforced', o.w);
	const wide = { type: 'image', x: 700, y: 100, w: 500, h: 100 };
	C.clampToCanvas(wide, 760);
	assert(wide.x + wide.w <= 760, 'canvas: right edge clamps to canvas width', [wide.x, wide.w]);

	// freeSpot picks a pointer position, else below-content fallback.
	const spot = C.freeSpot([{ x: 0, y: 0, w: 300, h: 100 }], 760, { x: 400, y: 200 }, 0);
	eq(spot, { x: 400, y: 200 }, 'canvas: freeSpot prefers pointer position');
	const crowded = C.freeSpot([{ x: 0, y: 0, w: 300, h: 100 }], 760, { x: 10, y: 10 }, 0);
	assert(crowded.y >= 100, 'canvas: freeSpot pushes below a colliding object', crowded);

	// Size-aware collision (owner report 2026-12-11): the candidate's REAL
	// footprint decides — a 120px-tall insert must clear the second object
	// too, while a 30px insert fits the 100..150 gap untouched. The old
	// fixed 280x80 guess failed the first leg (landed at y=110, overlapping).
	const stack = [{ x: 0, y: 0, w: 200, h: 100 }, { x: 0, y: 150, w: 200, h: 100 }];
	const tall = C.freeSpot(stack, 760, { x: 0, y: 110 }, 0, { w: 360, h: 120 });
	assert(tall.y >= 250, 'canvas: freeSpot uses candidate height (tall insert clears both objects)', tall);
	const slim = C.freeSpot(stack, 760, { x: 0, y: 110 }, 0, { w: 360, h: 30 });
	eq(slim, { x: 0, y: 110 }, 'canvas: freeSpot keeps a candidate that fits the gap');
	const wideCand = C.freeSpot([{ x: 300, y: 0, w: 200, h: 100 }], 760, { x: 500, y: 0 }, 0, { w: 360, h: 50 });
	assert(wideCand.x === 400 && wideCand.y >= 100, 'canvas: freeSpot clamps x by candidate width, then pushes below', wideCand);

	eq(C.maxZ([{ z: 3 }, { z: 9 }, {}]), 9, 'canvas: maxZ scans z');
})();

/* --------------------------- MMCInk pure helpers --------------------------- */

(function () {
	const pts = [[0, 0, 0.5, 0, 0, 0], [10, 0, 1, 0, 0, 1], [20, 0, 0.5, 0, 0, 2]];
	const d = K.strokeOutline(pts, 4);
	assert(d.indexOf('M') === 0 && d.indexOf('Z') !== -1, 'ink: pen stroke -> closed outline path');
	assert(K.strokeOutline([], 4) === '', 'ink: empty stroke -> empty path');
	const dot = K.strokeOutline([[5, 5, 0.5, 0, 0, 0]], 4);
	assert(dot.indexOf('a') !== -1, 'ink: single-point stroke -> arc dot');

	// Eraser hit-test: a path passing near the stroke hits; far away misses.
	const stroke = { strokeId: 's1', width: 4, points: pts };
	assert(K.hitStroke(10, 3, stroke) === true, 'ink: point near stroke hits');
	assert(K.hitStroke(10, 60, stroke) === false, 'ink: distant point misses');
	assert(K.hitStroke(0, 0, stroke) === true, 'ink: endpoint hits');

	eq(K.segDist(5, 5, 0, 0, 10, 0), 5, 'ink: point-segment distance');
	eq(K.segDist(-5, 0, 0, 0, 10, 0), 5, 'ink: beyond-segment distance clamps to endpoint');
})();

/* -------------------------- MMCShapes geometry --------------------------- */

(function () {
	const ctx = { uid: function () { return 'shape-uuid'; }, who: function () { return 'tester'; } };
	const rect = S.makeObject('rectangle', 100, 50, -80, -40, { strokeColor: '#222222', strokeWidth: 2 }, ctx);
	eq([rect.x, rect.y, rect.w, rect.h], [20, 10, 80, 40], 'shapes: negative drag normalises to top-left');
	eq(rect.type, 'shape', 'shapes: type is shape');
	eq(rect.data.shapeKind, 'rectangle', 'shapes: kind persisted');

	const line = S.makeObject('line', 0, 0, 30, 40, { strokeWidth: 2 }, ctx);
	assert(Math.abs(line.rotation - 53.1) < 0.2, 'shapes: line rotation = atan2(dy,dx) deg', line.rotation);
	eq(line.w, 50, 'shapes: line length = hypot(drag)');
	assert(line.h >= 16, 'shapes: line slab height gives a hit target', line.h);
	assert(Math.abs((line.x + line.w / 2) - 15) < 0.01 && Math.abs((line.y + line.h / 2) - 20) < 0.01,
		'shapes: line frame centred on the drag midpoint', [line.x, line.y]);

	const ell = S.makeObject('ellipse', 0, 0, 60, 30, { fillColor: '#ff0000' }, ctx);
	eq(ell.data.fillColor, '#ff0000', 'shapes: fill carried for closed shapes');
	eq(rect.data.fillColor, null, 'shapes: rectangle without a fill pick stays unfilled');
	const filledRect = S.makeObject('rectangle', 0, 0, 60, 30, { fillColor: '#2563eb' }, ctx);
	eq(filledRect.data.fillColor, '#2563eb', 'shapes: rectangle carries the style-row fill pick');
	const filledArrow = S.makeObject('arrow', 0, 0, 60, 0, { fillColor: '#2563eb' }, ctx);
	eq(filledArrow.data.fillColor, null, 'shapes: open kinds never carry a fill');

	const svg = S.svgFor(rect);
	assert(svg.querySelector('rect') !== null, 'shapes: rectangle renders a rect node');
	const svgA = S.svgFor(line);
	assert(svgA.querySelector('line') !== null, 'shapes: line renders a line node');
	const arrow = S.makeObject('arrow', 0, 0, 50, 0, {}, ctx);
	assert(S.svgFor(arrow).querySelector('polygon') !== null, 'shapes: arrow renders an arrowhead');
})();

/* --------------------- workspace canvas ops + mount --------------------- */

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
	mk('mmc-ed-props', props, 'textarea');
}

function baseObject(u, over) {
	return Object.assign({
		uuid: u, type: 'text', x: 40, y: 40, w: 560, h: 140, rotation: 0, z: 1,
		createdBy: 'u', updatedBy: 'u', createdAt: 'x', updatedAt: 'x', deleted: false,
		data: { blocks: [] }
	}, over || {});
}

(function () {
	const U1 = '11111111-1111-4111-8111-111111111111';

	// Case G1: geometry diff vs geomBase -> object_transform with only the
	// changed fields; untouched objects emit nothing.
	const obj1 = baseObject('o1', { data: { blocks: [{ blockId: 'b1', kind: 'paragraph', indent: 0, runs: [{ text: 'hi', marks: {} }] }] } });
	const host1 = document.createElement('div');
	const r1 = el('div', { class: 'mmc-block', 'data-obj': 'o1', 'data-block': 'b1', 'data-kind': 'paragraph', 'data-indent': '0' });
	r1.appendChild(el('div', { class: 'mmc-block__ed' }));
	host1.appendChild(r1);
	I.store.editor = {
		uuid: U1, doc: { page: { title: 'P', tags: [], properties: {}, objects: [obj1] } },
		revision: 1, dirty: true, saving: false, readOnly: false, timer: 0,
		blockHost: host1, deletedObjects: [], shellUuids: {}, reordered: false,
		pendingPayload: {}, canvasBg: 'blank', inkJournal: [],
		geomBase: { o1: { x: 40, y: 40, w: 560, h: 140, rotation: 0, z: 1 } }
	};
	obj1.x = 120; obj1.w = 400;
	metaInputs('P', '', '');
	const opsG = I.buildOps();
	eq(opsG.map(function (o) { return o.type; }), ['object_transform'],
		'ops: moved object -> object_transform only');
	eq(opsG[0].x, 120, 'ops: transform carries new x');
	eq(opsG[0].w, 400, 'ops: transform carries new w');
	assert(opsG[0].y === undefined && opsG[0].rotation === undefined,
		'ops: transform omits unchanged fields');

	// Case G2: ink journal -> ink_stroke_add / ink_stroke_delete ops; entries
	// for uncreated shells are skipped (they ride inside object_create).
	const inkObj = baseObject('ink1', { type: 'ink', data: { strokes: [] } });
	I.store.editor.doc.page.objects.push(inkObj);
	I.store.editor.geomBase.ink1 = { x: 0, y: 0, w: 800, h: 1200, rotation: 0, z: 0 };
	I.store.editor.inkJournal = [
		{ kind: 'add', objectUuid: 'ink1', stroke: { strokeId: 's1', tool: 'pen', color: '#222', width: 2, opacity: 1, points: [[1, 1, 0.5, 0, 0, 0]] } },
		{ kind: 'del', objectUuid: 'ink1', strokeIds: ['s0'] },
		{ kind: 'add', objectUuid: 'o1', stroke: { strokeId: 's9' } }, // not an ink object — still emitted, server validates
	];
	I.store.editor.shellUuids = { newShell: true };
	I.store.editor.inkJournal.push({ kind: 'add', objectUuid: 'newShell', stroke: { strokeId: 's2' } });
	const opsI = I.buildOps();
	const strokeOps = opsI.filter(function (o) { return o.type.indexOf('ink_stroke') === 0; });
	eq(strokeOps.map(function (o) { return o.type; }), ['ink_stroke_add', 'ink_stroke_delete'],
		'ops: ink journal drains in order');
	eq(strokeOps[0].objectUuid, 'ink1', 'ops: stroke add targets ink object');
	eq(strokeOps[1].strokeIds, ['s0'], 'ops: stroke delete carries ids');
	assert(!strokeOps.some(function (o) { return o.objectUuid === 'newShell'; }),
		'ops: strokes for uncreated shell stay inside object_create');

	// Case G3: canvas background change -> page_meta_update.canvasBackground.
	I.store.editor.doc.page.canvas = { background: 'blank' };
	I.store.editor.canvasBg = 'grid';
	I.store.editor.inkJournal = [];
	I.store.editor.geomBase = {}; // no transform noise
	const opsB = I.buildOps().filter(function (o) { return o.type === 'page_meta_update'; });
	eq(opsB[0].canvasBackground, 'grid', 'ops: background rides page_meta_update');

	// Case G4: staged-deleted objects are skipped in the object loop, but
	// objects_reorder still lists them (reorder applies before deletes in
	// CS-09 order, so the server counts them live at that point).
	const delObj = baseObject('o1');
	I.store.editor = {
		uuid: U1, doc: { page: { title: 'P', tags: [], properties: {}, objects: [delObj, baseObject('o2')] } },
		revision: 1, dirty: true, saving: false, readOnly: false, timer: 0,
		blockHost: document.createElement('div'), deletedObjects: ['o1'], shellUuids: {},
		reordered: true, pendingPayload: {}, canvasBg: 'blank', inkJournal: [], geomBase: {}
	};
	metaInputs('P', '', '');
	const opsD = I.buildOps();
	assert(!opsD.some(function (o) { return o.objectUuid === 'o1' && o.type !== 'object_delete'; }),
		'ops: staged-deleted object emits no payload/transform ops');
	const ro = opsD.filter(function (o) { return o.type === 'objects_reorder'; })[0];
	eq(ro.order, ['o1', 'o2'], 'ops: reorder lists staged-deleted uuid (delete applies after reorder)');

	// Case G4b: an object created and deleted in the same unsaved batch
	// (shell + staged delete, e.g. WB-07 connector cascade) nets out —
	// no create, no delete, and reorder excludes it (never server-live).
	I.store.editor = {
		uuid: U1, doc: { page: { title: 'P', tags: [], properties: {}, objects: [baseObject('sx'), baseObject('o2')] } },
		revision: 1, dirty: true, saving: false, readOnly: false, timer: 0,
		blockHost: document.createElement('div'), deletedObjects: ['sx'], shellUuids: { sx: true },
		reordered: true, pendingPayload: {}, canvasBg: 'blank', inkJournal: [], geomBase: {}
	};
	metaInputs('P', '', '');
	const opsNet = I.buildOps();
	assert(!opsNet.some(function (o) { return o.objectUuid === 'sx' || (o.object && o.object.uuid === 'sx'); }),
		'ops: shell create+delete in one batch emits no ops for the object');
	eq(opsNet.filter(function (o) { return o.type === 'objects_reorder'; })[0].order, ['o2'],
		'ops: reorder excludes shell-deleted uuid');

	// Case G5: mount renders frames at object geometry, DOM order = reading
	// order, ink frame is aria-hidden, toolbar exists.
	const mObj1 = baseObject('m1', { y: 300, x: 40, data: { blocks: [{ blockId: 'mb1', kind: 'paragraph', indent: 0, runs: [{ text: 'low', marks: {} }] }] } });
	const mObj2 = baseObject('m2', { y: 10, x: 40, data: { blocks: [{ blockId: 'mb2', kind: 'paragraph', indent: 0, runs: [{ text: 'high', marks: {} }] }] } });
	const mInk = baseObject('m3', { type: 'ink', x: 0, y: 0, z: 0, data: { strokes: [] } });
	const mDoc = { page: { title: 'P', tags: [], properties: {}, canvas: { background: 'ruled' }, objects: [mObj1, mObj2, mInk] } };
	I.store.editor = {
		uuid: U1, doc: mDoc, revision: 1, dirty: false, saving: false, readOnly: false, timer: 0,
		blockHost: null, deletedObjects: [], shellUuids: {}, reordered: false,
		pendingPayload: {}, canvasBg: 'ruled', inkJournal: [], geomBase: {}
	};
	const mHost = document.createElement('div');
	Object.defineProperty(mHost, 'clientWidth', { value: 780, configurable: true });
	document.body.appendChild(mHost);
	const ctl = C.mount(mHost, I.canvasCtx(I.store.editor));
	I.store.editor.blockHost = mHost;
	I.store.editor.canvasCtl = ctl;
	const frames = mHost.querySelectorAll('.mmc-obj');
	eq(frames.length, 3, 'mount: one frame per live object');
	eq([frames[0].getAttribute('data-obj'), frames[1].getAttribute('data-obj'), frames[2].getAttribute('data-obj')],
		['m3', 'm2', 'm1'], 'mount: DOM order follows (y,x) reading order');
	const f2 = mHost.querySelector('.mmc-obj[data-obj="m2"]');
	eq(f2.style.top, '10px', 'mount: frame positioned at object y');
	eq(f2.style.left, '40px', 'mount: frame positioned at object x');
	eq(f2.style.width, '560px', 'mount: frame width from object');
	const fInk = mHost.querySelector('.mmc-obj[data-obj="m3"]');
	eq(fInk.getAttribute('aria-hidden'), 'true', 'mount: ink frame is aria-hidden');
	assert(mHost.classList.contains('mmc-ed__canvas--ruled'), 'mount: canvas background class applied');
	assert(!!ctl.toolbar && ctl.toolbar.querySelector('#mmc-undo-btn'), 'mount: toolbar carries undo button');
	assert(!!ctl.toolbar.querySelector('#mmc-tool-pen'), 'mount: toolbar carries pen tool');
	assert(!!ctl.toolbar.querySelector('#mmc-insert-btn'), 'mount: toolbar carries insert menu');
	assert(!!ctl.toolbar.querySelector('#mmc-canvas-more-btn'), 'mount: toolbar carries ⋯ overflow (mobile bar)');
	assert(!!ctl.toolbar.querySelector('#mmc-canvas-teach'), 'mount: first-run teach line renders');
	// CS-08: the visually-hidden outline mirrors canvas reading order.
	const outline = mHost.querySelector('.mmc-obj-outline');
	assert(!!outline, 'mount: SR outline list present');
	eq(Array.prototype.map.call(outline.querySelectorAll('li'), function (li) { return li.textContent; }).length,
		3, 'mount: SR outline lists every live object');

	// Case G6: createTextAt pushes a shell text object + frame at the click
	// point; buildOps emits object_create carrying the geometry.
	const created = I.createTextAt(220, 90);
	const cuuid = created.getAttribute('data-obj');
	const cobj = mDoc.page.objects.filter(function (o) { return o.uuid === cuuid; })[0];
	eq([cobj.x, cobj.y], [220, 90], 'createTextAt: object positioned at click point');
	assert(I.store.editor.shellUuids[cuuid] === true, 'createTextAt: object is a shell');
	eq(mDoc.page.objects[mDoc.page.objects.length - 1].uuid, cuuid,
		'createTextAt: object appended to the objects array');
	mHost.remove();
})();

/* --------------------- WB-06/WB-07/WB-08 pure helpers --------------------- */

(function () {
	assert(!!C.anchorPoint && !!C.connectorGeometry && !!C.frameMembers && !!C.marqueeHits,
		'WB: pure helpers exported');

	const a = { uuid: 'a', type: 'text', x: 100, y: 100, w: 200, h: 100, deleted: false };
	const b = { uuid: 'b', type: 'text', x: 500, y: 300, w: 200, h: 100, deleted: false };
	eq(C.anchorPoint(a, 'right'), { x: 300, y: 150 }, 'WB-07: right anchor is mid-right edge');
	eq(C.anchorPoint(a, 'top'), { x: 200, y: 100 }, 'WB-07: top anchor is mid-top edge');
	eq(C.dominantAnchor(a, b), 'right', 'WB-07: dominant anchor faces the target (horizontal)');
	eq(C.oppositeAnchor('right'), 'left', 'WB-07: opposite anchor');

	const conn = { uuid: 'c1', type: 'connector', x: 0, y: 0, w: 2, h: 2, deleted: false,
		data: { fromUuid: 'a', toUuid: 'b', fromAnchor: 'right', toAnchor: 'left', color: '#2563eb', width: 3 } };
	const g1 = C.connectorGeometry([a, b, conn], conn);
	eq([g1.x1, g1.y1, g1.x2, g1.y2], [300, 150, 500, 350], 'WB-07: geometry from endpoint anchors');
	eq(g1.bbox, { x: 300, y: 150, w: 200, h: 200 }, 'WB-07: bbox spans the anchors');
	// Endpoint move recomputes geometry (follows-move, WB-07).
	const bMoved = Object.assign({}, b, { x: 700, y: 300 });
	const g2 = C.connectorGeometry([a, bMoved, conn], conn);
	assert(g2.x2 === 700 && g2.bbox.w === 400, 'WB-07: geometry follows a moved endpoint', g2);
	assert(C.connectorGeometry([a, Object.assign({}, b, { deleted: true }), conn], conn) === null,
		'WB-07: deleted endpoint yields no geometry');

	// WB-06 membership: centre inside, innermost frame wins when nested.
	const outer = { uuid: 'outer', type: 'frame', x: 0, y: 0, w: 900, h: 600, deleted: false };
	const inner = { uuid: 'inner', type: 'frame', x: 80, y: 80, w: 400, h: 300, deleted: false };
	const member = { uuid: 'm', type: 'text', x: 150, y: 150, w: 100, h: 60, deleted: false };
	const outside = { uuid: 'out', type: 'text', x: 1200, y: 900, w: 100, h: 60, deleted: false };
	const all = [outer, inner, member, outside, conn, { uuid: 'ink1', type: 'ink', x: 100, y: 100, w: 50, h: 50, deleted: false }];
	assert(C.innermostFrame(all, member) === inner, 'WB-06: innermost containing frame wins');
	assert(C.innermostFrame(all, outside) === null, 'WB-06: centre outside every frame -> no member');
	eq(C.frameMembers(all, inner).map(function (o) { return o.uuid; }), ['m'],
		'WB-06: members exclude connectors/ink and outer-frame indirect members');
	eq(C.frameMembers(all, outer).map(function (o) { return o.uuid; }), ['inner'],
		'WB-06: a nested frame is itself a member of the outer frame');
	// WB-06 nested move (re-check probe): moving the outer frame must carry
	// the whole subtree — inner frame AND its member — not innermost-only.
	assert(!!C.frameMoveSet, 'WB-06: frameMoveSet exported');
	eq(C.frameMoveSet(all, outer).map(function (o) { return o.uuid; }).sort(), ['inner', 'm', 'outer'],
		'WB-06: frameMoveSet is transitive over nested frames');
	eq(C.frameMoveSet(all, inner).map(function (o) { return o.uuid; }).sort(), ['inner', 'm'],
		'WB-06: inner frameMoveSet carries only its own subtree');
	eq(C.frameMoveSet(all, outer).some(function (u) { return u === 'out'; }), false,
		'WB-06: frameMoveSet excludes outside objects');
	// WB-06/WB-08 applied group delta (re-check): one delta bounded by the
	// GROUP edges, never per-object clamping that would distort spacing.
	assert(!!C.appliedGroupDelta, 'WB-06: appliedGroupDelta exported');
	const grp = [{ x: 0, y: 10, w: 100 }, { x: 150, y: 20, w: 100 }];
	eq(C.appliedGroupDelta(grp, 999, -5, 300), { dx: 50, dy: -5 },
		'WB-06: rightward delta stops at the group right edge, not the primary edge');
	eq(C.appliedGroupDelta(grp, -999, -999, 300), { dx: 0, dy: -10 },
		'WB-06: delta stops at canvas left/top edges');
	eq(C.appliedGroupDelta(grp, 10, 30, 300), { dx: 10, dy: 30 },
		'WB-06: in-bounds delta passes through unchanged');
	eq(C.appliedGroupDelta([], 10, 10, 300), { dx: 0, dy: 0 },
		'WB-06: empty group delta is zero');
	eq(C.appliedGroupDelta([{ x: 250, y: 0, w: 100 }], 100, 5, 300), { dx: 0, dy: 5 },
		'WB-06: already-overflowing group never moves right');

	// WB-08 marquee hits: rect intersection, ink/connectors excluded.
	const hits = C.marqueeHits(all, { x: 0, y: 0, w: 600, h: 450 });
	eq(hits.map(function (o) { return o.uuid; }).sort(), ['inner', 'm', 'outer'],
		'WB-08: marquee selects intersecting objects only (no ink/connector)');
	eq(C.marqueeHits(all, { x: 5000, y: 5000, w: 10, h: 10 }).length, 0,
		'WB-08: empty marquee hits nothing');

	// Connector SVG: line + arrowhead polygon at the target, authored colour.
	const svg = C.connectorSvg(Object.assign({}, conn, g1.bbox), [a, b, conn]);
	assert(svg.querySelector('line') !== null, 'WB-07: connector renders a line');
	assert(svg.querySelector('polygon') !== null, 'WB-07: connector renders an arrowhead at target');
	assert(svg.querySelector('line').getAttribute('stroke') === '#2563eb',
		'WB-07: connector stroke comes from data.color');
	// WB-07 stale persisted bbox (re-check probe): render must follow the
	// recomputed anchor geometry, not the connector's stored x/y/w/h.
	const stale = C.connectorSvg(Object.assign({}, conn, { x: 0, y: 0, w: 2, h: 2 }), [a, b, conn]);
	eq([stale.querySelector('line').getAttribute('x1'), stale.querySelector('line').getAttribute('x2')],
		['0', '200'], 'WB-07: connector line uses recomputed bbox, not stale stored bbox');
	eq(stale.getAttribute('viewBox'), '0 0 200 200',
		'WB-07: connector viewBox uses recomputed bbox');
	// Orphan connector (endpoint gone) yields an empty svg — the workspace
	// layer renders the visible orphan label for this case (e2e leg).
	const orphanSvg = C.connectorSvg(conn, [a]);
	assert(orphanSvg.querySelector('line') === null,
		'WB-07: orphan connector renders no line (geometry null)');
})();

/* ------------------------------ report ------------------------------ */

if (failures) {
	process.stderr.write('\ncanvas-core: ' + failures + ' failure(s)\n');
	process.exit(1);
}
process.stdout.write('canvas-core: all tests passed\n');
