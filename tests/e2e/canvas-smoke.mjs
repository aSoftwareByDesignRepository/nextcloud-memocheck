/**
 * Canvas surface smoke (spec canvas-surface-2026-12-10).
 *
 * Proves the positioned-canvas editor end-to-end on the lab container:
 *   - canvas mounts: toolbar + .mmc-obj frames at object geometry (CS-01, CS-04)
 *   - click empty canvas -> text object created at the click point (CS-03)
 *   - typing autosaves via object_create; position survives reload
 *   - pointer drag moves a frame -> object_transform persists (CS-02)
 *   - keyboard path: Text button creates, arrow keys nudge (CS-08)
 *   - legacy degenerate pages flow-migrate on first open (CS-07)
 *   - axe on the canvas (CS-08 / WCAG 2.1 AA floor)
 *
 * Run:
 *   node nextcloud/apps/memocheck/tests/e2e/canvas-smoke.mjs
 *
 * Prerequisites: docker compose service `nextcloud` up.
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';
import { existsSync } from 'node:fs';

const AXE_PATH = new URL('../../../../../website/node_modules/axe-core/axe.min.js', import.meta.url).pathname;
const HAS_AXE = existsSync(AXE_PATH);

const ts = stamp();
const { check, finish } = reporter('Canvas smoke');
const V1 = '/api/v1';
const uid = () => crypto.randomUUID();
// Notebook writes lock .mmbook.json briefly; a just-saved page may still hold
// it when the next fixture POST lands (LockedException -> 500). Retry lightly.
const apiRetry = async (api, path, options, tries = 4) => {
	let r;
	for (let i = 0; i < tries; i++) {
		r = await api(path, options);
		if (r.status() !== 500) return r;
		await new Promise((res) => setTimeout(res, 700));
	}
	return r;
};

const browser = await chromium.launch({ headless: true });
let nbUuid = null;
try {
	const { page, context, api } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => {
		// Resource-load failures are covered by the response 404 listener
		// (scoped to memocheck assets); skip them here.
		if (m.type() === 'error' && !m.text().includes('Failed to load resource')) {
			errors.push('console: ' + m.text());
		}
	});
	page.on('response', (r) => { if (r.status() === 404 && r.url().includes('memocheck')) errors.push('404: ' + r.url()); });

	/* ------------------------- fixture ------------------------- */
	let r = await api(`${APP}${V1}/notebooks`, { method: 'POST', data: { title: 'Canvas ' + ts, blueprint: 'blank' } });
	nbUuid = (await r.json()).notebook.uuid;
	r = await api(`${APP}${V1}/pages`, { method: 'POST', data: { notebookUuid: nbUuid, title: 'Canvas page ' + ts } });
	const pageUuid = (await r.json()).page.uuid;

	await page.goto(`${BASE}${APP}/page/${pageUuid}`, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks.mmc-ed__canvas', { timeout: 30000 });
	check(true, 'canvas: page mounts #mmc-ed-blocks as positioned canvas');
	check(await page.isVisible('.mmc-canvasbar'), 'canvas: toolbar mounts above the canvas');
	check(await page.isVisible('#mmc-tool-pen'), 'canvas: pen tool button present');
	check(await page.isVisible('#mmc-insert-btn'), 'canvas: insert menu button present');
	check(await page.isVisible('#mmc-undo-btn'), 'canvas: undo button present in toolbar');
	check((await page.locator('.mmc-obj').count()) >= 1, 'canvas: initial page renders at least one object frame');

	// mmc:canvas-error observability hook — must stay silent on the happy
	// path. addInitScript re-installs it on every reload/navigation.
	await page.addInitScript(() => {
		window.__cerr = [];
		document.addEventListener('mmc:canvas-error', (e) => window.__cerr.push(e.detail));
	});
	await page.evaluate(() => {
		window.__cerr = [];
		document.addEventListener('mmc:canvas-error', (e) => window.__cerr.push(e.detail));
	});

	/* ------------------- teach line + menus (CS-04) ------------------- */
	check(await page.isVisible('#mmc-canvas-teach'), 'canvas: first-run teach line renders');
	const teachText = await page.locator('#mmc-canvas-teach').textContent();
	check(/drag a square to resize/i.test(teachText || '') && /drag the dot to connect/i.test(teachText || ''),
		'canvas: teach line names the resize + connect gestures (icon chrome is not self-evident)', teachText);
	await page.locator('.mmc-canvasbar__teach-x').click();
	check(await page.isHidden('#mmc-canvas-teach'), 'canvas: teach line dismisses');

	await page.locator('#mmc-page-menu-btn').click();
	const pageMenuItems = await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-menu-pop button')].map((b) => b.textContent));
	check(pageMenuItems.some((l) => l.includes('Blank')) && pageMenuItems.some((l) => l.includes('Ruled')),
		'canvas: Page menu offers background choices', pageMenuItems);
	check(pageMenuItems.some((l) => l.includes('start page')), 'canvas: Page menu offers start page', pageMenuItems);
	check(pageMenuItems.some((l) => l.includes('Delete page')), 'canvas: Page menu offers delete page', pageMenuItems);
	await page.keyboard.press('Escape');

	await page.locator('#mmc-insert-btn').click();
	await page.keyboard.press('ArrowDown');
	const menuFocusIdx = await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-menu-pop button')].indexOf(document.activeElement));
	check(menuFocusIdx === 1, 'canvas: ArrowDown moves focus inside menus (AC-4.3)', menuFocusIdx);
	await page.keyboard.press('Escape');

	/* ------------------- click-to-create + save ------------------- */
	const framesBefore = await page.locator('.mmc-obj').count();
	// Click a point guaranteed inside the viewport — canvas coords, not
	// page coords (the canvas may extend below the fold). Scroll the host
	// into view first: PU-10's taller editor chrome can push the canvas
	// top below the fold, which would clamp the click into the initial
	// text block instead of empty background.
	const clickPt = await page.evaluate(() => {
		const host = document.getElementById('mmc-ed-blocks');
		host.scrollIntoView({ block: 'start' });
		const r = host.getBoundingClientRect();
		const x = Math.min(r.left + 420, r.right - 40, window.innerWidth - 60);
		const y = Math.min(r.top + 240, r.bottom - 40, window.innerHeight - 60);
		return { cx: x, cy: y, lx: x - r.left, ly: y - r.top };
	});
	await page.mouse.click(clickPt.cx, clickPt.cy);
	await page.waitForFunction((n) => document.querySelectorAll('.mmc-obj').length > n, framesBefore, { timeout: 10000 });
	await page.keyboard.type('clicked into existence');
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	const createdPos = await page.evaluate(() => {
		const f = [...document.querySelectorAll('.mmc-obj')].pop();
		return { x: parseInt(f.style.left, 10), y: parseInt(f.style.top, 10), id: f.getAttribute('data-obj') };
	});
	check(Math.abs(createdPos.x - (clickPt.lx - 8)) <= 24 || (createdPos.x > 0 && createdPos.x < clickPt.lx),
		'canvas: click-created object lands near the click point (clamped inside canvas)', { createdPos, want: clickPt });
	check(Math.abs(createdPos.y - (clickPt.ly - 12)) <= 40,
		'canvas: click-created object lands near the click row', { createdPos, want: clickPt });

	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj', { timeout: 30000 });
	const persisted = await page.evaluate(() => {
		return [...document.querySelectorAll('.mmc-obj')].map((f) => ({
			x: parseInt(f.style.left, 10), y: parseInt(f.style.top, 10),
			text: f.textContent || '',
		}));
	});
	check(persisted.some((f) => f.text.includes('clicked into existence')),
		'canvas: created object survives reload with its text');
	check(persisted.some((f) => Math.abs(f.x - createdPos.x) <= 4 && Math.abs(f.y - createdPos.y) <= 4),
		'canvas: created object keeps its position after reload', persisted);

	/* ------------------------- drag to move ------------------------- */
	const frame = page.locator('.mmc-obj[data-obj="' + createdPos.id + '"]');
	// CS-02: the frame grip ⋮⋮ is the move handle (drag 4px+ = move, click =
	// object menu). The text body itself stays editable/click-through.
	// Scroll first: PU-10 chrome can leave the grip below the fold, where
	// synthetic pointer coords hit nothing (elementFromPoint = null).
	await frame.scrollIntoViewIfNeeded();
	const gripBox = await frame.locator('.mmc-obj__grip').boundingBox();
	const grabX = gripBox.x + gripBox.width / 2, grabY = gripBox.y + gripBox.height / 2;
	await page.mouse.move(grabX, grabY);
	await page.mouse.down();
	await page.mouse.move(grabX - 120, grabY + 60, { steps: 8 });
	await page.mouse.up();
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	const movedPos = await page.evaluate((id) => {
		const f = document.querySelector('.mmc-obj[data-obj="' + id + '"]');
		return { x: parseInt(f.style.left, 10), y: parseInt(f.style.top, 10) };
	}, createdPos.id);
	check(movedPos.x < createdPos.x - 60 && movedPos.y > createdPos.y + 20,
		'canvas: drag updates frame geometry', movedPos);
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj', { timeout: 30000 });
	const persistedPos = await page.evaluate((id) => {
		const f = document.querySelector('.mmc-obj[data-obj="' + id + '"]');
		return f ? { x: parseInt(f.style.left, 10), y: parseInt(f.style.top, 10) } : null;
	}, createdPos.id);
	check(persistedPos && Math.abs(persistedPos.x - movedPos.x) <= 4 && Math.abs(persistedPos.y - movedPos.y) <= 4,
		'canvas: dragged position persists after reload', persistedPos);

	/* ------------------- keyboard path (CS-08) ------------------- */
	await page.locator('#mmc-tool-text').click();
	await page.waitForFunction(() => document.activeElement && document.activeElement.classList.contains('mmc-block__ed'), null, { timeout: 10000 });
	await page.keyboard.type('keyboard object');
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	check(await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-obj')].some((f) => (f.textContent || '').includes('keyboard object'))),
		'canvas: Text toolbar button creates a focused object (keyboard-only path)');

	// Frame gets focus on click; arrows nudge without a pointer drag.
	// Pin the element via evaluate — DOM order shifts while nudging.
	const kfId = await page.evaluate(() => {
		const f = [...document.querySelectorAll('.mmc-obj')].pop();
		return f.getAttribute('data-obj');
	});
	const kf = page.locator('.mmc-obj[data-obj="' + kfId + '"]');
	await kf.focus();
	const before = await kf.evaluate((f) => parseInt(f.style.left, 10));
	await page.keyboard.press('ArrowRight');
	await page.keyboard.press('Shift+ArrowRight');
	const after = await kf.evaluate((f) => parseInt(f.style.left, 10));
	check(after === before + 11, 'canvas: arrow keys nudge frame x by 1/10px', { before, after });

	/* ---------- keyboard journey: title → toolbar → frame → edit ---------- */
	await page.locator('#mmc-ed-title').focus();
	let frameFocused = false;
	for (let i = 0; i < 60; i++) {
		await page.keyboard.press('Tab');
		const cls = await page.evaluate(() => document.activeElement ? document.activeElement.className : '');
		if (typeof cls === 'string' && cls.includes('mmc-obj') && !cls.includes('mmc-obj__')) { frameFocused = true; break; }
	}
	check(frameFocused, 'canvas: Tab from title reaches an object frame (AC-8.1)');
	await page.keyboard.press('Enter');
	check(await page.evaluate(() =>
		document.activeElement && document.activeElement.classList.contains('mmc-block__ed')),
		'canvas: Enter on a focused frame moves into text editing');
	await page.keyboard.press('Escape');

	/* ------------------- ink: draw, save, reload, erase ------------------- */
	await page.locator('#mmc-tool-pen').click();
	const inkPt = await page.evaluate(() => {
		const host = document.getElementById('mmc-ed-blocks');
		const r = host.getBoundingClientRect();
		const x = Math.min(r.left + 300, window.innerWidth - 80);
		const y = Math.min(r.top + 120, window.innerHeight - 80);
		return { cx: x, cy: y, lx: x - r.left, ly: y - r.top };
	});
	await page.mouse.move(inkPt.cx, inkPt.cy);
	await page.mouse.down();
	await page.mouse.move(inkPt.cx + 90, inkPt.cy + 30, { steps: 6 });
	await page.mouse.up();
	await page.waitForSelector('.mmc-obj--ink path', { timeout: 10000 });
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	check(true, 'canvas: pen stroke renders into the ink layer');

	// Palm rejection: while a pen stroke is active, a touch contact is ignored.
	const strokeCountBefore = await page.evaluate(() => document.querySelectorAll('.mmc-obj--ink path').length);
	await page.evaluate((pt) => {
		const ov = document.querySelector('.mmc-inkpad');
		const r = document.getElementById('mmc-ed-blocks').getBoundingClientRect();
		const fire = (type, ptype, id, x, y) => ov.dispatchEvent(new PointerEvent(type, {
			pointerType: ptype, pointerId: id, button: 0, buttons: 1,
			clientX: r.left + x, clientY: r.top + y, bubbles: true,
		}));
		fire('pointerdown', 'pen', 71, pt.lx + 40, pt.ly + 60);
		fire('pointermove', 'pen', 71, pt.lx + 60, pt.ly + 60);
		fire('pointerdown', 'touch', 72, pt.lx + 80, pt.ly + 80); // palm — must be ignored
		fire('pointermove', 'touch', 72, pt.lx + 90, pt.ly + 90);
		fire('pointerup', 'touch', 72, pt.lx + 90, pt.ly + 90);
		fire('pointerup', 'pen', 71, pt.lx + 60, pt.ly + 60);
	}, inkPt);
	const strokeCountAfter = await page.evaluate(() => document.querySelectorAll('.mmc-obj--ink path').length);
	check(strokeCountAfter === strokeCountBefore + 1, 'canvas: palm touch during pen draw adds no stroke', { strokeCountBefore, strokeCountAfter });

	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj', { timeout: 30000 });
	const persistedPaths = await page.evaluate(() => document.querySelectorAll('.mmc-obj--ink path').length);
	check(persistedPaths === strokeCountAfter, 'canvas: strokes persist through save + reload', persistedPaths);

	// Eraser removes a stroke, journal op persists the delete. Drag across
	// the stroke's own rendered bbox — layout may shift after the reload,
	// so the historical click point is not a reliable target.
	const strokeBox = await page.evaluate(() => {
		const pa = document.querySelector('.mmc-obj--ink path');
		const b = pa.getBBox();
		const r = document.getElementById('mmc-ed-blocks').getBoundingClientRect();
		return { x: r.left + b.x, y: r.top + b.y, w: b.width, h: b.height };
	});
	await page.locator('#mmc-tool-eraser').click();
	await page.mouse.move(strokeBox.x + 2, strokeBox.y + strokeBox.h / 2);
	await page.mouse.down();
	await page.mouse.move(strokeBox.x + strokeBox.w - 2, strokeBox.y + strokeBox.h / 2, { steps: 6 });
	await page.mouse.up();
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	const afterErase = await page.evaluate(() => document.querySelectorAll('.mmc-obj--ink path').length);
	check(afterErase === persistedPaths - 1, 'canvas: eraser removes a stroke', { persistedPaths, afterErase });
	await page.keyboard.press('Escape'); // back to select tool

	/* ------------------- shapes: drag-create + persist ------------------- */
	await page.locator('#mmc-insert-btn').click();
	await page.evaluate(() => {
		const item = [...document.querySelectorAll('.mmc-menu-pop button')].find((b) => b.textContent.trim() === 'Rectangle');
		item.click();
	});
	// Draw inside the canvas' bottom working margin — fitHeight keeps the
	// last ~480px below every object, so the drag can never land on a frame.
	const shPt = await page.evaluate(() => {
		const host = document.getElementById('mmc-ed-blocks');
		host.scrollIntoView(false);
		window.scrollBy(0, -250);
		const r = host.getBoundingClientRect();
		return { cx: Math.min(r.left + 300, window.innerWidth - 160), cy: Math.min(r.bottom - 200, window.innerHeight - 120) };
	});
	await page.mouse.move(shPt.cx, shPt.cy);
	await page.mouse.down();
	await page.mouse.move(shPt.cx + 80, shPt.cy + 60, { steps: 5 });
	await page.mouse.up();
	await page.waitForSelector('.mmc-obj--shape', { timeout: 10000 });
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	const shapeFrame = await page.evaluate(() => {
		const f = document.querySelector('.mmc-obj--shape');
		return f ? { x: parseInt(f.style.left, 10), y: parseInt(f.style.top, 10), id: f.getAttribute('data-obj') } : null;
	});
	check(!!shapeFrame, 'canvas: drag on shape tool creates a frame at the drag rect', shapeFrame);
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj', { timeout: 30000 });
	check(await page.isVisible('.mmc-obj--shape svg'), 'canvas: shape persists through save + reload');

	/* shapes: swatch paint + human labels (NC core repaint regression) */
	await page.locator('#mmc-insert-btn').click();
	await page.evaluate(() => {
		const item = [...document.querySelectorAll('.mmc-menu-pop button')].find((b) => b.textContent.trim() === 'Rectangle');
		item.click();
	});
	await page.waitForTimeout(400);
	const swatches = await page.evaluate(() => [...document.querySelectorAll('.mmc-swatch:not(.mmc-swatch--w)')].map((b) => ({ label: b.getAttribute('aria-label') || '', bg: getComputedStyle(b).backgroundColor })));
	// Two groups now share the row: Colour (stroke) + Fill — both paint
	// real colours under human names (NC core repaint regression shape).
	check(swatches.length === 8 && swatches[0].bg === 'rgb(34, 34, 34)' && swatches[1].bg === 'rgb(37, 99, 235)'
		&& swatches[4].bg === 'rgb(34, 34, 34)' && swatches[5].bg === 'rgb(37, 99, 235)'
		&& /^Color Black/.test(swatches[0].label) && /^Fill Blue/.test(swatches[5].label)
		&& !/#[0-9a-f]{6}/i.test(swatches[0].label) && !/#[0-9a-f]{6}/i.test(swatches[5].label),
		'canvas: style swatches paint real colours with human names (not empty NC-repaint squares)', swatches);
	const styleLabels = await page.locator('.mmc-canvasbar__style-label').allTextContents();
	check(styleLabels.some((t) => /color|farbe/i.test(t)) && styleLabels.some((t) => /width|breite/i.test(t)),
		'canvas: style row carries visible Colour/Width labels', styleLabels);

	/* owner report 2026-12-11 ("can't select colors for rectangles"):
	 * select-tool is active, nothing selected -> the pre-existing shape is
	 * reselected (fresh-mount path: syncSelectionUI must re-run the style
	 * row), recolour stroke AND set a fill, reload, and both persist with
	 * the row still reachable after reselecting. */
	await page.click('#mmc-tool-select').catch(() => {});
	await page.evaluate(() => {
		document.getElementById('mmc-ed-blocks')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
	});
	await page.waitForTimeout(400);
	await page.evaluate(() => document.querySelector('.mmc-obj--shape')?.focus());
	await page.waitForTimeout(600);
	const reselectState = await page.evaluate(() => {
		const row = document.querySelector('.mmc-canvasbar__style');
		const f = document.querySelector('.mmc-obj--shape');
		return {
			selected: !!f?.classList.contains('is-selected'),
			rowHidden: row ? row.hidden : null,
			labels: row ? [...row.querySelectorAll('.mmc-canvasbar__style-label')].map((l) => l.textContent) : [],
		};
	});
	check(reselectState.selected && reselectState.rowHidden === false,
		'canvas: reselecting a shape makes the style row visible again (no dead colour row)', reselectState);
	check(reselectState.labels.some((t) => /fill|füll/i.test(t)),
		'canvas: rectangle style row offers a Fill colour group', reselectState.labels);
	await page.evaluate(() => {
		[...document.querySelectorAll('.mmc-swatch')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Fill Blue'))?.click();
	});
	await page.waitForTimeout(800);
	await page.evaluate(() => {
		[...document.querySelectorAll('.mmc-swatch')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Color Red'))?.click();
	});
	// Autosave is debounced: the status can still read "Saved" from the
	// PREVIOUS save while this one is pending — wait for it to leave
	// Saved (save started) and come back, or a reload races the flush
	// and the repaint is lost (observed live on first run of this leg).
	await page.waitForFunction(() => !(document.querySelector('#mmc-ed-status')?.textContent || '').includes('Saved'), null, { timeout: 10000 }).catch(() => {});
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 }).catch(() => {});
	const painted = await page.evaluate(() => {
		const n = document.querySelector('.mmc-obj--shape rect, .mmc-obj--shape ellipse');
		return n ? { stroke: n.getAttribute('stroke'), fill: n.getAttribute('fill') } : null;
	});
	check(painted && painted.fill === '#2563eb' && painted.stroke === '#dc2626',
		'canvas: Fill Blue + Color Red repaint the selected rectangle', painted);
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj--shape', { timeout: 30000 });
	await page.evaluate(() => document.querySelector('.mmc-obj--shape')?.focus());
	await page.waitForTimeout(600);
	const persistedPaint = await page.evaluate(() => {
		const n = document.querySelector('.mmc-obj--shape rect, .mmc-obj--shape ellipse');
		const row = document.querySelector('.mmc-canvasbar__style');
		return {
			stroke: n?.getAttribute('stroke'), fill: n?.getAttribute('fill'),
			rowHidden: row ? row.hidden : null,
			selected: document.querySelector('.mmc-obj--shape')?.classList.contains('is-selected') || false,
		};
	});
	check(persistedPaint.fill === '#2563eb' && persistedPaint.stroke === '#dc2626'
		&& persistedPaint.selected && persistedPaint.rowHidden === false,
		'canvas: recoloured shape persists through reload and stays recolourable', persistedPaint);

	/* owner report 2026-12-11 ("adding arrows is very weird"): the Arrow
	 * tool dragged FROM one object TO another creates a CONNECTOR between
	 * them (not a floating shape); the shape count must not grow. */
	await page.click('#mmc-tool-select').catch(() => {});
	// Second connect target: click empty canvas ~180px BELOW the first
	// text object (same viewport — a drag across a full canvas height
	// cannot be one pointer gesture). Bounded attempts at growing
	// offsets in case the first point lands on another frame.
	await page.locator('.mmc-obj--text').first().scrollIntoViewIfNeeded().catch(() => {});
	await page.waitForTimeout(500);
	const arrowTextIds = await page.evaluate(() => [...document.querySelectorAll('.mmc-obj--text')].map((f) => f.getAttribute('data-obj')));
	for (const dy of [180, 240, 300]) {
		const before = await page.locator('.mmc-obj--text').count();
		const clickPt = await page.evaluate((off) => {
			const f = document.querySelector('.mmc-obj--text');
			if (!f) return null;
			const r = f.getBoundingClientRect();
			return { x: Math.min(r.left + 80, window.innerWidth - 120), y: Math.min(r.bottom + off, window.innerHeight - 100) };
		}, dy);
		if (!clickPt) break;
		await page.mouse.click(clickPt.x, clickPt.y);
		await page.waitForTimeout(900);
		if ((await page.locator('.mmc-obj--text').count()) > before) break;
	}
	const arrowShapesBefore = await page.locator('.mmc-obj--shape').count();
	const arrowConnsBefore = await page.locator('.mmc-obj--connector').count();
	await page.locator('#mmc-insert-btn').click();
	await page.waitForTimeout(400);
	await page.evaluate(() => {
		[...document.querySelectorAll('.mmc-menu-pop button')].find((b) => b.textContent.trim().startsWith('Arrow'))?.click();
	});
	await page.waitForTimeout(400);
	// Centres measured AFTER arming (scroll settled): source = first
	// pre-existing text id, target = the freshly created one.
	const textBoxes = await page.evaluate((firstId) => {
		const frames = [...document.querySelectorAll('.mmc-obj--text')];
		const src = frames.find((f) => f.getAttribute('data-obj') === firstId) || frames[0];
		const tgt = frames.find((f) => src && f !== src);
		const c = (f) => { const r = f.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
		return (src && tgt) ? [c(src), c(tgt)] : [];
	}, arrowTextIds[0] || null);
	if (textBoxes.length >= 2) {
		await page.mouse.move(textBoxes[0].x, textBoxes[0].y);
		await page.mouse.down();
		await page.mouse.move(textBoxes[1].x, textBoxes[1].y, { steps: 16 });
		await page.mouse.up();
	}
	await page.waitForFunction((n) => document.querySelectorAll('.mmc-obj--connector').length > n, arrowConnsBefore, { timeout: 10000 }).catch(() => {});
	const arrowLeg = await page.evaluate(() => ({
		shapes: document.querySelectorAll('.mmc-obj--shape').length,
		connectors: document.querySelectorAll('.mmc-obj--connector').length,
		connHasLine: !!document.querySelector('.mmc-obj--connector svg line'),
	}));
	check(arrowLeg.connectors > arrowConnsBefore && arrowLeg.shapes === arrowShapesBefore && arrowLeg.connHasLine,
		'canvas: Arrow-tool drag object->object creates a connector (no floating shape)', { ...arrowLeg, arrowShapesBefore, arrowConnsBefore });

	/* owner report 2026-12-11 (colours): a selected CONNECTOR recolours
	 * from the same style row, and the colour persists (staged payload —
	 * connectors/shapes data edits must ship as payload ops, not repaint
	 * locally and vanish on reload). */
	await page.evaluate(() => document.querySelector('.mmc-obj--connector')?.focus());
	await page.waitForTimeout(600);
	const connRowState = await page.evaluate(() => {
		const row = document.querySelector('.mmc-canvasbar__style');
		return {
			selected: document.querySelector('.mmc-obj--connector')?.classList.contains('is-selected') || false,
			rowHidden: row ? row.hidden : null,
		};
	});
	check(connRowState.selected && connRowState.rowHidden === false,
		'canvas: selecting a connector reveals the colour row', connRowState);
	await page.evaluate(() => {
		[...document.querySelectorAll('.mmc-swatch')].find((b) => (b.getAttribute('aria-label') || '').startsWith('Color Green'))?.click();
	});
	await page.waitForTimeout(800);
	await page.waitForFunction(() => !(document.querySelector('#mmc-ed-status')?.textContent || '').includes('Saved'), null, { timeout: 10000 }).catch(() => {});
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 }).catch(() => {});
	const connPainted = await page.evaluate(() =>
		document.querySelector('.mmc-obj--connector svg line')?.getAttribute('stroke') || null);
	check(connPainted === '#059669', 'canvas: connector recolours green from the style row', connPainted);
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj--connector', { timeout: 30000 });
	const connPersisted = await page.evaluate(() =>
		document.querySelector('.mmc-obj--connector svg line')?.getAttribute('stroke') || null);
	check(connPersisted === '#059669', 'canvas: connector colour persists through reload', connPersisted);

	/* owner report 2026-12-11 ("nobody can deduct from the icons what is
	 * up"): selecting an object shows its action bar — the verbs in
	 * words plus working Connect / Object-menu buttons — and the
	 * handles paint as handles (transparent hit boxes, solid squares,
	 * "+" port), not NC pale repaint boxes with hollow glyphs. */
	const srcFrame = await page.evaluate(() => {
		const f = document.querySelector('.mmc-obj--text');
		f?.focus();
		return f?.getAttribute('data-obj') || null;
	});
	await page.waitForTimeout(600);
	const barState = await page.evaluate(() => {
		const f = document.querySelector('.mmc-obj.is-single-selected');
		const bar = f?.querySelector('.mmc-obj__actions');
		const rz = f?.querySelector('.mmc-obj__rz--e');
		const conn = f?.querySelector('.mmc-obj__conn');
		const grip = f?.querySelector('.mmc-obj__grip');
		return {
			barDisplay: bar ? getComputedStyle(bar).display : null,
			barText: bar ? bar.textContent.replace(/\s+/g, ' ').trim() : null,
			barButtons: bar ? [...bar.querySelectorAll('button')].map((b) => b.textContent.trim()) : [],
			rzBg: rz ? getComputedStyle(rz).backgroundColor : null,
			rzSqBg: rz ? getComputedStyle(rz, '::after').backgroundColor : null,
			rzTitle: rz?.getAttribute('title') || null,
			gripBg: grip ? getComputedStyle(grip).backgroundColor : null,
			connPlus: conn ? getComputedStyle(conn, '::after').content : null,
		};
	});
	check(barState.barDisplay === 'flex' && /drag a square to resize/i.test(barState.barText || '')
		&& /drag the dot to connect/i.test(barState.barText || '')
		&& barState.barButtons.includes('Connect') && barState.barButtons.includes('Object menu'),
		'canvas: selected object carries an action bar with the verbs in words + Connect/Object menu buttons', barState);
	check(barState.rzBg === 'rgba(0, 0, 0, 0)' && barState.gripBg === 'rgba(0, 0, 0, 0)'
		&& barState.rzSqBg !== 'rgba(0, 0, 0, 0)' && barState.rzSqBg !== null && !!barState.rzTitle,
		'canvas: handles paint transparent hit boxes with solid square glyphs (no NC pale repaint)', barState);
	check((barState.connPlus || '').includes('+'),
		'canvas: connect port glyph is a "+" (not a bare dot)', barState);
	// Object menu button opens the real object menu.
	await page.locator('.mmc-obj.is-single-selected .mmc-obj__actions-btn').last().click();
	await page.waitForTimeout(500);
	const barMenuItems = await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-menu-pop button')].map((b) => b.textContent.trim()));
	check(barMenuItems.some((t) => /duplicate/i.test(t)),
		'canvas: action-bar Object menu button opens the object menu', barMenuItems.slice(0, 6));
	await page.keyboard.press('Escape');
	await page.waitForTimeout(300);
	// Connect button arms; clicking the other text object completes it.
	await page.evaluate((id) => document.querySelector('.mmc-obj[data-obj="' + id + '"]')?.focus(), srcFrame);
	await page.waitForTimeout(500);
	const barConnsBefore = await page.locator('.mmc-obj--connector').count();
	await page.locator('.mmc-obj.is-single-selected .mmc-obj__actions-btn[aria-pressed]').click();
	await page.waitForTimeout(400);
	const barPressed = await page.evaluate(() =>
		document.querySelector('.mmc-obj.is-single-selected .mmc-obj__actions-btn[aria-pressed]')?.getAttribute('aria-pressed'));
	const tgtId = await page.evaluate((sid) => {
		const f = [...document.querySelectorAll('.mmc-obj--text')].find((x) => x.getAttribute('data-obj') !== sid);
		return f?.getAttribute('data-obj') || null;
	}, srcFrame);
	if (tgtId) await page.locator('.mmc-obj[data-obj="' + tgtId + '"]').click({ timeout: 15000 });
	await page.waitForFunction((n) => document.querySelectorAll('.mmc-obj--connector').length > n, barConnsBefore, { timeout: 10000 }).catch(() => {});
	const barConnsAfter = await page.locator('.mmc-obj--connector').count();
	check(barPressed === 'true' && barConnsAfter > barConnsBefore,
		'canvas: action-bar Connect arms (pressed) and target click creates the connector', { barPressed, barConnsBefore, barConnsAfter });

	/* owner report 2026-12-11 (connect picker "too small / not shown
	 * properly" + card placement): the TicketCheck refcard search results
	 * render FIXED against the viewport inside the dialog (fully visible,
	 * not a clipped sliver), the pick inserts a card, and the card does
	 * not land on top of the existing text object. */
	await page.unroute('**/index.php/apps/ticketcheck/api/tickets').catch(() => {});
	await page.route('**/index.php/apps/ticketcheck/api/tickets', (route) => route.fulfill({
		json: [
			{ id: '42', title: 'Printer on fire in office three', ticket_number: 'TC-42', status: 'open' },
			{ id: '43', title: 'Printer toner low', ticket_number: 'TC-43', status: 'open' },
		],
	}));
	await page.locator('#mmc-insert-btn').click();
	await page.waitForTimeout(400);
	await page.evaluate(() => {
		[...document.querySelectorAll('.mmc-menu-pop button')].find((b) => b.textContent.includes('TicketCheck'))?.click();
	});
	await page.waitForSelector('dialog.mmc-dialog[open]', { timeout: 10000 });
	await page.fill('#mmc-ref-q', 'printer');
	await page.waitForFunction(() => {
		const l = document.getElementById('mmc-ref-list');
		return l && !l.hidden && l.children.length > 0;
	}, null, { timeout: 10000 });
	const pickerGeom = await page.evaluate(() => {
		const l = document.getElementById('mmc-ref-list');
		const r = l.getBoundingClientRect();
		return {
			position: getComputedStyle(l).position,
			rect: { x: r.x, y: r.y, w: r.width, h: r.height, bottom: r.bottom },
			viewport: { w: window.innerWidth, h: window.innerHeight },
			items: [...l.children].map((li) => li.textContent),
		};
	});
	check(pickerGeom.position === 'fixed' && pickerGeom.rect.h >= 80
		&& pickerGeom.rect.bottom <= pickerGeom.viewport.h && pickerGeom.rect.x >= 0
		&& pickerGeom.items.some((t) => t.includes('Printer on fire')),
		'canvas: refcard picker results anchored fixed + fully in viewport inside the dialog', pickerGeom);
	await page.locator('#mmc-ref-list .mmc-picker__result').first().click();
	await page.waitForTimeout(400);
	const refcardsBefore = await page.locator('.mmc-obj--refcard').count();
	await page.evaluate(() => {
		const b = [...document.querySelectorAll('dialog.mmc-dialog[open] button')].find((x) => /insert link/i.test(x.textContent || ''));
		b?.click();
	});
	await page.waitForFunction((n) => document.querySelectorAll('.mmc-obj--refcard').length > n, refcardsBefore, { timeout: 20000 }).catch(() => {});
	const cardPlacement = await page.evaluate(() => {
		const card = document.querySelector('.mmc-obj--refcard');
		const text = document.querySelector('.mmc-obj--text');
		if (!card) return null;
		const c = card.getBoundingClientRect(), t = text?.getBoundingClientRect();
		return {
			card: { x: c.x, y: c.y, w: c.width, h: c.height },
			overlapsText: !!t && c.left < t.right && c.right > t.left && c.top < t.bottom && c.bottom > t.top,
		};
	});
	check(!!cardPlacement && !cardPlacement.overlapsText,
		'canvas: inserted TicketCheck card lands clear of the existing text object', cardPlacement);
	await page.unroute('**/index.php/apps/ticketcheck/api/tickets').catch(() => {});

	// Restore the precondition the next leg was written against: the
	// Rectangle tool armed (the legs above end on the select tool).
	await page.locator('#mmc-insert-btn').click();
	await page.waitForTimeout(400);
	await page.evaluate(() => {
		const item = [...document.querySelectorAll('.mmc-menu-pop button')].find((b) => b.textContent.trim() === 'Rectangle');
		item.click();
	});
	await page.waitForTimeout(400);

	/* shapes: drag starting OVER a text block (bare-host-only target check
	 * used to make this a silent no-op — the owner-reported dead end) */
	const shapesBeforeBlockDrag = await page.locator('.mmc-obj--shape').count();
	const edBox = await page.locator('.mmc-block__ed').first().boundingBox();
	await page.mouse.move(edBox.x + 80, edBox.y + 12);
	await page.mouse.down();
	await page.mouse.move(edBox.x + 280, edBox.y + 92, { steps: 8 });
	await page.mouse.up();
	await page.waitForTimeout(1200);
	const shapesAfterBlockDrag = await page.locator('.mmc-obj--shape').count();
	check(shapesAfterBlockDrag === shapesBeforeBlockDrag + 1,
		'canvas: shape drag starting OVER a text block creates a shape', { shapesBeforeBlockDrag, shapesAfterBlockDrag });

	/* shapes: click (no drag) inserts a default-size rectangle */
	await page.locator('#mmc-insert-btn').click();
	await page.evaluate(() => {
		const item = [...document.querySelectorAll('.mmc-menu-pop button')].find((b) => b.textContent.trim() === 'Rectangle');
		item.click();
	});
	await page.waitForTimeout(400);
	// Toasts overlay the canvas bottom-right exactly where the empty-spot
	// scan starts; racing their lifetime made this leg flaky (diagnosed
	// 2026-12-21: grid showed .mmc-toast--success over every sample).
	await page.waitForFunction(() => !document.querySelector('.mmc-toast'), null, { timeout: 15000 }).catch(() => {});
	const shapesBeforeClick = await page.locator('.mmc-obj--shape').count();
	const shapeClickPt = await page.evaluate(() => {
		// Find a genuinely EMPTY canvas point (elementFromPoint === host)
		// scanning from the far bottom-right margin inward. A fixed
		// coordinate is fragile: leg order/scroll decides what frame or
		// chrome happens to sit there, and a click on a real control
		// correctly inserts nothing (observed live 2026-12-11).
		const host = document.getElementById('mmc-ed-blocks');
		const r = host.getBoundingClientRect();
		const maxX = Math.min(r.right - 60, window.innerWidth - 40);
		const maxY = Math.min(r.bottom - 60, window.innerHeight - 40);
		for (let y = maxY; y > r.top + 160; y -= 30) {
			for (let x = maxX; x > r.left + 160; x -= 30) {
				if (document.elementFromPoint(x, y) === host) return { x, y };
			}
		}
		// No empty point found: report what actually covers the surface so a
		// failure is diagnosable instead of a blind fallback.
		const samples = {};
		for (let y = maxY; y > r.top + 120; y -= 80) {
			for (let x = maxX; x > r.left + 120; x -= 80) {
				const el = document.elementFromPoint(x, y);
				const k = el ? el.tagName + '.' + (typeof el.className === 'string' ? el.className.split(' ').slice(0, 2).join('.') : el.className?.baseVal || '') : 'null';
				samples[k] = (samples[k] || 0) + 1;
			}
		}
		window.__shapeClickDiag = samples;
		return { x: Math.max(r.left + 120, Math.min(r.right - 340, window.innerWidth - 240)), y: Math.min(r.bottom - 220, window.innerHeight - 140) };
	});
	await page.mouse.move(shapeClickPt.x, shapeClickPt.y);
	await page.mouse.down();
	await page.mouse.up();
	await page.waitForTimeout(1200);
	const shapesAfterClick = await page.locator('.mmc-obj--shape').count();
	const clickShape = await page.evaluate(() => {
		const fs = [...document.querySelectorAll('.mmc-obj--shape')];
		const big = fs.map((f) => ({ w: parseInt(f.style.width, 10), h: parseInt(f.style.height, 10) })).find((s) => s.w >= 150 && s.h >= 100);
		return big || null;
	});
	const clickDiag = await page.evaluate((pt) => {
		const el = document.elementFromPoint(pt.x, pt.y);
		const host = document.getElementById('mmc-ed-blocks');
		return {
			atPoint: el ? (el.tagName + '.' + (el.className.baseVal !== undefined ? el.className.baseVal : el.className || '')).slice(0, 90) : null,
			tool: host?.getAttribute('data-tool'),
			selected: document.querySelector('.mmc-obj.is-selected')?.className || null,
			barVisible: [...document.querySelectorAll('.mmc-obj__actions')].some((b) => getComputedStyle(b).display !== 'none'),
			pt,
			grid: window.__shapeClickDiag || null,
		};
	}, shapeClickPt).catch(() => null);
	check(shapesAfterClick === shapesBeforeClick + 1 && !!clickShape,
		'canvas: click (no drag) with Rectangle tool inserts a default-size shape', { shapesBeforeClick, shapesAfterClick, clickShape, clickDiag });
	// Deselect (host click) so the selected shape's grip cannot cover
	// later legs' click targets.
	await page.evaluate(() => {
		document.getElementById('mmc-ed-blocks')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
	});
	await page.waitForTimeout(300);

	/* ------------------- paste + drop ingest (CS-11) ------------------- */
	const objCountPrePaste = await page.locator('.mmc-obj').count();
	await page.evaluate(() => {
		const host = document.getElementById('mmc-ed-blocks');
		const dt = new DataTransfer();
		dt.items.add('pasted line one\npasted line two', 'text/plain');
		host.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }));
	});
	await page.waitForFunction((n) => document.querySelectorAll('.mmc-obj').length > n, objCountPrePaste, { timeout: 10000 });
	check(await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-obj')].some((f) => (f.textContent || '').includes('pasted line one'))),
		'canvas: pasted text becomes a text object at the paste point');

	const objCountPreDrop = await page.locator('.mmc-obj').count();
	await page.evaluate(() => {
		const host = document.getElementById('mmc-ed-blocks');
		const r = host.getBoundingClientRect();
		const dt = new DataTransfer();
		dt.items.add(new File(['drop payload'], 'drop-note.txt', { type: 'text/plain' }));
		host.dispatchEvent(new DragEvent('drop', {
			dataTransfer: dt, bubbles: true,
			clientX: Math.min(r.left + 200, window.innerWidth - 60), clientY: Math.min(r.top + 320, window.innerHeight - 60),
		}));
	});
	await page.waitForFunction((n) => document.querySelectorAll('.mmc-obj').length > n, objCountPreDrop, { timeout: 20000 });
	check(true, 'canvas: dropped file ingests as a new object');

	/* ------------------- object menu convert (CS-02) ------------------- */
	// Pick the newest text frame whose grip is actually topmost at its own
	// centre (elementFromPoint): freeform frames may overlap, and a covered
	// grip cannot take a real mouse click (Playwright correctly refuses).
	const textFrame = await page.evaluate(() => {
		const frames = [...document.querySelectorAll('.mmc-obj--text')];
		for (let i = frames.length - 1; i >= 0; i--) {
			const grip = frames[i].querySelector('.mmc-obj__grip');
			if (!grip) continue;
			const r = grip.getBoundingClientRect();
			if (r.width === 0 || r.height === 0) continue;
			const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
			if (hit && grip.contains(hit)) return frames[i].getAttribute('data-obj');
		}
		const f = frames.pop();
		return f ? f.getAttribute('data-obj') : null;
	});
	if (textFrame) {
		await page.locator('.mmc-obj[data-obj="' + textFrame + '"] .mmc-obj__grip').click();
		const menuLabels = await page.evaluate(() =>
			[...document.querySelectorAll('.mmc-menu-pop button')].map((b) => b.textContent));
		const conv = menuLabels.findIndex((l) => l.includes('Convert to checklist'));
		check(conv !== -1, 'canvas: object menu offers Convert', menuLabels);
		if (conv !== -1) {
			await page.evaluate((i) => {
				[...document.querySelectorAll('.mmc-menu-pop button')][i].click();
			}, conv);
			check(await page.evaluate((id) =>
				!!document.querySelector('.mmc-obj[data-obj="' + id + '"].mmc-obj--checklist'),
				textFrame), 'canvas: Convert turns a text object into a checklist');
		}
	} else {
		check(false, 'canvas: object menu offers Convert (no text frame found)');
	}

	/* ------------------- mobile bar <768 (CS-04 / AC-4.1) ------------------- */
	await page.setViewportSize({ width: 375, height: 720 });
	const barPos = await page.evaluate(() => {
		const bar = document.querySelector('.mmc-canvasbar');
		const s = getComputedStyle(bar);
		return { position: s.position, bottom: bar.getBoundingClientRect().bottom };
	});
	check(barPos.position === 'fixed' && barPos.bottom <= 720, 'canvas: <768 toolbar docks at the bottom', barPos);
	check(await page.isVisible('#mmc-canvas-more-btn'), 'canvas: ⋯ overflow visible on mobile');
	check(await page.isHidden('#mmc-insert-btn'), 'canvas: insert group folds into ⋯ on mobile');
	await page.locator('#mmc-canvas-more-btn').click();
	check(await page.isVisible('dialog.mmc-sheet[open]'), 'canvas: ⋯ opens the action-sheet dialog');
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 1280, height: 900 });

	/* ------------------- inline tree rename (AC-10.2) ------------------- */
	// Page rows render after the notebook's sections resolve (queued fetch
	// per expanded notebook) — wait, don't count() instantly.
	const treeLabel = page.locator('.mmc-tree__label[href*="' + pageUuid + '"]').first();
	if (await treeLabel.waitFor({ state: 'attached', timeout: 60000 }).then(() => true, () => false)) {
		// Bounded retry (was a single attempt with uncaught timeouts that
		// killed the suite before legacy-migration + axe): on a loaded lab
		// the rename input can mount slowly or be replaced by a tree
		// re-render between visible and fill. Three real dblclick attempts.
		let renamed = false;
		for (let attempt = 0; attempt < 3 && !renamed; attempt++) {
			try {
				await treeLabel.scrollIntoViewIfNeeded().catch(() => {});
				await treeLabel.dblclick({ timeout: 10000 });
				const rin = page.locator('.mmc-tree__rename');
				await rin.waitFor({ state: 'visible', timeout: 10000 });
				await rin.fill('Renamed ' + ts);
				await page.locator('#mmc-ed-title').focus(); // blur the inline input
				await page.waitForFunction((uuid) => {
					const a = document.querySelector('.mmc-tree__label[href*="' + uuid + '"]');
					return a && a.textContent.startsWith('Renamed ');
				}, pageUuid, { timeout: 10000 });
				renamed = true;
			} catch { /* next attempt */ }
		}
		check(renamed, 'canvas: double-click renames a tree label inline');
	} else {
		check(false, 'canvas: inline rename (tree label not found)');
	}

	/* ------------------- legacy migration (CS-07) ------------------- */
	// Seed a second page whose objects all sit at the legacy placeholder
	// point — opening it must assign flow positions and persist transforms.
	r = await apiRetry(api, `${APP}${V1}/pages`, { method: 'POST', data: { notebookUuid: nbUuid, title: 'Legacy ' + ts } });
	const legacyUuid = (await r.json()).page.uuid;
	const state = await (await api(`${APP}${V1}/pages/${legacyUuid}/state`)).json();
	const ops = [1, 2, 3, 4].map((n) => ({
		opUuid: uid(), type: 'object_create',
		object: {
			uuid: uid(), type: 'text', x: 40, y: 40, w: 560, h: 80, rotation: 0, z: 1,
			createdBy: 'e2e', updatedBy: 'e2e', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
			deleted: false,
			data: { blocks: [{ blockId: uid().slice(0, 8), kind: 'paragraph', indent: 0, runs: [{ text: 'legacy object ' + n, marks: {} }] }] },
		},
	}));
	r = await apiRetry(api, `${APP}${V1}/pages/${legacyUuid}/operations`, {
		method: 'POST',
		data: { batchUuid: uid(), baseRevision: state.revision, ops },
	});
	check(r.ok(), 'canvas: legacy seed ops accepted', await r.text().then((s) => s.slice(0, 200)));

	// Fresh-eyes migration signal: clear the once-per-device flag so the
	// "now a canvas" toast is expected on this open (CS-07 user signal).
	await page.evaluate(() => localStorage.removeItem('mmc-canvas-migrated'));
	await page.goto(`${BASE}${APP}/page/${legacyUuid}`, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj', { timeout: 30000 });
	// The migration toast fires at mount and auto-dismisses after ~4s; on a
	// slow lab it expires before the autosave reaches 'Saved', so watch for
	// it concurrently from first render instead of after the Saved wait.
	let migToast = false;
	const toastWait = page.waitForFunction(() =>
		[...document.querySelectorAll('.mmc-toast')].some((el) => (el.textContent || '').includes('canvas')),
		null, { timeout: 45000 }).then(() => { migToast = true; }).catch(() => {});
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	await toastWait;
	check(migToast, 'canvas: migration tells the user the page became a canvas');
	const ys = await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-obj')].map((f) => parseInt(f.style.top, 10)));
	const distinct = new Set(ys);
	check(distinct.size >= 4, 'canvas: legacy objects get distinct flow positions', ys);
	const sorted = ys.slice().sort((a, b) => a - b);
	check(ys.join(',') === sorted.join(','), 'canvas: DOM order matches top-to-bottom reading order', ys);

	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj', { timeout: 30000 });
	const ys2 = await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-obj')].map((f) => parseInt(f.style.top, 10)));
	check(ys2.join(',') === ys.join(','), 'canvas: migrated positions persist after reload', ys2);

	/* ------------------------- axe (selected state) ------------------------- */
	// The selection action bar only exists visibly in the selected state —
	// axe must audit THAT state, not just the resting canvas (owner report
	// 2026-12-11: icon chrome nobody could decode).
	await page.evaluate(() => document.querySelector('.mmc-obj--text')?.focus());
	await page.waitForTimeout(700);
	const selBarVisible = await page.evaluate(() => {
		const bar = document.querySelector('.mmc-obj.is-single-selected .mmc-obj__actions');
		return !!bar && getComputedStyle(bar).display !== 'none';
	});
	check(selBarVisible, 'canvas: selection action bar is visible before the selected-state axe audit');
	if (HAS_AXE) {
		await page.addScriptTag({ path: AXE_PATH });
		const res = await page.evaluate(async () => {
			return await window.axe.run('#mmc-ed-blocks, .mmc-canvasbar', {
				runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
			});
		});
		const serious = res.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
		check(serious.length === 0, 'axe: no critical/serious violations on canvas + toolbar (selected state, action bar visible)',
			serious.map((v) => v.id + ' (' + v.nodes.length + ' nodes)'));
	}

	const cerr = await page.evaluate(() => window.__cerr || []);
	check(cerr.length === 0, 'canvas: no mmc:canvas-error events on the happy path', cerr.slice(0, 3));
	check(errors.length === 0, 'canvas: no page errors', errors.slice(0, 5));
} finally {
	if (nbUuid) {
		try {
			const ctx = await browser.newContext();
			await ctx.close();
		} catch { /* cleanup best-effort */ }
	}
	await browser.close();
}
process.exitCode = finish() ? 0 : 1;
