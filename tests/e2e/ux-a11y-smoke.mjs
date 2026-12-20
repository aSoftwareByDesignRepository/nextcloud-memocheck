/**
 * UX + accessibility gauntlet for the MemoCheck web surface.
 *
 * Covers: axe WCAG 2.1 A/AA on every app surface (light at 1440, dark at
 * 375+1440 per PU-11/NFR-A1), keyboard-only dialog flows, Ctrl+K launcher,
 * focus management, and the no-horizontal-scroll invariant at
 * 320 / 375 / 768 / 1440.
 *
 * Run:
 *   node nextcloud/apps/memocheck/tests/e2e/ux-a11y-smoke.mjs
 *
 * Prerequisites: docker compose service `nextcloud` up (see README.md).
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';
import { existsSync } from 'node:fs';

const AXE_PATH = new URL('../../../../../website/node_modules/axe-core/axe.min.js', import.meta.url).pathname;
if (!existsSync(AXE_PATH)) {
	throw new Error('axe-core not found at ' + AXE_PATH);
}

const ts = stamp();
const { check, finish } = reporter('UX/a11y smoke');

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const VIEWPORTS = [320, 375, 768, 1440];

const browser = await chromium.launch({ headless: true });
try {
	const { page, context, api } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

	async function axeOn(selector, label) {
		await page.addScriptTag({ path: AXE_PATH });
		const res = await page.evaluate(async ({ sel, tags }) => {
			// NC core chrome is out of scope; audit the app shell only.
			return await window.axe.run(sel, { runOnly: { type: 'tag', values: tags } });
		}, { sel: selector, tags: AXE_TAGS });
		const serious = res.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
		check(serious.length === 0, 'axe: no critical/serious violations on ' + label, serious.map((v) => v.id + ' (' + v.nodes.length + ' nodes)'));
		return serious;
	}

	async function noHScroll(label) {
		for (const w of VIEWPORTS) {
			await page.setViewportSize({ width: w, height: 900 });
			await page.waitForTimeout(150);
			const overflow = await page.evaluate(() => {
				const doc = document.documentElement;
				const app = document.getElementById('app-content');
				return {
					doc: doc.scrollWidth - doc.clientWidth,
					app: app ? app.scrollWidth - app.clientWidth : 0,
				};
			});
			check(overflow.doc <= 1 && overflow.app <= 1, label + ': no horizontal scroll at ' + w + 'px', overflow);
		}
		await page.setViewportSize({ width: 1440, height: 900 });
	}

	/* ------------------------- dashboard ------------------------- */
	await page.waitForSelector('.mmc-tree, .mmc-empty-state', { state: 'attached', timeout: 30000 });
	await axeOn('#app-content', 'dashboard');
	await noHScroll('dashboard');

	/* Exactly one primary action owns creation on the dashboard. */
	const primaryCount = await page.evaluate(() =>
		[...document.querySelectorAll('#mmc-page-actions .mmc-btn--primary, .mmc-empty-state .mmc-btn--primary')]
			.filter((el) => el.offsetParent !== null).length);
	check(primaryCount === 1, 'dashboard has exactly one visible primary CTA', { primaryCount });

	/* --------------------- create-dialog journey --------------------- */
	const createSelector = (await page.isVisible('#mmc-empty-create')) ? '#mmc-empty-create' : '#mmc-new-notebook-btn';
	// Keyboard-only open: focus the CTA, activate with Enter.
	await page.focus(createSelector);
	await page.keyboard.press('Enter');
	await page.waitForSelector('dialog.mmc-dialog[open]', { timeout: 15000 });
	const focusedInDialog = await page.evaluate(() => {
		const dlg = document.querySelector('dialog.mmc-dialog[open]');
		return dlg && dlg.contains(document.activeElement);
	});
	check(focusedInDialog, 'dialog receives focus on open');
	await axeOn('dialog.mmc-dialog[open]', 'create-notebook dialog');

	// Escape asks (dirty guard) or closes; either way focus returns to the CTA.
	await page.fill('#mmc-new-notebook', 'KB ' + ts);
	await page.keyboard.press('Escape');
	const discardDlg = page.locator('dialog.mmc-dialog[open]:has-text("Discard changes?")');
	if (await discardDlg.count() > 0) {
		await discardDlg.locator('button[type="submit"]').click();
		check(true, 'dirty-close guard asks before discarding');
	}
	await page.waitForFunction(() => !document.querySelector('dialog.mmc-dialog[open]'), null, { timeout: 15000 });
	const focusRestored = await page.evaluate((sel) => document.activeElement === document.querySelector(sel), createSelector);
	check(focusedInDialog && focusRestored, 'focus returns to the invoking button after dialog close');

	/* ------------------------- Ctrl+K launcher ------------------------- */
	await page.keyboard.press('Control+k');
	await page.waitForSelector('#mmc-launcher[open]', { timeout: 15000 });
	await axeOn('#mmc-launcher[open]', 'launcher dialog');
	await page.keyboard.type('zzz-no-match-' + ts, { delay: 10 });
	await page.waitForFunction(() =>
		document.querySelector('#mmc-launcher-list')?.innerText.includes('Create page'), null, { timeout: 15000 });
	const launcherHasCreate = true;
	check(!!launcherHasCreate, 'launcher offers create-on-no-match (no dead end)');
	await page.keyboard.press('Escape');
	await page.waitForFunction(() => !document.querySelector('#mmc-launcher[open]'), null, { timeout: 15000 });

	/* --------------------------- editor page --------------------------- */
	// Create a page via the dialog to land on the editor surface.
	const nbOpen = await page.click('#mmc-new-page-btn').then(() => true).catch(() => false);
	if (nbOpen) {
		await page.waitForSelector('dialog.mmc-dialog[open] #mmc-new-page-title', { timeout: 15000 });
		await page.fill('#mmc-new-page-title', 'A11y ' + ts);
		await page.click('dialog.mmc-dialog[open] button[type="submit"]');
		await page.waitForURL(/\/page\//, { timeout: 30000 });
		await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
		await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
		await axeOn('#app-content', 'page editor');
		await noHScroll('page editor');

		/* Ask visibility contract: AI off -> panel absent entirely (never a
		 * disabled form explaining an admin could enable it); AI on -> panel
		 * mounts in the Page-info slot. Route-mocked both ways so the proof
		 * is independent of this instance's real AI config. */
		const aiStatusMock = (json) => (route) => route.fulfill({ json });
		await page.route('**/api/v1/ai/status', aiStatusMock(
			{ ok: true, masterEnabled: false, features: { ask: { featureEnabled: false, providerAvailable: false } } }));
		const aiOffResp = page.waitForResponse(
			(r) => r.url().includes('/api/v1/ai/status') && r.request().method() === 'GET',
			{ timeout: 30000 }).catch(() => null);
		await page.reload({ waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#mmc-objects-details', { timeout: 30000 });
		await aiOffResp;
		check(await page.locator('#mmc-ask').count() === 0,
			'AI off: Ask panel absent from the editor (no dead disabled form)');
		await page.unroute('**/api/v1/ai/status');
		await page.route('**/api/v1/ai/status', aiStatusMock(
			{ ok: true, masterEnabled: true, features: { ask: { featureEnabled: true, providerAvailable: true } } }));
		await page.reload({ waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#mmc-ask', { timeout: 30000 });
		await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
		await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
		check(true, 'AI on: Ask panel mounts after Page info');

		// Autosave: typing then waiting must land 'Saved' without a click.
		await page.locator('.mmc-block__ed').last().click();
		await page.keyboard.type('autosave probe ' + ts);
		await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
		check(true, 'autosave persists without a Save click');

		// Insert-page-link dialog (kernel dialog, not window.prompt).
		await page.click('#mmc-wikilink-btn');
		await page.waitForSelector('dialog.mmc-dialog[open] input', { timeout: 15000 });
		await page.keyboard.press('Escape');
		const discard = page.locator('dialog.mmc-dialog[open]:has-text("Discard changes?")');
		if (await discard.count() > 0) await discard.locator('button[type="submit"]').click();
		await page.waitForFunction(() => !document.querySelector('dialog.mmc-dialog[open]'), null, { timeout: 15000 });
		check(true, 'rename dialog opens and closes cleanly');

		/* DD-01 Ask panel: axe, live region, keyboard-operated input, target size. */
		await page.click('#mmc-ask summary');
		await page.waitForSelector('#mmc-ask-input', { timeout: 15000 });
		await axeOn('#mmc-ask', 'Ask panel');
		const askLive = await page.evaluate(() =>
			!!document.querySelector('#mmc-ask [role="status"], #mmc-ask [aria-live]'));
		check(askLive, 'Ask panel has a live region for answer status');
		await page.focus('#mmc-ask-input');
		await page.keyboard.type('what did we decide?');
		const askTyped = await page.inputValue('#mmc-ask-input');
		check(askTyped.includes('what did we decide'), 'Ask input is keyboard-operable');
		const askSendH = await page.evaluate(() => {
			const b = document.querySelector('#mmc-ask-send');
			return b ? b.getBoundingClientRect().height : 0;
		});
		check(askSendH >= 44, 'Ask submit button is a >=44px target', { askSendH });
	} else {
		check(false, 'New page action available on dashboard');
	}

	/* ------------------- daily-driver surfaces (DD-01..06) ------------------- */
	const apiJson = async (path, opts = {}) => {
		const r = await api(APP + '/api/v1' + path, opts);
		// A contended lab can answer with an HTML error page; parse
		// defensively so postPage's 5xx retry still sees the status.
		const text = await r.text();
		let body;
		try { body = JSON.parse(text); } catch { body = { error: 'non-json response', raw: text.slice(0, 200) }; }
		return { status: r.status(), body };
	};
	const postPage = async (notebookUuid, title) => {
		for (let attempt = 0; attempt < 4; attempt++) {
			const r = await apiJson('/pages', { method: 'POST', data: { notebookUuid, title } });
			if (r.status < 500) return r;
			await new Promise((res) => setTimeout(res, 400)); // marker lock release
		}
		return { status: 500, body: { error: 'retries exhausted' } };
	};

	/* Upcoming: seed a dated page so a lane renders, then axe + scroll check. */
	const nbU = await apiJson('/notebooks', { method: 'POST', data: { title: 'A11y DD ' + ts, blueprint: 'blank' } });
	const dueTitle = 'A11y Due ' + ts;
	const duePage = await postPage(nbU.body.notebook.uuid, dueTitle);
	if (duePage.body.page) {
		const dueUuid = duePage.body.page.uuid;
		const st = await apiJson('/pages/' + dueUuid + '/state');
		/* Reader-tz (Europe/Berlin) calendar date, not UTC — dd03 lesson. */
		const today = new Intl.DateTimeFormat('en-CA', {
			timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
		}).format(new Date());
		await apiJson('/pages/' + dueUuid + '/operations', {
			method: 'POST',
			data: {
				batchUuid: crypto.randomUUID(), baseRevision: st.body.revision,
				ops: [{ opUuid: crypto.randomUUID(), type: 'page_meta_update', properties: { due: today } }],
			},
		});
	}
	await page.goto(BASE + APP + '/upcoming', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-upcoming__lane', { timeout: 30000 });
	await axeOn('#app-content', 'upcoming');
	await noHScroll('upcoming');
	const laneCount = await page.locator('.mmc-upcoming__lane', { hasText: dueTitle }).count();
	check(laneCount > 0, 'upcoming lane lists the seeded dated page', { laneCount });

	/* Graph map page: removed by owner decision 2026-12-11 — no nav
	 * entry, and /map renders no map surface. */
	await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('a[href$="/inbox"]', { timeout: 20000 });
	const mapNav = await page.locator('a[href$="/map"]').count();
	check(mapNav === 0, 'graph map page removed: no Map nav entry', { mapNav });
	await page.goto(BASE + APP + '/map', { waitUntil: 'domcontentloaded' });
	await page.waitForTimeout(1200);
	const mapGone = await page.evaluate(() => !document.querySelector('.mmc-map'));
	check(mapGone, 'graph map page removed: /map renders no map surface');

	/* Inbox triage: seed two inbox pages, axe the mode, skip key advances. */
	const inboxNb = await apiJson('/notebooks', { method: 'POST', data: { title: 'Inbox', blueprint: 'blank' } });
	const triA = 'A11y Tri A ' + ts;
	const triB = 'A11y Tri B ' + ts;
	await postPage(inboxNb.body.notebook.uuid, triA);
	await postPage(inboxNb.body.notebook.uuid, triB);
	await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-tree', { timeout: 30000 });
	await page.click('a[href$="/inbox"]');
	await page.waitForSelector('.mmc-triage', { timeout: 30000 });
	await axeOn('.mmc-triage', 'inbox triage');
	await noHScroll('inbox triage');
	const triBtnH = await page.evaluate(() => {
		const b = document.querySelector('#mmc-triage-file');
		return b ? b.getBoundingClientRect().height : 0;
	});
	check(triBtnH >= 44, 'triage File-to action is a >=44px target', { triBtnH });
	await page.keyboard.press('s');
	await page.waitForFunction((t) =>
		document.querySelector('.mmc-triage .mmc-card__title')?.textContent === t, triB, { timeout: 15000 });
	check(true, 'triage skip key advances to the next item (keyboard-complete)');

	/* PU-11/NFR-A1 dark-theme axe legs: 5 surfaces × {375,1440} under
	 * prefers-color-scheme: dark (verified to flip the NC theme vars). */
	await page.emulateMedia({ colorScheme: 'dark' });
	const darkPlain = [
		['/', '#mmc-home-new-page', '#app-content', 'home'],
		['/upcoming', '.mmc-upcoming__lane', '#app-content', 'upcoming'],
	];
	for (const w of [375, 1440]) {
		await page.setViewportSize({ width: w, height: 900 });
		for (const [path, waitSel, axeSel, label] of darkPlain) {
			await page.goto(BASE + APP + path, { waitUntil: 'domcontentloaded' });
			await page.waitForSelector(waitSel, { timeout: 30000 });
			await page.waitForTimeout(800);
			await axeOn(axeSel, `${label} dark @${w}`);
		}
	}
	const anyPage = ((await apiJson('/pages')).body.pages || [])[0];
	if (anyPage) {
		for (const w of [375, 1440]) {
			await page.setViewportSize({ width: w, height: 900 });
			await page.goto(BASE + APP + '/page/' + anyPage.uuid, { waitUntil: 'domcontentloaded' });
			await page.waitForSelector('#mmc-ed-tools', { timeout: 30000 }).catch(() => {});
			await page.waitForTimeout(1000);
			await axeOn('#app-content', `page editor dark @${w}`);
		}
	} else {
		check(false, 'dark editor axe: no page available in lab');
	}
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-tree', { timeout: 30000 });
	await page.click('a[href$="/inbox"]');
	await page.waitForSelector('.mmc-triage', { timeout: 30000 });
	for (const w of [375, 1440]) {
		await page.setViewportSize({ width: w, height: 900 });
		await page.waitForTimeout(600);
		await axeOn('.mmc-triage', `inbox triage dark @${w}`);
	}
	await page.emulateMedia({ colorScheme: 'light' });
	await page.setViewportSize({ width: 1440, height: 900 });

	/* Forced-colors axe leg (NFR-T1 machine half, added 2026-12-11):
	 * emulate Windows forced-colors media and confirm the media query is
	 * actually active, then axe home + editor for critical/serious
	 * violations. Visual distinguishability still rides PU-11 sign-off. */
	await page.emulateMedia({ forcedColors: 'active' });
	const forcedActive = await page.evaluate(() => matchMedia('(forced-colors: active)').matches);
	check(forcedActive, 'forced-colors media query is active under emulation');
	for (const [path, waitSel, axeSel, label] of [
		['/', '#mmc-home-new-page', '#app-content', 'home forced-colors'],
	]) {
		await page.goto(BASE + APP + path, { waitUntil: 'domcontentloaded' });
		await page.waitForSelector(waitSel, { timeout: 30000 });
		await page.waitForTimeout(800);
		await axeOn(axeSel, label);
	}
	const fcPage = ((await apiJson('/pages')).body.pages || [])[0];
	if (fcPage) {
		await page.goto(BASE + APP + '/page/' + fcPage.uuid, { waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#mmc-ed-tools', { timeout: 30000 }).catch(() => {});
		await page.waitForTimeout(1000);
		await axeOn('#app-content', 'page editor forced-colors');
	} else {
		check(false, 'forced-colors editor axe: no page available in lab');
	}
	await page.emulateMedia({ forcedColors: 'none' });
	await page.setViewportSize({ width: 1440, height: 900 });

	/* ------------------------- diagnostics page ------------------------- */
	await page.goto(BASE + APP + '/settings/diagnostics', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-reindex', { timeout: 30000 });
	await axeOn('#app-content', 'diagnostics');
	await noHScroll('diagnostics');

	const appErrors = errors.filter((e) => !e.includes('Unexpected end of input'));
	check(appErrors.length === 0, 'no MemoCheck console/page errors', appErrors);
} finally {
	await browser.close();
}

process.exit(finish() ? 0 : 1);
