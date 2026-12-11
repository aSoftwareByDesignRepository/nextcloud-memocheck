/* FM-14 knowledge-network smoke: wikilinks resolve, backlinks via ref_idx,
 * broken-link state (no existence leak), picker, daily-note idempotency,
 * start-page marker. Plain Node + Playwright request context. */
import { chromium, BASE, USER, PASS, OTHER_USER, OTHER_PASS, login, reporter, stamp, APP } from './helpers.mjs';

const { check, finish } = reporter('fm14-smoke');
const ts = stamp();
const browser = await chromium.launch();
const { api, context } = await login(browser, { user: USER, pass: PASS });
const other = await login(browser, { user: OTHER_USER, pass: OTHER_PASS });

let nbUuid, pageA, pageB;
try {
	/* Fixture: notebook + two pages. */
	let r = await api(`${APP}/api/v1/notebooks`, { method: 'POST', data: { title: 'FM14 ' + ts, blueprint: 'second-brain' } });
	let j = await r.json();
	check(r.status() === 201 && j.notebook?.uuid, 'notebook created', { status: r.status() });
	nbUuid = j.notebook.uuid;

	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/sections`);
	j = await r.json();
	const secs = j.sections || [];
	check(!!secs[0]?.uuid, 'sections listed', j);
	r = await api(`${APP}/api/v1/sections/${secs[0].uuid}/pages`, { method: 'POST', data: { title: 'Alpha ' + ts } });
	pageA = (await r.json()).page?.uuid;
	r = await api(`${APP}/api/v1/sections/${secs[0].uuid}/pages`, { method: 'POST', data: { title: 'Beta ' + ts } });
	pageB = (await r.json()).page?.uuid;
	check(!!pageA && !!pageB, 'two pages created', { pageA, pageB });

	/* Write a wikilink run A -> B. */
	r = await api(`${APP}/api/v1/pages/${pageA}/state`);
	const docA = (await r.json()).document;
	const textObj = docA.page.objects.find((o) => o.type === 'text' && !o.deleted);
	const blockId = textObj.data.blocks[0].blockId;
	const linkRun = { text: 'go to Beta', marks: {}, link: { href: `memocheck:page/${pageB}` } };
	r = await api(`${APP}/api/v1/pages/${pageA}/operations`, {
		method: 'POST',
		data: {
			batchUuid: crypto.randomUUID(), baseRevision: 0,
			ops: [{ opUuid: crypto.randomUUID(), type: 'text_blocks_upsert', objectUuid: textObj.uuid, blocks: [{ blockId, kind: 'paragraph', indent: 0, runs: [{ text: 'intro ', marks: {} }, linkRun] }] }],
		},
	});
	j = await r.json();
	check(j.success === true, 'link op applied', { status: r.status(), j });

	/* Index must have landed synchronously or via state reload; poll briefly. */
	let resolved = null;
	for (let i = 0; i < 5; i++) {
		r = await api(`${APP}/api/v1/links/${pageB}/resolve`);
		resolved = await r.json();
		if (resolved.state === 'ok') break;
		await new Promise((res) => setTimeout(res, 400));
	}
	check(resolved?.link?.state === 'ok' && typeof resolved.link.title === 'string', 'link target resolves ok with title', resolved);

	/* Backlinks on B include A (ref_idx path). */
	r = await api(`${APP}/api/v1/pages/${pageB}/backlinks`);
	j = await r.json();
	check(j.success === true && (j.backlinks || []).some((b) => b.uuid === pageA), 'backlinks includes source page A', j.backlinks);

	/* Rename B -> link still resolves by UUID (static display text). */
	r = await api(`${APP}/api/v1/pages/${pageB}/state`);
	const rev = (await r.json()).revision ?? 0;
	r = await api(`${APP}/api/v1/pages/${pageB}/operations`, {
		method: 'POST',
		data: { batchUuid: crypto.randomUUID(), baseRevision: rev, ops: [{ opUuid: crypto.randomUUID(), type: 'page_meta_update', title: 'Beta renamed ' + ts }] },
	});
	await r.json();
	r = await api(`${APP}/api/v1/links/${pageB}/resolve`);
	j = await r.json();
	check(j.link?.state === 'ok' && j.link.title === 'Beta renamed ' + ts, 'rename keeps UUID link resolvable', j);

	/* Picker finds pages cross-notebook by title. */
	r = await api(`${APP}/api/v1/pages/picker?q=` + encodeURIComponent('Beta renamed'));
	j = await r.json();
	check(j.success === true && (j.pages || []).some((p) => p.uuid === pageB), 'picker finds renamed page', j.pages);

	/* Other user cannot resolve our page (uniform broken, no leak). */
	r = await other.api(`${APP}/api/v1/links/${pageB}/resolve`);
	j = await r.json();
	check(j.link?.state === 'broken' && !j.link?.title, 'unreadable target renders as broken (no existence leak)', j);
	r = await other.api(`${APP}/api/v1/pages/picker?q=` + encodeURIComponent('Beta renamed'));
	j = await r.json();
	check(!(j.pages || []).some((p) => p.uuid === pageB), 'picker hides unreadable pages', j.pages);

	/* Daily note is idempotent (op-claim dedup). */
	r = await api(`${APP}/api/v1/daily`, { method: 'POST', data: {} });
	j = await r.json();
	const daily1 = j.page?.uuid || j.pageUuid;
	r = await api(`${APP}/api/v1/daily`, { method: 'POST', data: {} });
	j = await r.json();
	const daily2 = j.page?.uuid || j.pageUuid;
	check(!!daily1 && daily1 === daily2, 'daily note open is idempotent', { daily1, daily2 });

	/* Start page set + reflected in notebook listing. */
	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/startpage`, { method: 'POST', data: { pageUuid: pageA } });
	j = await r.json();
	check(j.success === true, 'start page set', { status: r.status(), j });
	r = await api(`${APP}/api/v1/notebooks`);
	j = await r.json();
	const nb = (j.notebooks || []).find((n) => n.uuid === nbUuid);
	check(nb?.startPageUuid === pageA, 'start page visible in notebook listing', { startPageUuid: nb?.startPageUuid });

	/* Delete B -> A's link becomes broken. */
	r = await api(`${APP}/api/v1/pages/${pageB}`, { method: 'DELETE' });
	await r.json();
	for (let i = 0; i < 5; i++) {
		r = await api(`${APP}/api/v1/links/${pageB}/resolve`);
		j = await r.json();
		if (j.link?.state === 'broken') break;
		await new Promise((res) => setTimeout(res, 400));
	}
	check(j.link?.state === 'broken' && !j.link?.title, 'deleted target renders broken without title', j);
} finally {
	/* Cleanup: delete notebook (pages cascade). */
	if (nbUuid) await api(`${APP}/api/v1/notebooks/${nbUuid}`, { method: 'DELETE' });
	await context.close();
	await other.context.close();
	await browser.close();
	process.exitCode = finish() ? 0 : 1;
}
