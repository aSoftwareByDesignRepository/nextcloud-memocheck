/**
 * Upstreamed gap cells (was /tmp/opencode/pu-gaps.mjs, 2026-12-11):
 * PU-07 tree/tile/list contextmenus, PU-04 due-picker write +
 * permission filter via /pages/picker, PU-12a cross-user uniform 404 +
 * copy-survives-source-delete.
 * Run: NC_BASE_URL=http://192.168.178.66:8081 node tests/e2e/pu-gaps-smoke.mjs
 */
import { chromium, login, reporter, stamp, APP, BASE, OTHER_USER, OTHER_PASS } from './helpers.mjs';
const { check, finish } = reporter('pu-gaps');
const ts = stamp();
const browser = await chromium.launch();
const j = async (api, path, opts = {}) => {
  const r = await api(APP + '/api/v1' + path, opts);
  const body = await r.json().catch(() => null);
  return { status: r.status(), body };
};
const fileIdOf = async (api, user, name) => {
  const p = await api('/remote.php/dav/files/' + user + '/' + name, {
    method: 'PROPFIND', headers: { Depth: '0', 'Content-Type': 'application/xml' },
    data: '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/></d:prop></d:propfind>',
  });
  return parseInt(((await p.text()).match(/<[^>]*fileid[^>]*>(\d+)<\/[^>]*fileid>/) || [])[1] || '0', 10);
};
try {
  const A = await login(browser);
  const page = A.page;
  const nb = await j(A.api, '/notebooks', { method: 'POST', data: { title: 'PU gap nb ' + ts, blueprint: 'blank' } });
  const nbUuid = nb.body?.notebook?.uuid;
  check(nb.status === 201 && !!nbUuid, 'setup: notebook created', { s: nb.status });
  let pageUuid = null;
  for (let a = 0; a < 6 && !pageUuid; a++) {
    const p = await j(A.api, '/pages', { method: 'POST', data: { notebookUuid: nbUuid, title: 'PU04 picker probe ' + ts } });
    if (p.status === 201) pageUuid = p.body?.page?.uuid;
    else await page.waitForTimeout(1500);
  }
  check(!!pageUuid, 'setup: page created (201)', { pageUuid });
  const title = 'PU04 picker probe ' + ts;
  // poll index-backed picker until fixture visible (async indexing)
  let indexed = false;
  for (let a = 0; a < 30 && !indexed; a++) {
    const s = await j(A.api, '/pages/picker?q=' + encodeURIComponent(title));
    indexed = (s.body?.pages || []).some((p) => p.uuid === pageUuid);
    if (!indexed) await page.waitForTimeout(5000);
  }
  check(indexed, 'setup: fixture visible in /pages/picker (index poll)', { pageUuid });

  /* PU-12a cross-user + delete-source */
  const B = await login(browser, { user: OTHER_USER, pass: OTHER_PASS });
  const bName = 'pu12a-foreign-' + ts + '.txt';
  const bPut = await B.api('/remote.php/dav/files/' + OTHER_USER + '/' + bName, {
    method: 'PUT', headers: { 'content-type': 'text/plain' }, data: Buffer.from('foreign-bytes'),
  });
  check([201, 204].includes(bPut.status()), 'PU-12a setup: foreign DAV PUT', { s: bPut.status() });
  const bFid = await fileIdOf(B.api, OTHER_USER, bName);
  await B.context.close();
  check(bFid > 0, 'PU-12a setup: foreign fileId resolved', { bFid });
  const cross = await j(A.api, '/pages/' + pageUuid + '/attachments/from-file', { method: 'POST', data: { fileId: bFid } });
  check(cross.status === 404 && cross.body?.error === 'not_found' && cross.body?.message === 'File not found.',
    'PU-12a: foreign-user fileId -> uniform File-not-found (page resolved)', cross);
  const ghost = await j(A.api, '/pages/' + pageUuid + '/attachments/from-file', { method: 'POST', data: { fileId: 987654321 } });
  check(ghost.status === cross.status && ghost.body?.error === cross.body?.error && ghost.body?.message === cross.body?.message,
    'PU-12a: foreign indistinguishable from nonexistent', { ghost: ghost.status, cross: cross.status });

  const aName = 'pu12a-own-' + ts + '.txt';
  await A.api('/remote.php/dav/files/mmc_e2e/' + aName, {
    method: 'PUT', headers: { 'content-type': 'text/plain' }, data: Buffer.from('own-copy-probe'),
  });
  const aFid = await fileIdOf(A.api, 'mmc_e2e', aName);
  const copy = await j(A.api, '/pages/' + pageUuid + '/attachments/from-file', { method: 'POST', data: { fileId: aFid } });
  check(copy.status === 201 && !!copy.body?.attachment?.attachmentId, 'PU-12a: own copy -> 201', { s: copy.status, err: copy.body?.error, msg: copy.body?.message });
  const attId = copy.body?.attachment?.attachmentId;
  if (attId) {
    const del = await A.api('/remote.php/dav/files/mmc_e2e/' + aName, { method: 'DELETE' });
    check([200, 204].includes(del.status()), 'PU-12a: source deleted after copy', { s: del.status() });
    const content = await A.api(APP + `/api/v1/pages/${pageUuid}/attachments/${attId}/content`);
    check(content.status() === 200 && (await content.text()) === 'own-copy-probe',
      'PU-12a: copied bytes survive source deletion (copy semantics)', { s: content.status() });
  }

  /* PU-04 permission filter via /pages/picker */
  const B2 = await login(browser, { user: OTHER_USER, pass: OTHER_PASS });
  const bnb = await j(B2.api, '/notebooks', { method: 'POST', data: { title: 'PU04 foreign nb ' + ts, blueprint: 'blank' } });
  let bPageUuid = null;
  for (let a = 0; a < 6 && !bPageUuid; a++) {
    const p = await j(B2.api, '/pages', { method: 'POST', data: { notebookUuid: bnb.body?.notebook?.uuid, title: 'PU04 foreign page ' + ts } });
    if (p.status === 201) bPageUuid = p.body?.page?.uuid;
    else await page.waitForTimeout(1500);
  }
  await B2.context.close();
  check(!!bPageUuid, 'PU-04 setup: foreign page created', { bPageUuid });
  const ownSearch = await j(A.api, '/pages/picker?q=' + encodeURIComponent(title) + '&writable=1');
  check((ownSearch.body?.pages || []).some((p) => p.uuid === pageUuid),
    'PU-04: writable picker search finds own page', { n: (ownSearch.body?.pages || []).length });
  const foreignSearch = await j(A.api, '/pages/picker?q=' + encodeURIComponent('PU04 foreign page ' + ts) + '&writable=1');
  check(!(foreignSearch.body?.pages || []).some((p) => p.uuid === bPageUuid),
    'PU-04: foreign page ABSENT from writable picker search', { n: (foreignSearch.body?.pages || []).length });

  /* PU-07 contextmenus: tile / tree / list row */
  const ctxMenu = async (selector) => page.evaluate((sel) => {
    const elx = document.querySelector(sel);
    if (!elx) return { found: false };
    const r = elx.getBoundingClientRect();
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 });
    elx.dispatchEvent(ev);
    const menu = document.querySelector('.mmc-menu-pop');
    return { found: true, prevented: ev.defaultPrevented === true, menuOpen: !!menu,
      items: menu ? [...menu.querySelectorAll('.mmc-menu-pop__item')].map((i) => i.textContent.trim()) : [],
      icons: menu ? menu.querySelectorAll('.mmc-menu-pop__item svg.mmc-icon').length : 0 };
  }, selector);
  await page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.mmc-note-tile', { timeout: 60000 });
  const tile = await ctxMenu('.mmc-note-tile');
  check(tile.found && tile.prevented && tile.menuOpen && tile.items.some((t) => /Open/i.test(t)) && tile.items.some((t) => /Copy link/i.test(t)) && tile.icons >= 2,
    'PU-07: contextmenu on notebook tile opens Open/Copy-link menu with icons', tile);
  await page.keyboard.press('Escape');
  const tree = await ctxMenu('.mmc-tree__row');
  check(tree.found && tree.prevented && tree.menuOpen && tree.items.some((t) => /Open/i.test(t)) && tree.items.some((t) => /Copy link/i.test(t)),
    'PU-07: contextmenu on tree row opens menu (nav listener)', tree);
  await page.keyboard.press('Escape');
  await page.goto(BASE + APP + '/notebook/' + nbUuid, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction((t) => [...document.querySelectorAll('.mmc-list-link')].some((x) => (x.textContent || '').includes(t)), title, { timeout: 60000 }).catch(() => {});
  const row = await ctxMenu('.mmc-list-link');
  check(row.found && row.prevented && row.menuOpen && row.items.some((t) => /Open/i.test(t)) && row.items.some((t) => /Copy link/i.test(t)) && row.icons >= 2,
    'PU-07: contextmenu on page-list row opens Open/Copy-link menu with icons', row);
  await page.keyboard.press('Escape');

  /* PU-04 picker UI writes due */
  await page.route('**/api/v1/upcoming', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [], skipped: 0 }) });
  });
  await page.goto(BASE + APP + '/upcoming', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#mmc-upcoming-add-due', { timeout: 90000 });
  await page.click('#mmc-upcoming-add-due');
  await page.waitForSelector('#mmc-due-q', { timeout: 30000 });
  await page.fill('#mmc-due-q', title);
  await page.waitForFunction(() => document.querySelectorAll('#mmc-due-list li, #mmc-due-list [role=option]').length >= 1, null, { timeout: 60000 }).catch(() => {});
  const resultCount = await page.locator('#mmc-due-list li, #mmc-due-list [role=option]').count();
  check(resultCount >= 1, 'PU-04: picker UI search lists fixture page (fixed /pages/picker route)', { resultCount });
  if (resultCount >= 1) {
    await page.locator('#mmc-due-list li, #mmc-due-list [role=option]').first().click();
    await page.fill('#mmc-due-date', '2027-01-15');
    await page.locator('dialog button', { hasText: 'Set due date' }).first().click();
    await page.waitForTimeout(3000);
  }
  await page.unroute('**/api/v1/upcoming').catch(() => {});
  const after = await j(A.api, '/pages/' + pageUuid);
  const due = after.body?.page?.document?.page?.properties?.due || after.body?.page?.properties?.due || after.body?.properties?.due;
  check(due === '2027-01-15', 'PU-04: picker confirm writes properties.due server-side', { due });
} catch (e) {
  check(false, 'exception: ' + e.message, { stack: String(e.stack || '').slice(0, 500) });
} finally {
  await browser.close();
}
process.exit(finish() ? 0 : 1);
