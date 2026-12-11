/**
 * Canvas perf probe (spec canvas-surface-2026-12-10, AC-1.3 / NFR-1):
 * a page with 300 objects must mount its canvas in <400 ms of render time
 * (time from MMCCanvas.mount() entry to last frame appended), measured on
 * the lab container. Reports the measured value; the check is soft-warned
 * at >400ms because lab hardware is not production hardware.
 *
 * Run: node nextcloud/apps/memocheck/tests/e2e/canvas-perf.mjs
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';

const ts = stamp();
const { check, finish } = reporter('Canvas perf');
const V1 = '/api/v1';
const uid = () => crypto.randomUUID();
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
let okAll = true;
try {
	const { page, api } = await login(browser);

	let r = await apiRetry(api, `${APP}${V1}/notebooks`, { method: 'POST', data: { title: 'Perf ' + ts, blueprint: 'blank' } });
	const nbUuid = (await r.json()).notebook.uuid;
	r = await apiRetry(api, `${APP}${V1}/pages`, { method: 'POST', data: { notebookUuid: nbUuid, title: 'Perf page ' + ts } });
	const pageUuid = (await r.json()).page.uuid;
	const state = await (await api(`${APP}${V1}/pages/${pageUuid}/state`)).json();

	// 300 objects spread across the canvas — text frames (cheap) dominate.
	const ops = [];
	for (let i = 0; i < 300; i++) {
		ops.push({
			opUuid: uid(), type: 'object_create',
			object: {
				uuid: uid(), type: 'text',
				x: 24 + (i % 4) * 180, y: 40 + Math.floor(i / 4) * 110, w: 160, h: 80,
				rotation: 0, z: 1,
				createdBy: 'perf', updatedBy: 'perf',
				createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
				deleted: false,
				data: { blocks: [{ blockId: uid().slice(0, 8), kind: 'paragraph', indent: 0, runs: [{ text: 'obj ' + i, marks: {} }] }] },
			},
		});
	}
	// Server caps a batch at 100 ops — seed in chunks, chaining baseRevision.
	let rev = state.revision, seeded = true;
	for (let off = 0; off < ops.length && seeded; off += 100) {
		r = await apiRetry(api, `${APP}${V1}/pages/${pageUuid}/operations`, {
			method: 'POST', data: { batchUuid: uid(), baseRevision: rev, ops: ops.slice(off, off + 100) },
		});
		if (!r.ok()) { seeded = false; break; }
		rev = (await r.json()).revision;
	}
	check(seeded, 'perf: 300-object seed accepted', seeded ? '' : await r.text().then((s) => s.slice(0, 200)));

	// Intercept MMCCanvas at registration time (the setter fires when
	// canvas.js assigns window.MMCCanvas — always before mount() runs).
	await page.addInitScript(() => {
		window.__mountMs = -1;
		let real;
		Object.defineProperty(window, 'MMCCanvas', {
			configurable: true,
			set(v) {
				const m = v.mount;
				v.mount = function (host, ctx) {
					const t0 = performance.now();
					const ctl = m(host, ctx);
					window.__mountMs = performance.now() - t0;
					return ctl;
				};
				real = v;
			},
			get() { return real; },
		});
	});
	await page.goto(`${BASE}${APP}/page/${pageUuid}`, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-blocks .mmc-obj', { timeout: 30000 });
	const frameCount = await page.locator('.mmc-obj').count();
	check(frameCount === 301, 'perf: all 300 objects + starter render as frames', frameCount);
	const mountMs = await page.evaluate(() => window.__mountMs);
	check(mountMs >= 0 && mountMs < 400, 'perf: canvas mount renders 300 objects under 400ms budget', mountMs);
} catch (e) {
	okAll = false;
	check(false, 'perf: probe crashed', String(e && e.message || e));
} finally {
	await browser.close();
}
process.exitCode = (finish() && okAll) ? 0 : 1;
