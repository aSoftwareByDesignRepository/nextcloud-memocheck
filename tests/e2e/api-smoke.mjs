/**
 * Executable HTTP contract proof for SPEC §5.15 and FM-01/06/07/10/14.
 *
 * Run:
 *   node nextcloud/apps/memocheck/tests/e2e/api-smoke.mjs
 *
 * Covers: canonical error envelope + statuses, notebook/section/page creation
 * from the spec surfaces, MMD1 state, operation idempotency + stale conflict,
 * versions/search/export, multipart attachment + binary stream + dangerous-type
 * rejection, uniform 404 for unknown ids and for another user's page, bootstrap.
 */
import { APP, BASE, OTHER_PASS, OTHER_USER, chromium, login, reporter, stamp } from './helpers.mjs';

const { check, finish } = reporter('API smoke');
const ts = stamp();
const browser = await chromium.launch({ headless: true });

try {
	const { api, context, page, token } = await login(browser);

	/* Canonical validation envelope. */
	let r = await api(APP + '/api/v1/notebooks', { method: 'POST', data: { title: '   ' } });
	let j = await r.json();
	check(r.status() === 422 && j.success === false && j.error === 'invalid_title', 'invalid notebook title -> 422 canonical envelope', { status: r.status(), j });

	/* Create a blueprint notebook, then a page through the section surface. */
	r = await api(APP + '/api/v1/notebooks', { method: 'POST', data: { title: 'API Notebook ' + ts, blueprint: 'second-brain' } });
	j = await r.json();
	check(r.status() === 201 && j.success === true && !!j.notebook?.uuid, 'create notebook -> 201', { status: r.status(), j });
	const nbUuid = j.notebook.uuid;

	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/sections`);
	j = await r.json();
	const section = (j.sections || [])[0];
	check(!!section, 'list sections returns blueprint section', j.sections);

	r = await api(`${APP}/api/v1/sections/${section.uuid}/pages`, { method: 'POST', data: { title: 'API Page ' + ts } });
	j = await r.json();
	check(r.status() === 201 && j.success === true && !!j.page?.uuid, 'create page in section -> 201', { status: r.status(), j });
	const pageUuid = j.page.uuid;

	/* Full canonical document. */
	r = await api(`${APP}/api/v1/pages/${pageUuid}/state`);
	j = await r.json();
	check(j.success === true && j.document?.format === 'mmpage' && j.syncGeneration, 'state returns canonical document + syncGeneration', { status: r.status() });

	const textObject = j.document.page.objects.find((o) => o.type === 'text' && !o.deleted);
	const ops = [
		{ opUuid: crypto.randomUUID(), type: 'page_meta_update', title: 'API Page renamed ' + ts, tags: ['api', 'Probe'] },
		{ opUuid: crypto.randomUUID(), type: 'text_blocks_upsert', objectUuid: textObject.uuid, blocks: [{ blockId: textObject.data.blocks[1].blockId, kind: 'paragraph', indent: 0, runs: [{ text: 'API proof ' + ts, marks: {} }] }] },
	];

	/* Exactly-once batch. */
	const batchUuid = crypto.randomUUID();
	r = await api(`${APP}/api/v1/pages/${pageUuid}/operations`, { method: 'POST', data: { batchUuid, baseRevision: 0, ops } });
	j = await r.json();
	check(j.success === true && j.revision === 1 && j.applied === 2, 'operations applied at revision 1', { status: r.status(), keys: Object.keys(j) });

	r = await api(`${APP}/api/v1/pages/${pageUuid}/operations`, { method: 'POST', data: { batchUuid, baseRevision: 0, ops } });
	j = await r.json();
	check(j.success === true && j.revision === 1, 'operation replay returns the original revision', { status: r.status(), j });

	/* Stale base: overlapping scalar field (both sides changed title) must
	 * merge into a reported conflict that keeps the stored value — never a
	 * silent overwrite (FM-07 merge matrix rule 5). */
	r = await api(`${APP}/api/v1/pages/${pageUuid}/operations`, { method: 'POST', data: { batchUuid: crypto.randomUUID(), baseRevision: 0, ops: [{ opUuid: crypto.randomUUID(), type: 'page_meta_update', title: 'stale-title-must-not-win' }] } });
	j = await r.json();
	const titleConflict = (j.conflicts || []).some((c) => c.field === 'title');
	check(
		j.success === true && j.merged === true && titleConflict && !String(j.canonical || '').includes('stale-title-must-not-win'),
		'stale base -> merged conflict, stored title wins',
		{ status: r.status(), merged: j.merged, conflicts: j.conflicts },
	);

	/* Versions, search, export. */
	r = await api(`${APP}/api/v1/pages/${pageUuid}/versions`);
	j = await r.json();
	check(Array.isArray(j.versions), 'versions list returns an array', j);

	r = await api(`${APP}/api/v1/search?q=${encodeURIComponent('API proof ' + ts)}`);
	j = await r.json();
	check((j.results || []).some((row) => row.uuid === pageUuid), 'search finds the edited page', j);

	r = await api(`${APP}/api/v1/pages/${pageUuid}/export.md`);
	j = await r.json();
	check(String(j.markdown || '').includes('API proof ' + ts), 'markdown export includes body', { status: r.status() });

	/* Attachments: upload, binary stream, dangerous type. */
	const buffer = Buffer.from('attachment bytes ' + ts);
	r = await api(`${APP}/api/v1/pages/${pageUuid}/attachments`, { method: 'POST', multipart: { file: { name: 'proof.txt', mimeType: 'text/plain', buffer } } });
	j = await r.json();
	check(r.status() === 201 && j.success === true && !!j.attachment?.attachmentId, 'multipart attachment upload -> 201', { status: r.status(), j });
	const attachmentId = j.attachment.attachmentId;

	r = await api(`${APP}/api/v1/pages/${pageUuid}/attachments/${attachmentId}/content`);
	const body = await r.text();
	check(
		r.status() === 200 && body.includes('attachment bytes ' + ts) && r.headers()['x-content-type-options'] === 'nosniff',
		'attachment content streams bytes with nosniff',
		{ status: r.status(), ct: r.headers()['content-type'], body: body.slice(0, 40) },
	);

	r = await api(`${APP}/api/v1/pages/${pageUuid}/attachments`, { method: 'POST', multipart: { file: { name: 'evil.php', mimeType: 'text/plain', buffer: Buffer.from('<?php echo 1;') } } });
	j = await r.json();
	check(r.status() === 422 && j.error === 'invalid_file_type', 'dangerous attachment rejected', { status: r.status(), j });

	/* Linked Files reference: create a real Files node, link it, re-check
	 * access, then revoke it and prove the unavailable state leaks no metadata. */
	const uid = await page.evaluate(() => OC.getCurrentUser().uid);
	const linkName = 'mmc-link-' + ts + '.txt';
	const davUrl = `${BASE}/remote.php/dav/files/${encodeURIComponent(uid)}/${encodeURIComponent(linkName)}`;
	const davHeaders = { requesttoken: token, 'Content-Type': 'text/plain' };
	let dav = await context.request.fetch(davUrl, { method: 'PUT', headers: davHeaders, data: 'linked payload ' + ts });
	check(dav.status() >= 200 && dav.status() < 300, 'WebDAV original created for link test', { status: dav.status() });
	const propfind = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><oc:fileid/><d:getcontentlength/></d:prop></d:propfind>';
	dav = await context.request.fetch(davUrl, { method: 'PROPFIND', headers: { ...davHeaders, Depth: '0', 'Content-Type': 'application/xml' }, data: propfind });
	const propXml = await dav.text();
	const fileIdMatch = propXml.match(/<oc:fileid[^>]*>(\d+)<\/oc:fileid>/);
	const linkedFileId = fileIdMatch ? Number(fileIdMatch[1]) : 0;
	check(dav.status() === 207 && linkedFileId > 0, 'WebDAV PROPFIND resolves numeric file id', { status: dav.status(), fileId: linkedFileId });

	r = await api(`${APP}/api/v1/pages/${pageUuid}/file-links`, { method: 'POST', data: { fileId: linkedFileId } });
	j = await r.json();
	check(r.status() === 200 && j.success === true && j.object?.data?.linkedFileId === linkedFileId, 'link original file creates a file object', { status: r.status(), j });
	const linkedObjectUuid = j.objectUuid;

	r = await api(`${APP}/api/v1/pages/${pageUuid}/file-links/${linkedObjectUuid}`);
	j = await r.json();
	check(j.success === true && j.available === true && j.displayName === linkName, 'file link resolves while access exists', { status: r.status(), j });

	dav = await context.request.fetch(davUrl, { method: 'DELETE', headers: { requesttoken: token } });
	check(dav.status() >= 200 && dav.status() < 300, 'WebDAV original deleted to revoke link', { status: dav.status() });
	r = await api(`${APP}/api/v1/pages/${pageUuid}/file-links/${linkedObjectUuid}`);
	j = await r.json();
	check(
		j.success === true && j.available === false && j.reason === 'unavailable' && j.displayName === undefined && j.mime === undefined,
		'revoked link is unavailable without metadata leak',
		{ status: r.status(), j },
	);

	/* Uniform 404: unknown id and another user's page. */
	r = await api(`${APP}/api/v1/pages/00000000-0000-4000-8000-000000000000`);
	j = await r.json();
	check(r.status() === 404 && j.error === 'not_found', 'unknown page -> uniform 404 JSON', { status: r.status(), j });

	const other = await login(browser, { user: OTHER_USER, pass: OTHER_PASS });
	r = await other.api(`${APP}/api/v1/pages/${pageUuid}`);
	j = await r.json().catch(() => ({}));
	check(r.status() === 404, 'another user gets uniform 404 (no existence leak)', { status: r.status(), j });
	await other.context.close();

	/* Bootstrap contract. */
	r = await api(APP + '/api/v1/bootstrap');
	j = await r.json();
	check(j.success === true && !!j.data?.syncGeneration && Array.isArray(j.data?.notebooks), 'bootstrap returns syncGeneration + notebooks', { status: r.status() });
} finally {
	await browser.close();
}

process.exit(finish() ? 0 : 1);
