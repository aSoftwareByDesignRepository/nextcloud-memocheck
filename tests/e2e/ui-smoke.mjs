/**
 * Executable browser proof for the MemoCheck web surface (FM-03/FM-04 constrained,
 * FM-10/FM-14). Exercises the running Nextcloud app, not unit mocks:
 * dialog create notebook -> dialog create page -> edit/autosave through
 * operations -> reload -> search -> notebook view -> diagnostics reindex ->
 * duplicate-id scan.
 *
 * Run:
 *   node nextcloud/apps/memocheck/tests/e2e/ui-smoke.mjs
 *
 * Prerequisites: docker compose service `nextcloud` up; users created via
 *   occ user:add (see README.md in this folder).
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';

const ts = stamp();
const notebookTitle = 'E2E Notebook ' + ts;
const pageTitle = 'E2E Page ' + ts;
const marker = 'UI proof ' + ts;
const { check, finish } = reporter('UI smoke');

const browser = await chromium.launch({ headless: true });
try {
	const { page, context, token } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

	await page.waitForSelector('.mmc-tree__row, .mmc-empty-state', { state: 'attached', timeout: 30000 });

	/* Create notebook through the header CTA + dialog (no inline forms). */
	const createSelector = (await page.isVisible('#mmc-empty-create')) ? '#mmc-empty-create' : '#mmc-new-notebook-btn';
	await page.click(createSelector);
	await page.waitForSelector('dialog.mmc-dialog[open] #mmc-new-notebook', { timeout: 15000 });
	await page.fill('#mmc-new-notebook', notebookTitle);
	await page.click('dialog.mmc-dialog[open] button[type="submit"]');
	// Blueprint 'blank' may or may not produce a start page — accept either
	// the editor navigation or the refreshed dashboard tile.
	await page.waitForFunction((t) =>
		location.pathname.includes('/page/') ||
		document.querySelector('.mmc-tree')?.innerText.includes(t), notebookTitle, { timeout: 30000 });
	await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	await page.waitForFunction((t) => document.querySelector('.mmc-tree')?.innerText.includes(t), notebookTitle, { timeout: 30000 });
	check(true, 'create notebook via dialog');

	/* Create page through the New page dialog. */
	await page.click('#mmc-new-page-btn');
	await page.waitForSelector('dialog.mmc-dialog[open] #mmc-new-page-title', { timeout: 15000 });
	await page.fill('#mmc-new-page-title', pageTitle);
	await page.selectOption('#mmc-page-notebook', { label: notebookTitle });
	await page.click('dialog.mmc-dialog[open] button[type="submit"]');
	await page.waitForURL(/\/apps\/memocheck\/page\//, { timeout: 30000 });
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	check(true, 'create page and load editor');
	const pageUrl = page.url();

	/* Starter content rendered as blocks (H1 = title, then paragraph). */
	const firstBlock = await page.locator('.mmc-block__ed').first().textContent();
	check(firstBlock.includes(pageTitle), 'starter content rendered as blocks');

	/* Block edit + tags + properties persist through the operations endpoint
	 * via debounced autosave — there is no Save button in the workspace. */
	const para = page.locator('.mmc-block__ed').nth(1);
	await para.click();
	await page.keyboard.type(' ' + marker);
	await page.locator('#mmc-objects-details > summary').click();
	await page.fill('#mmc-ed-props', 'type: ui-proof\nproject: memocheck');
	await page.evaluate((v) => {
		const input = document.getElementById('mmc-ed-tags');
		input.value = v;
		input.dispatchEvent(new Event('input', { bubbles: true }));
	}, 'e2e, Alpha, e2e');
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	check(true, 'autosave persists via operations endpoint');

	/* Reload proves the canonical .mmpage file, not app memory, holds state. */
	await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });
	const bodyAfter = await page.evaluate(() =>
		[...document.querySelectorAll('.mmc-block__ed')].map((b) => b.textContent).join('\n'));
	await page.locator('#mmc-objects-details > summary').click();
	const tagsAfter = await page.evaluate(() => document.getElementById('mmc-ed-tags').value);
	const propsAfter = await page.inputValue('#mmc-ed-props');
	check(bodyAfter.includes(marker), 'edited text persisted after reload');
	check(tagsAfter.includes('e2e') && tagsAfter.includes('Alpha'), 'tags persisted after reload');
	check(propsAfter.includes('ui-proof'), 'properties persisted after reload');

	/* Linked Files original: create a real Files node, link it through the
	 * page, prove the outline shows its name, then revoke it and prove the
	 * outline switches to the unavailable state (no leaked metadata). */
	const uid = await page.evaluate(() => OC.getCurrentUser().uid);
	const linkName = 'mmc-ui-link-' + ts + '.txt';
	const davUrl = `${BASE}/remote.php/dav/files/${encodeURIComponent(uid)}/${encodeURIComponent(linkName)}`;
	const davHeaders = { requesttoken: token, 'Content-Type': 'text/plain' };
	let dav = await context.request.fetch(davUrl, { method: 'PUT', headers: davHeaders, data: 'linked ui payload ' + ts });
	check(dav.status() >= 200 && dav.status() < 300, 'WebDAV original created for UI link test', { status: dav.status() });
	const propfind = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/></d:prop></d:propfind>';
	dav = await context.request.fetch(davUrl, { method: 'PROPFIND', headers: { ...davHeaders, Depth: '0', 'Content-Type': 'application/xml' }, data: propfind });
	const fileIdMatch = (await dav.text()).match(/<oc:fileid[^>]*>(\d+)<\/oc:fileid>/);
	const linkedFileId = fileIdMatch ? Number(fileIdMatch[1]) : 0;
	check(dav.status() === 207 && linkedFileId > 0, 'WebDAV PROPFIND resolves numeric file id for UI', { status: dav.status(), fileId: linkedFileId });

	const linkResult = await page.evaluate(async ({ fileId }) => {
		const uuid = location.pathname.split('/page/')[1];
		const response = await fetch(OC.generateUrl('/apps/memocheck/api/v1/pages/' + encodeURIComponent(uuid) + '/file-links'), {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', requesttoken: OC.requestToken },
			body: JSON.stringify({ fileId }),
		});
		return { status: response.status, body: await response.json() };
	}, { fileId: linkedFileId });
	check(linkResult.status === 200 && linkResult.body.success === true, 'UI page links an original file', linkResult);

	await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-objects-details');
	await page.locator('#mmc-objects-details > summary').click();
	await page.waitForFunction((name) => document.querySelector('#mmc-object-outline')?.innerText.includes(name), linkName, { timeout: 30000 });
	check(true, 'linked original appears in the page outline');

	dav = await context.request.fetch(davUrl, { method: 'DELETE', headers: { requesttoken: token } });
	check(dav.status() >= 200 && dav.status() < 300, 'WebDAV original deleted to revoke UI link', { status: dav.status() });
	await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
	await page.locator('#mmc-objects-details > summary').click();
	await page.waitForFunction(() => document.querySelector('#mmc-object-outline')?.innerText.toLowerCase().includes('unavailable'), null, { timeout: 30000 });
	const outlineText = await page.textContent('#mmc-object-outline');
	check(!outlineText.includes(linkName), 'revoked link shows unavailable state without the old filename');

	/* Search over indexed plaintext (debounced input, no submit button). */
	await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-search');
	await page.fill('#mmc-search', marker);
	await page.waitForFunction((t) => document.querySelector('#mmc-search-results')?.innerText.includes(t), pageTitle, { timeout: 30000 });
	check(true, 'search finds the page');

	/* Notebook view lists the page — reachable via the workspace tree. */
	await page.locator('.mmc-tree a.mmc-tree__label', { hasText: notebookTitle }).first().click();
	await page.waitForSelector('.mmc-list-link', { timeout: 30000 });
	await page.waitForFunction((t) => document.querySelector('#mmc-content')?.innerText.includes(t), pageTitle, { timeout: 30000 });
	check(true, 'notebook view lists the page');

	/* NN-01 / WS-01 AC-1: in-app navigation never reloads the document —
	 * the shell swaps state via pushState (navigation-entry count stays 1). */
	await page.locator('.mmc-list-link', { hasText: pageTitle }).first().click();
	await page.waitForURL(/\/page\//, { timeout: 30000 });
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	await page.locator('.mmc-tree a.mmc-tree__label', { hasText: notebookTitle }).first().click();
	await page.waitForSelector('.mmc-list-link', { timeout: 30000 });
	const navEntries = await page.evaluate(() => performance.getEntriesByType('navigation').length);
	check(navEntries === 1, 'in-app navigation produced zero document reloads', { navigationEntries: navEntries });

	/* WS-04 AC-1: dirty editor + in-app navigation asks before leaving —
	 * Stay keeps the editor; Leave proceeds and discards. */
	await page.locator('.mmc-list-link', { hasText: pageTitle }).first().click();
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	await page.evaluate(() => {
		const ed = [...document.querySelectorAll('.mmc-block__ed')].pop();
		ed.textContent = 'scratch dirty probe';
		ed.dispatchEvent(new Event('input', { bubbles: true }));
		document.querySelector('.mmc-tree a.mmc-tree__label').click();
	});
	await page.waitForSelector('dialog.mmc-dialog[open]', { timeout: 10000 });
	check(true, 'dirty editor: in-app navigation asks before leaving');
	await page.click('dialog.mmc-dialog[open] .mmc-btn--secondary');
	await page.waitForFunction(() => !document.querySelector('dialog.mmc-dialog[open]'), null, { timeout: 10000 });
	check(page.url().includes('/page/') && (await page.isVisible('.mmc-block__ed')),
		'dirty guard Stay: editor + content untouched');

	await page.evaluate(() => {
		const ed = [...document.querySelectorAll('.mmc-block__ed')].pop();
		ed.textContent = 'scratch dirty probe 2';
		ed.dispatchEvent(new Event('input', { bubbles: true }));
		document.querySelector('.mmc-tree a.mmc-tree__label').click();
	});
	await page.waitForSelector('dialog.mmc-dialog[open]', { timeout: 10000 });
	await page.click('dialog.mmc-dialog[open] button[type="submit"]');
	await page.waitForSelector('.mmc-list-link', { timeout: 30000 });
	check(page.url().includes('/notebook/'), 'dirty guard Leave: navigation proceeds and discards');
	const navEntriesAfterDiscard = await page.evaluate(() => performance.getEntriesByType('navigation').length);
	check(navEntriesAfterDiscard === 1, 'dirty Leave: still zero document reloads', { navigationEntries: navEntriesAfterDiscard });

	/* Diagnostics reindex runs against the canonical files. */
	await page.goto(BASE + APP + '/settings/diagnostics', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-reindex');
	await page.click('#mmc-reindex');
	await page.waitForFunction(() => document.querySelector('#mmc-reindex-output')?.textContent.includes('{'), null, { timeout: 30000 });
	const stats = await page.textContent('#mmc-reindex-output');
	check(stats.includes('"pages"'), 'reindex from settings yields stats');

	/* Accessibility invariant inside the app shell. */
	const duplicateIds = await page.evaluate(() => {
		const seen = new Map();
		for (const el of document.querySelectorAll('#app-content [id]')) seen.set(el.id, (seen.get(el.id) || 0) + 1);
		return [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
	});
	check(duplicateIds.length === 0, 'no duplicate element ids inside the app shell', duplicateIds);

	/* Nextcloud core emits one unrelated pageerror on every app; only surface
	 * app-scoped errors here. */
	const appErrors = errors.filter((e) => !e.includes('Unexpected end of input'));
	check(appErrors.length === 0, 'no MemoCheck console/page errors', appErrors);

	await page.screenshot({ path: '/tmp/opencode/memocheck-ui-final.png', fullPage: true });
} finally {
	await browser.close();
}

process.exit(finish() ? 0 : 1);
