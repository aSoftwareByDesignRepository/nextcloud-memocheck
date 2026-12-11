/**
 * Whiteboard affordances smoke (spec whiteboard-affordances-2026-12-10).
 *
 *   WB-01 grip/resize never overlap body text (bounding boxes)
 *   WB-02 one aligned text column across paragraph/bullet/ordered/
 *         checklist/toggle at equal indent (bounding boxes)
 *   WB-03 one menu width: pop menu == insert menu == slash menu
 *   WB-04 always-visible "New page" in tree (ghost icon + foot add-row) + empty section
 *   WB-05 notebook color/icon: API validation + picker + tile/tree badge
 *   WB-08 marquee/shift-click multi-select + aria-live count
 *   WB-06 frame from selection: move carries members, delete keeps members
 *   WB-07 attached connector: keyboard create, follows move, endpoint cascade
 *
 * Run:
 *   node nextcloud/apps/memocheck/tests/e2e/whiteboard-affordances-smoke.mjs
 *
 * Prerequisites: docker compose service `nextcloud` up.
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';
import { existsSync } from 'node:fs';

const AXE_PATH = new URL('../../../../../website/node_modules/axe-core/axe.min.js', import.meta.url).pathname;
const HAS_AXE = existsSync(AXE_PATH);

const ts = stamp();
const { check, finish } = reporter('Whiteboard affordances smoke');
const V1 = '/api/v1';
const uid = () => crypto.randomUUID();
const apiRetry = async (api, path, options, tries = 8) => {
	// Shared lab: concurrent sessions reinstall/restart the app, producing
	// transient 404/500 windows (proven 2026-12-11: app flips 404→401 in
	// ~30s cycles). Retry both; a REAL 404/500 still fails after 8 tries.
	let r;
	for (let i = 0; i < tries; i++) {
		r = await api(path, options);
		if (r.status() !== 500 && r.status() !== 404) return r;
		await new Promise((res) => setTimeout(res, 1200));
	}
	return r;
};
const near = (a, b, tol = 2) => Math.abs(a - b) <= tol;

const browser = await chromium.launch({ headless: true });
try {
	const { page, context, api } = await login(browser);
	await page.setViewportSize({ width: 1400, height: 900 });
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => {
		if (m.type() === 'error' && !m.text().includes('Failed to load resource')) errors.push('console: ' + m.text());
	});
	let lastOpsPayload = '';
	page.on('request', (req) => {
		if (req.url().includes('/operations') && req.method() === 'POST') lastOpsPayload = req.postData() || '';
	});
	page.on('response', (r) => {
		if (r.status() === 404 && r.url().includes('memocheck')) errors.push('404: ' + r.url());
		if (r.status() >= 400 && r.url().includes('/operations')) {
			r.text().then((t) => errors.push('operations ' + r.status() + ': ' + t.slice(0, 300) + ' PAYLOAD ' + lastOpsPayload.slice(0, 1800))).catch(() => {});
		}
	});

	/* ------------------------- fixture: coloured notebook ------------------------- */
	let r = await apiRetry(api, `${APP}${V1}/notebooks`, {
		method: 'POST',
		data: { title: 'WB ' + ts, blueprint: 'blank', color: 'blue', icon: 'library' },
	});
	let body = await r.json().catch(() => ({}));
	check(r.status() === 201 && body.notebook?.color === 'blue' && body.notebook?.icon === 'library',
		'WB-05: create notebook accepts color+icon', { status: r.status(), nb: body.notebook });
	const nbUuid = body.notebook.uuid;

	r = await apiRetry(api, `${APP}${V1}/notebooks`, { method: 'POST', data: { title: 'WB bad ' + ts, color: 'chartreuse' } });
	check(r.status() === 422, 'WB-05: invalid color rejected with 422', { status: r.status() });

	r = await apiRetry(api, `${APP}${V1}/notebooks/${nbUuid}/sections`, { method: 'POST', data: { title: 'WB empty section ' + ts } });
	check(r.ok(), 'fixture: section created (left empty)', { status: r.status() });

	r = await apiRetry(api, `${APP}${V1}/pages`, { method: 'POST', data: { notebookUuid: nbUuid, title: 'WB page ' + ts } });
	const pageUuid = (await r.json()).page.uuid;

	/* Seed one text object with every block kind + one checklist object. */
	const state = await (await api(`${APP}${V1}/pages/${pageUuid}/state`)).json();
	const now = new Date().toISOString();
	const block = (kind, text, extra = {}) => ({ blockId: uid().slice(0, 8), kind, indent: 0, runs: [{ text, marks: {} }], ...extra });
	const baseObj = (type, data, x, y, z) => ({
		uuid: uid(), type, x, y, w: 560, h: 220, rotation: 0, z,
		createdBy: 'e2e', updatedBy: 'e2e', createdAt: now, updatedAt: now, deleted: false, data,
	});
	const ops = [
		{ opUuid: uid(), type: 'object_create', object: baseObj('text', { blocks: [
			block('paragraph', 'aligned paragraph'),
			block('bulletItem', 'aligned bullet'),
			block('orderedItem', 'aligned numbered'),
			block('toggle', 'aligned toggle'),
		] }, 40, 40, 1) },
		{ opUuid: uid(), type: 'object_create', object: baseObj('checklist', { items: [
			{ blockId: uid().slice(0, 8), indent: 0, checked: false, runs: [{ text: 'aligned todo', marks: {} }] },
		] }, 40, 320, 2) },
		// Free (non-flow) object so WB-01 can measure the S/SE corner
		// handles a width-only text frame deliberately does not have.
		{ opUuid: uid(), type: 'object_create', object: Object.assign(
			baseObj('shape', { shapeKind: 'rectangle', strokeColor: '#2563eb', strokeWidth: 2, opacity: 1 }, 40, 600, 3), { w: 180, h: 120 }) },
	];
	r = await apiRetry(api, `${APP}${V1}/pages/${pageUuid}/operations`, {
		method: 'POST',
		data: { batchUuid: uid(), baseRevision: state.revision, ops },
	});
	check(r.ok(), 'fixture: seeded paragraph/bullet/ordered/toggle/checklist blocks', { status: r.status(), body: (await r.text().catch(() => '')).slice(0, 300) });

	// Bounded reload-retry: shared-lab load/app-flip windows can stall the
	// first direct load past 30s (observed 2026-12-11); a real mount failure
	// still throws on the second attempt.
	for (let attempt = 0; ; attempt++) {
		await page.goto(`${BASE}${APP}/page/${pageUuid}`, { waitUntil: 'domcontentloaded' });
		try {
			await page.waitForSelector('#mmc-ed-blocks .mmc-obj--text', { timeout: 30000 });
			break;
		} catch (e) {
			if (attempt >= 1) throw e;
		}
	}
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	await page.evaluate(() => document.getElementById('mmc-ed-blocks')?.scrollIntoView({ block: 'start' }));
	await page.waitForTimeout(400);

	/* ------------------------- WB-01: no occlusion ------------------------- */
	// Select the text frame so grip + resize handles are shown.
	await page.locator('.mmc-obj--text').first().click({ position: { x: 300, y: 8 }, force: true }).catch(() => {});
	await page.evaluate(() => {
		const f = document.querySelector('.mmc-obj--text');
		if (f) f.focus();
	});
	await page.waitForTimeout(300);
	const wb01 = await page.evaluate(() => {
		const frame = document.querySelector('.mmc-obj--text');
		const grip = frame?.querySelector('.mmc-obj__grip');
		const ed = frame?.querySelector('.mmc-block__ed');
		const rzE = frame?.querySelector('.mmc-obj__rz--e');
		const rzSe = frame?.querySelector('.mmc-obj__rz--se');
		const conn = frame?.querySelector('.mmc-obj__conn');
		const fr = frame?.getBoundingClientRect();
		const gr = grip?.getBoundingClientRect();
		const er = ed?.getBoundingClientRect();
		const rr = rzE?.getBoundingClientRect();
		const sr = rzSe?.getBoundingClientRect();
		const cr = conn?.getBoundingClientRect();
		const sq = rzE ? getComputedStyle(rzE, '::after') : null;
		const ctr = (r) => r ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } : null;
		return {
			overlap: gr && er ? !(gr.bottom <= er.top + 1 || gr.right <= er.left || gr.left >= er.right) : null,
			gripBottom: gr?.bottom, edTop: er?.top,
			// Standard grip: six-dot SVG icon, zero glyph text.
			gripSvg: grip ? !!grip.querySelector('svg') : null,
			gripText: grip ? grip.textContent.trim() : null,
			// Figma-style squares centered ON the outline (2026-12-11):
			// E handle center on the right edge, SE center on the corner,
			// 44px hit boxes, identical 12px square visuals.
			rzE: ctr(rr), rzSe: ctr(sr),
			frameRight: fr?.right, frameBottom: fr?.bottom, frameLeft: fr?.left,
			rzSqW: sq ? parseFloat(sq.width) : null, rzSqH: sq ? parseFloat(sq.height) : null,
			rzSqRadius: sq?.borderRadius || null,
			// Paint contract (owner report 2026-12-11): NC core's pale
			// button repaint must not turn hit boxes into visible pale
			// squares with hollow glyphs — hit transparent, glyph solid.
			rzBg: rzE ? getComputedStyle(rzE).backgroundColor : null,
			rzSqBg: sq?.backgroundColor || null,
			gripBg: grip ? getComputedStyle(grip).backgroundColor : null,
			connPlus: conn ? getComputedStyle(conn, '::after').content : null,
			rzVisible: rzE ? getComputedStyle(rzE).display === 'flex' : null,
			// Connector port on the LEFT edge midpoint (never stacked on
			// the east resize square).
			conn: ctr(cr),
			connVisible: conn ? getComputedStyle(conn).display === 'block' : null,
		};
	});
	check(wb01.overlap === false, 'WB-01: move grip rect does not overlap first text line', wb01);
	check(wb01.gripSvg && wb01.gripText === '', 'WB-01: frame grip is a standard SVG grip icon, no text glyph', wb01);
	check(wb01.rzVisible && wb01.rzE && Math.abs(wb01.rzE.x - wb01.frameRight) <= 2 && wb01.rzE.w >= 40,
		'WB-01: east resize square centered on the right edge with ≥40px hit box', wb01);
	check(near(wb01.rzSqW, 12, 0.6) && near(wb01.rzSqW, wb01.rzSqH, 0.6),
		'WB-01: resize handle visual is a 12px square (not a pill/circle)', wb01);
	check(wb01.rzBg === 'rgba(0, 0, 0, 0)' && wb01.gripBg === 'rgba(0, 0, 0, 0)'
		&& wb01.rzSqBg !== 'rgba(0, 0, 0, 0)' && wb01.rzSqBg !== null,
		'WB-01: handle hit boxes paint transparent, glyphs solid (no NC pale repaint boxes)', wb01);
	check((wb01.connPlus || '').includes('+'),
		'WB-01: connect port glyph is a "+" in a ring (not a bare dot)', wb01);
	// Free-object handles: S centered on the bottom edge, SE on the corner.
	await page.evaluate(() => document.querySelector('.mmc-obj--shape')?.focus());
	await page.waitForTimeout(300);
	const wb01Free = await page.evaluate(() => {
		const frame = document.querySelector('.mmc-obj--shape');
		const fr = frame?.getBoundingClientRect();
		const ctrOf = (sel) => {
			const r = frame?.querySelector(sel)?.getBoundingClientRect();
			return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } : null;
		};
		return {
			s: ctrOf('.mmc-obj__rz--s'), se: ctrOf('.mmc-obj__rz--se'),
			right: fr?.right, bottom: fr?.bottom, cx: fr ? fr.x + fr.width / 2 : null,
		};
	});
	check(wb01Free.s && Math.abs(wb01Free.s.x - wb01Free.cx) <= 2 && Math.abs(wb01Free.s.y - wb01Free.bottom) <= 2 && wb01Free.s.w >= 40,
		'WB-01: south resize square centered on the bottom edge with ≥40px hit box', wb01Free);
	check(wb01Free.se && Math.abs(wb01Free.se.x - wb01Free.right) <= 2 && Math.abs(wb01Free.se.y - wb01Free.bottom) <= 2 && wb01Free.se.w >= 40,
		'WB-01: SE resize square centered on the corner with ≥40px hit box', wb01Free);
	// Functional: dragging the SE square resizes BOTH axes (180×120 → 240×160).
	// Ensure the Select tool is active: the preamble force-click above can
	// land on a canvasbar tool button (sticky bar overlays the scrolled
	// frame top), and Pen mode's ink overlay legitimately covers the canvas.
	await page.click('#mmc-tool-select').catch(() => {});
	await page.waitForTimeout(250);
	// Scroll into view first (synthetic coords below the fold hit nothing)
	// and bounded-refocus (autosave re-renders can transiently clear the
	// selection, hiding the handles — same pattern as the WB-07 legs).
	await page.locator('.mmc-obj--shape').scrollIntoViewIfNeeded().catch(() => {});
	let seBox = null;
	for (let attempt = 0; attempt < 4 && !seBox; attempt++) {
		seBox = await page.locator('.mmc-obj--shape .mmc-obj__rz--se').boundingBox().catch(() => null);
		if (!seBox) {
			await page.evaluate(() => document.querySelector('.mmc-obj--shape')?.focus());
			await page.waitForTimeout(400);
		}
	}
	if (seBox) {
		await page.mouse.move(seBox.x + seBox.width / 2, seBox.y + seBox.height / 2);
		await page.mouse.down();
		await page.mouse.move(seBox.x + seBox.width / 2 + 60, seBox.y + seBox.height / 2 + 40, { steps: 10 });
		await page.mouse.up();
	}
	await page.waitForTimeout(800);
	const shapeSize = await page.evaluate(() => {
		const f = document.querySelector('.mmc-obj--shape');
		return f ? { w: parseInt(f.style.width, 10), h: parseInt(f.style.height, 10) } : null;
	});
	check(shapeSize && Math.abs(shapeSize.w - 240) <= 4 && Math.abs(shapeSize.h - 160) <= 4,
		'WB-01: dragging the SE square resizes width and height (+60/+40)', shapeSize);
	// Let the SE-drag autosave fully settle before the E drag: its
	// re-render rebuilds frames from the server doc, so an E resize made
	// during the save window would be raced back to the pre-drag width.
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 20000 }).catch(() => {});
	await page.waitForTimeout(1200);
	// Functional: east square on a flow (text) frame resizes width only.
	await page.click('#mmc-tool-select').catch(() => {});
	await page.evaluate(() => document.querySelector('.mmc-obj--text')?.focus());
	await page.waitForTimeout(300);
	const eBefore = await page.evaluate(() => parseInt(document.querySelector('.mmc-obj--text')?.style.width || '0', 10));
	// Bounded refocus (WB-07 pattern): the SE-drag autosave re-render can
	// consume several focuses before the selection sticks and the handle
	// gets a layout box.
	await page.locator('.mmc-obj--text').first().scrollIntoViewIfNeeded().catch(() => {});
	// Focus FIRST, then measure (WB-07 portTabbable pattern): measuring
	// before focusing and giving up after the last focus+wait silently
	// skips the drag entirely.
	let eBox = null;
	for (let attempt = 0; attempt < 10 && !eBox; attempt++) {
		eBox = await page.evaluate(() => {
			const f = document.querySelector('.mmc-obj--text');
			if (!f) return null;
			f.focus();
			const e = f.querySelector('.mmc-obj__rz--e');
			if (!e) return null;
			const r = e.getBoundingClientRect();
			return r.width ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
		});
		if (!eBox) await page.waitForTimeout(600);
	}
	// Capture the real pointer path for the failure payload: who receives
	// pointerdown at the grab point, and do moves reach the document?
	await page.evaluate(() => {
		const log = [];
		window.__wb01log = log;
		document.addEventListener('pointerdown', (e) => log.push('pd:' + (e.target.className || e.target.tagName) + ':b' + e.button), true);
		document.addEventListener('pointermove', (e) => { if (log.length < 40) log.push('pm:' + Math.round(e.clientX) + ',' + Math.round(e.clientY)); }, true);
		document.addEventListener('pointerup', () => log.push('pu'), true);
	});
	if (eBox) {
		await page.mouse.move(eBox.x + eBox.width / 2, eBox.y + eBox.height / 2);
		await page.mouse.down();
		await page.mouse.move(eBox.x + eBox.width / 2 + 80, eBox.y + eBox.height / 2, { steps: 10 });
		await page.mouse.up();
	}
	// Bounded condition-wait: the E autosave + re-render can take a few
	// seconds under lab load (and a just-settled prior autosave may land
	// one stale frame first) — poll until the width converges.
	let eAfter = 0;
	for (let attempt = 0; attempt < 20; attempt++) {
		await page.waitForTimeout(500);
		eAfter = await page.evaluate(() => parseInt(document.querySelector('.mmc-obj--text')?.style.width || '0', 10));
		if (eAfter >= eBefore + 70 && eAfter <= eBefore + 90) break;
	}
	// Diagnostics for the drag path (hit target at the grab point, tool,
	// selection) — only surface on failure via the check payload below.
	const eDbg = await page.evaluate(() => {
		const f = document.querySelector('.mmc-obj--text');
		const e = f?.querySelector('.mmc-obj__rz--e');
		if (!e) return null;
		const r = e.getBoundingClientRect();
		const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
		const at = document.elementFromPoint(cx, cy);
		return {
			cx, cy, at: at ? (at.className || at.tagName) : null,
			sel: f.classList.contains('is-selected'),
			tool: document.getElementById('mmc-ed-blocks')?.getAttribute('data-tool'),
			rectW: r.width,
			log: (window.__wb01log || []).slice(0, 14),
		};
	});
	check(eAfter >= eBefore + 70 && eAfter <= eBefore + 90,
		'WB-01: dragging the east square resizes text width (+80)', { eBefore, eAfter, eDbg });
	check(wb01.connVisible && wb01.conn && Math.abs(wb01.conn.x - wb01.frameLeft) <= 2,
		'WB-01: connector port centered on the left edge, clear of the resize squares', wb01);

	/* ------------------------- WB-02: aligned text column ------------------------- */
	const wb02 = await page.evaluate(() => {
		const rows = [...document.querySelectorAll('.mmc-block')];
		const out = {};
		for (const row of rows) {
			const ed = row.querySelector('.mmc-block__ed');
			const frame = row.closest('.mmc-obj');
			if (!ed || !frame) continue;
			const kind = row.closest('.mmc-obj--checklist')
				? 'checklist'
				: (row.getAttribute('data-kind') || 'paragraph');
			out[kind] = ed.getBoundingClientRect().left - frame.getBoundingClientRect().left;
		}
		return out;
	});
	const kinds = ['paragraph', 'bulletItem', 'orderedItem', 'toggle', 'checklist'];
	const present = kinds.filter((k) => typeof wb02[k] === 'number');
	check(present.length === kinds.length, 'WB-02: all five block kinds render', wb02);
	const base = wb02.paragraph;
	check(present.every((k) => near(wb02[k], base, 2)),
		'WB-02: text column left edge aligns across kinds (±2px)', wb02);

	/* ------------------------- WB-03: one menu width ------------------------- */
	await page.locator('#mmc-page-menu-btn').click();
	await page.waitForSelector('.mmc-menu-pop', { timeout: 10000 });
	const popW = await page.evaluate(() => document.querySelector('.mmc-menu-pop')?.getBoundingClientRect().width);
	await page.keyboard.press('Escape');
	await page.locator('#mmc-insert-btn').click();
	await page.waitForSelector('.mmc-menu-pop', { timeout: 10000 });
	const insertW = await page.evaluate(() => document.querySelector('.mmc-menu-pop')?.getBoundingClientRect().width);
	await page.keyboard.press('Escape');
	// Slash menu: focus first seeded block, select-all, type a slash query.
	// (Programmatic focus: the ink draw overlay intercepts pointer clicks.)
	await page.evaluate(() => {
		const ed = document.querySelector('.mmc-obj--text .mmc-block__ed--paragraph') || document.querySelector('.mmc-block__ed');
		if (ed) { ed.focus(); document.getSelection()?.selectAllChildren(ed); }
	});
	await page.keyboard.press('Control+a');
	await page.keyboard.type('/check');
	await page.waitForSelector('.mmc-slash', { timeout: 10000 });
	const slashW = await page.evaluate(() => document.querySelector('.mmc-slash')?.getBoundingClientRect().width);
	await page.keyboard.press('Escape');
	check(near(popW, 260, 1) && near(insertW, 260, 1) && near(slashW, 260, 1),
		'WB-03: page/insert/slash menus share the 260px token width', { popW, insertW, slashW });
	const hscroll = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
	check(hscroll, 'WB-03: no horizontal scroll at 1400px viewport');

	/* ------------------------- WB-04 + WB-05: tree & tiles ------------------------- */
	await page.goto(`${BASE}${APP}/`, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-tree__row', { timeout: 30000 });
	// Sections load async behind the notebook rows; wait for an add-row
	// (or give up and let the checks report it missing).
	await page.waitForFunction(() =>
		!!document.querySelector('.mmc-tree__add'), null, { timeout: 20000 }).catch(() => {});
	await page.waitForTimeout(400);
	const wb04 = await page.evaluate((stampTs) => {
		const rows = [...document.querySelectorAll('.mmc-tree__row')];
		const nbRow = rows.find((x) => (x.textContent || '').includes('WB ' + stampTs));
		const btn = nbRow?.querySelector('.mmc-tree__btn[aria-label="New page"]');
		const br = btn?.getBoundingClientRect();
		const nbLi = nbRow?.closest('.mmc-tree__node');
		const adds = nbLi ? [...nbLi.querySelectorAll('.mmc-tree__add')] : [];
		const footAdd = adds[adds.length - 1];
		const fr = footAdd?.getBoundingClientRect();
		const emptyAdd = document.querySelector('.mmc-tree__node--section .mmc-tree__add');
		const er = emptyAdd?.getBoundingClientRect();
		const vis = (el, r) => !!el && getComputedStyle(el).opacity !== '0' && !!r && r.height > 0 && r.width > 0;
		return {
			iconBtn: !!btn,
			iconVisible: vis(btn, br),
			iconH: br?.height,
			iconW: br?.width,
			footAddText: footAdd?.textContent?.trim(),
			footAddVisible: vis(footAdd, fr),
			footAddH: fr?.height,
			emptySectionAdd: vis(emptyAdd, er) && (emptyAdd.textContent || '').includes('New page'),
			emptyTwistButtons: [...document.querySelectorAll('#app-navigation .mmc-tree__twist')]
				.filter((el) => el.tagName === 'BUTTON' && !el.querySelector('svg')).length,
		};
	}, ts);
	// 2026-12-11 sidebar simplification supersedes the labelled-pill form of
	// WB-04: the row carries a ghost icon button (aria-labelled, always
	// visible, 44px) and the visible-text job moved to the foot add-row.
	check(wb04.iconBtn && wb04.iconVisible && wb04.iconH >= 40 && wb04.iconW >= 40,
		'WB-04: tree "+" is an always-visible ≥40px New page button (aria-labelled, no hover needed)', wb04);
	check(wb04.footAddVisible && (wb04.footAddText || '').includes('New page') && wb04.footAddH >= 40,
		'WB-04: expanded notebook offers a visible-text "+ New page" foot row', wb04);
	check(wb04.emptySectionAdd, 'WB-04: empty section offers a "New page" add-row (no dead end)', wb04);
	check(wb04.emptyTwistButtons === 0, 'WB-04: non-expandable rows render inert slots, never empty buttons', wb04);

	const wb05 = await page.evaluate((stampTs) => {
		const tile = [...document.querySelectorAll('.mmc-note-tile')]
			.find((x) => (x.textContent || '').includes('WB ' + stampTs));
		const treeRow = [...document.querySelectorAll('.mmc-tree__row')]
			.find((x) => (x.textContent || '').includes('WB ' + stampTs));
		return {
			tileBlue: !!tile?.classList.contains('mmc-note-color--blue'),
			tileDot: !!tile?.querySelector('.mmc-note-dot'),
			tileIcon: !!tile?.querySelector('svg.mmc-icon'),
			treeDot: !!treeRow?.querySelector('.mmc-note-dot'),
		};
	}, ts);
	check(wb05.tileBlue && wb05.tileDot && wb05.tileIcon, 'WB-05: home tile shows colour class + dot + icon', wb05);
	check(wb05.treeDot, 'WB-05: tree row shows the notebook dot', wb05);

	/* WB-05 picker: create a notebook through the dialog. */
	await page.locator('#mmc-new-notebook-btn').click();
	await page.waitForSelector('dialog.mmc-dialog[open]', { timeout: 15000 });
	await page.fill('#mmc-new-notebook', 'WB picker ' + ts);
	// DS §12.5: colour/icon live under More options in the create dialog.
	await page.locator('dialog.mmc-dialog .mmc-details > summary').click();
	await page.locator('.mmc-note-picker__swatch', { hasText: 'Purple' }).click();
	await page.locator('select[name="icon"]').selectOption('trophy');
	await page.locator('dialog.mmc-dialog[open] button[type="submit"]').click();
	await page.waitForTimeout(1500);
	const list = await (await api(`${APP}${V1}/notebooks`)).json();
	const picked = (list.notebooks || []).find((n) => (n.title || '').includes('WB picker ' + ts));
	check(picked?.color === 'purple' && picked?.icon === 'trophy',
		'WB-05: dialog picker persists color+icon (list API)', picked);

	/* WB-05 restyle: PATCH color/icon only (no title) must succeed. */
	r = await apiRetry(api, `${APP}${V1}/notebooks/${nbUuid}`, {
		method: 'PATCH',
		data: { color: 'green', icon: 'trophy' },
	});
	body = await r.json().catch(() => ({}));
	check(r.ok() && body.notebook?.color === 'green' && body.notebook?.icon === 'trophy',
		'WB-05: PATCH color/icon without title updates style only', { status: r.status(), nb: body.notebook });

	/* ------------------------- WB-08/06/07: slice 2 ------------------------- */
	// Dedicated page: a fresh page carries a default text object, so seed
	// the two slice-2 objects well below it and address them by uuid.
	r = await apiRetry(api, `${APP}${V1}/pages`, { method: 'POST', data: { notebookUuid: nbUuid, title: 'WB slice2 ' + ts } });
	const page2Uuid = (await r.json()).page.uuid;
	const state2 = await (await api(`${APP}${V1}/pages/${page2Uuid}/state`)).json();
	const s2aUuid = uid(), s2bUuid = uid();
	const s2ops = [
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('text', { blocks: [block('paragraph', 'slice2 alpha')] }, 60, 300, 1), { uuid: s2aUuid, w: 420, h: 140 }) },
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('checklist', { items: [{ blockId: uid().slice(0, 8), indent: 0, checked: false, runs: [{ text: 'slice2 beta', marks: {} }] }] }, 60, 520, 2), { uuid: s2bUuid, w: 420, h: 140 }) },
	];
	r = await apiRetry(api, `${APP}${V1}/pages/${page2Uuid}/operations`, {
		method: 'POST',
		data: { batchUuid: uid(), baseRevision: state2.revision, ops: s2ops },
	});
	check(r.ok(), 'fixture: slice2 page seeded with two objects', { status: r.status() });
	const selA = `.mmc-obj[data-obj="${s2aUuid}"]`;
	const selB = `.mmc-obj[data-obj="${s2bUuid}"]`;

	await page.goto(`${BASE}${APP}/page/${page2Uuid}`, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector(selA, { timeout: 30000 });
	await page.evaluate(() => document.getElementById('mmc-ed-blocks')?.scrollIntoView({ block: 'start' }));
	await page.waitForTimeout(500);
	const geomOf = (sel) => page.evaluate((s) => {
		const f = document.querySelector(s);
		if (!f) return null;
		const r = f.getBoundingClientRect();
		return {
			uuid: f.getAttribute('data-obj'),
			left: parseFloat(f.style.left || '0'), top: parseFloat(f.style.top || '0'),
			rectLeft: r.left, rectTop: r.top, rectRight: r.right, rectWidth: r.width,
		};
	}, sel);
	const focusObj = (sel) => page.evaluate((s) => document.querySelector(s)?.focus(), sel);
	const selectionInfo = () => page.evaluate(() => ({
		selected: document.querySelectorAll('.mmc-obj.is-selected').length,
		multi: document.querySelectorAll('.mmc-obj.is-multi-selected').length,
		live: document.getElementById('mmc-live-region')?.textContent || '',
		frameBtnDisabled: document.querySelector('#mmc-frame-btn')?.disabled,
	}));

	// WB-08 marquee: drag on empty canvas from below-right to above-left,
	// enclosing exactly the two seeded objects (not the default at top).
	const hostBox = await page.locator('#mmc-ed-blocks').boundingBox();
	const aBox = await page.locator(selA).boundingBox();
	const bBox = await page.locator(selB).boundingBox();
	await page.mouse.move(hostBox.x + hostBox.width - 24, bBox.y + bBox.height + 60);
	await page.mouse.down();
	await page.mouse.move(hostBox.x + 16, aBox.y - 40, { steps: 10 });
	await page.mouse.up();
	await page.waitForTimeout(400);
	let selInfo = await selectionInfo();
	check(selInfo.selected + selInfo.multi === 2 && selInfo.frameBtnDisabled === false
		&& /2 objects selected/.test(selInfo.live),
	'WB-08: marquee selects both objects, enables New frame, announces count (aria-live)', selInfo);

	// WB-08 shift-click toggles one member out and back in.
	await page.locator(selA).click({ position: { x: 300, y: 10 }, modifiers: ['Shift'] });
	await page.waitForTimeout(300);
	selInfo = await selectionInfo();
	check(selInfo.selected + selInfo.multi === 1,
		'WB-08: shift-click toggles the text object out of the selection', selInfo);
	await page.locator(selA).click({ position: { x: 300, y: 10 }, modifiers: ['Shift'] });
	await page.waitForTimeout(300);
	selInfo = await selectionInfo();
	check(selInfo.selected + selInfo.multi === 2,
		'WB-08: second shift-click restores the two-object selection', selInfo);

	// WB-06 frame from selection.
	const beforeText = await geomOf(selA);
	const beforeChk = await geomOf(selB);
	await page.locator('#mmc-frame-btn').click();
	await page.waitForSelector('.mmc-obj--frame', { timeout: 10000 });
	const frameUuid = (await geomOf('.mmc-obj--frame'))?.uuid;
	const paintInfo = await page.evaluate(({ aUuid, bUuid }) => {
		const frames = [...document.querySelectorAll('.mmc-obj')];
		const idxOf = (u) => frames.findIndex((f) => f.getAttribute('data-obj') === u);
		const frameEl = document.querySelector('.mmc-obj--frame');
		return {
			frameIdx: frames.indexOf(frameEl), aIdx: idxOf(aUuid), bIdx: idxOf(bUuid),
			title: frameEl?.querySelector('.mmc-frame__title')?.textContent,
		};
	}, { aUuid: s2aUuid, bUuid: s2bUuid });
	check(!!frameUuid && paintInfo.frameIdx > -1 && paintInfo.frameIdx < paintInfo.aIdx && paintInfo.frameIdx < paintInfo.bIdx && !!paintInfo.title,
		'WB-06: New frame creates a titled frame painted beneath its members', { frameUuid, paintInfo });

	// WB-06 moving the frame carries members by the same delta (keyboard).
	const beforeFrame = await geomOf('.mmc-obj--frame');
	await focusObj('.mmc-obj--frame');
	for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
	for (let i = 0; i < 2; i++) await page.keyboard.press('Shift+ArrowDown');
	await page.waitForTimeout(400);
	const afterFrame = await geomOf('.mmc-obj--frame');
	const afterText = await geomOf(selA);
	const afterChk = await geomOf(selB);
	const fdx = afterFrame.left - beforeFrame.left, fdy = afterFrame.top - beforeFrame.top;
	check(fdx === 30 && fdy === 20
		&& near(afterText.left - beforeText.left, fdx, 2) && near(afterText.top - beforeText.top, fdy, 2)
		&& near(afterChk.left - beforeChk.left, fdx, 2) && near(afterChk.top - beforeChk.top, fdy, 2),
		'WB-06: keyboard move of frame carries members by the same delta (+30/+20)',
		{ fdx, fdy, text: [afterText.left - beforeText.left, afterText.top - beforeText.top], chk: [afterChk.left - beforeChk.left, afterChk.top - beforeChk.top] });

	// WB-07 connector via keyboard arm (C on source, Enter on target).
	await focusObj(selA);
	await page.keyboard.press('c');
	await focusObj(selB);
	await page.keyboard.press('Enter');
	await page.waitForTimeout(600);
	const connInfo = await page.evaluate(() => {
		const f = document.querySelector('.mmc-obj--connector');
		const r = f?.getBoundingClientRect();
		return {
			count: document.querySelectorAll('.mmc-obj--connector').length,
			uuid: f?.getAttribute('data-obj'),
			hasLine: !!f?.querySelector('svg line'),
			hasArrow: !!f?.querySelector('svg polygon'),
			rectLeft: r?.left, rectWidth: r?.width, rectRight: r?.right,
		};
	});
	const textRect = await geomOf(selA);
	const chkRect = await geomOf(selB);
	// Seeded objects share an x centre, so the dominant anchors are
	// bottom-of-source -> top-of-target: a vertical connector on the
	// shared centre line (bbox width is the 2px minimum slab).
	check(connInfo.count === 1 && connInfo.hasLine && connInfo.hasArrow
		&& near(connInfo.rectLeft, (textRect.rectLeft + textRect.rectRight) / 2, 8)
		&& connInfo.rectWidth <= 8,
	'WB-07: connector created between anchors with arrowhead at target', { connInfo, textRect, chkRect });

	// WB-07 follows a move of either endpoint (keyboard move of the text).
	await focusObj(selA);
	const connBefore = await geomOf('.mmc-obj--connector');
	for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight');
	await page.waitForTimeout(400);
	const connAfter = await geomOf('.mmc-obj--connector');
	check(connAfter && connBefore && near((connAfter.rectRight - connBefore.rectRight), 40, 6),
		'WB-07: connector geometry follows the moved endpoint (+40px)',
		{ beforeRight: connBefore?.rectRight, afterRight: connAfter?.rectRight, beforeW: connBefore?.rectWidth, afterW: connAfter?.rectWidth });

	// WB-07 endpoint delete cascades to the connector (DOM + persisted API).
	const textUuid = s2aUuid;
	const chkUuid = s2bUuid;
	const connUuid = connInfo.uuid;
	await focusObj(selB);
	await page.keyboard.press('Delete');
	await page.waitForTimeout(600);
	const cascadeDom = await page.evaluate(({ aUuid, bUuid }) => ({
		conn: document.querySelectorAll('.mmc-obj--connector').length,
		chk: document.querySelector(`[data-obj="${bUuid}"]`) ? 1 : 0,
		text: document.querySelector(`[data-obj="${aUuid}"]`) ? 1 : 0,
	}), { aUuid: s2aUuid, bUuid: s2bUuid });
	check(cascadeDom.conn === 0 && cascadeDom.chk === 0 && cascadeDom.text === 1,
		'WB-07: deleting an endpoint removes its connector (DOM)', cascadeDom);
	let persisted = null, lastBy = null, lastRev = null;
	for (let i = 0; i < 12 && !persisted; i++) {
		const st = await (await api(`${APP}${V1}/pages/${page2Uuid}/state`)).json().catch(() => null);
		lastRev = st?.revision;
		const by = Object.fromEntries(((st?.document?.page?.objects) || st?.page?.objects || st?.objects || []).map((o) => [o.uuid, o.deleted === true]));
		lastBy = by;
		if (by[chkUuid] === true) persisted = by;
		else await page.waitForTimeout(700);
	}
	// The connector may be tombstoned server-side, or absent entirely when
	// create+delete netted out inside one unsaved batch (buildOps shellnet).
	check(!!persisted && persisted[textUuid] === false && (persisted[connUuid] === true || persisted[connUuid] === undefined),
		'WB-07: endpoint-delete cascade persisted via ops (connector tombstoned or never created, text untouched)', { lastBy, lastRev, chkUuid, connUuid, textUuid });

	// WB-06 deleting the frame keeps its (remaining) member.
	await focusObj('.mmc-obj--frame');
	await page.keyboard.press('Delete');
	await page.waitForTimeout(600);
	const frameDelDom = await page.evaluate((aUuid) => ({
		frame: document.querySelectorAll('.mmc-obj--frame').length,
		text: document.querySelector(`[data-obj="${aUuid}"]`) ? 1 : 0,
	}), s2aUuid);
	check(frameDelDom.frame === 0 && frameDelDom.text === 1,
		'WB-06: deleting the frame keeps its members (DOM)', frameDelDom);
	let framePersisted = null, lastFrameBy = null;
	for (let i = 0; i < 12 && !framePersisted; i++) {
		const st = await (await api(`${APP}${V1}/pages/${page2Uuid}/state`)).json().catch(() => null);
		const by = Object.fromEntries(((st?.document?.page?.objects) || st?.page?.objects || st?.objects || []).map((o) => [o.uuid, o.deleted === true]));
		lastFrameBy = by;
		// Frame may be tombstoned, or absent when create+delete netted out;
		// either way a NEW revision proves the delete batch landed.
		if ((by[frameUuid] === true || by[frameUuid] === undefined) && (st?.revision || 0) > (lastRev || 0)) framePersisted = by;
		else await page.waitForTimeout(700);
	}
	check(!!framePersisted && framePersisted[textUuid] === false,
		'WB-06: frame delete persisted, member text not deleted (API)', { lastFrameBy, frameUuid, textUuid, lastRev });

	/* --------- slice-2 re-check legs (2026-12-11 lane): nested carry,
	 * port drag, degenerate connects, Escape cancels, orphan, narrow menu --------- */
	r = await apiRetry(api, `${APP}${V1}/pages`, { method: 'POST', data: { notebookUuid: nbUuid, title: 'WB slice2b ' + ts } });
	const page3Uuid = (await r.json()).page.uuid;
	const state3 = await (await api(`${APP}${V1}/pages/${page3Uuid}/state`)).json();
	const p3a = uid(), p3b = uid(), p3outer = uid(), p3inner = uid(), p3member = uid(), p3orphan = uid();
	const p3ops = [
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('text', { blocks: [block('paragraph', 'p3 alpha')] }, 80, 600, 1), { uuid: p3a, w: 420, h: 140 }) },
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('text', { blocks: [block('paragraph', 'p3 beta')] }, 80, 900, 1), { uuid: p3b, w: 420, h: 140 }) },
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('frame', { title: 'Outer', color: 'blue' }, 40, 1100, 0), { uuid: p3outer, w: 900, h: 620 }) },
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('frame', { title: 'Inner', color: 'red' }, 120, 1180, 0), { uuid: p3inner, w: 500, h: 380 }) },
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('text', { blocks: [block('paragraph', 'inner member')] }, 200, 1280, 1), { uuid: p3member, w: 300, h: 120 }) },
		{ opUuid: uid(), type: 'object_create', object: Object.assign(baseObj('connector', { fromUuid: p3a, toUuid: '99999999-9999-4999-8999-999999999999', fromAnchor: 'right', toAnchor: 'left', color: '#222222', width: 2 }, 500, 670, 5), { uuid: p3orphan, w: 2, h: 2 }) },
	];
	r = await apiRetry(api, `${APP}${V1}/pages/${page3Uuid}/operations`, {
		method: 'POST',
		data: { batchUuid: uid(), baseRevision: state3.revision, ops: p3ops },
	});
	check(r.ok(), 'fixture: slice2b page seeded (nested frames + orphan connector)', { status: r.status() });
	const p3sel = (u) => `.mmc-obj[data-obj="${u}"]`;
	const connCount = () => page.evaluate(() => document.querySelectorAll('.mmc-obj--connector').length);
	const liveText = () => page.evaluate(() => document.getElementById('mmc-live-region')?.textContent || '');

	await page.goto(`${BASE}${APP}/page/${page3Uuid}`, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector(p3sel(p3a), { timeout: 30000 });
	await page.evaluate(() => document.getElementById('mmc-ed-blocks')?.scrollIntoView({ block: 'start' }));
	await page.waitForTimeout(500);

	// Orphan connector: visible label, not an invisible empty frame.
	const orphanTxt = await page.evaluate((u) => {
		const f = document.querySelector(`.mmc-obj--connector[data-obj="${u}"]`);
		return f?.querySelector('.mmc-connector__orphan')?.textContent || '';
	}, p3orphan);
	check(/missing object/i.test(orphanTxt), 'WB-07: orphan connector renders a visible missing-object label', { orphanTxt });

	// Nested frame move carries the whole subtree; Undo restores it.
	await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: 'center' }), p3sel(p3outer));
	await page.waitForTimeout(300);
	await focusObj(p3sel(p3outer));
	for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
	await page.waitForTimeout(400);
	const innerAfter = await geomOf(p3sel(p3inner));
	const memberAfter = await geomOf(p3sel(p3member));
	check(innerAfter.left === 150 && memberAfter.left === 230,
		'WB-06: moving outer frame carries nested inner frame AND its member (+30)',
		{ inner: innerAfter.left, member: memberAfter.left });
	await page.locator('#mmc-undo-btn').click();
	await page.waitForTimeout(600);
	const innerUndo = await geomOf(p3sel(p3inner));
	const memberUndo = await geomOf(p3sel(p3member));
	check(innerUndo.left === 120 && memberUndo.left === 200,
		'WB-06: Undo restores nested frame subtree positions',
		{ inner: innerUndo.left, member: memberUndo.left });

	// Port mouse drag (SPEC gesture) creates a connector.
	await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: 'center' }), p3sel(p3a));
	await page.waitForTimeout(300);
	await focusObj(p3sel(p3a));
	await page.waitForTimeout(300);
	const portBox = await page.locator(`${p3sel(p3a)} .mmc-obj__conn`).boundingBox().catch(() => null);
	check(!!portBox && portBox.width >= 40 && portBox.height >= 40,
		'WB-07: connector port is visible (≥40px) on the selected object', { portBox });
	const b3Box = await page.locator(p3sel(p3b)).boundingBox();
	if (portBox) {
		await page.mouse.move(portBox.x + portBox.width / 2, portBox.y + portBox.height / 2);
		await page.mouse.down();
		await page.mouse.move(b3Box.x + 200, b3Box.y + 60, { steps: 14 });
		await page.mouse.up();
	}
	await page.waitForTimeout(600);
	check(await connCount() === 2, 'WB-07: dragging the port to another object creates a connector', { count: await connCount() });

	// Self-connection refused with a plain message; armed state cleared.
	// (announce() throttles <300ms — wait out the CS-08 throttle between
	// the arm announcement and the refusal announcement.)
	await focusObj(p3sel(p3a));
	await page.keyboard.press('c');
	await page.waitForTimeout(450);
	await focusObj(p3sel(p3a));
	await page.keyboard.press('Enter');
	await page.waitForTimeout(300);
	check(await connCount() === 2 && /different object/.test(await liveText()),
		'WB-07: self-connect refused with plain message, no connector created', { live: await liveText() });
	await focusObj(p3sel(p3b));
	await page.keyboard.press('Enter');
	await page.waitForTimeout(300);
	check(await connCount() === 2, 'WB-07: refused self-connect leaves no armed state (Enter on B is a no-op)', { count: await connCount() });

	// Connector as target refused with a plain message.
	const realConn = await page.evaluate((orphanU) => {
		const cs = [...document.querySelectorAll('.mmc-obj--connector')]
			.filter((f) => f.getAttribute('data-obj') !== orphanU);
		return cs[0]?.getAttribute('data-obj') || null;
	}, p3orphan);
	await focusObj(p3sel(p3a));
	await page.keyboard.press('c');
	await page.waitForTimeout(450);
	if (realConn) await focusObj(`.mmc-obj[data-obj="${realConn}"]`);
	await page.keyboard.press('Enter');
	await page.waitForTimeout(300);
	check(await connCount() === 2 && /cannot be endpoints/.test(await liveText()),
		'WB-07: connector-as-target refused with plain message', { live: await liveText() });

	// Escape during port drag cancels (no connector, plain message).
	await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: 'center' }), p3sel(p3a));
	await page.waitForTimeout(300);
	await focusObj(p3sel(p3a));
	await page.waitForTimeout(250);
	const portBox2 = await page.locator(`${p3sel(p3a)} .mmc-obj__conn`).boundingBox().catch(() => null);
	const b3Box2 = await page.locator(p3sel(p3b)).boundingBox().catch(() => b3Box);
	if (portBox2) {
		await page.mouse.move(portBox2.x + portBox2.width / 2, portBox2.y + portBox2.height / 2);
		await page.mouse.down();
		await page.mouse.move(b3Box2.x + 200, b3Box2.y + 60, { steps: 10 });
		await page.keyboard.press('Escape');
		await page.mouse.up();
	}
	await page.waitForTimeout(400);
	check(await connCount() === 2 && /Connecting cancelled/.test(await liveText()),
		'WB-07: Escape during port drag cancels with plain message', { live: await liveText() });

	// Keyboard port path: the selected object's port is a tab stop and
	// Enter on it arms the connection (target Enter completes) — the
	// pointer drag is not the only way to connect.
	await page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ block: 'center' }), p3sel(p3a));
	await page.waitForTimeout(300);
	await focusObj(p3sel(p3a));
	// Condition-wait (not a fixed sleep): an autosave re-render from an
	// earlier leg can land between focus and assert and transiently clear
	// the selection; focusin re-selects, so wait for the tab stop to appear
	// and refocus once if the first focus was consumed by that re-render.
	const portTabbable = () => page.waitForFunction((s) => {
		const p = document.querySelector(s + ' .mmc-obj__conn');
		return !!(p && p.tabIndex === 0);
	}, p3sel(p3a), { timeout: 5000 }).then(() => true).catch(() => false);
	// Bounded refocus loop: under shared-lab load, back-to-back autosave
	// re-renders can consume two focuses (observed 2026-12-11: tabIndex -1,
	// selection cleared, focus left on the object). Still fails if the tab
	// stop never appears after 5 attempts (~25s of condition waits).
	for (let attempt = 0; attempt < 5; attempt++) {
		if (await portTabbable()) break;
		await focusObj(p3sel(p3a));
	}
	const portTab = await page.evaluate((s) => {
		const f = document.querySelector(s);
		const p = f?.querySelector('.mmc-obj__conn');
		return p ? {
			tabIndex: p.tabIndex,
			selected: f.classList.contains('is-selected'),
			active: document.activeElement?.className || '',
		} : null;
	}, p3sel(p3a));
	await page.evaluate((s) => document.querySelector(s + ' .mmc-obj__conn')?.focus(), p3sel(p3a));
	await page.keyboard.press('Enter');
	await page.waitForTimeout(450);
	await focusObj(p3sel(p3b));
	await page.keyboard.press('Enter');
	await page.waitForTimeout(500);
	check(portTab?.tabIndex === 0 && await connCount() === 3,
		'WB-07: connector port is keyboard-operable (tab stop on selection, Enter arms + completes)',
		{ portTab, count: await connCount() });

	// Escape during marquee cancels and preserves the prior selection.
	await page.evaluate(() => document.getElementById('mmc-ed-blocks')?.scrollIntoView({ block: 'start' }));
	await page.waitForTimeout(300);
	await focusObj(p3sel(p3a));
	await page.waitForTimeout(250);
	const emptyPt = await page.evaluate(() => {
		const host = document.getElementById('mmc-ed-blocks');
		for (let y = 90; y < window.innerHeight - 160; y += 40) {
			for (let x = 40; x < window.innerWidth - 320; x += 40) {
				if (document.elementFromPoint(x, y) === host) return { x, y };
			}
		}
		return null;
	});
	let marqueeCancelled = false;
	const marqueeDebug = { emptyPt };
	if (emptyPt) {
		await page.mouse.move(emptyPt.x, emptyPt.y);
		await page.mouse.down();
		await page.mouse.move(emptyPt.x + 260, emptyPt.y + 180, { steps: 10 });
		marqueeDebug.midBox = await page.evaluate(() => !!document.querySelector('.mmc-marquee'));
		await page.keyboard.press('Escape');
		await page.waitForTimeout(250);
		marqueeDebug.afterEsc = await page.evaluate(() => !!document.querySelector('.mmc-marquee'));
		await page.mouse.up();
		await page.waitForTimeout(500);
		marqueeDebug.aStillSelected = await page.evaluate((s) => document.querySelector(s)?.classList.contains('is-selected'), p3sel(p3a));
		marqueeDebug.live = await liveText();
		marqueeCancelled = marqueeDebug.midBox && !marqueeDebug.afterEsc && marqueeDebug.aStillSelected
			&& /Selection cancelled/.test(marqueeDebug.live);
	}
	check(marqueeCancelled, 'WB-08: Escape during marquee cancels, prior selection preserved', marqueeDebug);

	// Narrow viewport: menu token width + no horizontal scroll (WB-03).
	await page.setViewportSize({ width: 375, height: 800 });
	await page.waitForTimeout(500);
	await page.evaluate(() => {
		const grip = document.querySelector('.mmc-obj--text .mmc-obj__grip');
		if (grip) grip.click();
	});
	await page.waitForSelector('.mmc-menu-pop', { timeout: 10000 }).catch(() => {});
	const narrowMenu = await page.evaluate(() => {
		const m = document.querySelector('.mmc-menu-pop');
		const r = m?.getBoundingClientRect();
		return {
			w: r?.width, right: r?.right, vw: window.innerWidth,
			hscroll: document.documentElement.scrollWidth <= window.innerWidth + 1,
		};
	});
	check(near(narrowMenu.w, 260, 1) && narrowMenu.right <= narrowMenu.vw + 1 && narrowMenu.hscroll,
		'WB-03: menu keeps the 260px token width at 375px, clamped in-viewport, no h-scroll', narrowMenu);
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 1400, height: 900 });
	await page.waitForTimeout(400);

	// WB-07/BQ-1 companion contract (capabilities.featureFlags.framesConnectors)
	// is asserted in companion-smoke.mjs, which owns the app-password harness
	// the mobile routes require (session auth correctly gets 401 there).

	/* ------------------------- axe (selected state) ------------------------- */
	if (HAS_AXE) {
		await page.goto(`${BASE}${APP}/page/${pageUuid}`, { waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#mmc-ed-blocks .mmc-obj--text', { timeout: 30000 });
		// Audit the SELECTED state: the selection action bar (verbs in
		// words + Connect/Object menu buttons) only paints then — a
		// resting-state audit never sees it (owner report 2026-12-11).
		await page.evaluate(() => document.querySelector('.mmc-obj--text')?.focus());
		await page.waitForTimeout(700);
		const selBarVisible = await page.evaluate(() => {
			const bar = document.querySelector('.mmc-obj.is-single-selected .mmc-obj__actions');
			return !!bar && getComputedStyle(bar).display !== 'none';
		});
		check(selBarVisible, 'axe: selection action bar visible before selected-state audit');
		await page.addScriptTag({ path: AXE_PATH });
		const res = await page.evaluate(async () => {
			return await window.axe.run('#mmc-ed-blocks, .mmc-canvasbar, .mmc-tree', {
				runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
			});
		});
		const serious = res.violations.filter((v) => ['critical', 'serious'].includes(v.impact));
		check(serious.length === 0, 'axe: no critical/serious violations on editor+tree (selected state, action bar visible)',
			serious.map((v) => v.id + ' (' + v.nodes.length + ' nodes)'));
	}

	check(errors.length === 0, 'no page errors / console errors / asset 404s', errors);
} finally {
	await browser.close();
}
process.exit(finish() ? 0 : 1);
