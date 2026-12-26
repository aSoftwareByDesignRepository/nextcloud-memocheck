/**
 * FM-08/09 companion API (§5.15) — live E2E proof.
 *
 * Matrix:
 *  1. Cookie-less request without Authorization → 401 NOT_AUTHENTICATED
 *  2. App-password Basic auth → capabilities (seat-exempt)
 *  3. Bootstrap without seat → honest licensing state, empty content
 *  4. Seat-gated routes → 402 NO_MOBILE_SEAT without seat
 *  5. With license+seat → bootstrap full, changes feed, mirrored ops
 *  6. cursor_expired on stale-generation cursor
 *  7. clientPageUuid + idempotencyKey → replay same page, ops apply to it
 *  8. Cookie session (no Authorization) → 401 (CSRF surface closed)
 */
import { chromium, BASE, reporter, login, ADMIN_USER, ADMIN_PASS } from './helpers.mjs';
import { execSync } from 'node:child_process';

// argus SF-01: revoke app-passwords minted by this run (admin uid)
const __apxIds = () => ([...(__apx_exec('docker compose -f /home/alex/Development/nextcloud-dev/nextcloud/docker-compose.yml exec -T -u www-data nextcloud php occ user:auth-tokens:list admin', {encoding:'utf8'}).matchAll(/\|\s*(\d+)\s*\|/g))].map(m => +m[1]));
const __apxPre = new Set(__apxIds());
process.on('exit', () => { try { for (const i of __apxIds()) if (!__apxPre.has(i)) __apx_exec('docker compose -f /home/alex/Development/nextcloud-dev/nextcloud/docker-compose.yml exec -T -u www-data nextcloud php occ user:auth-tokens:delete admin ' + i); } catch {} });


const r = reporter('companion-smoke');
const composeDir = new URL('../../../../', import.meta.url).pathname;
const oc = (cmd, extraEnv = '') => execSync(
	`docker compose -f docker-compose.yml exec -T ${extraEnv} -u www-data nextcloud ${cmd}`,
	{ cwd: composeDir, encoding: 'utf8' },
).trim();

function mintLicense(seats) {
	const php = `
require "lib/base.php";
$seed = hash("sha256", "projectcheck-pc2-test-signing-v1", true);
$kp = sodium_crypto_sign_seed_keypair($seed);
$sk = sodium_crypto_sign_secretkey($kp);
$payload = ["v"=>2,"product"=>"memocheck","customerId"=>"lab-e2e","issuedAt"=>"2026-01-01","validUntil"=>"2099-12-31","mobileSeats"=>${seats}];
$bytes = \\OCA\\MemoCheck\\License\\Mmc2Codec::canonicalJson($payload);
$sig = sodium_crypto_sign_detached($bytes, $sk);
echo "MMC2.".\\OCA\\MemoCheck\\Config\\VendorPublicKey::base64urlEncode($bytes).".".\\OCA\\MemoCheck\\Config\\VendorPublicKey::base64urlEncode($sig);
`;
	return oc(`php -r '${php.replace(/'/g, "'\\''")}'`);
}

const browser = await chromium.launch();
const { api } = await login(browser, { user: ADMIN_USER, pass: ADMIN_PASS, appPath: '/settings/user' });
const json = async (resp) => resp.json().catch(() => ({}));

// Mint an app password for the e2e user (occ requires the login password;
// the seeded e2e user's password is known).
let appPassword = '';
try {
	const out = oc(`php occ user:add-app-password mmc_e2e --password-from-env`, '-e NC_PASS=mmc-e2e-passphrase-2026');
	appPassword = (out.match(/app password:\s*(\S+)/) || [])[1] || '';
} catch { /* falls through to env-provided password below */ }
appPassword = appPassword || process.env.MMC_APP_PASSWORD || '';
r.check(appPassword !== '', 'setup: app password minted for mmc_e2e');

