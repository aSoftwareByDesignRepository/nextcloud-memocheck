/**
 * Executable HTTP proof for FM-10 (templates + whole-notebook .mmx export)
 * and the FM-07 conflict-tray endpoint + FM-13 access-door API.
 *
 * Run:
 *   node nextcloud/apps/memocheck/tests/e2e/template-export-smoke.mjs
 */
import { APP, BASE, OTHER_PASS, OTHER_USER, chromium, login, reporter, stamp } from './helpers.mjs';

const { check, finish } = reporter('Template/export smoke');
const ts = stamp();
const browser = await chromium.launch({ headless: true });

try {
	const { api } = await login(browser);

	/* Fixture: notebook + section + page. */
	let r = await api(APP + '/api/v1/notebooks', { method: 'POST', data: { title: 'TPL Notebook ' + ts } });
	let j = await r.json();
	check(r.status() === 201 && !!j.notebook?.uuid, 'create notebook -> 201', { status: r.status(), j });
	const nbUuid = j.notebook.uuid;

	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/sections`, { method: 'POST', data: { title: 'S ' + ts } });
	j = await r.json();
	const sectionUuid = j.section?.uuid;
	check(r.status() === 201 && !!sectionUuid, 'create section -> 201', { status: r.status(), j });

	r = await api(`${APP}/api/v1/sections/${sectionUuid}/pages`, { method: 'POST', data: { title: 'TPL Page ' + ts } });
	j = await r.json();
	const pageUuid = j.page?.uuid;
	check(r.status() === 201 && !!pageUuid, 'create page -> 201', { status: r.status(), j });

	/* Template save: validation then success. */
	r = await api(`${APP}/api/v1/pages/${pageUuid}/template`, { method: 'POST', data: { title: '   ' } });
	j = await r.json();
	check(r.status() === 422 && j.success === false && j.error === 'invalid_title', 'template save empty title -> 422', { status: r.status(), j });

	r = await api(`${APP}/api/v1/pages/${pageUuid}/template`, { method: 'POST', data: { title: 'My Template ' + ts, includeEmbeddedAttachments: false } });
	j = await r.json();
	check(r.status() === 201 && j.success === true && !!j.template?.uuid && j.template.uuid !== pageUuid, 'template save -> 201, fresh uuid', { status: r.status(), j });
	const templateUuid = j.template?.uuid;

	r = await api(APP + '/api/v1/templates');
	j = await r.json();
	check(j.success === true && (j.templates || []).some((t) => t.uuid === templateUuid), 'listTemplates includes saved template', j.templates);

	/* Instantiate the template into a new page. */
	r = await api(`${APP}/api/v1/sections/${sectionUuid}/pages`, { method: 'POST', data: { title: 'From Template ' + ts, templateUuid } });
	j = await r.json();
	check(r.status() === 201 && !!j.page?.uuid && j.page.uuid !== templateUuid, 'instantiate template -> 201', { status: r.status(), j });
	const instUuid = j.page?.uuid;

	r = await api(`${APP}/api/v1/pages/${instUuid}/state`);
	j = await r.json();
	check(j.success === true && j.document?.page?.title === 'From Template ' + ts && j.document?.page?.uuid === instUuid, 'instantiated page has own uuid + requested title', { status: r.status(), title: j.document?.page?.title });

	/* Whole-notebook .mmx export: manifest + checksums verified. */
	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/export`, { method: 'POST' });
	j = await r.json();
	check(r.status() === 200 && j.success === true && j.filename?.endsWith('.mmx') && typeof j.base64 === 'string' && j.pages >= 2, 'notebook export -> 200 with zip payload', { status: r.status(), pages: j.pages, filename: j.filename });

	const zipBytes = Buffer.from(j.base64, 'base64');
	const tmpZip = `/tmp/mmc-export-${ts}.mmx`;
	const { writeFileSync } = await import('node:fs');
	writeFileSync(tmpZip, zipBytes);
	const { execSync } = await import('node:child_process');
	const listing = execSync(`python3 -c "import zipfile,sys; [print(n) for n in zipfile.ZipFile(sys.argv[1]).namelist()]" ${tmpZip}`).toString();
	check(listing.includes('manifest.json') && listing.includes(`pages/${pageUuid}.mmpage`) && listing.includes('markers/notebook.mmbook.json'), 'mmx zip contains manifest + pages + markers', listing.split('\n').slice(0, 8));

	const manifest = JSON.parse(execSync(`python3 -c "import zipfile,sys; print(zipfile.ZipFile(sys.argv[1]).read('manifest.json').decode())" ${tmpZip}`).toString());
	check(manifest.format === 'mmx' && manifest.notebook?.uuid === nbUuid && manifest.checksums?.[`pages/${pageUuid}.mmpage`]?.length === 64, 'manifest has format/notebook/sha256 checksums', { format: manifest.format, nb: manifest.notebook?.uuid });

	/* Conflict tray endpoint exists and returns the canonical shape. */
	r = await api(`${APP}/api/v1/pages/${pageUuid}/conflicts`);
	j = await r.json();
	check(r.status() === 200 && j.success === true && Array.isArray(j.conflicts), 'conflict tray endpoint returns array', { status: r.status(), j });

	/* Access-door API (FM-13): uniform 404 for non-app-admins, then the
	 * admin round trip with the platform admin account. */
	r = await api(APP + '/api/v1/admin/access');
	j = await r.json();
	check(r.status() === 404 && j.success === false && j.error === 'not_found', 'access door hidden from non-app-admins (uniform 404)', { status: r.status(), j });

	const adminLogin = await login(browser, { user: process.env.NC_E2E_ADMIN || 'admin', pass: process.env.NC_E2E_ADMIN_PASS || 'mmc-admin-pass-2026' });
	r = await adminLogin.api(APP + '/api/v1/admin/access');
	j = await r.json();
	check(r.status() === 200 && j.success === true && typeof j.accessDoor?.mode === 'string', 'admin GET access door returns mode', { status: r.status(), j });

	r = await adminLogin.api(APP + '/api/v1/admin/access', { method: 'PUT', data: { mode: 'restricted', allowedUserIds: ['mmc_e2e'], allowedGroupIds: [], appAdminUserIds: ['admin'] } });
	j = await r.json();
	check(r.status() === 200 && j.success === true && j.accessDoor?.mode === 'restricted', 'admin PUT restricted door -> 200', { status: r.status(), j });

	r = await api(APP + '/api/v1/bootstrap');
	j = await r.json();
	check(r.status() === 200 && j.success === true, 'allowed user still reaches the app under restricted door', { status: r.status(), j });

	/* A user NOT on the allowlist is denied with uniform 404 (no oracle). */
	/* Token via dashboard: the app's own index page already 404s for this
	 * user, so no OC.requestToken would render there. */
	const denied = await login(browser, { user: OTHER_USER, pass: OTHER_PASS, appPath: '/index.php/apps/dashboard/' });
	r = await denied.api(APP + '/api/v1/bootstrap');
	const deniedBody = await r.text();
	let deniedJson = null;
	try { deniedJson = JSON.parse(deniedBody); } catch { /* non-JSON surface */ }
	check(r.status() === 404 && deniedJson?.success === false && deniedJson?.error === 'not_found', 'non-allowed user denied by restricted door (uniform 404)', { status: r.status(), body: deniedBody.slice(0, 200) });
	const deniedPage = await denied.page.goto(BASE + APP + '/', { waitUntil: 'domcontentloaded' });
	check(deniedPage?.status() === 404, 'page surface also denies non-allowed user', { status: deniedPage?.status() });
	await denied.context.close();

	/* Restore open mode so later runs are unaffected. */
	r = await adminLogin.api(APP + '/api/v1/admin/access', { method: 'PUT', data: { mode: 'open', allowedUserIds: [], allowedGroupIds: [], appAdminUserIds: ['admin'] } });
	j = await r.json();
	check(r.status() === 200 && j.accessDoor?.mode === 'open', 'door restored to open', { status: r.status(), j });
	await adminLogin.context.close();
} finally {
	await browser.close();
}

process.exit(finish() ? 0 : 1);
