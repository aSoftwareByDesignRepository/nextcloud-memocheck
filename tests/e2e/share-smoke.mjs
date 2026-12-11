/**
 * Executable proof for SPEC FM-11: platform folder shares on notebook
 * roots, recipient discovery across shared mounts, role enforcement
 * (viewer/editor), public-link rejection, and uniform 404 on revoke.
 *
 * Run: node nextcloud/apps/memocheck/tests/e2e/share-smoke.mjs
 */
import { APP, OTHER_PASS, OTHER_USER, chromium, login, reporter, stamp } from './helpers.mjs';

const { check, finish } = reporter('Share smoke');
const ts = stamp();
const browser = await chromium.launch({ headless: true });

try {
	const a = await login(browser);
	const b = await login(browser, { user: OTHER_USER, pass: OTHER_PASS });

	/* Owner creates a notebook with a section. */
	let r = await a.api(APP + '/api/v1/notebooks', { method: 'POST', data: { title: 'Share Probe ' + ts } });
	let j = await r.json();
	check(r.status() === 201 && j.notebook?.uuid, 'owner creates notebook', { status: r.status() });
	const nbUuid = j.notebook.uuid;
	r = await a.api(`${APP}/api/v1/notebooks/${nbUuid}/sections`, { method: 'POST', data: { title: 'S' } });
	j = await r.json();
	const sectionUuid = j.section?.uuid;

	/* Recipient cannot see it before sharing (uniform 404/oracle guard). */
	r = await b.api(APP + '/api/v1/notebooks');
	j = await r.json();
	check(!(j.notebooks || []).some((n) => n.uuid === nbUuid), 'recipient does not list unshared notebook', j.notebooks?.length);
	r = await b.api(`${APP}/api/v1/notebooks/${nbUuid}/sections`);
	j = await r.json();
	check((j.sections || []).length === 0 || j.success === false, 'recipient gets no sections pre-share', j);

	/* Public/anonymous link rejected with `unsupported` (v1 scope fence). */
	r = await a.api(`${APP}/api/v1/notebooks/${nbUuid}/shares`, { method: 'POST', data: { shareType: 'link' } });
	j = await r.json();
	check(j.error === 'unsupported' && r.status() === 422, 'public link share rejected as unsupported', { status: r.status(), j });

	/* Viewer share. */
	r = await a.api(`${APP}/api/v1/notebooks/${nbUuid}/shares`, { method: 'POST', data: { shareType: 'user', target: OTHER_USER, role: 'viewer' } });
	j = await r.json();
	check(r.status() === 201 && j.share?.role === 'viewer' && j.share?.target === OTHER_USER, 'owner creates viewer share', { status: r.status(), j });
	const viewerShareId = j.share?.id;

	r = await a.api(`${APP}/api/v1/notebooks/${nbUuid}/shares`);
	j = await r.json();
	check((j.shares || []).some((s) => s.target === OTHER_USER && s.role === 'viewer'), 'share list shows viewer recipient', j.shares);

	/* Recipient discovers the mounted notebook via tree-wide scan. */
	r = await b.api(APP + '/api/v1/notebooks');
	j = await r.json();
	const shared = (j.notebooks || []).find((n) => n.uuid === nbUuid);
	check(!!shared && shared.role === 'viewer' && shared.owner !== null, 'recipient discovers shared notebook with viewer role', shared);

	/* Viewer read access; write blocked with read_only. */
	r = await b.api(`${APP}/api/v1/notebooks/${nbUuid}/sections`);
	j = await r.json();
	check((j.sections || []).some((s) => s.uuid === sectionUuid), 'viewer lists shared notebook sections', j);
	r = await b.api(`${APP}/api/v1/sections/${sectionUuid}/pages`, { method: 'POST', data: { title: 'Blocked ' + ts } });
	j = await r.json();
	check(r.status() === 403 && j.error === 'read_only', 'viewer create page blocked with read_only', { status: r.status(), j });
	r = await b.api(`${APP}/api/v1/notebooks/${nbUuid}/shares`, { method: 'POST', data: { shareType: 'user', target: 'nobody' } });
	j = await r.json();
	check(r.status() === 403 && j.error === 'read_only', 'viewer cannot reshare without share permission', { status: r.status(), j });

	/* Upgrade to editor: replace share, recipient can create a page. */
	r = await a.api(`${APP}/api/v1/notebooks/${nbUuid}/shares/${viewerShareId}`, { method: 'DELETE' });
	j = await r.json();
	check(j.success === true, 'owner removes viewer share', j);
	r = await a.api(`${APP}/api/v1/notebooks/${nbUuid}/shares`, { method: 'POST', data: { shareType: 'user', target: OTHER_USER, role: 'editor' } });
	j = await r.json();
	check(r.status() === 201 && j.share?.role === 'editor', 'owner creates editor share', { status: r.status(), j });
	const editorShareId = j.share?.id;

	r = await b.api(`${APP}/api/v1/sections/${sectionUuid}/pages`, { method: 'POST', data: { title: 'Recipient page ' + ts } });
	j = await r.json();
	check(r.status() === 201 && j.page?.uuid, 'editor creates page inside shared mount', { status: r.status(), j });
	const pageUuid = j.page?.uuid;

	r = await b.api(`${APP}/api/v1/pages/${pageUuid}`);
	j = await r.json();
	check(j.success === true && j.page?.document?.page?.title === 'Recipient page ' + ts, 'editor reads own page in shared mount', j);

	/* Owner sees the recipient-created page too (same canonical file). */
	r = await a.api(`${APP}/api/v1/pages/${pageUuid}`);
	j = await r.json();
	check(j.success === true, 'owner reads recipient-created page', { status: r.status() });

	/* Revoke: recipient loses all visibility uniformly. */
	r = await a.api(`${APP}/api/v1/notebooks/${nbUuid}/shares/${editorShareId}`, { method: 'DELETE' });
	j = await r.json();
	check(j.success === true, 'owner revokes editor share', j);
	r = await b.api(APP + '/api/v1/notebooks');
	j = await r.json();
	check(!(j.notebooks || []).some((n) => n.uuid === nbUuid), 'revoked notebook disappears from recipient list', j.notebooks?.length);
	r = await b.api(`${APP}/api/v1/pages/${pageUuid}`);
	j = await r.json();
	check(r.status() === 404 && j.error === 'not_found', 'revoked page -> uniform 404', { status: r.status(), j });
	r = await b.api(`${APP}/api/v1/notebooks/${nbUuid}/sections`);
	j = await r.json();
	check((j.sections || []).length === 0 || j.success === false, 'revoked notebook sections unavailable', j);

	await b.context.close();
	await a.context.close();
} finally {
	await browser.close();
}

process.exit(finish() ? 0 : 1);
