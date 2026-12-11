/**
 * D0 executable proof (daily-driver spec, MH-01): undo/redo, conflict tray,
 * table structure editing — exercised against the running app.
 *
 *   - undo/redo: type -> Ctrl+Z reverts -> Ctrl+Shift+Z re-applies; toolbar
 *     buttons exist and mirror stack state.
 *   - table: grip menu "Insert row below" / "Delete column" mutate the
 *     canonical doc through object_payload_update (reload-proven).
 *   - conflict tray: a stale overlapping text_blocks_upsert via the API
 *     produces a conflict copy; the tray lists it and "Keep mine" emits
 *     conflict_resolve through the ops pipeline.
 *
 * Run: node tests/e2e/d0-smoke.mjs
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';

const ts = stamp();
const { check, finish } = reporter('D0 smoke');
const uid = () => crypto.randomUUID();
const blankCell = () => ({
	cellId: uid(),
	blocks: [{ blockId: uid(), kind: 'paragraph', indent: 0, runs: [{ text: '', marks: {} }] }],
});

const browser = await chromium.launch({ headless: true });
try {
	const { page, api } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

	/* --- fixture: notebook + page via API --- */
	const nb = await (await api(APP + '/api/v1/notebooks', {
		method: 'POST',
		data: { title: 'D0 NB ' + ts, blueprint: 'blank' },
	})).json();
	const nbUuid = nb.notebook.uuid;
	let pg;
	for (let attempt = 0; attempt < 4; attempt++) {
		const r = await api(APP + '/api/v1/pages', {
			method: 'POST',
			data: { notebookUuid: nbUuid, title: 'D0 Page ' + ts },
		});
		if (r.status() < 500) { pg = await r.json(); break; }
		await new Promise((res) => setTimeout(res, 400)); // marker lock release
	}
	const pageUuid = pg.page.uuid;
	const apiJson = async (path, opts = {}) => {
		const r = await api(APP + '/api/v1' + path, opts);
		return { status: r.status(), body: await r.json() };
	};
	const opsBatch = (pageU, baseRevision, ops) => apiJson('/pages/' + pageU + '/operations', {
		method: 'POST',
		data: { batchUuid: uid(), baseRevision, ops },
	});

	await page.goto(BASE + APP + '/page/' + pageUuid, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	check(true, 'editor loaded');

	/* --- undo/redo --- */
	check(await page.isVisible('#mmc-undo-btn') && await page.isVisible('#mmc-redo-btn'), 'undo/redo toolbar buttons rendered');
	check(await page.locator('#mmc-undo-btn').isDisabled(), 'undo button disabled on empty stack');
	const para = page.locator('.mmc-block__ed').nth(1);
	await para.click();
	await page.keyboard.type('UNDO-MARK');
	await page.waitForFunction(() => document.querySelector('#mmc-undo-btn')?.disabled === false, null, { timeout: 10000 });
	await page.keyboard.press('Control+z');
	await page.waitForFunction((sel) => !document.querySelector(sel)?.textContent.includes('UNDO-MARK'), '.mmc-block__ed', { timeout: 10000 })
		.catch(() => {});
	const afterUndo = await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-block__ed')].map((b) => b.textContent).join('\n'));
	check(!afterUndo.includes('UNDO-MARK'), 'Ctrl+Z reverts typed text');
	await page.keyboard.press('Control+Shift+z');
	await page.waitForFunction(() =>
		[...document.querySelectorAll('.mmc-block__ed')].some((b) => b.textContent.includes('UNDO-MARK')), null, { timeout: 10000 });
	check(true, 'Ctrl+Shift+Z re-applies text');
	// DOM presence is not server persistence: the redo autosave must land before
	// we read state, or baseRevision is stale and the insert correctly conflicts.
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });

	/* --- table structure editing --- */
	const tableObj = {
		uuid: uid(), type: 'table', x: 40, y: 40, w: 560, h: 120, rotation: 0, z: 1,
		createdBy: 'e2e', updatedBy: 'e2e', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
		deleted: false,
		data: { rows: 2, cols: 2, headerRow: false, cells: [[blankCell(), blankCell()], [blankCell(), blankCell()]] },
	};
	// Bounded refetch-retry: a late editor autosave landing between fetch and
	// submit advances the revision; the protocol's answer is a fresh baseRevision.
	let ins = null;
	for (let attempt = 0; attempt < 3; attempt++) {
		const state = await apiJson('/pages/' + pageUuid + '/state');
		ins = await opsBatch(pageUuid, state.body.revision, [
			{ opUuid: uid(), type: 'object_create', object: tableObj },
		]);
		if (ins.status === 200 && ins.body.success === true) break;
		await new Promise((res) => setTimeout(res, 300));
	}
	check(ins.status === 200 && ins.body.success === true, 'table object created via ops', ins.body.errors || ins.body);
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-embed--table', { timeout: 30000 });
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	// focus a cell, then use the grip menu
	await page.locator('.mmc-table__cell[data-cell="0:0"]').click();
	await page.locator('.mmc-block[data-obj="' + tableObj.uuid + '"] .mmc-block__grip').click({ force: true });
	await page.waitForSelector('.mmc-menu-pop', { timeout: 10000 });
	await page.locator('.mmc-menu-pop__item', { hasText: 'Insert row below' }).click();
	await page.waitForFunction((u) =>
		document.querySelectorAll('.mmc-block[data-obj="' + u + '"] tr').length === 3, tableObj.uuid, { timeout: 10000 });
	check(true, 'grip menu inserts row below focused cell');
	await page.locator('.mmc-block[data-obj="' + tableObj.uuid + '"] .mmc-block__grip').click({ force: true });
	await page.locator('.mmc-menu-pop__item', { hasText: 'Delete column' }).click();
	await page.waitForFunction((u) =>
		document.querySelectorAll('.mmc-block[data-obj="' + u + '"] tr')[0]?.children.length === 1, tableObj.uuid, { timeout: 10000 });
	check(true, 'grip menu deletes column');
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-embed--table', { timeout: 30000 });
	const dims = await page.evaluate((u) => {
		const trs = document.querySelectorAll('.mmc-block[data-obj="' + u + '"] tr');
		return { rows: trs.length, cols: trs[0] ? trs[0].children.length : 0 };
	}, tableObj.uuid);
	check(dims.rows === 3 && dims.cols === 1, 'table structure persisted through canonical doc', dims);

	/* --- conflict tray --- */
	const st2 = await apiJson('/pages/' + pageUuid + '/state');
	const doc = st2.body.document;
	const textObj = doc.page.objects.find((o) => o.type === 'text' && !o.deleted && !o.conflictOf);
	const blockId = textObj.data.blocks[0].blockId;
	const rev = st2.body.revision;
	const mkUp = (txt) => ({
		opUuid: uid(), type: 'text_blocks_upsert', objectUuid: textObj.uuid,
		blocks: [{ blockId, kind: 'paragraph', indent: 0, runs: [{ text: txt, marks: {} }] }],
	});
	const b1 = await opsBatch(pageUuid, rev, [mkUp('Device A ' + ts)]);
	check(b1.status === 200 && b1.body.success === true, 'conflict setup batch A applied', b1);
	const b2 = await opsBatch(pageUuid, rev, [mkUp('Device B stale ' + ts)]);
	check(b2.status === 200 && b2.body.success === true && (b2.body.conflicts || []).length === 1,
		'stale overlapping edit produces conflict copy', b2.body.conflicts || b2.body);
	const confList = await apiJson('/pages/' + pageUuid + '/conflicts');
	check(confList.body.count === 1, 'conflicts endpoint lists open copy', confList.body);

	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	await page.waitForSelector('.mmc-conflict__item', { timeout: 15000 });
	check(true, 'conflict tray renders for page with open conflict');
	await page.locator('.mmc-conflict__btn', { hasText: 'Keep mine' }).click();
	await page.waitForFunction(() => !document.querySelector('.mmc-conflict__item'), null, { timeout: 20000 });
	check(true, 'Keep mine resolves conflict and tray clears');
	const confAfter = await apiJson('/pages/' + pageUuid + '/conflicts');
	check(confAfter.body.count === 0, 'conflicts endpoint empty after resolve', confAfter.body);
	const st3 = await apiJson('/pages/' + pageUuid + '/state');
	const textAfter = st3.body.document.page.objects.find((o) => o.uuid === textObj.uuid);
	check(textAfter.data.blocks[0].runs[0].text.includes('Device A'), 'keepCurrent kept the live version');

	check(errors.length === 0, 'no page errors', errors.slice(0, 5));
} finally {
	await browser.close();
}
process.exit(finish() ? 0 : 1);
