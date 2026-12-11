/**
 * DD-05 + DD-06 executable proof:
 *
 *   DD-05 unlinked mentions — candidates are readable pages whose title
 *   appears verbatim in the page text and isn't already linked; apply
 *   writes exactly one wikilink run through the ops path; dismissals are
 *   client-local and survive reload.
 *
 *   DD-06 graph data — /api/v1/graph returns readable nodes + permission-
 *   filtered edges. (The /map UI page was removed 2026-12-11 by owner
 *   decision; the API endpoint is retained.)
 *
 * Run: node tests/e2e/dd05-dd06-smoke.mjs
 */
import { APP, BASE, chromium, login, OTHER_PASS, OTHER_USER, reporter, stamp } from './helpers.mjs';

const ts = stamp();
const { check, finish } = reporter('DD-05/DD-06 smoke');
const uid = () => crypto.randomUUID();

const browser = await chromium.launch({ headless: true });
try {
	const { page, api } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	const apiJson = async (path, opts = {}, api2) => {
		const r = await (api2 || api)(APP + '/api/v1' + path, opts);
		const t = await r.text();
		let body = null;
		try { body = JSON.parse(t); } catch (e) { body = { _html: t.slice(0, 120) }; }
		return { status: r.status(), body };
	};

	const nb = await apiJson('/notebooks', { method: 'POST', data: { title: 'Map ' + ts, blueprint: 'blank' } });
	check(nb.status === 201, 'notebook created', nb.body);
	const nbUuid = nb.body.notebook.uuid;
	const postPage = async (title, api2, nbU) => {
		let last = { status: 0 };
		for (let i = 0; i < 6; i++) {
			const p = await apiJson('/pages', { method: 'POST', data: { notebookUuid: nbU || nbUuid, title } }, api2);
			if (p.status === 201) return p;
			last = p;
			await new Promise((r) => setTimeout(r, 600));
		}
		return last;
	};
	const setBody = async (pu, lines, api2) => {
		const st = await apiJson('/pages/' + pu + '/state', {}, api2);
		const textObj = st.body.document.page.objects.find((o) => o.type === 'text' && !o.deleted);
		return apiJson('/pages/' + pu + '/operations', {
			method: 'POST',
			data: { batchUuid: uid(), baseRevision: st.body.revision, ops: [{
				opUuid: uid(), type: 'text_blocks_upsert', objectUuid: textObj.uuid,
				blocks: lines.map((x, i) => ({
					blockId: 'blk' + i + ts.slice(-8), kind: 'paragraph', indent: 0,
					runs: x.link ? [{ text: x.text, marks: {}, link: { href: x.link } }] : [{ text: x.text, marks: {} }],
				})),
			}] },
		}, api2);
	};

	const TITLE_A = 'TargetPage ' + ts;
	const TITLE_D = 'SecondPage ' + ts;
	const TITLE_O = 'OtherSecret ' + ts;
	const pA = await postPage(TITLE_A);
	const pB = await postPage('Mentioner ' + ts);
	const pC = await postPage('AlreadyLinked ' + ts);
	const pD = await postPage(TITLE_D);
	check(pA.status === 201 && pB.status === 201 && pC.status === 201 && pD.status === 201, 'fixture pages created');
	const A = pA.body.page.uuid, B = pB.body.page.uuid, C = pC.body.page.uuid;

	let r = await setBody(B, [
		{ text: 'See ' + TITLE_A + ' for the details.' },
		{ text: 'Also compare ' + TITLE_D + ' and the unreachable ' + TITLE_O + '.' },
	]);
	check(r.status === 200 && r.body.success === true, 'mentioner page seeded', r.body);
	r = await setBody(C, [
		{ text: TITLE_A, link: 'memocheck:page/' + A },
	]);
	check(r.status === 200 && r.body.success === true, 'already-linked page seeded', r.body);

	/* Other user: page whose title is mentioned in B — must never be suggested. */
	const { api: apiB } = await login(browser, { user: OTHER_USER, pass: OTHER_PASS });
	const nbB = await apiJson('/notebooks', { method: 'POST', data: { title: 'OtherMap ' + ts, blueprint: 'blank' } }, apiB);
	const pO = await postPage(TITLE_O, apiB, nbB.body.notebook.uuid);
	check(nbB.status === 201 && pO.status === 201, 'other-user fixture created', { nb: nbB.status, p: pO.status, b: pO.body });

	/* ---------- DD-05 API ---------- */
	let m = await apiJson('/pages/' + B + '/mentions');
	const muuids = (m.body.mentions || []).map((x) => x.uuid);
	check(m.status === 200 && muuids.includes(A) && muuids.includes(pD.body.page.uuid),
		'mentions suggests unlinked title matches', m.body);
	check(!muuids.includes(pO.body.page.uuid),
		'other-user page never suggested (permission-filtered)');
	m = await apiJson('/pages/' + C + '/mentions');
	check(!(m.body.mentions || []).some((x) => x.uuid === A),
		'already-linked page excluded from suggestions');
	m = await apiJson('/pages/' + uid() + '/mentions');
	check(m.status === 404, 'unknown page -> uniform 404', m.body);

	/* ---------- DD-05 UI: apply + dismiss ---------- */
	await page.goto(BASE + APP + '/page/' + B, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-objects-details', { timeout: 30000 });
	await page.click('#mmc-objects-details summary');
	await page.waitForSelector('.mmc-mentions__item', { timeout: 20000 });
	check(true, 'Possible links row renders suggestions');
	const itemCount = await page.locator('.mmc-mentions__item').count();

	// Dismiss the SecondPage suggestion; it must stay gone after reload.
	const dismiss = page.locator('.mmc-mentions__item', { hasText: TITLE_D }).locator('.mmc-mentions__dismiss');
	await dismiss.click();
	await page.waitForFunction((t) => !document.body.textContent.includes('Titles mentioned') || !Array.from(document.querySelectorAll('.mmc-mentions__item')).some((li) => li.textContent.includes(t)), TITLE_D, { timeout: 10000 });
	check(await page.locator('.mmc-mentions__item').count() === itemCount - 1, 'dismiss removes suggestion');
	await page.reload({ waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-objects-details', { timeout: 30000 });
	await page.click('#mmc-objects-details summary');
	// Poll (no fixed sleep): the still-undismissed TITLE_A item renders in the
	// same list pass as TITLE_D, so its presence proves the fetch settled.
	await page.waitForSelector('.mmc-mentions__item', { hasText: TITLE_A, timeout: 20000 });
	const stillDismissed = await page.locator('.mmc-mentions__item', { hasText: TITLE_D }).count();
	check(stillDismissed === 0, 'dismissal remembered client-locally across reload');

	// Apply: Link → wikilink run lands through the save pipeline.
	await page.locator('.mmc-mentions__item', { hasText: TITLE_A }).locator('.mmc-mentions__apply').click();
	await page.waitForSelector('a.mmc-wikilink', { timeout: 10000 });
	check(true, 'insert renders a wikilink inline');
	await page.waitForFunction(() => (document.querySelector('#mmc-ed-status')?.textContent || '').includes('Saved'), null, { timeout: 30000 });
	const stB = await apiJson('/pages/' + B + '/state');
	const flatB = JSON.stringify(stB.body.document);
	check(flatB.includes('memocheck:page/' + A), 'wikilink run persisted via ops path');
	m = await apiJson('/pages/' + B + '/mentions');
	check(!(m.body.mentions || []).some((x) => x.uuid === A), 'applied suggestion drops out of mentions');

	/* ---------- DD-06 API ---------- */
	const g = await apiJson('/graph');
	const edge = (g.body.edges || []).some((e) => e.from === B && e.to === A);
	check(g.status === 200 && edge, 'graph edge B->A exists after link insert');
	check(!(g.body.nodes || []).some((n) => n.uuid === pO.body.page.uuid),
		'other-user page is not a graph node (permission filter)');

	/* ---------- DD-06 UI: map page removed (owner decision 2026-12-11) ---------- */
	await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('a[href$="/inbox"]', { timeout: 20000 });
	const mapNav = await page.locator('a[href$="/map"]').count();
	check(mapNav === 0, 'no Map entry in the app navigation', { mapNav });
	await page.goto(BASE + APP + '/map', { waitUntil: 'domcontentloaded' });
	await page.waitForTimeout(1500);
	const mapGone = await page.evaluate(() => !document.querySelector('.mmc-map'));
	check(mapGone, '/map no longer renders the graph map page');

	check(errors.length === 0, 'no page errors', errors.slice(0, 5));
} finally {
	await browser.close();
}
process.exit(finish() ? 0 : 1);
