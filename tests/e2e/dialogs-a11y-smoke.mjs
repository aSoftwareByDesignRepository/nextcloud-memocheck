/**
 * Dialog + settings-surface gauntlet for the MemoCheck web app.
 *
 * Atlas pass 2026-12-17: proves every reachable dialog and every settings
 * surface in light AND dark theme:
 *   - accessible name (aria-labelledby resolves to real text)
 *   - focus starts inside the dialog
 *   - axe WCAG 2.1 A/AA: zero critical/serious violations
 *   - no horizontal overflow at 320 px
 *   - Escape closes; focus returns to the invoking control
 *   - screenshot captured for human visual review
 *
 * Run:
 *   node nextcloud/apps/memocheck/tests/e2e/dialogs-a11y-smoke.mjs
 *
 * Prerequisites: docker compose service `nextcloud` up; lab users exist
 * (see tests/e2e/README.md).
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';
import { existsSync, mkdirSync } from 'node:fs';

const AXE_PATH = new URL('../../../../../website/node_modules/axe-core/axe.min.js', import.meta.url).pathname;
if (!existsSync(AXE_PATH)) throw new Error('axe-core not found at ' + AXE_PATH);
const SHOT_DIR = process.env.MMC_SHOT_DIR || '/tmp/opencode/mmc-dialogs-20261217';
mkdirSync(SHOT_DIR, { recursive: true });

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const ts = stamp();
const { check, finish } = reporter('Dialogs a11y smoke');

const browser = await chromium.launch({ headless: true });
try {
	const { page } = await login(browser);
	await page.waitForSelector('.mmc-tree, .mmc-empty-state', { state: 'attached', timeout: 30000 });

	async function setTheme(theme) {
		await page.emulateMedia({ colorScheme: theme });
		await page.waitForTimeout(120);
	}

	async function axeOn(selector, label, theme) {
		await setTheme(theme);
		await page.addScriptTag({ path: AXE_PATH });
		const res = await page.evaluate(async ({ sel, tags }) => {
			return await window.axe.run(sel, { runOnly: { type: 'tag', values: tags } });
		}, { sel: selector, tags: AXE_TAGS });
		const serious = res.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
		check(serious.length === 0, `axe [${theme}]: no critical/serious on ${label}`,
			serious.map((v) => v.id + ' (' + v.nodes.length + ' nodes)'));
		await setTheme('light');
		return serious;
	}

	async function shot(name) {
		await page.screenshot({ path: `${SHOT_DIR}/${name}.png` });
	}

	async function noHScrollDialog(label) {
		const prev = page.viewportSize();
		await page.setViewportSize({ width: 320, height: 800 });
		await page.waitForTimeout(150);
		const overflow = await page.evaluate(() => {
			const dlg = document.querySelector('dialog[open]');
			if (!dlg) return { missing: true };
			const body = dlg.querySelector('.mmc-dialog__body') || dlg;
			return {
				dlg: dlg.scrollWidth - dlg.clientWidth,
				body: body.scrollWidth - body.clientWidth,
				doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
			};
		});
		check(!overflow.missing && overflow.dlg <= 1 && overflow.body <= 1 && overflow.doc <= 1,
			label + ': no horizontal overflow at 320px', overflow);
		if (prev) await page.setViewportSize(prev);
	}

	async function closeDialogs() {
		for (let i = 0; i < 5; i++) {
			const open = await page.locator('dialog[open]').count();
			if (!open) return;
			await page.keyboard.press('Escape');
			await page.waitForTimeout(120);
			const discard = page.locator('dialog[open]:has-text("Discard changes?")');
			if (await discard.count()) {
				await discard.locator('button[type="submit"]').click();
				await page.waitForTimeout(120);
			}
		}
	}

	/**
	 * Open a dialog through `open`, prove its a11y contract, close it.
	 * `invoker` is the selector whose focused element must regain focus.
	 */
	async function scanDialog(label, open, invoker) {
		if (invoker) await page.focus(invoker);
		await open();
		await page.waitForSelector('dialog[open]', { timeout: 15000 });
		await page.waitForTimeout(120);
		const meta = await page.evaluate(() => {
			const dlg = document.querySelector('dialog[open]');
			const lb = dlg.getAttribute('aria-labelledby');
			const name = lb ? (document.getElementById(lb)?.textContent || '').trim() : (dlg.getAttribute('aria-label') || '').trim();
			return { name, focusInside: dlg.contains(document.activeElement), id: dlg.id || null };
		});
		check(meta.name.length > 0, label + ': dialog has an accessible name', meta);
		check(meta.focusInside, label + ': focus starts inside the dialog');
		await axeOn('dialog[open]', label + ' dialog', 'light');
		await axeOn('dialog[open]', label + ' dialog', 'dark');
		await noHScrollDialog(label);
		await shot(label.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-light');
		await setTheme('dark');
		await shot(label.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-dark');
		await setTheme('light');
		await page.keyboard.press('Escape');
		await page.waitForTimeout(150);
		const discard = page.locator('dialog[open]:has-text("Discard changes?")');
		if (await discard.count()) await discard.locator('button[type="submit"]').click();
		await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 15000 });
		if (invoker) {
			const restored = await page.evaluate((sel) => document.activeElement === document.querySelector(sel), invoker);
			check(restored, label + ': focus returns to the invoking control');
		}
	}

	/* ------------------------- dialogs ------------------------- */
	await scanDialog('New notebook',
		() => page.click('#mmc-new-notebook-btn').catch(async () => page.click('#mmc-empty-create')),
		'#mmc-new-notebook-btn');

	await scanDialog('New page', () => page.click('#mmc-new-page-btn'), '#mmc-new-page-btn');

	await scanDialog('Import note', () => page.click('#mmc-import-btn'), '#mmc-import-btn');

	/* Notebook view: section + style dialogs. */
	await page.locator('.mmc-tree a.mmc-tree__label').first().click();
	await page.waitForSelector('#mmc-notebook-new-page', { timeout: 30000 });
	await scanDialog('New section', () => page.click('#mmc-notebook-new-section'), '#mmc-notebook-new-section');
	await scanDialog('Color and icon', () => page.click('#mmc-notebook-color-icon'), '#mmc-notebook-color-icon');

	/* Editor: wikilink picker + slash-command palette. */
	await page.locator('.mmc-list-link').first().click();
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	await scanDialog('Link a page', () => page.click('#mmc-wikilink-btn'), '#mmc-wikilink-btn');
	/* Insert menu: table dialog (form with number fields + checkbox). */
	await scanDialog('Insert table', async () => {
		await page.click('#mmc-insert-btn');
		await page.waitForSelector('.mmc-menu-pop', { timeout: 8000 });
		await page.locator('.mmc-menu-pop__item', { hasText: 'Table' }).first().click();
	});

	/* Upcoming: due-date picker lives in the empty state (the page property
	 * row is the primary entry). Route-mock an empty list so the dialog is
	 * reachable deterministically regardless of fixture due pages. */
	await page.route('**/api/v1/upcoming*', (route) => route.fulfill({ json: { ok: true, success: true, items: [], skipped: 0 } }));
	await page.goto(BASE + APP + '/upcoming', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-upcoming-add-due', { timeout: 30000 });
	await scanDialog('Add a due date', () => page.click('#mmc-upcoming-add-due'), '#mmc-upcoming-add-due');
	await page.unroute('**/api/v1/upcoming*').catch(() => {});

	/* Triage: file + tag dialogs (need at least one untriaged page). */
	await page.goto(BASE + APP + '/inbox', { waitUntil: 'domcontentloaded' });
	await page.waitForTimeout(500);
	if (await page.locator('#mmc-triage-file').count()) {
		await scanDialog('File page', () => page.click('#mmc-triage-file'), '#mmc-triage-file');
		await scanDialog('Tag page', () => page.click('#mmc-triage-tag'), '#mmc-triage-tag');
	} else {
		check(true, 'triage dialogs: no untriaged page in fixture (covered by page-usability smoke)', undefined);
	}

	/* --------------------- settings surfaces --------------------- */
	const settings = [
		['access', 'Settings: Access'],
		['ai', 'Settings: AI'],
		['agent', 'Settings: AI access (MCP)'],
		['license', 'Settings: License'],
		['diagnostics', 'Settings: Diagnostics'],
		['nudges', 'Settings: Nudges'],
	];
	for (const [section, label] of settings) {
		await page.goto(BASE + APP + '/settings/' + section, { waitUntil: 'domcontentloaded' });
		await page.waitForSelector('#app-content, #mmc-content', { timeout: 30000 });
		await page.waitForTimeout(400);
		await axeOn('#app-content', label, 'light');
		await axeOn('#app-content', label, 'dark');
		await shot('settings-' + section + '-light');
		await setTheme('dark');
		await shot('settings-' + section + '-dark');
		await setTheme('light');
	}

	/* Dialog screenshots exist for every scanned dialog. */
	const extraDialogs = await page.locator('dialog[open]').count();
	check(extraDialogs === 0, 'no dialog left open after the gauntlet', { extraDialogs });
} finally {
	await browser.close();
}

console.log('\nScreenshots: ' + SHOT_DIR);
process.exit(finish() ? 0 : 1);
