import { chromium, login, reporter, APP, OTHER_USER, OTHER_PASS } from './helpers.mjs';

const { check, finish } = reporter('fm12');
const browser = await chromium.launch();
const { api, context } = await login(browser);

let nb, pageUuid;
const r0 = await api(`${APP}/api/v1/notebooks`, { method: 'POST', data: { title: 'fm12 refcards', blueprint: 'second-brain' } });
nb = (await r0.json()).notebook.uuid;
const secs = (await (await api(`${APP}/api/v1/notebooks/${nb}/sections`)).json()).sections;
const pr = await api(`${APP}/api/v1/sections/${secs[0].uuid}/pages`, { method: 'POST', data: { title: 'card page' } });
pageUuid = (await pr.json()).page.uuid;

// 1-3: create ticketcheck-ticket card
const c = await api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: 'ticketcheck-ticket', foreignId: 'TCK-1042', displayLabel: 'Printer broken' } });
const cj = await c.json();
check(c.status() === 200 && cj.success === true, 'create returns success');
const canon = cj.canonical ? JSON.parse(cj.canonical) : {};
const obj = (canon.page?.objects || []).find(o => o.type === 'refcard' && !o.deleted);
check(!!obj, 'refcard object in doc');
check(typeof obj?.data?.urlSnapshot === 'string' && obj.data.urlSnapshot.startsWith('/'), 'server-built urlSnapshot is relative');
check(obj?.data?.linkedBy && obj.data.linkedBy.length > 0, 'linkedBy stamped');

// 5: state endpoint — ticketcheck enabled in dev → ok + well-formed url
const st = await api(`${APP}/api/v1/pages/${pageUuid}/refcards/${obj.uuid}/state`);
const stj = await st.json();
check(st.status() === 200 && stj.state?.state === 'ok' && /^\/[^\s]*ticketcheck\/tickets\/TCK-1042$/.test(stj.state?.url || '') && !(stj.state?.url || '').includes('//', 1), 'enabled sibling resolves ok + clean url');

// 6-8: validation failures
check((await api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: 'evil-type', foreignId: 'x', displayLabel: 'x' } })).status() === 422, 'unknown cardType → 422');
check((await api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: 'deck-card', foreignId: '../../../etc', displayLabel: 'x' } })).status() === 422, 'malformed foreignId → 422');
check((await api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: 'deck-card', foreignId: '1', displayLabel: '' } })).status() === 422, 'empty displayLabel → 422');

// 9: client-forged urlSnapshot rejected via raw ops path
const forged = await api(`${APP}/api/v1/pages/${pageUuid}/operations`, { method: 'POST', data: { batchUuid: crypto.randomUUID(), ops: [{ opUuid: crypto.randomUUID(), type: 'object_create', object: { uuid: crypto.randomUUID(), type: 'refcard', x: 0, y: 0, w: 280, h: 72, rotation: 0, z: 1, createdBy: 'u', updatedBy: 'u', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), deleted: false, data: { cardType: 'deck-card', foreignId: '1', displayLabel: 'forged', urlSnapshot: 'https://evil.example/x', linkedAt: new Date().toISOString(), linkedBy: 'u' } } }] } });
check(forged.status() !== 200, 'forged absolute urlSnapshot rejected');

// 10: missing object → 404
check((await api(`${APP}/api/v1/pages/${pageUuid}/refcards/${crypto.randomUUID()}/state`)).status() === 404, 'missing object state → 404');

// 11-12: sibling card types create + resolve without fatals
for (const [t, id, l] of [['calendar-event', 'ev1', 'Standup'], ['customercheck-company', 'c-9', 'ACME']]) {
	const rr = await api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: t, foreignId: id, displayLabel: l } });
	check(rr.status() === 200, `${t} create ok`);
}

// 12b: sibling state is uniform either way — deck absent → unavailable
// with NO url leak; deck present (dev container) → ok with a clean
// relative deck url. (Was hard-coded "absent", which fails wherever deck
// is enabled — the invariant is the uniform shape, not deck's absence.)
const dk = await api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: 'deck-card', foreignId: '42', displayLabel: 'Board card' } });
const dkCanon = JSON.parse((await dk.json()).canonical);
const dkObj = dkCanon.page.objects.find(o => o.type === 'refcard' && o.data.cardType === 'deck-card');
const dks = await api(`${APP}/api/v1/pages/${pageUuid}/refcards/${dkObj.uuid}/state`);
const dksj = await dks.json();
check(dks.status() === 200 && (dksj.state?.state === 'ok' || dksj.state?.state === 'unavailable')
	&& (dksj.state?.state === 'ok'
		? (typeof dksj.state?.url === 'string' && dksj.state.url.includes('deck') && !dksj.state.url.includes('//', 1))
		: dksj.state?.url === undefined),
	`deck-card state uniform (state=${dksj.state?.state})`);

// 13: page still loads — broken card never blocks editing
const pg = await api(`${APP}/api/v1/pages/${pageUuid}`);
check(pg.status() === 200, 'page loads with refcards');
const pgDoc = (await pg.json()).page.document;
const objects = pgDoc.page.objects.filter(o => o.type === 'refcard' && !o.deleted);
check(objects.length === 4, 'four cards persisted');

// 13b: server-side free-spot placement (owner report 2026-12-11): cards
// created without x/y must never stack at (40,40) on top of each other or
// of pre-existing objects, and z climbs (on top) instead of fixed z=1.
const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const others = pgDoc.page.objects.filter(o => !o.deleted && o.type !== 'refcard');
const buried = objects.some(c => others.some(o => overlaps(c, o)) || objects.some(o2 => o2 !== c && overlaps(c, o2)));
check(!buried, 'refcards land on a free spot (no overlap with existing objects or each other)', objects.map(o => [o.x, o.y, o.z]));
check(objects.every((o, i) => i === 0 || o.z > objects[i - 1].z), 'refcard z strictly climbs (maxZ+1, never fixed z=1)', objects.map(o => o.z));

// 13c: an explicit client spot is still honoured verbatim
const placed = await api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: 'ticketcheck-ticket', foreignId: 'TCK-777', displayLabel: 'Placed card', x: 999, y: 888 } });
const placedObj = (JSON.parse((await placed.json()).canonical).page.objects || []).find(o => o.data?.foreignId === 'TCK-777');
check(placed.status() === 200 && placedObj?.x === 999 && placedObj?.y === 888, 'explicit client x/y honoured', placedObj && [placedObj.x, placedObj.y]);

// 14: second user sees uniform-404 on foreign page
const b = await login(browser, { user: OTHER_USER, pass: OTHER_PASS });
const bs = await b.api(`${APP}/api/v1/pages/${pageUuid}/refcards`, { method: 'POST', data: { cardType: 'deck-card', foreignId: '1', displayLabel: 'x' } });
check(bs.status() === 404, 'other user create → 404');
await b.context.close();

await api(`${APP}/api/v1/notebooks/${nb}`, { method: 'DELETE' });
await context.close(); await browser.close();
finish();
