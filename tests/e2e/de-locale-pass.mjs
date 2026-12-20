/**
 * German-locale pass: real shipped locale, not a lorem placeholder.
 * - every surface renders real German text (no raw keys)
 * - no clipped controls (scrollWidth > clientWidth) at 375 and 1440
 * - axe WCAG 2.1 A/AA light on the main surfaces
 * - CSRF: a cookie-authenticated mutation without requesttoken must be rejected
 */
import { chromium, reporter, BASE, APP } from './helpers.mjs';
import { existsSync } from 'node:fs';

const AXE_PATH = new URL('../../../../../website/node_modules/axe-core/axe.min.js', import.meta.url).pathname;
if (!existsSync(AXE_PATH)) throw new Error('axe-core not found');
const SHOT = '/tmp/opencode/mmc-de-20261221';
import { mkdirSync } from 'node:fs';
mkdirSync(SHOT, { recursive: true });
const { check, finish } = reporter('German locale pass');
const browser = await chromium.launch();

const clipped = (page) => page.evaluate(() => {
	const bad = [];
	document.querySelectorAll('#app-content button, #app-content a, #app-content label, #app-content h1, #app-content h2, #app-content h3, #app-content .mmc-btn, dialog[open] button, dialog[open] label').forEach((el) => {
		const cs = getComputedStyle(el);
		if (cs.display === 'none' || cs.visibility === 'hidden') return;
		if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'auto' && cs.overflowX !== 'scroll') {
			bad.push({ tag: el.tagName, text: (el.textContent || '').trim().slice(0, 40), sw: el.scrollWidth, cw: el.clientWidth });
		}
	});
	return bad;
});
const rawKeys = (page) => page.evaluate(() => {
	const body = document.body.innerText;
	const m = body.match(/\b[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+\b/g) || [];
	return [...new Set(m.filter((s) => !/\.(mmpage|mmbook|json|js|css|php|md|png|svg)$/.test(s) && !/^(127\.0\.0\.1|localhost)/.test(s)))].slice(0, 10);
});

try {
	const ctx = await browser.newContext();
	const page = await ctx.newPage();
	await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
	await page.fill('#user', 'mmc_de');
	await page.fill('#password', 'mmc-de-pass-2026');
	await page.locator('form[name=login] button[type=submit]').click();
	await page.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 60000 });
	const token = await page.evaluate(() => window.OC?.requestToken || '');

	await page.addScriptTag({ path: AXE_PATH }).catch(() => {});
	const axe = async (sel, label) => {
		if (!(await page.evaluate(() => !!window.axe))) await page.addScriptTag({ path: AXE_PATH });
		const res = await page.evaluate(async ({ sel }) => await window.axe.run(sel, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } }), { sel });
		const serious = res.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
		check(serious.length === 0, 'axe DE: no critical/serious on ' + label, serious.map((v) => v.id + '(' + v.nodes.length + ')'));
	};

	for (const w of [1440, 375]) {
		await page.setViewportSize({ width: w, height: 900 });
		await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
		await page.waitForSelector('.mmc-note-tile, .mmc-empty-state', { timeout: 60000 });
		await page.waitForTimeout(800);
		const c = await clipped(page);
		check(c.length === 0, `DE home @${w}: no clipped controls`, c.slice(0, 6));
		check((await rawKeys(page)).length === 0, `DE home @${w}: no raw i18n keys`, await rawKeys(page));
		if (w === 1440) await axe('#app-content', 'home');
		await page.screenshot({ path: `${SHOT}/home-${w}.png` });
	}

	// Editor + one dialog in German at 1440. Create an own fixture (the DE
	// user starts empty) instead of depending on shared-lab leftovers.
	await page.setViewportSize({ width: 1440, height: 900 });
	const fixture = await page.evaluate(async () => {
		const tok = window.OC?.requestToken || '';
		const api = async (path, opts = {}) => {
			const r = await fetch('/index.php/apps/memocheck/api/v1' + path, {
				...opts, headers: { 'Content-Type': 'application/json', requesttoken: tok },
			});
			return { s: r.status, j: await r.json().catch(() => null) };
		};
		const nb = await api('/notebooks', { method: 'POST', body: JSON.stringify({ title: 'DE Prüfnotizbuch' }) });
		const pg = await api('/pages', { method: 'POST', body: JSON.stringify({ notebookUuid: nb.j?.notebook?.uuid, title: 'DE Prüfseite' }) });
		return { nb: nb.j?.notebook?.uuid, page: pg.j?.page?.uuid, pageStatus: pg.s };
	});
	check(!!fixture.page, 'DE fixture page created', fixture);
	await page.goto(BASE + APP + '/page/' + fixture.page, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-page-header__text h1', { timeout: 60000 });
	await page.waitForTimeout(800);
	const ce = await clipped(page);
	check(ce.length === 0, 'DE editor @1440: no clipped controls', ce.slice(0, 6));
	await axe('#app-content', 'editor');
	await page.screenshot({ path: `${SHOT}/editor-1440.png` });

	await page.click('#mmc-insert-btn').catch(() => {});
	await page.waitForSelector('.mmc-menu-pop', { timeout: 8000 }).catch(() => {});
	const menuText = await page.locator('.mmc-menu-pop').innerText().catch(() => '');
	check(/Einfügen|Zeichnen|Verlinken|Prüfliste|Tabelle/.test(menuText), 'DE insert menu is translated', menuText.slice(0, 80).replace(/\s+/g, ' '));
	await page.keyboard.press('Escape');

	// Settings surfaces in German.
	for (const section of ['access', 'diagnostics']) {
		await page.goto(BASE + APP + '/settings/' + section, { waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#app-content', { timeout: 30000 });
		await page.waitForTimeout(400);
		const cs = await clipped(page);
		check(cs.length === 0, `DE settings/${section}: no clipped controls`, cs.slice(0, 6));
		await axe('#app-content', 'settings/' + section);
		await page.screenshot({ path: `${SHOT}/settings-${section}.png` });
	}

	// CSRF: same cookie session, mutation WITHOUT requesttoken must be rejected.
	const csrf = await page.evaluate(async () => {
		const r = await fetch('/index.php/apps/memocheck/api/v1/notebooks', {
			method: 'POST', headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title: 'csrf probe' }), credentials: 'same-origin',
		});
		return { status: r.status, text: (await r.text()).slice(0, 120) };
	});
	check(csrf.status === 412 || csrf.status === 403, 'CSRF: token-less mutation rejected', csrf);
	const withToken = await page.evaluate(async (tok) => {
		const r = await fetch('/index.php/apps/memocheck/api/v1/notebooks', {
			method: 'POST', headers: { 'Content-Type': 'application/json', requesttoken: tok },
			body: JSON.stringify({ title: 'DE pass probe ' + Date.now() }), credentials: 'same-origin',
		});
		return { status: r.status };
	}, token);
	check(withToken.status === 201, 'CSRF: same mutation WITH token accepted (control)', withToken);
} finally {
	await browser.close();
}
console.log('\nScreenshots: ' + SHOT);
process.exit(finish() ? 0 : 1);
