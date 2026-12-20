/**
 * FM-16 agent (MCP) surface — live E2E proof.
 *
 * Matrix:
 *  1. Admin mints a scoped agent token via POST /agent/v1/tokens
 *  2. Read tools (notebooks/pages/search/read/backlinks) work with X-MemoCheck-Agent
 *  3. Scope denial: a read-only token is refused on a write tool
 *  4. Confirm gate: risk≥2 write requires confirm=true
 *  5. clientRequestId idempotent replay returns the same result, not a dup
 *  6. Audit rows are written for allowed + denied calls
 *  7. Seat gate: token dies when the owner's license seat is revoked
 */
import { APP, chromium, BASE, reporter, login, ADMIN_USER, ADMIN_PASS } from './helpers.mjs';
import { execSync } from 'node:child_process';

const r = reporter('agent-smoke');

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
	const composeDir = new URL('../../../../', import.meta.url).pathname;
	return execSync(
		`docker compose -f docker-compose.yml exec -T -u www-data nextcloud php -r '${php.replace(/'/g, "'\\''")}'`,
		{ cwd: composeDir, encoding: 'utf8' },
	).trim();
}

const browser = await chromium.launch();
// Token-admin surfaces (mint/policy/audit/webhooks) are session+CSRF only.
const { api } = await login(browser, { user: ADMIN_USER, pass: ADMIN_PASS, appPath: '/settings/user' });
// Tool surfaces are #[PublicPage]+#[NoCSRFRequired] agent-header auth — a real
// agent has no session cookie, so tool calls go through a cookie-less context.
const agentCtx = await browser.newContext();

const json = async (resp) => resp.json().catch(() => ({}));
const agent = (path, options = {}) => agentCtx.request.fetch(BASE + path, options);

