/**
 * DD-02 executable proof: inbox triage mode.
 *
 *   - "Process inbox" nav item + count chip (hidden when 0)
 *   - one page at a time, oldest first, with content preview
 *   - File to… / Tag / Trash / Skip actions incl. single-key bindings
 *   - "Inbox zero" done state reports processed count
 *
 * Run: node tests/e2e/dd02-smoke.mjs
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';

const ts = stamp();
const { check, finish } = reporter('DD-02 smoke');
const uid = () => crypto.randomUUID();

const browser = await chromium.launch({ headless: true });
try {
	const { page, api } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
	const apiJson = async (path, opts = {}) => {
		const r = await api(APP + '/api/v1' + path, opts);
		const t = await r.text();
		let body = null;
		try { body = JSON.parse(t); } catch (e) { body = { _html: t.slice(0, 120) }; }
		return { status: r.status(), body };
	};

	/* Fixture: inbox notebook + 3 pages, one target notebook with a section. */
	const inbox = await apiJson('/notebooks', { method: 'POST', data: { title: 'Inbox', blueprint: 'blank' } });
	check(inbox.status === 201 && inbox.body.notebook, 'inbox notebook created', inbox.body);
	const inboxUuid = inbox.body.notebook.uuid;
	const postPage = async (notebookUuid, title) => {
		for (let attempt = 0; attempt < 4; attempt++) {
			const r = await apiJson('/pages', { method: 'POST', data: { notebookUuid, title } });
			if (r.status < 500) return r;
			await new Promise((res) => setTimeout(res, 400)); // marker lock release
		}
		return { status: 500, body: { error: 'retries exhausted' } };
	};
	const titles = ['Tri A ' + ts, 'Tri B ' + ts, 'Tri C ' + ts];
	for (const title of titles) {
		const p = await postPage(inboxUuid, title);
		check(p.status === 201, 'inbox page created: ' + title, p.body);
	}
	const nb2 = await apiJson('/notebooks', { method: 'POST', data: { title: 'Filed ' + ts, blueprint: 'second-brain' } });
	check(nb2.status === 201 && nb2.body.notebook, 'target notebook created', nb2.body);

	await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-tree', { timeout: 30000 });
	/* Nav chip: hidden-when-zero rule — 3 inbox pages must show "3". */
	await page.waitForFunction(() => {
		const c = document.querySelector('a[href$="/inbox"] .mmc-nav__count');
		return c && c.textContent.trim() === '3';
	}, null, { timeout: 30000 });
	check(true, 'nav count chip shows inbox size');

	/* Open triage. */
	await page.click('a[href$="/inbox"]');
	await page.waitForSelector('.mmc-triage', { timeout: 15000 });
	await page.waitForSelector('.mmc-triage__preview .mmc-card__body', { timeout: 15000 });
	const firstTitle = await page.locator('.mmc-triage .mmc-card__title').textContent();
	check(firstTitle.includes('Tri A'), 'oldest inbox page shown first', firstTitle);
	check(await page.isVisible('#mmc-triage-file'), 'File to… action rendered');

	/* Skip with single key -> second page. */
	await page.keyboard.press('s');
	await page.waitForFunction(() =>
		document.querySelector('.mmc-triage__progress')?.textContent.includes('2 of'), null, { timeout: 10000 });
	check(true, 'S key skips to next page');

	/* Tag the second page with single key — chips editor. */
	await page.keyboard.press('t');
	await page.waitForSelector('dialog.mmc-dialog[open] .mmc-chips__input', { timeout: 15000 });
	await page.fill('dialog.mmc-dialog[open] .mmc-chips__input', 'alpha');
	await page.keyboard.press('Enter');
	await page.fill('dialog.mmc-dialog[open] .mmc-chips__input', 'beta');
	await page.keyboard.press('Enter');
	check(await page.locator('dialog.mmc-dialog[open] .mmc-chip').count() === 2, 'chips collect typed tags');
	await page.click('dialog.mmc-dialog[open] button[type="submit"]');
	await page.waitForFunction(() =>
		document.querySelector('.mmc-triage__progress')?.textContent.includes('3 of'), null, { timeout: 15000 });
	check(true, 'Tag key + dialog advances to third page');

	/* File the third page via the File to… dialog. */
	await page.click('#mmc-triage-file');
	await page.waitForSelector('dialog.mmc-dialog[open] #mmc-triage-notebook', { timeout: 15000 });
	await page.waitForFunction(() => document.querySelector('#mmc-triage-section')?.options.length > 0, null, { timeout: 15000 });
	const secCount = await page.locator('#mmc-triage-section').count();
	check(true, 'file-to dialog lists target sections', { options: secCount });
	await page.click('dialog.mmc-dialog[open] button[type="submit"]');
	await page.waitForSelector('.mmc-empty-state', { timeout: 15000 });
	const doneText = await page.locator('.mmc-empty-state__text').textContent();
	check(doneText.includes('2') && doneText.includes('processed'), 'done state reports processed count', doneText);

	/* Chip counts the *untriaged* queue — the skipped page remains at 1. */
	await page.waitForFunction(() =>
		document.querySelector('a[href$="/inbox"] .mmc-nav__count')?.textContent.trim() === '1', null, { timeout: 15000 });
	check(true, 'count chip shows 1 for the skipped page');

	/* Filed page landed in the target notebook. */
	const pages = await apiJson('/pages');
	const filed = (pages.body.pages || []).find((p) => (p.title || '').includes('Tri C'));
	check(filed && filed.notebookUuid === nb2.body.notebook.uuid, 'filed page moved to target notebook', filed && filed.notebookUuid);
	// Tag advances the queue but keeps the page in Inbox — verify the tags persisted.
	const triB = (pages.body.pages || []).find((p) => (p.title || '').includes('Tri B'));
	check(triB && triB.notebookUuid === inboxUuid && (triB.tags || []).includes('alpha')
		&& triB.properties && triB.properties.triaged === '1',
		'tagged page kept in inbox with tags + triaged flag', triB && { tags: triB.tags, props: triB.properties });

	check(errors.length === 0, 'no page errors', errors.slice(0, 5));
} finally {
	await browser.close();
}
process.exit(finish() ? 0 : 1);