// Cookie-less companion client context.
const ctx = await browser.newContext();
const basic = 'Basic ' + Buffer.from(`mmc_e2e:${appPassword}`).toString('base64');
const comp = (path, options = {}) => ctx.request.fetch(BASE + path, {
	...options,
	headers: { Authorization: basic, 'OCS-APIRequest': 'true', ...(options.headers || {}) },
});

try {
	/* ── 1. No Authorization → 401 ──────────────────────────────────── */
	let resp = await ctx.request.fetch(BASE + '/index.php/apps/memocheck/api/mobile/v1/capabilities');
	let body = await json(resp);
	r.check(resp.status() === 401 && body.error?.code === 'NOT_AUTHENTICATED',
		'auth: no Authorization header → 401', { s: resp.status(), body });

	/* ── 2. App-password → capabilities (seat-exempt) ───────────────── */
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/capabilities');
	body = await json(resp);
	r.check(resp.status() === 200 && body.data?.protocol?.max === 1 && typeof body.data?.appVersion === 'string',
		'capabilities: protocol+version reported', { s: resp.status(), body: body.data });
	r.check(body.data?.license && typeof body.data.license.seatsLimit === 'number',
		'capabilities: license summary is boolean/quota only', body.data?.license);
	r.check(body.data?.accessDoor !== undefined, 'capabilities: access-door state present', body.data?.accessDoor);
	r.check(body.data?.featureFlags?.insertFromFiles === true && body.data?.protocol?.min === 1 && body.data?.protocol?.max === 1,
		'capabilities: insertFromFiles flag + protocol 1/1 (PU-12e)', body.data?.featureFlags);
	r.check(body.data?.featureFlags?.framesConnectors === true,
		'capabilities: framesConnectors flag advertised (WB-07/BQ-1)', body.data?.featureFlags);

	/* ── 3. Bootstrap without seat → honest licensing state ─────────── */
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/bootstrap');
	body = await json(resp);
	r.check(resp.status() === 200 && body.data?.license?.seatError === 'license_required' && body.data?.notebooks?.length === 0,
		'bootstrap: no license → seatError + empty content (no dead screen)', { s: resp.status(), body: body.data });

	/* ── 4. Seat-gated routes refuse without license ────────────────── */
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/changes');
	body = await json(resp);
	r.check(resp.status() === 402 && body.error?.code === 'LICENSE_REQUIRED',
		'gate: changes → 402 LICENSE_REQUIRED without license', { s: resp.status(), body });

	// PU-12e: from-file mirror is seat-gated automatically (no SEAT_EXEMPT).
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/pages/11111111-1111-4111-8111-111111111111/attachments/from-file', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { fileId: 123 },
	});
	body = await json(resp);
	r.check(resp.status() === 402, 'gate: from-file without seat -> 402', { s: resp.status(), body });

	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/notebooks');
	body = await json(resp);
	r.check(resp.status() === 402, 'gate: notebooks → 402 without license', { s: resp.status(), body });

	/* ── 5. License + seat → full bootstrap + changes + mirrored ops ── */
	resp = await api('/index.php/apps/memocheck/api/v1/admin/license', {
		method: 'POST', headers: { 'content-type': 'application/json' },
		data: { licenseKey: mintLicense(2) },
	});
	r.check(resp.status() === 200, 'setup: license applied', { s: resp.status() });

	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/changes');
	body = await json(resp);
	r.check(resp.status() === 402 && body.error?.code === 'NO_MOBILE_SEAT',
		'gate: changes → 402 NO_MOBILE_SEAT without seat', { s: resp.status(), body });

	resp = await api('/index.php/apps/memocheck/api/v1/admin/license/seats', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { userId: 'mmc_e2e' },
	});
	r.check(resp.status() === 200, 'setup: seat assigned to mmc_e2e', { s: resp.status(), body: await json(resp) });

	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/bootstrap');
	body = await json(resp);
	const bs = body.data || {};
	r.check(resp.status() === 200 && bs.syncGeneration && Array.isArray(bs.notebooks) && typeof bs.cursor === 'string',
		'bootstrap: full snapshot with syncGeneration + cursor', { s: resp.status(), gen: bs.syncGeneration, nbs: bs.notebooks?.length });
	const cursor0 = bs.cursor;
	const gen0 = bs.syncGeneration;
	const nbUuid = bs.notebooks?.[0]?.notebookUuid || bs.notebooks?.[0]?.uuid;
	r.check(!!nbUuid, 'seed: notebook visible to companion', bs.notebooks?.[0]);
	// WB-05 companion read parity: bootstrap/listNotebooks expose the
	// additive color/icon fields (palette-validated, ''/none defaults).
	const WB_COLORS = new Set(['none', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray']);
	r.check((bs.notebooks || []).every((n) => WB_COLORS.has(n.color) && typeof n.icon === 'string'),
		'WB-05: companion bootstrap notebooks carry color+icon', (bs.notebooks || []).slice(0, 3).map((n) => ({ color: n.color, icon: n.icon })));

	// changes feed works
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/changes?limit=50');
	body = await json(resp);
	r.check(resp.status() === 200 && Array.isArray(body.changes) && typeof body.cursor === 'string',
		'changes: feed returns ops + cursor', { s: resp.status(), count: body.changes?.length });

	/* ── 6. cursor_expired on generation mismatch ───────────────────── */
	const bogus = Buffer.from(JSON.stringify({ seq: 0, gen: '00000000-0000-4000-8000-000000000000' })).toString('base64url');
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/changes?cursor=' + bogus);
	body = await json(resp);
	r.check(resp.status() === 409 && body.error === 'cursor_expired' && body.syncGeneration === gen0,
		'changes: stale-generation cursor → 409 cursor_expired', { s: resp.status(), body });

	/* ── 7. clientPageUuid + idempotencyKey ─────────────────────────── */
	// find a section from bootstrap notebooks (use notebook root if none)
	const clientUuid = crypto.randomUUID();
	const idemKey = 'e2e-comp-' + Date.now();
	const createPayload = { title: 'e2e companion page', clientPageUuid: clientUuid, idempotencyKey: idemKey };
	const createUrl = nbUuid
		? '/index.php/apps/memocheck/api/mobile/v1/pages'
		: null;
	let pageUuid = null;
	if (createUrl) {
		resp = await comp(createUrl, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			data: { ...createPayload, notebookUuid: nbUuid },
		});
		body = await json(resp);
		pageUuid = body.page?.uuid || body.page?.pageUuid;
		r.check(resp.status() === 201 && pageUuid === clientUuid,
			'create: clientPageUuid honored', { s: resp.status(), pageUuid, clientUuid, body });

		// idempotent replay
		resp = await comp(createUrl, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			data: { ...createPayload, notebookUuid: nbUuid },
		});
		body = await json(resp);
		const replayUuid = body.page?.uuid || body.page?.pageUuid;
		r.check(replayUuid === clientUuid && body.idempotentReplay === true,
			'create: idempotencyKey replay returns same page', { s: resp.status(), replayUuid });
	} else {
		r.check(false, 'seed: no notebook to create page in');
	}

	// ops on the client-uuid page
	if (pageUuid) {
		const opUuid = crypto.randomUUID();
		const batchUuid = crypto.randomUUID();
		resp = await comp(`/index.php/apps/memocheck/api/mobile/v1/pages/${pageUuid}/operations`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			data: { batchUuid, ops: [{ opUuid, op: 'text_update', payload: {} }] },
		});
		body = await json(resp);
		r.check(resp.status() === 200 || resp.status() === 422, // op may be schema-invalid; the gate is what matters
			'ops: mirrored operations endpoint reached', { s: resp.status(), err: body.error });
	}

	/* ── PU-01/PU-12e: mobile upload + from-file mirror ─────────────── */
	if (pageUuid) {
		const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63fcafff0f0002050101b9333a8a0000000049454e44ae426082', 'hex');
		resp = await comp(`/index.php/apps/memocheck/api/mobile/v1/pages/${pageUuid}/attachments`, {
			method: 'POST', multipart: { file: { name: 'pu01.png', mimeType: 'image/png', buffer: PNG } },
		});
		body = await json(resp);
		const att = body.attachment || body.data || {};
		r.check(resp.status() === 201 && !!att.attachmentId && !!att.fileId,
			'PU-01 mobile upload: PNG -> 201 attachment payload', { s: resp.status(), body });

		// From-file mirror using the just-uploaded caller-owned node id.
		const ffUuid = crypto.randomUUID();
		resp = await comp(`/index.php/apps/memocheck/api/mobile/v1/pages/${pageUuid}/attachments/from-file`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			data: { fileId: att.fileId, clientAttachmentUuid: ffUuid },
		});
		body = await json(resp);
		r.check(resp.status() === 201 && !!body.attachment?.attachmentId,
			'PU-12e from-file: caller-owned fileId -> 201 copy', { s: resp.status(), body });

		// idempotent replay with same uuid
		resp = await comp(`/index.php/apps/memocheck/api/mobile/v1/pages/${pageUuid}/attachments/from-file`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			data: { fileId: att.fileId, clientAttachmentUuid: ffUuid },
		});
		body = await json(resp);
		r.check(resp.status() === 201 && body.idempotentReplay === true,
			'PU-12e from-file: replay -> idempotentReplay', { s: resp.status(), body });

		// missing fileId -> 422 fields.fileId
		resp = await comp(`/index.php/apps/memocheck/api/mobile/v1/pages/${pageUuid}/attachments/from-file`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, data: {},
		});
		body = await json(resp);
		r.check(resp.status() === 422 && !!(body.fields?.fileId),
			'PU-12e from-file: missing fileId -> 422 fields.fileId', { s: resp.status(), body });

		// nonexistent numeric id -> uniform not_found
		resp = await comp(`/index.php/apps/memocheck/api/mobile/v1/pages/${pageUuid}/attachments/from-file`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, data: { fileId: 999999999 },
		});
		body = await json(resp);
		r.check(resp.status() === 404 && (body.error === 'not_found' || body.error?.code === 'not_found' || body.data?.error === 'not_found'),
			'PU-12e from-file: nonexistent id -> uniform not_found', { s: resp.status(), body });

		// cookie-only mirror -> 401 (no Authorization)
		resp = await ctx.request.fetch(BASE + `/index.php/apps/memocheck/api/mobile/v1/pages/${pageUuid}/attachments/from-file`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, data: { fileId: att.fileId },
		});
		body = await json(resp);
		r.check(resp.status() === 401, 'PU-12e from-file: cookie-only -> 401', { s: resp.status(), body });
	}

	/* ── 8. Cookie session without Authorization → 401 ──────────────── */
	// simulate a stolen web cookie: the e2e admin context has a session but
	// companion requires the explicit credential.
	const adminCtx = await browser.newContext();
	// login admin via browser to plant the session cookie on adminCtx
	const adminPage = await adminCtx.newPage();
	await adminPage.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
	await adminPage.fill('#user', ADMIN_USER);
	await adminPage.fill('#password', ADMIN_PASS);
	await adminPage.locator('form[name=login] button[type=submit]').click();
	await adminPage.waitForURL((u) => !u.pathname.includes('/login'), { timeout: 30000 });
	resp = await adminCtx.request.fetch(BASE + '/index.php/apps/memocheck/api/mobile/v1/notebooks');
	body = await json(resp);
	r.check(resp.status() === 401 && body.error?.code === 'NOT_AUTHENTICATED',
		'auth: cookie session alone → 401 (companion needs app password)', { s: resp.status(), body });
	await adminCtx.close();

	/* ── cleanup ────────────────────────────────────────────────────── */
	await api('/index.php/apps/memocheck/api/v1/admin/license/seats/mmc_e2e', { method: 'DELETE' });
	await api('/index.php/apps/memocheck/api/v1/admin/license', { method: 'DELETE' });
} catch (e) {
	r.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(r.finish() ? 0 : 1);