try {
	/* ── 0. License + seat precondition (agent gate needs both) ─────── */
	let resp = await api('/index.php/apps/memocheck/api/v1/admin/license', {
		method: 'POST', headers: { 'content-type': 'application/json' },
		data: { licenseKey: mintLicense(2) },
	});
	r.check(resp.status() === 200, 'setup: license applied', { s: resp.status() });

	resp = await api('/index.php/apps/memocheck/api/v1/admin/license/seats', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { userId: ADMIN_USER },
	});
	r.check(resp.status() === 200, 'setup: admin seat assigned', { s: resp.status() });

	/* ── 1. Mint an act-preset agent token ──────────────────────────── */
	resp = await api('/index.php/apps/memocheck/agent/v1/tokens', {
		method: 'POST', headers: { 'content-type': 'application/json' },
		data: { label: 'e2e-agent-' + Date.now(), preset: 'act' },
	});
	const mintBody = await json(resp);
	const TOKEN = mintBody.secret;
	r.check(resp.status() === 201 && typeof TOKEN === 'string', 'mint: act-scope token issued', { s: resp.status() });
	const AG = { 'X-MemoCheck-Agent': TOKEN };

	/* ── 2. Read tools ──────────────────────────────────────────────── */
	resp = await agent('/index.php/apps/memocheck/agent/v1/manifest', { headers: AG });
	const manifestBody = await json(resp);
	const manifestTools = manifestBody.manifest?.tools || [];
	r.check(resp.status() === 200 && Array.isArray(manifestTools) && manifestTools.length >= 9,
		'manifest: ≥9 tools declared', { s: resp.status(), count: manifestTools.length });

	resp = await agent('/index.php/apps/memocheck/agent/v1/tools/notebooks', { headers: AG });
	const nbBody = await json(resp);
	r.check(resp.status() === 200 && Array.isArray(nbBody.notebooks), 'tools: list notebooks', { s: resp.status(), body: nbBody });
	let nbUuid = nbBody.notebooks?.[0]?.notebookUuid || nbBody.notebooks?.[0]?.uuid;
	if (!nbUuid) {
		// Fresh admin account has no notebook yet: seed one through the ordinary web API.
		resp = await api(APP + '/api/v1/notebooks', { method: 'POST', headers: { 'content-type': 'application/json' }, data: { title: 'e2e agent seed ' + Date.now(), blueprint: 'blank' } });
		const seeded = await json(resp);
		nbUuid = seeded.notebook?.uuid || seeded.notebookUuid || '';
	}
	r.check(!!nbUuid, 'seed: a notebook exists for tool calls', nbBody.notebooks?.[0]);

	resp = await agent('/index.php/apps/memocheck/agent/v1/tools/pages?notebookUuid=' + nbUuid, { headers: AG });
	const pgBody = await json(resp);
	r.check(resp.status() === 200 && Array.isArray(pgBody.pages), 'tools: list pages', { s: resp.status() });
	let pageUuid = pgBody.pages?.[0]?.pageUuid || pgBody.pages?.[0]?.uuid;

	if (!pageUuid && nbUuid) {
		// no pages yet — create one via the agent itself
		resp = await agent('/index.php/apps/memocheck/agent/v1/tools/pages', {
			method: 'POST', headers: AG,
			data: { notebookUuid: nbUuid, title: 'e2e agent seed ' + Date.now(), confirm: true },
		});
		const c = await json(resp);
		pageUuid = c.pageUuid || c.page?.pageUuid || c.page?.uuid;
		r.check(resp.status() === 200 && !!pageUuid, 'seed: agent created a page', { s: resp.status(), body: c });
	}

	if (pageUuid) {
		resp = await agent('/index.php/apps/memocheck/agent/v1/tools/pages/' + pageUuid, { headers: AG });
		r.check(resp.status() === 200, 'tools: read page', { s: resp.status() });
		resp = await agent('/index.php/apps/memocheck/agent/v1/tools/pages/' + pageUuid + '/backlinks', { headers: AG });
		r.check(resp.status() === 200, 'tools: list backlinks', { s: resp.status() });
		resp = await agent('/index.php/apps/memocheck/agent/v1/tools/search?q=e2e', { headers: AG });
		r.check(resp.status() === 200, 'tools: search pages', { s: resp.status() });
	} else {
		r.check(false, 'seed: no pageUuid available');
	}

	/* ── 3. Scope denial — read-only token refused on write ─────────── */
	resp = await api('/index.php/apps/memocheck/agent/v1/tokens', {
		method: 'POST', headers: { 'content-type': 'application/json' },
		data: { label: 'e2e-ro-' + Date.now(), preset: 'read' },
	});
	const roBody = await json(resp);
	const roToken = roBody.secret;
	r.check(resp.status() === 201 && !!roToken, 'mint: read-preset token issued', { s: resp.status(), body: roBody });

	resp = await agent('/index.php/apps/memocheck/agent/v1/tools/pages', {
		method: 'POST', headers: { 'X-MemoCheck-Agent': roToken },
		data: { notebookUuid: nbUuid, title: 'should-fail', confirm: true },
	});
	const roWriteBody = await json(resp);
	r.check(resp.status() === 403 && roWriteBody.error?.code === 'agent_scope_denied',
		'scope: read token denied on write', { s: resp.status(), body: roWriteBody });

	/* ── 4. Confirm gate — risk≥2 write needs confirm=true ──────────── */
	// mmc_update_page_meta is risk-2/confirm-required; capture is risk-1 append-only.
	resp = await agent(`/index.php/apps/memocheck/agent/v1/tools/pages/${pageUuid}/meta`, {
		method: 'POST', headers: AG,
		data: { title: 'e2e retitle without confirm' },
	});
	const ncBody = await json(resp);
	r.check(resp.status() === 422 && ncBody.error?.code === 'confirmation_required',
		'confirm: risk≥2 refused without confirm', { s: resp.status(), body: ncBody });

	resp = await agent(`/index.php/apps/memocheck/agent/v1/tools/pages/${pageUuid}/meta`, {
		method: 'POST', headers: AG,
		data: { title: 'e2e retitle with confirm', confirm: true },
	});
	r.check(resp.status() === 200, 'confirm: risk≥2 succeeds with confirm=true', { s: resp.status(), body: await json(resp) });

	/* ── 5. clientRequestId idempotent replay ───────────────────────── */
	const reqId = 'e2e-idem-' + Date.now();
	resp = await agent('/index.php/apps/memocheck/agent/v1/tools/pages', {
		method: 'POST', headers: AG,
		data: { notebookUuid: nbUuid, title: 'e2e idempotent ' + reqId, confirm: true, clientRequestId: reqId },
	});
	const c1 = await json(resp);
	const s1 = resp.status();
	resp = await agent('/index.php/apps/memocheck/agent/v1/tools/pages', {
		method: 'POST', headers: AG,
		data: { notebookUuid: nbUuid, title: 'e2e idempotent ' + reqId, confirm: true, clientRequestId: reqId },
	});
	const c2 = await json(resp);
	const u1 = c1.pageUuid || c1.page?.pageUuid || c1.page?.uuid;
	const u2 = c2.pageUuid || c2.page?.pageUuid || c2.page?.uuid;
	r.check(s1 === 200 && resp.status() === 200 && u1 === u2 && !!u1,
		'idempotency: replay returns same pageUuid', { s1, s2: resp.status(), u1, u2, c2 });

	/* ── 6. Audit rows for allowed + denied calls ───────────────────── */
	resp = await api('/index.php/apps/memocheck/agent/v1/audit');
	const auditBody = await json(resp);
	const rows = auditBody.audit || auditBody.rows || auditBody.entries || [];
	const results = rows.map((row) => row.result);
	const hasAllowed = results.some((x) => x === 'allowed' || x === 'ok' || x === 'success');
	const hasDenied = results.some((x) => x === 'denied');
	r.check(resp.status() === 200 && hasAllowed && hasDenied,
		'audit: allowed + denied rows recorded', { s: resp.status(), count: rows.length, results: results.slice(0, 10) });

	/* ── 7. Seat gate — revoke seat → token dies ────────────────────── */
	resp = await api(`/index.php/apps/memocheck/api/v1/admin/license/seats/${ADMIN_USER}`, { method: 'DELETE' });
	r.check(resp.status() === 200, 'seat: admin seat revoked', { s: resp.status() });

	resp = await agent('/index.php/apps/memocheck/agent/v1/tools/notebooks', { headers: AG });
	const deadBody = await json(resp);
	r.check(resp.status() === 403 && deadBody.error?.code === 'agent_seat_revoked',
		'seat: revoked seat kills token', { s: resp.status(), body: deadBody });

	/* ── cleanup ────────────────────────────────────────────────────── */
	if (mintBody.token?.id) await api(`/index.php/apps/memocheck/agent/v1/tokens/${mintBody.token.id}/revoke`, { method: 'POST' });
	if (roBody.token?.id) await api(`/index.php/apps/memocheck/agent/v1/tokens/${roBody.token.id}/revoke`, { method: 'POST' });
	// restore the pre-test state: no seats assigned, no license stored
	await api(`/index.php/apps/memocheck/api/v1/admin/license/seats/${ADMIN_USER}`, { method: 'DELETE' });
	await api('/index.php/apps/memocheck/api/v1/admin/license', { method: 'DELETE' });
} catch (e) {
	r.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(r.finish() ? 0 : 1);
