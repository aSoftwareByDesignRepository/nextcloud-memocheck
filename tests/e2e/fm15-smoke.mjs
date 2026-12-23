/* FM-15 AI gauntlet smoke: every rung fails closed with a stable code and
 * nothing reaches the provider queue. Verifiable in dev (no providers
 * installed): master off → ai_disabled → ack → feature flag → seat →
 * provider_unavailable; job-table stays empty; schema is digest-only. */
import { execSync } from 'node:child_process';
import { chromium, BASE, login, reporter, stamp, APP, ADMIN_USER, ADMIN_PASS } from './helpers.mjs';

const { check, finish } = reporter('fm15-smoke');
const composeDir = new URL('../../../../', import.meta.url).pathname;
const occ = (cmd) => execSync(`docker compose -f docker-compose.yml exec -T -u www-data nextcloud ${cmd}`, { cwd: composeDir, encoding: 'utf8' });
const setCfg = (k, v) => occ(`php occ config:app:set memocheck ${k} --value=${v}`);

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
	return occ(`php -r '${php.replace(/'/g, "'\\''")}'`).trim();
}

const jobRows = () => parseInt(occ(`php -r 'require "lib/base.php"; $db=\\OC::$server->get(\\OCP\\IDBConnection::class); $q=$db->getQueryBuilder(); $q->select($q->func()->count("id"))->from("mmc_ai_jobs"); echo $q->executeQuery()->fetchOne();'`).trim() || '0', 10);

const browser = await chromium.launch();
const { api, context } = await login(browser, { user: ADMIN_USER, pass: ADMIN_PASS, appPath: '/settings/user' });
const json = async (r) => r.json().catch(() => ({}));
const FAKE_PAGE = crypto.randomUUID();
const submit = () => api(`${APP}/api/v1/ai/jobs`, { method: 'POST', data: { feature: 'summary', pageUuid: FAKE_PAGE } });
const setAi = (body) => api(`${APP}/api/v1/admin/ai`, { method: 'PUT', data: body });

try {
	/* Baseline: master off — write through the admin API so php-fpm's
	 * APCu appconfig cache stays coherent (occ writes hit a different
	 * process's cache and read stale). */
	await setAi({ masterEnabled: false, features: { summary: false, transcribe: false } });
	await occ(`php occ config:app:set memocheck ai_ack --value=''`);
	let r = await api(`${APP}/api/v1/ai/status`);
	let j = await json(r);
	check(j.masterEnabled === false && j.acknowledged === false, 'status: master off, unacknowledged', j);
	check(j.features?.summary?.taskType === 'core:text2text' && j.features?.transcribe?.taskType === 'core:audio2text', 'status exposes per-feature task types', j.features);

	r = await submit(); j = await json(r);
	check(r.status() === 403 && j.error === 'ai_disabled', 'master off -> ai_disabled, no provider contact', { status: r.status(), j });

	/* Master on but unacknowledged. */
	await setAi({ masterEnabled: true });
	r = await submit(); j = await json(r);
	check(r.status() === 409 && j.error === 'ai_ack_required', 'master on without ack -> ai_ack_required', { status: r.status(), j });

	/* Acked but feature flag off. */
	await setAi({ acknowledge: true });
	r = await submit(); j = await json(r);
	check(r.status() === 403 && j.error === 'ai_feature_disabled', 'feature flag off -> ai_feature_disabled', { status: r.status(), j });

	/* Feature on, no license seat. */
	await setAi({ features: { summary: true } });
	r = await submit(); j = await json(r);
	check(r.status() === 402 && ['license_required', 'seat_required'].includes(j.error), 'no seat -> stable seat gate error', { status: r.status(), j });

	/* Seat assigned -> next rung is provider availability (dev has none). */
	const key = mintLicense(10);
	r = await api(`${APP}/api/v1/admin/license`, { method: 'POST', data: { key } });
	j = await json(r);
	check(j.ok === true || j.success === true, 'license applied', { status: r.status() });
	r = await api(`${APP}/api/v1/admin/license/seats`, { method: 'POST', data: { userId: ADMIN_USER } });
	j = await json(r);
	check(j.ok === true || j.success === true, 'admin seat assigned', { status: r.status(), j });

	r = await submit(); j = await json(r);
	check(r.status() === 503 && j.error === 'ai_provider_unavailable', 'no provider -> ai_provider_unavailable', { status: r.status(), j });

	/* Digest-only schema + empty queue: no job row was created by any
	 * failed rung, and the table has no raw-content column. */
	check(jobRows() === 0, 'no job rows queued by denied requests', { rows: jobRows() });
	const cols = occ(`php -r 'require "lib/base.php"; $db=\\OC::$server->get(\\OCP\\IDBConnection::class); $r=$db->executeQuery("SHOW COLUMNS FROM oc_mmc_ai_jobs"); foreach($r->fetchAll() as $row){echo $row["Field"]."\\n";}'`);
	check(!/input|prompt|content|result/i.test(cols.replace(/input_digest|input_bytes|provider_task_id|idem_key/g, '')), 'job schema is digest-only (no content/prompt columns)', cols.split('\n'));
} finally {
	/* Restore the shared baseline: master off, flags off, license removed. */
	/* Seat first, then license: deleting the license does NOT purge seat
	 * rows (reproduced 2026-12-11 — fm15's admin seat survived and ate
	 * license-smoke's single-seat inventory on the next run). */
	await api(`${APP}/api/v1/admin/license/seats/${ADMIN_USER}`, { method: 'DELETE' }).catch(() => {});
	await api(`${APP}/api/v1/admin/license`, { method: 'DELETE' }).catch(() => {});
	await setAi({ masterEnabled: false, features: { summary: false, transcribe: false } });
	try { occ(`php occ config:app:delete memocheck ai_ack`); } catch {}
	await context.close();
	await browser.close();
	process.exitCode = finish() ? 0 : 1;
}
