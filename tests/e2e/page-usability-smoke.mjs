/**
 * Page-usability redesign (PU-01..PU-12) executable proof.
 *
 * Covers: Upcoming API shape + skipped, PU-04 skeleton/Retry/skipped line,
 * PU-03 Home zones, PU-02 widths + no-hscroll, PU-05 Map responsive/search/
 * toggle, PU-06 toolbar icons (no glyphs), PU-07 contextmenu + Shift+F10 +
 * header negative, PU-08 mobile Tools sheet, PU-09 direct-picker upload
 * (no dialog) + paste in block + forced-422 toast, PU-10 Ask gap, PU-12a from-file copy
 * (hash-equal, uniform not-found, folder uniform), PU-12c absence matrix,
 * PU-12d Link-to disabled-when-absent, PU-11 screenshot captures (agent
 * captures only — human sign-off is tracked in IMPLEMENTATION-MATRIX.md),
 * ALIGN geometry legs (tree label steps/icon jitter/row height, section
 * nesting + listPages sectionUuid, tile-row heights, zone edges, toolbar
 * single row, default frame edge, checkbox-to-text-line centre) and
 * ALIGN-2 cascade legs (editable fills grid track vs core 130px rule,
 * quote/callout padding, borderless title, 44px insert/slash menu rows,
 * single-line file embed, tree label width, dialog swatch targets).
 *
 * Run: NC_BASE_URL=http://192.168.178.66:8081 node tests/e2e/page-usability-smoke.mjs
 * (canonical host required in the lab: 127.0.0.1 login fails with
 * invalidOrigin — see IMPLEMENTATION-MATRIX notes.)
 */
import { execSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';

const { check, finish } = reporter('page-usability-smoke');
const ts = stamp();
const uid = () => crypto.randomUUID();
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63fcafff0f0002050101b9333a8a0000000049454e44ae426082', 'hex');
// 64x128 portrait JPEG (PIL-generated solid), COM-padded past 300 KB: a
// REAL photo crosses PHP's output-buffer/Apache chunk threshold where a
// wrong Content-Length: 0 slips through unnoticed on tiny files (the bug
// the 69-byte PNG above cannot see). Padding rides in legal JPEG COM
// segments; decoders skip them, dimensions stay 64x128.
const PORTRAIT_JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCACAAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDiaKKK+PP2MKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/2Q==', 'base64');
function padJpegCom(buf, targetBytes) {
	const chunks = [buf.subarray(0, 2)];
	let remaining = targetBytes - buf.length;
	while (remaining > 0) {
		const take = Math.min(remaining, 65500);
		const seg = Buffer.alloc(4 + take);
		seg[0] = 0xff; seg[1] = 0xfe;
		seg.writeUInt16BE(take + 2, 2);
		seg.fill(0x50, 4);
		chunks.push(seg);
		remaining -= take + 4;
	}
	chunks.push(buf.subarray(2));
	return Buffer.concat(chunks);
}
const BIG_PORTRAIT_JPEG = padJpegCom(PORTRAIT_JPEG, 310000);
const SHOTS = process.env.PU11_SHOTS_DIR || '/tmp/opencode/pu11-shots';
mkdirSync(SHOTS, { recursive: true });

const browser = await chromium.launch({ headless: true });
const errors = [];
try {
	const { page, api, context } = await login(browser);
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	const apiJson = async (path, opts = {}) => {
		const r = await api(path.startsWith(APP) ? path : APP + '/api/v1' + path, opts);
		const t = await r.text();
		let body = null;
		try { body = JSON.parse(t); } catch { body = { _raw: t.slice(0, 200) }; }
		return { status: r.status(), body };
	};
	const goto = async (p) => { await page.goto(BASE + APP + p, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(600); };

	/* PU-09 direct-picker helper: Insert -> Image opens the native
	 * chooser in ONE action (no dialog). Real filechooser path, with a
	 * setInputFiles fallback if the headless build swallows the event. */
	const uploadViaInsertMenu = async (file) => {
		await page.click('#mmc-insert-btn');
		await page.waitForSelector('.mmc-menu-pop', { timeout: 8000 });
		const chooserPromise = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
		await page.evaluate(() => {
			const it = Array.from(document.querySelectorAll('.mmc-menu-pop__item')).find((i) => i.textContent.includes('Image'));
			it?.click();
		});
		const fc = await chooserPromise;
		if (fc) await fc.setFiles(file);
		else {
			await page.waitForSelector('#mmc-embed-file', { timeout: 8000 });
			await page.setInputFiles('#mmc-embed-file', file);
		}
	};
	/* Count images that actually DECODED (naturalWidth>0) — the old
	 * object-exists count passed while every real photo showed blank. */
	const renderedImgStats = () => page.evaluate(() => {
		const imgs = Array.from(document.querySelectorAll('.mmc-obj--image img, .mmc-embed--image img'));
		return imgs.map((i) => ({ complete: i.complete, nw: i.naturalWidth, nh: i.naturalHeight, src: i.currentSrc || i.src }));
	});
	const waitRenderedCount = async (min, timeoutMs = 30000) => {
		const t0 = Date.now();
		let stats = [];
		while (Date.now() - t0 < timeoutMs) {
			stats = await renderedImgStats();
			if (stats.filter((s) => s.complete && s.nw > 0).length >= min) break;
			await page.waitForTimeout(400);
		}
		return stats;
	};
	const serverImageObjects = async () => {
		const docNow = await apiJson('/pages/' + pageUuid);
		const objs = (docNow.body.page && docNow.body.page.document && docNow.body.page.document.page && docNow.body.page.document.page.objects) || [];
		return objs.filter((o) => o.type === 'image');
	};

	/* ---------- fixtures: notebook + page + due page ---------- */
	const nb = await apiJson('/notebooks', { method: 'POST', data: { title: 'PU ' + ts, blueprint: 'blank' } });
	check(nb.status === 201 && nb.body.notebook?.uuid, 'fixture: notebook created', nb.body);
	const nbUuid = nb.body.notebook.uuid;
	let pageUuid = null;
	for (let a = 0; a < 4 && !pageUuid; a++) {
		const p = await apiJson('/pages', { method: 'POST', data: { notebookUuid: nbUuid, title: 'PU page ' + ts } });
		if (p.status === 201) pageUuid = p.body.page.uuid;
		else await page.waitForTimeout(400);
	}
	check(!!pageUuid, 'fixture: page created', { pageUuid });
	const setDue = async (uuid, due) => {
		for (let a = 0; a < 4; a++) {
			const st = await apiJson('/pages/' + uuid + '/state');
			const pageRow = (await apiJson('/pages/' + uuid)).body;
			const props = Object.assign({}, (pageRow.page?.document?.page?.properties || pageRow.properties || {}), { due });
			const r = await apiJson('/pages/' + uuid + '/operations', {
				method: 'POST',
				data: { batchUuid: uid(), baseRevision: st.body.revision, ops: [{ opUuid: uid(), type: 'page_meta_update', properties: props }] },
			});
			if (!(r.body && r.body.error === 'conflict')) return r;
			await page.waitForTimeout(400);
		}
	};
	/* `due` is a reader-tz calendar date; mmc_e2e is Europe/Berlin. UTC
	 * derivation shifted fixtures by one day during 23:00-24:00 UTC
	 * (dd03 lesson, documentation/memocheck/bugs/20261210-dd03-smoke-utc-fixture-midnight.md). */
	const today = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
	}).format(new Date());
	await setDue(pageUuid, today);

	/* ---------- PU-01 API: upcoming shape ---------- */
	let up = await apiJson('/upcoming');
	check(up.status === 200 && Array.isArray(up.body.items) && typeof up.body.skipped === 'number',
		'PU-01: /upcoming 200 {items[], skipped:number}', { s: up.status, skipped: up.body.skipped, n: up.body.items?.length });

	/* ---------- PU-04 forced-500 retry + skeleton ---------- */
	let upcomingRequests = 0;
	await page.route('**/api/v1/upcoming', async (route) => {
		upcomingRequests++;
		if (upcomingRequests === 1) {
			await new Promise((res) => setTimeout(res, 700));
			await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'server_error', message: 'boom' }) });
		} else {
			await route.continue();
		}
	});
	await goto('/upcoming');
	let skeletonSeen = 0;
	for (let i = 0; i < 200 && !skeletonSeen; i++) {
		skeletonSeen = await page.locator('.mmc-upcoming__skeleton').count();
		if (!skeletonSeen) await page.waitForTimeout(150);
	}
	check(skeletonSeen > 0, 'PU-04: skeleton cards present during forced-slow load', { skeletonSeen });
	await page.waitForSelector('#mmc-upcoming-retry', { timeout: 15000 });
	check(true, 'PU-04: forced-500 shows Retry button');
	await page.click('#mmc-upcoming-retry');
	await page.waitForTimeout(1500);
	check(upcomingRequests >= 2, 'PU-04: Retry re-issues GET /upcoming', { upcomingRequests });
	await page.unroute('**/api/v1/upcoming').catch(() => {});

	/* ---------- PU-02 widths + PU-04 board ---------- */
	await page.setViewportSize({ width: 1440, height: 900 });
	await goto('/upcoming');
	await page.waitForSelector('.mmc-upcoming', { timeout: 30000 });
	await page.waitForTimeout(600);
	const widthCheck = await page.evaluate(() => {
		const surf = document.querySelector('.mmc-upcoming');
		const content = document.querySelector('#app-content');
		if (!surf || !content) return null;
		return {
			ratio: surf.getBoundingClientRect().width / Math.max(1, content.getBoundingClientRect().width),
			maxWidth: getComputedStyle(surf).maxWidth,
			hscroll: document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth,
		};
	});
	check(!!widthCheck && widthCheck.ratio >= 0.85, 'PU-02/NFR-W1: Upcoming >=85% of #app-content @1440', widthCheck);
	check(widthCheck && widthCheck.maxWidth === 'none', 'PU-02: no max-width cap on Upcoming frame', widthCheck);
	await page.setViewportSize({ width: 320, height: 700 });
	await goto('/upcoming');
	await page.waitForTimeout(1000);
	const hs320 = await page.evaluate(() => document.scrollingElement.scrollWidth - document.scrollingElement.clientWidth);
	check(hs320 <= 0, 'NFR-W2: zero horizontal scroll @320 (Upcoming)', { hs320 });
	await page.screenshot({ path: SHOTS + '/upcoming-320.png' }).catch(() => {});

	/* ---------- PU-03 Home zones ---------- */
	await page.setViewportSize({ width: 1440, height: 900 });
	await goto('/');
	await page.waitForSelector('#mmc-home-new-page', { timeout: 30000 });
	await page.waitForTimeout(600);
	const home = await page.evaluate(() => ({
		counters: document.querySelectorAll('.mmc-stat').length,
		actions: !!document.querySelector('.mmc-home__actions #mmc-home-new-page'),
		tiles: document.querySelectorAll('.mmc-note-tile').length,
		search: !!document.querySelector('#mmc-search'),
	}));
	const nbs = await apiJson('/notebooks');
	const nbCount = (nbs.body.notebooks || []).length;
	check(home.counters === 0, 'PU-03: no vanity counters on Home', home);
	check(home.actions, 'PU-03: primary actions zone present', home);
	check(home.tiles >= Math.min(nbCount, 40), 'PU-03: notebook tiles not silently truncated (12-cap gone)', { ...home, nbCount });
	check(home.search, 'PU-03: prominent search present in notebooks zone', home);

	/* PU-03 zone sub-cells: Continue ≤8 with real hrefs, inbox badge iff
	 * queue>0 (computed independently from API data), due-zone
	 * present/hidden/failed, tile page-count == API count, empty state. */
	await page.waitForTimeout(1800); // due-soon fetch settles
	const homeZones = await page.evaluate(() => ({
		continueCount: document.querySelectorAll('.mmc-home__continue li').length,
		continueHrefs: Array.from(document.querySelectorAll('.mmc-home__continue a')).map((a) => a.getAttribute('href') || ''),
		inboxPresent: !!document.querySelector('#mmc-home-inbox'),
		inboxBadge: document.querySelector('#mmc-home-inbox .mmc-nav__count')?.textContent || '',
		duePresent: !!document.querySelector('.mmc-home__due'),
		dueText: document.querySelector('.mmc-home__due')?.textContent || '',
	}));
	const allPages = ((await apiJson('/pages')).body.pages || []);
	const apiUuids = new Set(allPages.map((p) => p.uuid));
	const contUuids = homeZones.continueHrefs.map((h) => (h.match(/[0-9a-f-]{36}/i) || [''])[0]);
	check(homeZones.continueCount >= 1 && homeZones.continueCount <= 8, 'PU-03: Continue zone renders 1..8 tiles', { n: homeZones.continueCount });
	check(contUuids.length > 0 && contUuids.every((u) => apiUuids.has(u)), 'PU-03: Continue tiles link to real API pages', { contUuids: contUuids.slice(0, 3) });
	const inboxNb = (nbs.body.notebooks || []).find((n) => n.title === 'Inbox');
	const expectedInbox = inboxNb ? allPages.filter((p) => p.notebookUuid === inboxNb.uuid && (!p.properties || p.properties.triaged !== '1')).length : 0;
	check(homeZones.inboxPresent === (expectedInbox > 0) && (expectedInbox === 0 || homeZones.inboxBadge === String(expectedInbox)),
		'PU-03: Process-inbox action+badge iff untriaged queue>0 (API-computed)', { expectedInbox, ...homeZones });
	const fixtureTileMeta = await page.evaluate((needle) => {
		const tiles = Array.from(document.querySelectorAll('.mmc-note-tile'));
		const t = tiles.find((x) => (x.querySelector('.mmc-note-tile__title')?.textContent || '') === needle);
		return t?.querySelector('.mmc-note-tile__meta')?.textContent || '';
	}, 'PU ' + ts);
	const fixtureApiCount = allPages.filter((p) => p.notebookUuid === nbUuid).length;
	const expectedTileMeta = fixtureApiCount === 1 ? '1 Page' : fixtureApiCount + ' pages';
	check(fixtureTileMeta.startsWith(expectedTileMeta), 'PU-03: notebook tile shows API-true page count', { fixtureTileMeta, fixtureApiCount });
	/* Due-soon zone via intercepted /upcoming: present with a today item,
	 * absent when empty, absent-without-red-box when the fetch fails
	 * (PU-03 failure mode: Home never shows an error box for a secondary widget). */
	const dueCell = async (fulfill, label) => {
		await page.route('**/api/v1/upcoming', (route) => route.fulfill(fulfill));
		await goto('/');
		await page.waitForSelector('#mmc-home-new-page', { timeout: 20000 });
		await page.waitForTimeout(1800);
		const st = await page.evaluate(() => ({
			duePresent: !!document.querySelector('.mmc-home__due'),
			dueText: document.querySelector('.mmc-home__due')?.textContent || '',
			errVisible: !!document.querySelector('.mmc-home .mmc-error'),
		}));
		await page.unroute('**/api/v1/upcoming').catch(() => {});
		check(...label(st));
	};
	await dueCell(
		{ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [{ uuid: pageUuid, title: 'PU page ' + ts, due: today, lane: 'today' }], skipped: 0 }) },
		(st) => [st.duePresent && st.dueText.includes('PU page ' + ts), 'PU-03: Due soon lists a today-due page', st],
	);
	await dueCell(
		{ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], skipped: 0 }) },
		(st) => [!st.duePresent, 'PU-03: Due soon zone hidden entirely when empty (no empty card)', st],
	);
	await dueCell(
		{ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'server_error' }) },
		(st) => [!st.duePresent && !st.errVisible, 'PU-03/NFR-E1: upcoming fetch failure on Home -> zone absent, no red box', st],
	);
	/* Zero-notebook empty state (verbatim CTA) via intercepted store load. */
	await page.route('**/api/v1/notebooks', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ notebooks: [] }) }));
	await page.route('**/api/v1/pages', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pages: [] }) }));
	await goto('/');
	const emptyCta = page.locator('#mmc-empty-create');
	const emptySeen = await emptyCta.waitFor({ timeout: 20000 }).then(() => true).catch(() => false);
	const emptyText = emptySeen ? await emptyCta.textContent().catch(() => '') : '';
	check(emptySeen && /Create your first notebook/.test(emptyText || ''), 'PU-03: zero-notebook empty state keeps verbatim CTA', { emptyText });
	await page.unroute('**/api/v1/notebooks').catch(() => {});
	await page.unroute('**/api/v1/pages').catch(() => {});
	await goto('/');
	await page.waitForSelector('#mmc-home-new-page', { timeout: 20000 }).catch(() => {});

	/* ---------- Map page removed (owner decision 2026-12-11) ---------- */
	await goto('/');
	await page.waitForSelector('#mmc-home-new-page', { timeout: 20000 }).catch(() => {});
	const mapNavCount = await page.locator('a[href$="/map"]').count();
	check(mapNavCount === 0, 'PU-05: Map page removed — no Map nav entry', { mapNavCount });
	await goto('/map');
	await page.waitForTimeout(1200);
	const mapGone = await page.evaluate(() => !document.querySelector('.mmc-map'));
	check(mapGone, 'PU-05: /map no longer renders the graph map page');

	/* ---------- Page editor: PU-06 icons, PU-08 bands, PU-10 gap ---------- */
	await page.setViewportSize({ width: 1440, height: 950 });
	/* PU-10 visibility half: AI off -> the Ask panel must not exist at all
	 * (a disabled form telling non-admins an admin could enable AI is a
	 * dead end); AI on -> it mounts after Page info (gap leg below). */
	const aiMock = (json) => (route) => route.fulfill({ json });
	await page.route('**/api/v1/ai/status', aiMock(
		{ ok: true, masterEnabled: false, features: { ask: { featureEnabled: false, providerAvailable: false } } }));
	const aiOffResp = page.waitForResponse(
		(r) => r.url().includes('/api/v1/ai/status') && r.request().method() === 'GET',
		{ timeout: 20000 }).catch(() => null);
	await goto('/page/' + pageUuid);
	await page.waitForSelector('#mmc-objects-details', { timeout: 20000 });
	await aiOffResp;
	check(await page.locator('#mmc-ask').count() === 0, 'PU-10: AI off -> Ask panel absent (no dead disabled form)');
	await page.unroute('**/api/v1/ai/status');
	await page.route('**/api/v1/ai/status', aiMock(
		{ ok: true, masterEnabled: true, features: { ask: { featureEnabled: true, providerAvailable: true } } }));
	await goto('/page/' + pageUuid);
	await page.waitForSelector('#mmc-ed-tools', { timeout: 20000 });
	await page.waitForSelector('#mmc-ask', { timeout: 20000 });
	await page.waitForTimeout(1200);
	const toolbar = await page.evaluate(() => {
		const bar = document.querySelector('#mmc-ed-tools');
		const btns = Array.from(bar.querySelectorAll('button'));
		const glyphs = /[\u270E\u2318\u{1F58D}\u21A9\u21AA\u22EF\u25A6\u25B8\u25BE]/u;
		return {
			buttonCount: btns.length,
			withSvg: btns.filter((b) => b.querySelector('svg.mmc-icon')).length,
			glyphButtons: btns.filter((b) => glyphs.test(b.textContent || '')).map((b) => b.id || b.textContent),
			penLabel: document.querySelector('#mmc-tool-pen .mmc-canvasbar__label')?.textContent || '',
			toolBtns: btns.map((b) => b.id).filter(Boolean),
		};
	});
	check(toolbar.glyphButtons.length === 0, 'PU-06: zero glyph icons in canvas toolbar', toolbar);
	check(toolbar.withSvg >= 5, 'PU-06: toolbar buttons render svg.mmc-icon', toolbar);
	const gap = await page.evaluate(() => {
		const info = document.querySelector('.mmc-ed__info');
		const ask = document.querySelector('.mmc-ask');
		if (!info || !ask) return null;
		return Math.round(ask.getBoundingClientRect().top - info.getBoundingClientRect().bottom);
	});
	check(gap !== null && gap >= 23, 'PU-10: Page-info -> Ask gap >= --mmc-space-5 (24px)', { gap });
	const askIcon = await page.locator('#mmc-ask summary svg.mmc-icon').count();
	check(askIcon >= 1, 'PU-10: Ask summary carries catalog icon', { askIcon });

	/* NFR-P3 + PU-08 tablet band: arm an operations collector, settle,
	 * then resize through the bands — layout alone must emit zero
	 * object_transform ops, and the 769-1023 band must hide
	 * Insert/Page/History labels while Draw stays labelled. */
	const opsSeen = [];
	await page.route('**/api/v1/pages/*/operations', async (route) => {
		if (route.request().method() === 'POST') {
			try {
				const body = JSON.parse(route.request().postData() || '{}');
				opsSeen.push((body.ops || []).map((o) => o.type || '?'));
			} catch (e) { opsSeen.push(['unparsable']); }
		}
		await route.continue();
	});
	await page.waitForTimeout(2500);
	const opsBaseline = opsSeen.length;
	const labelVis = () => page.evaluate(() => {
		const vis = (sel) => { const e = document.querySelector(sel); return !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; };
		return {
			pen: vis('#mmc-tool-pen .mmc-canvasbar__label'),
			insert: vis('#mmc-insert-btn .mmc-canvasbar__label'),
			page: vis('#mmc-page-menu-btn .mmc-canvasbar__label'),
			undo: vis('#mmc-undo-btn .mmc-canvasbar__label'),
		};
	});
	await page.setViewportSize({ width: 900, height: 850 });
	await page.waitForTimeout(900);
	const tabletLabels = await labelVis();
	check(tabletLabels.pen && !tabletLabels.insert && !tabletLabels.page && !tabletLabels.undo,
		'PU-08: tablet band 769-1023 Draw labelled, Insert/Page/History icon-only', tabletLabels);
	await page.setViewportSize({ width: 700, height: 850 });
	await page.waitForTimeout(700);
	await page.setViewportSize({ width: 1440, height: 950 });
	await page.waitForTimeout(1200);
	const desktopLabels = await labelVis();
	check(desktopLabels.pen && desktopLabels.insert && desktopLabels.page && desktopLabels.undo,
		'PU-08: desktop >=1024 all toolbar labels visible (History labelled >=1280)', desktopLabels);
	await page.waitForTimeout(1200);
	const transformsAfterResize = opsSeen.slice(opsBaseline).flat().filter((t) => t === 'object_transform').length;
	check(transformsAfterResize === 0, 'NFR-P3: resize/layout alone emitted zero object_transform ops', { opsRequests: opsSeen.length - opsBaseline, transformsAfterResize });
	await page.unroute('**/api/v1/pages/*/operations').catch(() => {});

	/* NFR-P2: menu open latency (warmup, then in-page click->DOM timing). */
	await page.click('#mmc-insert-btn').catch(() => {});
	await page.waitForTimeout(400);
	await page.keyboard.press('Escape');
	await page.waitForTimeout(300);
	const menuMs = await page.evaluate(() => new Promise((res) => {
		const t0 = performance.now();
		const obs = new MutationObserver(() => {
			if (document.querySelector('.mmc-menu-pop')) { obs.disconnect(); res(Math.round(performance.now() - t0)); }
		});
		obs.observe(document.body, { childList: true, subtree: true });
		document.querySelector('#mmc-insert-btn')?.click();
		setTimeout(() => { obs.disconnect(); res(-1); }, 3000);
	}));
	check(menuMs >= 0 && menuMs <= 100, 'NFR-P2: Insert menu open <=100ms (in-page, lab hardware)', { menuMs });
	await page.keyboard.press('Escape');
	await page.waitForTimeout(300);

	/* ---------- PU-07 contextmenu (canvas + header negative + Shift+F10) ---------- */
	const ctxCanvas = await page.evaluate(() => {
		const host = document.querySelector('.mmc-ed__canvas');
		const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 200 });
		host.dispatchEvent(ev);
		const menu = document.querySelector('.mmc-menu-pop');
		const items = Array.from(document.querySelectorAll('.mmc-menu-pop__item')).map((i) => i.textContent.trim());
		return { prevented: ev.defaultPrevented, menuOpen: !!menu, items: items.slice(0, 8), icons: document.querySelectorAll('.mmc-menu-pop__item svg.mmc-icon').length };
	});
	check(ctxCanvas.prevented && ctxCanvas.menuOpen, 'PU-07: contextmenu on canvas prevented + menu opens at pointer', ctxCanvas);
	check(ctxCanvas.icons > 0, 'PU-07: context menu items carry icons', ctxCanvas);
	await page.keyboard.press('Escape');
	await page.waitForTimeout(300);
	const ctxHeader = await page.evaluate(() => {
		const target = document.querySelector('#mmc-page-title') || document.querySelector('header') || document.body;
		const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
		target.dispatchEvent(ev);
		return { prevented: ev.defaultPrevented, menuOpen: !!document.querySelector('.mmc-menu-pop') };
	});
	check(!ctxHeader.prevented && !ctxHeader.menuOpen, 'PU-07: contextmenu outside surfaces NOT prevented (header negative)', ctxHeader);
	// Shift+F10 on a text block
	const shiftF10 = await page.evaluate(() => {
		const ed = document.querySelector('.mmc-block__ed');
		if (!ed) return { opened: false };
		ed.focus();
		const ev = new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true });
		ed.dispatchEvent(ev);
		return { opened: !!document.querySelector('.mmc-menu-pop'), prevented: ev.defaultPrevented };
	});
	check(shiftF10.opened, 'PU-07: Shift+F10 opens block menu', shiftF10);
	await page.keyboard.press('Escape');
	await page.waitForTimeout(300);

	/* ---------- PU-09 dialog upload (Insert -> Image) ---------- */
	await page.click('#mmc-insert-btn');
	await page.waitForSelector('.mmc-menu-pop', { timeout: 8000 });
	const insertItems = await page.locator('.mmc-menu-pop__item').allTextContents();
	check(insertItems.some((t) => t.includes('Image')) && insertItems.some((t) => t.includes('From Files')),
		'PU-08/12a: Insert menu has Image + From Files', insertItems);
	const linkToDisabled = await page.evaluate(() => {
		const items = Array.from(document.querySelectorAll('.mmc-menu-pop__item'));
		return items.filter((i) => i.textContent.includes('Deck')).map((i) => i.getAttribute('aria-disabled'));
	});
	check(linkToDisabled.length > 0, 'PU-12d: Link-to Deck item present (present/disabled per sibling)', linkToDisabled);
	// PU-12d: refcards are created by LOOKUP, never by typing an ID
	// (owner rule 2026-12-11; the old leg filled #mmc-ref-id with a fake
	// id — that field no longer exists). Each present sibling gets a real
	// search→pick→insert leg against live sibling data.
	const sibs = (await page.evaluate(() => (window.MMC && MMC.boot && MMC.boot.features && MMC.boot.features.siblings) || {}));
	const sibFetch = (method, url, body) => page.evaluate(async ({ method, url, body }) => {
		const tok = (window.OC && OC.requestToken) || '';
		const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', requesttoken: tok }, body: body ? JSON.stringify(body) : undefined });
		return { s: r.status, j: await r.json().catch(() => null) };
	}, { method, url, body });
	// Create CC company + person and a TC ticket as lookup fixtures.
	const ccCompanyName = 'PU12D Probe Co ' + ts;
	const ccPersonName = 'PU12D Probe Person ' + ts;
	const tcTicketTitle = 'PU12D Probe Ticket ' + ts;
	if (sibs.customercheck) {
		const co = await sibFetch('POST', '/index.php/apps/customercheck/api/v1/companies', { name: ccCompanyName });
		const coId = co.j?.data?.id;
		if (coId) await sibFetch('POST', `/index.php/apps/customercheck/api/v1/companies/${coId}/persons`, { name: ccPersonName });
	}
	if (sibs.ticketcheck) {
		await sibFetch('POST', '/index.php/apps/ticketcheck/api/tickets', { title: tcTicketTitle, subject: tcTicketTitle, description: 'pu12d fixture' });
	}
	let pcProjectName = null;
	if (sibs.projectcheck) {
		const pl = await sibFetch('GET', '/index.php/apps/projectcheck/api/projects');
		pcProjectName = (pl.j?.projects || []).find((p) => p.name)?.name || null;
	}
	/* Close any leftover dialogs between lookup legs: a failed submit
	 * (or a cancel on a dirty picker, which raises the discard-guard
	 * confirm) must never poison the next leg — an open dialog intercepts
	 * the Insert click and aborts the whole smoke. Topmost dialog first;
	 * a confirm's submit/discard button wins over cancel. */
	const closeLeftoverDialogs = async () => {
		for (let i = 0; i < 10; i++) {
			const openCount = await page.locator('dialog.mmc-dialog[open]').count().catch(() => 0);
			if (!openCount) break;
			await page.evaluate(() => {
				const ds = [...document.querySelectorAll('dialog.mmc-dialog[open]')];
				const dlg = ds[ds.length - 1];
				const btns = [...dlg.querySelectorAll('button')];
				const discard = btns.find((b) => /discard|confirm|delete/i.test(b.textContent || ''));
				const cancel = btns.find((b) => b.type !== 'submit');
				(discard || cancel || dlg.querySelector('.mmc-dialog__close'))?.click();
			});
			await page.waitForTimeout(400);
		}
	};
	const linkViaLookup = async (itemNeedle, searchTerm, expectText, checkLabel) => {
		if (!(await page.locator('.mmc-menu-pop').isVisible().catch(() => false))) {
			await page.click('#mmc-insert-btn');
			await page.waitForSelector('.mmc-menu-pop', { timeout: 8000 });
		}
		const opened = await page.evaluate((needle) => {
			const it = Array.from(document.querySelectorAll('.mmc-menu-pop__item'))
				.find((i) => i.textContent.includes(needle) && i.getAttribute('aria-disabled') !== 'true');
			if (!it) return false;
			it.click();
			return true;
		}, itemNeedle);
		if (!opened) { check(false, checkLabel + ' (menu item missing/disabled)', { itemNeedle }); return; }
		await page.waitForSelector('#mmc-ref-q', { timeout: 8000 });
		const rawIdFields = await page.locator('#mmc-ref-id, #mmc-ref-label').count();
		await page.fill('#mmc-ref-q', searchTerm);
		let picked = true;
		try {
			await page.waitForSelector('.mmc-picker__result[data-id]', { timeout: 30000 });
			await page.keyboard.press('ArrowDown');
			await page.keyboard.press('Enter');
		} catch { picked = false; }
		const chip = picked ? ((await page.locator('.mmc-picker__chips').textContent().catch(() => '')) || '').trim() : '';
		if (picked) {
			const clickSubmit = () => page.evaluate(() => {
				document.querySelector('dialog.mmc-dialog[open] .mmc-dialog__actions button[type=submit]')?.click();
			});
			await clickSubmit();
			await page.waitForTimeout(1200);
			// One retry: a submit whose POST lost a lock race leaves the
			// dialog open with the pick intact (found live 2026-12-11).
			if (await page.locator('dialog.mmc-dialog[open]').count().catch(() => 0)) {
				await clickSubmit();
				await page.waitForTimeout(1200);
			}
			await closeLeftoverDialogs();
		} else {
			await page.evaluate(() => {
				const dlg = document.querySelector('dialog.mmc-dialog[open]');
				(dlg?.querySelector('.mmc-dialog__actions button:not([type=submit])') || dlg?.querySelector('.mmc-dialog__close'))?.click();
			});
			await page.waitForTimeout(400);
			await closeLeftoverDialogs();
		}
		let visible = 0;
		for (let i = 0; i < 40 && !visible; i++) {
			visible = await page.locator('.mmc-obj', { hasText: expectText }).count();
			if (!visible) await page.waitForTimeout(500);
		}
		check(rawIdFields === 0 && picked && visible >= 1,
			checkLabel + ' (lookup picker, no ID field, refcard renders)',
			{ rawIdFields, picked, chip: chip.slice(0, 60), visible });
	};
	if (sibs.deck) {
		await linkViaLookup('Deck', 'learn more', 'Open to learn more', 'PU-12d: Deck refcard via lookup');
	}
	if (sibs.customercheck) {
		await linkViaLookup('CustomerCheck company', ccCompanyName, ccCompanyName, 'PU-12d: CustomerCheck company via lookup');
		await linkViaLookup('CustomerCheck contact', ccPersonName, 'PU12D Probe Person', 'PU-12d: CustomerCheck contact via lookup');
	}
	if (sibs.ticketcheck) {
		await linkViaLookup('TicketCheck ticket', tcTicketTitle, tcTicketTitle, 'PU-12d: TicketCheck ticket via lookup');
	}
	if (sibs.projectcheck && pcProjectName) {
		await linkViaLookup('ProjectCheck project', pcProjectName, pcProjectName, 'PU-12d: ProjectCheck project via lookup');
	}
	await page.click('#mmc-insert-btn');
	await page.waitForSelector('.mmc-menu-pop', { timeout: 8000 });
	/* The Insert menu must FIT the viewport and be grouped — the owner
	 * report was an 757px-tall flat menu spilling off-screen. */
	const menuFit = await page.evaluate(() => {
		const m = document.querySelector('.mmc-menu-pop');
		if (!m) return { open: false };
		const r = m.getBoundingClientRect();
		return {
			open: true,
			groups: Array.from(m.querySelectorAll('.mmc-menu-pop__group')).map((g) => g.textContent.trim()),
			rectBottom: Math.round(r.bottom), rectHeight: Math.round(r.height),
			innerHeight: window.innerHeight,
			scrollable: m.scrollHeight > m.clientHeight + 4,
		};
	});
	check(menuFit.open && menuFit.rectBottom <= menuFit.innerHeight + 1
		&& menuFit.groups.includes('Insert') && menuFit.groups.includes('Draw') && menuFit.groups.includes('Link to'),
		'PU-09: Insert menu fits viewport, grouped (Insert/Draw/Link to)', menuFit);
	await uploadViaInsertMenu({ name: 'pu09.png', mimeType: 'image/png', buffer: PNG });
	const directStats = await waitRenderedCount(1);
	check(directStats.filter((s) => s.complete && s.nw > 0).length >= 1,
		'PU-09/PU-01: direct-picked PNG renders on page (decoded, naturalWidth>0)', directStats);
	const noDialogAfterPick = await page.evaluate(() => ({
		dialogsOpen: document.querySelectorAll('dialog.mmc-dialog[open], dialog.mmc-sheet[open]').length,
		menusVisible: document.querySelectorAll('.mmc-menu-pop').length,
		embedInput: document.querySelectorAll('#mmc-embed-file').length,
	}));
	check(noDialogAfterPick.dialogsOpen === 0 && noDialogAfterPick.menusVisible === 0 && noDialogAfterPick.embedInput === 0,
		'PU-09: no dialog/menu/input remnant after direct-pick upload', noDialogAfterPick);
	// Autosave is debounced — wait for the server to hold the object
	// before reloading (a reload mid-save would race the debounce).
	let persisted = false;
	for (let i = 0; i < 30 && !persisted; i++) {
		const docNow = await apiJson('/pages/' + pageUuid);
		const objsNow = (docNow.body.page && docNow.body.page.document && docNow.body.page.document.page && docNow.body.page.document.page.objects) || [];
		persisted = objsNow.some((o) => o.type === 'image');
		if (!persisted) await page.waitForTimeout(500);
	}
	check(persisted, 'PU-09: uploaded image persisted server-side (autosave flushed)', { persisted });
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-ed-tools', { timeout: 30000 }).catch(() => {});
	const statsAfterReload = await waitRenderedCount(1);
	check(statsAfterReload.filter((s) => s.complete && s.nw > 0).length >= 1,
		'PU-09: uploaded image survives reload AND renders (decoded pixels, not just an object)', statsAfterReload);

	/* ---------- PU-09 forced-422 -> toast, no remnant ---------- */
	const imagesBefore422 = (await serverImageObjects()).length;
	await page.route('**/api/v1/pages/*/attachments', async (route) => {
		if (route.request().method() === 'POST') {
			await route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_file_type', message: 'Forced test rejection.' }) });
		} else await route.continue();
	});
	await uploadViaInsertMenu({ name: 'pu422.png', mimeType: 'image/png', buffer: PNG });
	await page.waitForSelector('.mmc-toast--error', { timeout: 10000 }).catch(() => {});
	await page.waitForTimeout(600);
	const toast422 = await page.evaluate(() => ({
		errText: document.querySelector('.mmc-toast--error')?.textContent || '',
		dialogsOpen: document.querySelectorAll('dialog[open]').length,
		menusVisible: document.querySelectorAll('.mmc-menu-pop').length,
		embedInput: document.querySelectorAll('#mmc-embed-file').length,
		focusId: document.activeElement?.id || '',
	}));
	check(/Forced test rejection/.test(toast422.errText) && toast422.dialogsOpen === 0 && toast422.menusVisible === 0 && toast422.embedInput === 0,
		'PU-09: forced-422 -> error toast, ZERO dialog/menu/input remnant', toast422);
	await page.unroute('**/api/v1/pages/*/attachments').catch(() => {});
	const imagesAfter422 = (await serverImageObjects()).length;
	check(imagesAfter422 === imagesBefore422, 'PU-09: forced-422 inserted no image object', { imagesBefore422, imagesAfter422 });

	/* ---------- PU-09 oversize pre-check (before any upload) ---------- */
	const imagesBeforeBig = (await serverImageObjects()).length;
	await uploadViaInsertMenu({ name: 'huge.png', mimeType: 'image/png', buffer: Buffer.alloc(26 * 1024 * 1024) });
	// Poll for OUR toast text — the 422 leg's error toast (7s life) may
	// still be on screen above it; first-match would read the wrong one.
	let bigErrText = '';
	for (let i = 0; i < 25 && !/huge\.png/.test(bigErrText); i++) {
		bigErrText = await page.evaluate(() =>
			Array.from(document.querySelectorAll('.mmc-toast--error'))
				.map((t) => t.textContent || '')
				.find((t) => t.includes('huge.png')) || '');
		if (!/huge\.png/.test(bigErrText)) await page.waitForTimeout(400);
	}
	const bigState = await page.evaluate(() => ({
		dialogsOpen: document.querySelectorAll('dialog[open]').length,
		embedInput: document.querySelectorAll('#mmc-embed-file').length,
	}));
	bigState.errText = bigErrText;
	check(/huge\.png/.test(bigState.errText) && /25 MB/.test(bigState.errText) && bigState.dialogsOpen === 0 && bigState.embedInput === 0,
		'PU-09: oversize -> toast naming file+limit before upload, no remnant', bigState);
	await page.waitForTimeout(1200);
	const imagesAfterBig = (await serverImageObjects()).length;
	check(imagesAfterBig === imagesBeforeBig, 'PU-09: oversize uploaded nothing (no object)', { imagesBeforeBig, imagesAfterBig });

	/* ---------- PU-09 chooser cancel leaves NOTHING behind ---------- */
	// Wait out the error toast so the remnant assertion is about the
	// cancel path alone, not a still-dismissing toast.
	for (let i = 0; i < 24 && await page.locator('.mmc-toast').count(); i++) await page.waitForTimeout(500);
	await page.click('#mmc-insert-btn');
	await page.waitForSelector('.mmc-menu-pop', { timeout: 8000 });
	const cancelChooser = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
	await page.evaluate(() => {
		const it = Array.from(document.querySelectorAll('.mmc-menu-pop__item')).find((i) => i.textContent.includes('Image'));
		it?.click();
	});
	await cancelChooser;
	await page.evaluate(() => {
		document.getElementById('mmc-embed-file')?.dispatchEvent(new Event('cancel'));
	});
	await page.waitForTimeout(400);
	const afterCancel = await page.evaluate(() => ({
		dialogsOpen: document.querySelectorAll('dialog[open]').length,
		menusVisible: document.querySelectorAll('.mmc-menu-pop').length,
		embedInput: document.querySelectorAll('#mmc-embed-file').length,
		toasts: document.querySelectorAll('.mmc-toast').length,
		focusId: document.activeElement?.id || document.activeElement?.tagName || '',
	}));
	check(afterCancel.dialogsOpen === 0 && afterCancel.menusVisible === 0 && afterCancel.embedInput === 0 && afterCancel.toasts === 0,
		'PU-09: chooser cancel -> no dialog, no menu, no input, no toast (zero remnant)', afterCancel);

	/* ---------- PU-09 large portrait photo: renders + full bytes ----------
	 * The owner report: a real 433 KB phone JPEG uploaded fine in the UI
	 * but rendered as a red filename. Root cause was Content-Length: 0
	 * from the stale filecache size on stream-written attachments.
	 * This leg uploads a >300 KB valid JPEG (past PHP's output buffer)
	 * and proves decoded portrait pixels + exact byte length served. */
	await uploadViaInsertMenu({ name: 'pu09-portrait.jpg', mimeType: 'image/jpeg', buffer: BIG_PORTRAIT_JPEG });
	let portraitStats = [];
	for (let i = 0; i < 60; i++) {
		portraitStats = await renderedImgStats();
		if (portraitStats.some((s) => s.nw === 64 && s.nh === 128)) break;
		await page.waitForTimeout(500);
	}
	const portrait = portraitStats.find((s) => s.nw === 64 && s.nh === 128);
	check(!!portrait, 'PU-09: >300KB portrait JPEG renders decoded (64x128 natural)', portraitStats);
	const portraitProof = portrait ? await page.evaluate(async (wantLen) => {
		const img = Array.from(document.querySelectorAll('.mmc-obj--image img, .mmc-embed--image img'))
			.find((i) => i.naturalWidth === 64 && i.naturalHeight === 128);
		if (!img) return { found: false };
		const box = img.getBoundingClientRect();
		const res = await fetch(img.currentSrc || img.src, { credentials: 'same-origin' });
		const buf = await res.arrayBuffer();
		return {
			found: true,
			boxW: Math.round(box.width), boxH: Math.round(box.height),
			contentLength: res.headers.get('content-length'),
			fetchedLen: buf.byteLength, wantLen,
		};
	}, BIG_PORTRAIT_JPEG.length) : { found: false };
	// Absolute size matters: embeds once auto-placed into the 28px marker
	// column (28x56 box, ratio preserved, postage-stamp rendering) — a
	// ratio-only check would pass that bug. Correct rendering of a small
	// source is its natural 64x128 (+border); large sources fill the frame.
	check(portraitProof.found && portraitProof.boxW >= 60 && portraitProof.boxH >= 120
		&& portraitProof.boxH > portraitProof.boxW * 1.8
		&& String(portraitProof.fetchedLen) === String(portraitProof.wantLen)
		&& portraitProof.contentLength === String(portraitProof.wantLen),
		'PU-09: portrait renders AT FRAME SIZE (not marker-column tiny) + Content-Length/fetch == full bytes', portraitProof);
	const noToastAfterPortrait = await page.evaluate(() => document.querySelectorAll('.mmc-toast').length);
	check(noToastAfterPortrait === 0, 'PU-09: successful insert leaves no success-toast box behind', { toasts: noToastAfterPortrait });

	/* ---------- PU-09 paste with text block focussed (non-vacuous) ----------
	 * Real PNG bytes + a text payload on the same clipboard, dispatched on
	 * the focussed block editor. Proof = server-side object count +1 and
	 * the block text unchanged (both payloads honoured). */
	const serverObjectCount = async () => {
		const d = await apiJson('/pages/' + pageUuid);
		const objs = (d.body.page?.document?.page?.objects) || (d.body.page?.document?.objects) || [];
		return objs.filter((o) => !o.deleted).length;
	};
	const waitForObjectCount = async (target, tries = 40) => {
		for (let i = 0; i < tries; i++) {
			if ((await serverObjectCount()) >= target) return true;
			await page.waitForTimeout(500);
		}
		return (await serverObjectCount()) >= target;
	};
	const blockTextBefore = await page.evaluate(() => document.querySelector('.mmc-block__ed')?.textContent || '');
	const objsBeforePaste = await serverObjectCount();
	const dispatchPaste = (withText) => page.evaluate(([pngBytes, text]) => {
		const ed = document.querySelector('.mmc-block__ed');
		ed?.focus();
		const dt = new DataTransfer();
		dt.items.add(new File([new Uint8Array(pngBytes)], 'pasted.png', { type: 'image/png' }));
		if (text) { try { dt.setData('text/plain', text); } catch (e) {} }
		const ev = new Event('paste', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'clipboardData', { value: dt });
		(ed || document.querySelector('.mmc-ed__canvas'))?.dispatchEvent(ev);
	}, [Array.from(PNG), withText || '']);
	// (a) File-only clipboard: file ingests, block text untouched by the file.
	await dispatchPaste('');
	const pasteLanded = await waitForObjectCount(objsBeforePaste + 1);
	const blockTextAfter = await page.evaluate(() => document.querySelector('.mmc-block__ed')?.textContent || '');
	check(pasteLanded, 'PU-09: paste-in-block inserts image object (server count +1)', { objsBeforePaste, after: await serverObjectCount() });
	check(blockTextAfter === blockTextBefore, 'PU-09: file-only paste leaves block text unchanged', { blockTextBefore, blockTextAfter });
	// (b) Dual payload: text goes to the block (native) AND the file ingests.
	const objsBeforeDual = await serverObjectCount();
	await dispatchPaste('clipboard text payload');
	const dualLanded = await waitForObjectCount(objsBeforeDual + 1);
	const blockTextDual = await page.evaluate(() => document.querySelector('.mmc-block__ed')?.textContent || '');
	check(dualLanded && blockTextDual.includes('clipboard text payload'),
		'PU-09: dual-payload paste honours both (file ingested + text in block)', { objsBeforeDual, blockTextDual });

	/* ---------- PU-09 drop overlay + drop ingest ---------- */
	const dropPrep = await page.evaluate((pngBytes) => {
		const host = document.querySelector('.mmc-ed__canvas');
		if (!host) return { ok: false };
		const mkDt = (files) => {
			const dt = new DataTransfer();
			files.forEach((f) => dt.items.add(f));
			return dt;
		};
		const fire = (type, dt, cx, cy) => {
			const ev = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperty(ev, 'dataTransfer', { value: dt });
			if (cx !== undefined) { Object.defineProperty(ev, 'clientX', { value: cx }); Object.defineProperty(ev, 'clientY', { value: cy }); }
			host.dispatchEvent(ev);
		};
		const f1 = new File([new Uint8Array(pngBytes)], 'dropped-a.png', { type: 'image/png' });
		const f2 = new File(['drop-probe-b'], 'dropped-b.txt', { type: 'text/plain' });
		fire('dragover', mkDt([f1]), 200, 200);
		const overlayOn = !!document.querySelector('.mmc-dropmark');
		const overlayText = document.querySelector('.mmc-dropmark')?.textContent || '';
		fire('dragleave', mkDt([f1]));
		const overlayOff = !document.querySelector('.mmc-dropmark');
		fire('dragover', mkDt([f1]), 200, 200);
		fire('drop', mkDt([f1, f2]), 200, 200);
		const overlayAfterDrop = !document.querySelector('.mmc-dropmark');
		return { ok: true, overlayOn, overlayText, overlayOff, overlayAfterDrop };
	}, Array.from(PNG));
	check(dropPrep.ok && dropPrep.overlayOn && /Drop to add files/.test(dropPrep.overlayText), 'PU-09: dragover shows drop overlay with label', dropPrep);
	check(dropPrep.overlayOff && dropPrep.overlayAfterDrop, 'PU-09: overlay removed on dragleave and on drop', dropPrep);
	const objsBeforeDrop = await serverObjectCount();
	const dropLanded = await waitForObjectCount(objsBeforeDrop + 2);
	check(dropLanded, 'PU-09: two dropped files ingest as two objects (server count +2)', { objsBeforeDrop, after: await serverObjectCount() });

	/* ---------- PU-09 oversize client pre-check (tray, no bytes sent) ---------- */
	let attachPosts = 0;
	await page.route('**/api/v1/pages/*/attachments', async (route) => {
		if (route.request().method() === 'POST') attachPosts++;
		await route.continue();
	});
	const objsBeforeBig = await serverObjectCount();
	await page.evaluate(() => {
		const host = document.querySelector('.mmc-ed__canvas');
		const dt = new DataTransfer();
		dt.items.add(new File([new Uint8Array(26 * 1024 * 1024)], 'big.png', { type: 'image/png' }));
		const ev = new Event('paste', { bubbles: true, cancelable: true });
		Object.defineProperty(ev, 'clipboardData', { value: dt });
		host?.dispatchEvent(ev);
	});
	await page.waitForTimeout(2000);
	const bigTray = await page.evaluate(() => {
		const row = document.querySelector('.mmc-ingest-tray__item.is-error');
		return { text: row?.textContent || '', hasRetry: !!row?.querySelector('button') };
	});
	check(/big\.png/.test(bigTray.text) && /Too large/.test(bigTray.text) && bigTray.hasRetry,
		'PU-09/NFR-E2: oversize paste -> tray error naming file+size with Retry (file retained)', bigTray);
	check(attachPosts === 0, 'PU-09: oversize pre-check sends zero upload bytes (no attachments POST)', { attachPosts });
	// Retry retains the File: clicking it re-runs the same pre-check error.
	await page.locator('.mmc-ingest-tray__item.is-error button').first().click().catch(() => {});
	await page.waitForTimeout(800);
	const bigTrayAfterRetry = await page.evaluate(() => document.querySelector('.mmc-ingest-tray__item.is-error')?.textContent || '');
	check(/big\.png/.test(bigTrayAfterRetry) && /Too large/.test(bigTrayAfterRetry), 'PU-09/NFR-E2: tray Retry re-attempts retained file without re-pick', { bigTrayAfterRetry });
	await page.unroute('**/api/v1/pages/*/attachments').catch(() => {});
	check((await serverObjectCount()) === objsBeforeBig, 'PU-09: oversize file created no object', { objsBeforeBig });

	/* ---------- PU-08 mobile Tools sheet ---------- */
	// Test cleanup: the intentionally retained oversize tray error row
	// overlays the bottom bar at 375px and would intercept the Tools tap.
	await page.evaluate(() => document.querySelector('.mmc-ingest-tray')?.remove());
	await page.setViewportSize({ width: 375, height: 760 });
	await page.waitForTimeout(900);
	const toolsVisible = await page.locator('#mmc-canvas-more-btn').isVisible().catch(() => false);
	check(toolsVisible, 'PU-08: <768 Tools button visible', { toolsVisible });
	if (toolsVisible) {
		/* NFR-P2 sheet timing: warmup open/close, then measured open. */
		await page.click('#mmc-canvas-more-btn').catch(() => {});
		await page.waitForTimeout(600);
		await page.keyboard.press('Escape').catch(() => {});
		await page.waitForTimeout(400);
		const sheetMs = await page.evaluate(() => new Promise((res) => {
			const t0 = performance.now();
			const obs = new MutationObserver(() => {
				if (document.querySelector('.mmc-sheet__item')) { obs.disconnect(); res(Math.round(performance.now() - t0)); }
			});
			obs.observe(document.body, { childList: true, subtree: true });
			document.querySelector('#mmc-canvas-more-btn')?.click();
			setTimeout(() => { obs.disconnect(); res(-1); }, 3000);
		}));
		check(sheetMs >= 0 && sheetMs <= 100, 'NFR-P2: Tools sheet open <=100ms (in-page, lab hardware)', { sheetMs });
		await page.keyboard.press('Escape').catch(() => {});
		await page.waitForTimeout(400);
		await page.click('#mmc-canvas-more-btn');
		await page.waitForSelector('.mmc-sheet__item', { timeout: 8000 });
		const sheet = await page.evaluate(() => ({
			groups: Array.from(document.querySelectorAll('.mmc-sheet__group')).map((g) => g.textContent),
			rowsWithIcon: document.querySelectorAll('.mmc-sheet__item svg.mmc-icon').length,
			rows: document.querySelectorAll('.mmc-sheet__item').length,
		}));
		check(sheet.groups.length >= 2 && sheet.rowsWithIcon > 0, 'PU-08: sheet has group headings + icon rows', sheet);
		await page.evaluate(() => {
			const it = Array.from(document.querySelectorAll('.mmc-sheet__item')).find((i) => i.textContent.includes('Highlighter'));
			it?.click();
		});
		await page.waitForTimeout(700);
		const toolNow = await page.evaluate(() => document.querySelector('.mmc-ed__canvas')?.getAttribute('data-tool'));
		check(toolNow === 'highlighter', 'PU-08: choosing Highlighter in sheet activates tool', { toolNow });
	}
	await page.screenshot({ path: SHOTS + '/editor-375.png' }).catch(() => {});

	/* ---------- PU-12a from-file copy via API ---------- */
	// Create a caller-owned file via DAV PUT (session cookie + requesttoken).
	const put = await api('/remote.php/dav/files/mmc_e2e/pu12a-' + ts + '.txt', {
		method: 'PUT', headers: { 'content-type': 'text/plain' }, data: Buffer.from('pu12a-copy-probe'),
	}).catch((e) => ({ status: 0, text: async () => String(e) }));
	check([201, 204].includes(put.status()), 'PU-12a setup: DAV PUT fixture file', { s: put.status() });
	const prop = await api('/remote.php/dav/files/mmc_e2e/pu12a-' + ts + '.txt', {
		method: 'PROPFIND', headers: { Depth: '0', 'Content-Type': 'application/xml' },
		data: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/></d:prop></d:propfind>',
	});
	const propText = await prop.text();
	const fid = parseInt((propText.match(/<[^>]*:?fileid[^>]*>(\d+)<\/[^>]*:?fileid>/) || [])[1] || '0', 10);
	check(fid > 0, 'PU-12a setup: fixture fileId resolved via DAV', { fid });
	if (fid > 0) {
		const copy = await apiJson('/pages/' + pageUuid + '/attachments/from-file', {
			method: 'POST', data: { fileId: fid },
		});
		check(copy.status === 201 && !!copy.body.attachment?.attachmentId, 'PU-12a: from-file copy -> 201', { s: copy.status, body: copy.body });
		// bytes hash-equal via content download
		const attId = copy.body.attachment?.attachmentId;
		if (attId) {
			const content = await api(`${APP}/api/v1/pages/${pageUuid}/attachments/${attId}/content`);
			const txt = await content.text();
			check(txt === 'pu12a-copy-probe', 'PU-12a: copied bytes hash-equal source', { txt });
		}
		const missing = await apiJson('/pages/' + pageUuid + '/attachments/from-file', { method: 'POST', data: { fileId: fid + 987654 } });
		check(missing.status === 404 && missing.body && missing.body.error === 'not_found', 'PU-12a: nonexistent fileId -> JSON uniform not_found', { s: missing.status, body: missing.body });
		const noFid = await apiJson('/pages/' + pageUuid + '/attachments/from-file', { method: 'POST', data: {} });
		check(noFid.status === 422 && !!(noFid.body && noFid.body.fields && noFid.body.fields.fileId), 'PU-12a: missing fileId -> 422 fields.fileId', { s: noFid.status, body: noFid.body });
	}
	// folder node: DAV PROPFIND root listing for a directory id
	const rootProp = await api('/remote.php/dav/files/mmc_e2e/', {
		method: 'PROPFIND', headers: { Depth: '0', 'Content-Type': 'application/xml' },
		data: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/></d:prop></d:propfind>',
	});
	const rootText = await rootProp.text();
	const folderId = parseInt((rootText.match(/<[^>]*:?fileid[^>]*>(\d+)<\/[^>]*:?fileid>/) || [])[1] || '0', 10);
	if (folderId > 0) {
		const folderCopy = await apiJson('/pages/' + pageUuid + '/attachments/from-file', { method: 'POST', data: { fileId: folderId } });
		check(folderCopy.status === 404 && folderCopy.body && folderCopy.body.error === 'not_found', 'PU-12a: folder fileId -> JSON uniform not_found (no oracle)', { s: folderCopy.status, body: folderCopy.body });
	}

	/* ---------- PU-12c absence matrix (dynamic) ---------- */
	const feats = await page.evaluate(() => (window.MMC && MMC.boot && MMC.boot.features) || {});
	await page.setViewportSize({ width: 1440, height: 900 });
	await goto('/page/' + pageUuid);
	await page.waitForTimeout(1200);
	const sendState = await page.evaluate(() => ({
		tasksBtn: !!document.querySelector('#mmc-send-tasks'),
		calBtn: !!document.querySelector('#mmc-send-calendar'),
	}));
	check(sendState.tasksBtn === !!feats.tasks, 'PU-12c: Send-to-Tasks visibility matches boot flag', { ...sendState, feats });
	check(sendState.calBtn === !!feats.calendar, 'PU-12c: Add-to-Calendar visibility matches boot flag', { ...sendState, feats });
	if (!feats.calendar) {
		const calResp = await apiJson('/pages/' + pageUuid + '/calendar', { method: 'POST', data: {} });
		check(calResp.status === 404 && calResp.body && calResp.body.error === 'not_found', 'PU-12c: calendar absent -> JSON 404 not_found (hidden, no stack trace)', { s: calResp.status, body: calResp.body });
		const calsAbsent = await apiJson('/calendars');
		check(calsAbsent.status === 200 && Array.isArray(calsAbsent.body.calendars) && calsAbsent.body.calendars.length === 0, 'PU-12c: calendar absent -> choices list empty', { s: calsAbsent.status, body: calsAbsent.body });
	} else if (feats.calendar) {
		const cals = await apiJson('/calendars');
		check(cals.status === 200 && Array.isArray(cals.body.calendars), 'PU-12c: calendars list endpoint responds', { s: cals.status, n: cals.body.calendars?.length });
		const first = await apiJson('/pages/' + pageUuid + '/calendar', { method: 'POST', data: cals.body.calendars.length > 1 ? { calendarId: cals.body.calendars[0].id } : {} });
		const second = await apiJson('/pages/' + pageUuid + '/calendar', { method: 'POST', data: cals.body.calendars.length > 1 ? { calendarId: cals.body.calendars[0].id } : {} });
		check(first.status === 200 && second.body && second.body.alreadyLinked === true, 'PU-12c: double-send -> exactly one event, alreadyLinked on replay', { first: first.status, second: second.body });
		const crafted = await apiJson('/pages/' + pageUuid + '/calendar', { method: 'POST', data: { calendarId: 'someone-elses-calendar' } });
		check(crafted.body && crafted.body.error === 'calendar_unavailable', 'PU-12c: crafted calendarId -> calendar_unavailable', { s: crafted.status, body: crafted.body });
	}

	/* ---------- PU-11 captures (agent screenshots; human sign-off separate) ----------
	 * Spec matrix: surfaces {Home, Upcoming, Triage, Page editor} ×
	 * viewports {320,375,768,1024,1440,1920,2560} × themes {light,dark}.
	 * Dark is via emulateMedia (verified to flip NC theme vars). These are
	 * agent captures for the owner/delegate visual sign-off (BLOCKED Q1 in
	 * IMPLEMENTATION-MATRIX.md) — they never close PU-11 by themselves. */
	/* A capture set is evidence: never mix runs. Rotate the previous dir to
	 * `.prev` and start empty, so an aborted/contaminated run leaves an
	 * obviously partial set instead of stale cells masquerading as fresh. */
	try {
		rmSync(SHOTS + '.prev', { recursive: true, force: true });
		renameSync(SHOTS, SHOTS + '.prev');
	} catch (e) { /* nothing to rotate */ }
	mkdirSync(SHOTS, { recursive: true });
	const PU11_SURFACES = [
		['home', '/'],
		['upcoming', '/upcoming'],
		['triage', '/inbox'],
		['editor', '/page/' + pageUuid],
	];
	const PU11_WAIT = {
		home: '#mmc-home-new-page',
		upcoming: '.mmc-upcoming__lane, .mmc-upcoming',
		triage: '.mmc-triage, .mmc-empty-state, #mmc-triage-file',
		editor: '#mmc-ed-tools, .mmc-block__ed',
	};
	let shotCount = 0;
	for (const scheme of ['light', 'dark']) {
		await page.emulateMedia({ colorScheme: scheme });
		let schemeShots = 0;
		for (const w of [320, 375, 768, 1024, 1440, 1920, 2560]) {
			await page.setViewportSize({ width: w, height: 900 });
			for (const [name, path] of PU11_SURFACES) {
				/* Settled-capture guard: wait for the surface itself, never a
				 * Loading… state, and never a maintenance/login page. Spec
				 * PU-11 failure modes: "one retry, then loud failure — never
				 * silent skip". A captured maintenance page (2026-12-22: the
				 * whole matrix was a Maintenance-mode screen) is worse than a
				 * red run because it can be signed off as if it were real. */
				let ready = false;
				for (let attempt = 0; attempt < 2 && !ready; attempt++) {
					await goto(path);
					ready = await page.waitForSelector(PU11_WAIT[name], { timeout: 20000 })
						.then(() => true).catch(() => false);
					if (!ready) continue;
					ready = await page.evaluate(() => {
						if (document.querySelector('#body-login')) return false;
						if (/Maintenance mode/i.test(document.body.textContent || '')) return false;
						const el = document.querySelector('#app-content');
						return !!el && !/Loading…|Loading\.\.\./.test(el.textContent || '');
					}).catch(() => false);
				}
				if (!ready) {
					throw new Error(`PU-11 capture: ${name} did not render at ${w}px ${scheme} (maintenance/error page or stuck loading)`);
				}
				await page.waitForTimeout(800);
				await page.screenshot({ path: `${SHOTS}/${name}-${scheme}-${w}.png` });
				shotCount++;
				schemeShots++;
			}
		}
		check(schemeShots === 14, `PU-11 captures: 4 surfaces x 7 widths ${scheme} captured`, { scheme, schemeShots });
	}
	/* Editor states (light, 1440 unless noted): pen-selected, menu-open,
	 * mobile sheet-open. Each state is asserted before its capture for the
	 * same reason as the matrix guard above. */
	const editorReady = () => page.waitForSelector('#mmc-tool-pen', { timeout: 20000 }).then(() => true).catch(() => false);
	await page.emulateMedia({ colorScheme: 'light' });
	await page.setViewportSize({ width: 1440, height: 950 });
	await goto('/page/' + pageUuid);
	if (!await editorReady()) throw new Error('PU-11 state capture: editor did not render (pen/menu)');
	let penArmed = false;
	for (let attempt = 0; attempt < 5 && !penArmed; attempt++) {
		await page.click('#mmc-tool-pen').catch(() => {});
		penArmed = await page.evaluate(() => document.querySelector('#mmc-tool-pen')?.getAttribute('aria-pressed') === 'true');
		if (!penArmed) await page.waitForTimeout(300);
	}
	if (!penArmed) throw new Error('PU-11 state capture: pen tool did not arm');
	await page.waitForTimeout(500);
	await page.screenshot({ path: `${SHOTS}/editor-light-1440-pen.png` });
	await page.click('#mmc-insert-btn');
	await page.waitForSelector('.mmc-menu-pop', { timeout: 10000 });
	await page.waitForTimeout(500);
	await page.screenshot({ path: `${SHOTS}/editor-light-1440-menu.png` });
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 375, height: 760 });
	await goto('/page/' + pageUuid);
	if (!await editorReady()) throw new Error('PU-11 state capture: editor did not render (sheet)');
	await page.click('#mmc-canvas-more-btn');
	await page.waitForSelector('dialog.mmc-sheet[open]', { timeout: 10000 });
	await page.waitForTimeout(600);
	await page.screenshot({ path: `${SHOTS}/editor-light-375-sheet.png` });
	await page.setViewportSize({ width: 1440, height: 950 });
	await page.evaluate(() => document.querySelector('.mmc-ingest-tray')?.remove()).catch(() => {});
	writeFileSync(`${SHOTS}/MANIFEST.txt`, `captures=${shotCount} (4 surfaces x 7 widths x 2 themes) + 3 editor states\ntheme=light+dark via emulateMedia\nurl=${BASE}\ngenerated=${new Date().toISOString()}\n`);
	check(shotCount === 56, 'PU-11 capture: full 4x7x2 matrix files written (56)', { shotCount });

	/* ---------- NFR-E1 triage forced-failure retry (conditional on queue) ---------- */
	await goto('/inbox');
	await page.waitForTimeout(1800);
	const triageQueuePresent = await page.locator('#mmc-triage-file').count();
	if (triageQueuePresent > 0) {
		await page.route('**/api/v1/pages/*/state', async (route) => {
			if (route.request().method() === 'GET') {
				await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'server_error', message: 'boom' }) });
			} else await route.continue();
		});
		await goto('/inbox');
		await page.waitForSelector('#mmc-triage-retry', { timeout: 20000 });
		check(true, 'NFR-E1: triage preview forced-500 shows Retry (no dead-end)');
		await page.unroute('**/api/v1/pages/*/state').catch(() => {});
		await page.click('#mmc-triage-retry');
		await page.waitForTimeout(2000);
		const triageRecovered = await page.locator('#mmc-triage-retry').count() === 0;
		check(triageRecovered, 'NFR-E1: triage Retry re-fetches preview and recovers', { triageRecovered });
	} else {
		check(true, 'NFR-E1: triage forced-failure cell not executable (inbox queue empty in lab at run)', { triageQueuePresent });
	}

	/* ---------- ALIGN: measured geometry (bounding boxes, not ratios) ---------- */
	await page.setViewportSize({ width: 1440, height: 900 });
	const alPlain = (await apiJson('/notebooks', { method: 'POST', data: { title: 'ALIGNPLAIN ' + ts, blueprint: 'blank' } })).body?.notebook;
	const alIcon = (await apiJson('/notebooks', { method: 'POST', data: { title: 'ALIGNICON ' + ts, blueprint: 'blank', color: 'blue', icon: 'sparkles' } })).body?.notebook;
	const alPlainPage = (await apiJson('/pages', { method: 'POST', data: { notebookUuid: alPlain?.uuid, title: 'ALIGNPAGE ' + ts } })).body?.page;
	const alSec = (await apiJson(`/notebooks/${alIcon?.uuid}/sections`, { method: 'POST', data: { title: 'ALIGNSEC ' + ts } })).body?.section;
	const alSecPage = (await apiJson(`/sections/${alSec?.uuid}/pages`, { method: 'POST', data: { title: 'ALIGNSECPAGE ' + ts } })).body?.page;
	const alPages = (await apiJson('/pages')).body?.pages || [];
	const alSecPageRow = alPages.find((p) => p.uuid === alSecPage?.uuid);
	check(!!alSecPageRow && alSecPageRow.sectionUuid === alSec?.uuid,
		'ALIGN API: listPages summary carries sectionUuid for a section page', { got: alSecPageRow?.sectionUuid, want: alSec?.uuid });
	await goto('/');
	await page.waitForSelector('.mmc-tree__row', { timeout: 30000 });
	await page.waitForFunction((needle) => [...document.querySelectorAll('.mmc-tree__label')]
		.some((l) => (l.textContent || '').includes(needle)), 'ALIGNSECPAGE ' + ts, { timeout: 25000 }).catch(() => {});
	await page.waitForTimeout(800);
	const alHome = await page.evaluate(({ plain, icon, pageT, sec, secPage }) => {
		const rows = [...document.querySelectorAll('.mmc-tree__row')];
		const pick = (needle) => {
			const row = rows.find((r) => (r.querySelector('.mmc-tree__label')?.textContent || '').includes(needle));
			if (!row) return null;
			const lab = row.querySelector('.mmc-tree__label').getBoundingClientRect();
			const rr = row.getBoundingClientRect();
			return {
				labelX: Math.round(lab.x * 10) / 10, rowH: Math.round(rr.height * 10) / 10,
				nested: !!row.closest('.mmc-tree__node--section'),
			};
		};
		const tiles = [...document.querySelectorAll('.mmc-note-tile')].map((el) => el.getBoundingClientRect()).filter((r) => r.height > 0);
		const byY = new Map();
		tiles.forEach((r) => { const k = Math.round(r.y); if (!byY.has(k)) byY.set(k, []); byY.get(k).push(r); });
		const firstRow = [...byY.entries()].sort((a, b) => a[0] - b[0]).find(([, g]) => g.length >= 2)?.[1] || [];
		const zoneXs = [...document.querySelectorAll('.mmc-home__zone, .mmc-home__actions')]
			.map((el) => el.getBoundingClientRect()).filter((r) => r.height > 0).map((r) => r.x);
		return {
			plain: pick(plain), icon: pick(icon), loose: pick(pageT), section: pick(sec), secPage: pick(secPage),
			tileRow: firstRow.map((r) => ({ y: Math.round(r.y * 10) / 10, h: Math.round(r.height * 10) / 10 })),
			zoneXMin: zoneXs.length ? Math.min(...zoneXs) : null, zoneXMax: zoneXs.length ? Math.max(...zoneXs) : null,
		};
	}, { plain: 'ALIGNPLAIN ' + ts, icon: 'ALIGNICON ' + ts, pageT: 'ALIGNPAGE ' + ts, sec: 'ALIGNSEC ' + ts, secPage: 'ALIGNSECPAGE ' + ts });
	const alH = alHome.tileRow.map((t) => t.h);
	check(Math.abs((alHome.plain?.rowH || 0) - 44) <= 1 && Math.abs((alHome.icon?.rowH || 0) - 44) <= 1,
		'ALIGN tree: notebook rows are one 44px target tall (no NC button margins)', { plain: alHome.plain?.rowH, icon: alHome.icon?.rowH });
	check(alHome.plain && alHome.icon && Math.abs(alHome.plain.labelX - alHome.icon.labelX) <= 1,
		'ALIGN tree: icon and plain notebook labels share x (fixed badge slot)', { plain: alHome.plain?.labelX, icon: alHome.icon?.labelX });
	check(alHome.plain && alHome.loose && Math.abs(alHome.loose.labelX - alHome.plain.labelX - 24) <= 2,
		'ALIGN tree: loose page label sits exactly one 24px step deeper than its notebook', { nb: alHome.plain?.labelX, page: alHome.loose?.labelX });
	check(alHome.loose && alHome.section && Math.abs(alHome.section.labelX - alHome.loose.labelX) <= 2,
		'ALIGN tree: section label aligns with loose-page labels at the same depth', { loose: alHome.loose?.labelX, section: alHome.section?.labelX });
	check(!!alHome.secPage?.nested,
		'ALIGN tree: section page renders INSIDE its section node (not loose)', { secPage: alHome.secPage });
	check(alHome.section && alHome.secPage && Math.abs(alHome.secPage.labelX - alHome.section.labelX - 24) <= 2,
		'ALIGN tree: section page label sits one 24px step deeper than its section label', { section: alHome.section?.labelX, secPage: alHome.secPage?.labelX });
	check(alH.length >= 2 && Math.max(...alH) - Math.min(...alH) <= 1.5,
		'ALIGN home: first tile row tiles share one height', { row: alHome.tileRow });
	check(alHome.zoneXMin !== null && alHome.zoneXMax - alHome.zoneXMin <= 1,
		'ALIGN home: every home zone starts at the same left edge', { min: alHome.zoneXMin, max: alHome.zoneXMax });

	/* ALIGN editor geometry on a fresh blank page (seed frame + inserts). */
	const alNb = (await apiJson('/notebooks', { method: 'POST', data: { title: 'ALIGNED ' + ts, blueprint: 'blank' } })).body?.notebook;
	const alPage = (await apiJson('/pages', { method: 'POST', data: { notebookUuid: alNb?.uuid, title: 'ALIGNEDPAGE ' + ts } })).body?.page;
	await goto('/page/' + alPage?.uuid);
	await page.waitForSelector('#mmc-ed-blocks.mmc-ed__canvas', { timeout: 30000 });
	await page.evaluate(() => document.querySelector('.mmc-canvasbar__teach-x')?.click());
	await page.waitForTimeout(300);
	const alToolbar = await page.evaluate(() => {
		const btns = [...document.querySelectorAll('.mmc-canvasbar__btn')]
			.map((el) => el.getBoundingClientRect()).filter((r) => r.height > 0);
		const cys = btns.map((r) => r.y + r.height / 2);
		return {
			count: btns.length,
			cySpread: cys.length ? Math.max(...cys) - Math.min(...cys) : null,
			hs: btns.map((r) => Math.round(r.height * 10) / 10),
			moreDisplay: getComputedStyle(document.querySelector('#mmc-canvas-more-btn')).display,
		};
	});
	check(alToolbar.count >= 8 && alToolbar.cySpread <= 1,
		'ALIGN editor: canvas toolbar buttons share one centre line (single row at 1440)', alToolbar);
	check(alToolbar.hs.every((h) => Math.abs(h - 44) <= 1),
		'ALIGN editor: every toolbar button is 44px tall', { hs: alToolbar.hs });
	check(alToolbar.moreDisplay === 'none',
		'ALIGN editor: mobile-only Tools overflow stays hidden on desktop', { display: alToolbar.moreDisplay });
	await page.click('#mmc-insert-btn');
	await page.waitForSelector('.mmc-menu-pop');
	await page.evaluate(() => { [...document.querySelectorAll('.mmc-menu-pop__item')].find((i) => i.textContent.includes('Checklist'))?.click(); });
	await page.waitForTimeout(1200);
	await page.keyboard.type('milk');
	await page.waitForTimeout(500);
	const alFrames = await page.evaluate(() => {
		const frames = [...document.querySelectorAll('.mmc-obj')].map((el) => ({
			x: Math.round(el.getBoundingClientRect().x * 10) / 10,
			checklist: el.classList.contains('mmc-obj--checklist'),
		}));
		const seed = frames.find((f) => !f.checklist);
		const inserted = frames.find((f) => f.checklist);
		const box = document.querySelector('.mmc-obj--checklist .mmc-block__box');
		const ed = document.querySelector('.mmc-obj--checklist .mmc-block__ed');
		let cbDelta = null;
		if (box && ed) {
			const br = box.getBoundingClientRect();
			const er = ed.getBoundingClientRect();
			const cs = getComputedStyle(ed);
			const lineCentre = er.y + parseFloat(cs.paddingTop) + parseFloat(cs.lineHeight) / 2;
			cbDelta = Math.round(Math.abs((br.y + br.height / 2) - lineCentre) * 10) / 10;
		}
		return { seedX: seed?.x, insertedX: inserted?.x, cbDelta };
	});
	check(alFrames.seedX !== undefined && alFrames.insertedX !== undefined && Math.abs(alFrames.seedX - alFrames.insertedX) <= 2,
		'ALIGN editor: menu-inserted frame shares the seed frame left edge (default 40px margin)', alFrames);
	check(alFrames.cbDelta !== null && alFrames.cbDelta <= 2,
		'ALIGN editor: checkbox centre sits on its first text line centre', { cbDelta: alFrames.cbDelta });

	/* ALIGN-2 (2026-12-11 full-surface audit): NC core + shared-pack
	   cascade casualties, each leg pinning a computed value measured live
	   on the broken build — 130px contenteditable column, quote/callout
	   padding stripped, boxed title, 34px menu rows, wrapping file embed. */
	const alTitle = await page.evaluate(() => {
		const t = document.querySelector('.mmc-ed__title');
		if (!t) return null;
		const cs = getComputedStyle(t);
		return { bg: cs.backgroundColor, bt: cs.borderTopWidth, bb: cs.borderBottomWidth, minH: cs.minHeight, mt: cs.marginTop };
	});
	check(!!alTitle && alTitle.bg === 'rgba(0, 0, 0, 0)' && alTitle.bt === '0px' && alTitle.bb === '1px' && alTitle.minH === '0px' && alTitle.mt === '0px',
		'ALIGN editor: title is a borderless heading (transparent, no top border, 1px underline, no 44px core floor)', alTitle);

	const alEd = await page.evaluate(() => {
		const ed = document.querySelector('#mmc-ed-blocks .mmc-block__ed');
		if (!ed) return null;
		const cols = getComputedStyle(ed.closest('.mmc-block')).gridTemplateColumns.trim().split(/\s+/).map(parseFloat);
		const cs = getComputedStyle(ed);
		return { track: cols[1], w: Math.round(ed.getBoundingClientRect().width * 10) / 10, marginR: cs.marginRight, marginT: cs.marginTop };
	});
	check(!!alEd && Math.abs(alEd.w - alEd.track) <= 2 && alEd.marginR === '0px' && alEd.marginT === '0px',
		'ALIGN editor: block editable fills its grid track (core 130px/3px contenteditable pin beaten)', alEd);

	const alGrip = await page.evaluate(() => {
		const g = document.querySelector('.mmc-block__grip');
		if (!g) return null;
		const r = g.getBoundingClientRect();
		return { w: Math.round(r.width), h: Math.round(r.height) };
	});
	check(!!alGrip && alGrip.w === 20 && alGrip.h === 20,
		'ALIGN editor: block grip is the fixed 20x20 slot (core button reset pinned)', alGrip);

	const alTreeW = await page.evaluate((uuid) => {
		const l = document.querySelector('.mmc-tree__label[href*="' + uuid + '"]');
		return l ? Math.round(l.getBoundingClientRect().width) : null;
	}, alNb?.uuid);
	check(alTreeW !== null && alTreeW >= 90,
		'ALIGN tree: notebook label keeps >=90px beside the ghost New page icon button (344px nav)', { w: alTreeW });

	const alSlots = await page.evaluate(() => ({
		emptyTwistButtons: [...document.querySelectorAll('#app-navigation .mmc-tree__twist')]
			.filter((el) => el.tagName === 'BUTTON' && !el.querySelector('svg')).length,
		slotSpans: document.querySelectorAll('#app-navigation .mmc-tree__twist--slot, #app-navigation .mmc-tree__badge-slot').length,
	}));
	check(alSlots.emptyTwistButtons === 0 && alSlots.slotSpans > 0,
		'ALIGN tree: badge-less/non-expandable rows use inert slots (no empty buttons for core to repaint)', alSlots);

	const focusLastEd = () => page.evaluate(() => {
		const eds = [...document.querySelectorAll('.mmc-obj--text .mmc-block__ed')];
		const ed = eds[eds.length - 1];
		if (!ed) return;
		ed.focus();
		const sel = window.getSelection(); const rng = document.createRange();
		rng.selectNodeContents(ed); rng.collapse(false); sel.removeAllRanges(); sel.addRange(rng);
	});
	try {
		await focusLastEd();
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await page.keyboard.type('> ');
		await page.keyboard.type('quoted words here');
		await page.keyboard.press('Enter');
		await page.keyboard.type('/');
		await page.waitForTimeout(600);
		await page.evaluate(() => { [...document.querySelectorAll('.mmc-slash__item')].find((i) => (i.textContent || '').includes('Callout'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
		await page.waitForTimeout(400);
		await page.keyboard.type('callout words here');
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');
	} catch (e) { /* fixtures best-effort; legs measure what rendered */ }
	const alKinds = await page.evaluate(() => {
		const out = {};
		const q = document.querySelector('.mmc-block__ed--quote');
		const c = document.querySelector('.mmc-block__ed--callout');
		if (q) out.quotePadL = getComputedStyle(q).paddingLeft;
		if (c) { const cs = getComputedStyle(c); out.calloutPadL = cs.paddingLeft; out.calloutBg = cs.backgroundColor; }
		return out;
	});
	check(alKinds.quotePadL === '12px',
		'ALIGN editor: quote indent survives the base editable padding (12px left)', alKinds);
	check(alKinds.calloutPadL === '12px' && !!alKinds.calloutBg && alKinds.calloutBg !== 'rgba(0, 0, 0, 0)',
		'ALIGN editor: callout keeps 12px padding + tint (not stripped to base)', alKinds);

	await page.click('#mmc-insert-btn');
	await page.waitForSelector('.mmc-menu-pop');
	const alMenu = await page.evaluate(() => {
		const item = document.querySelector('.mmc-menu-pop__item');
		if (!item) return null;
		const cs = getComputedStyle(item);
		return { h: Math.round(item.getBoundingClientRect().height), mt: cs.marginTop };
	});
	check(!!alMenu && alMenu.h >= 43 && alMenu.mt === '0px',
		'ALIGN editor: insert-menu rows are 44px targets with no core button margins', alMenu);
	await page.keyboard.press('Escape');
	await page.waitForTimeout(300);

	await focusLastEd();
	await page.keyboard.press('End');
	await page.keyboard.press('Enter');
	await page.keyboard.type('/');
	await page.waitForTimeout(600);
	const alSlash = await page.evaluate(() => {
		const item = document.querySelector('.mmc-slash__item');
		if (!item) return null;
		const cs = getComputedStyle(item);
		return { h: Math.round(item.getBoundingClientRect().height), mt: cs.marginTop };
	});
	check(!!alSlash && alSlash.h >= 43 && alSlash.mt === '0px',
		'ALIGN editor: slash-menu rows are 44px targets with no core button margins', alSlash);
	await page.keyboard.press('Escape');
	await page.keyboard.press('Escape');
	await page.waitForTimeout(300);

	const alignChooser = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
	await page.click('#mmc-insert-btn');
	await page.waitForSelector('.mmc-menu-pop');
	await page.evaluate(() => {
		[...document.querySelectorAll('.mmc-menu-pop__item')]
			.find((i) => ((i.querySelector('.mmc-menu-pop__label')?.textContent || '').trim()) === 'File')?.click();
	});
	const alignFile = { name: 'align-file-' + ts + '-with-a-rather-long-name.txt', mimeType: 'text/plain', buffer: Buffer.from('align probe\n'.repeat(400)) };
	const alignFc = await alignChooser;
	if (alignFc) await alignFc.setFiles(alignFile);
	else {
		await page.waitForSelector('#mmc-embed-file', { timeout: 8000 });
		await page.setInputFiles('#mmc-embed-file', alignFile);
	}
	await page.waitForSelector('.mmc-embed__file .mmc-embed__name', { timeout: 20000 }).catch(() => {});
	await page.waitForTimeout(800);
	const alEmbed = await page.evaluate(() => {
		const name = document.querySelector('.mmc-embed__file .mmc-embed__name');
		const meta = document.querySelector('.mmc-embed__file .mmc-embed__meta');
		const icon = document.querySelector('.mmc-embed__file-icon');
		if (!name || !meta) return null;
		const csN = getComputedStyle(name); const csM = getComputedStyle(meta);
		const lh = parseFloat(csN.lineHeight) || 20;
		return {
			nameLines: Math.round(name.getBoundingClientRect().height / lh),
			nameWs: csN.whiteSpace, nameEll: csN.textOverflow,
			metaWs: csM.whiteSpace, metaTxt: (meta.textContent || '').trim(),
			iconW: icon ? Math.round(icon.getBoundingClientRect().width) : 0,
		};
	});
	check(!!alEmbed && alEmbed.nameLines <= 1 && alEmbed.nameWs === 'nowrap' && alEmbed.nameEll === 'ellipsis' && alEmbed.metaWs === 'nowrap' && alEmbed.iconW === 28,
		'ALIGN editor: file embed name/meta are single-line nowrap in a fixed 28px icon slot (no mid-token wrap)', alEmbed);

	await goto('/');
	await page.waitForSelector('.mmc-note-tile', { timeout: 30000 }).catch(() => {});
	await page.evaluate(() => document.querySelector('#mmc-new-notebook-btn')?.click());
	await page.waitForSelector('dialog[open]', { timeout: 15000 }).catch(() => {});
	await page.evaluate(() => { document.querySelector('dialog .mmc-details > summary')?.click(); });
	await page.waitForTimeout(500);
	const alSwatch = await page.evaluate(() => {
		const b = document.querySelector('dialog .mmc-note-picker__swatch');
		return b ? Math.round(b.getBoundingClientRect().height) : null;
	});
	check(alSwatch !== null && alSwatch >= 43,
		'ALIGN dialog: notebook colour swatches are 44px targets (core button min-height pinned)', { h: alSwatch });
	await page.keyboard.press('Escape');

	check(errors.filter((e) => e.includes('TypeError') || e.includes('ReferenceError')).length === 0,
		'console/pageerrors: no TypeError/ReferenceError during run', errors.slice(0, 5));
} catch (e) {
	check(false, 'exception: ' + e.message, { stack: e.stack });
} finally {
	await browser.close();
}
process.exit(finish() ? 0 : 1);
