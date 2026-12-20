/**
 * FM-13 licensing proof: MMC2 apply → state → seat assign/cap → mobile gate → remove.
 * Uses the lab vendor-key override (MMC_ALLOW_VENDOR_KEY_OVERRIDE=1 in docker-compose)
 * so the shared Check-family test seed can mint real signed licenses.
 */
import { chromium, BASE, login, reporter, ADMIN_USER, ADMIN_PASS } from './helpers.mjs';
import { execSync } from 'node:child_process';

const rep = reporter('license-smoke');

function mint(seats) {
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
	const out = execSync(
		`docker compose -f docker-compose.yml exec -T -u www-data nextcloud php -r '${php.replace(/'/g, "'\\''")}'`,
		{ cwd: composeDir, encoding: 'utf8' },
	);
	return out.trim();
}

const browser = await chromium.launch();
const admin = await login(browser, { user: ADMIN_USER, pass: ADMIN_PASS, appPath: '/settings/user' });
const user = await login(browser, { user: 'mmc_e2e', pass: 'mmc-e2e-passphrase-2026' });

try {
	// Baseline: no license.
	let r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license');
	let body = await r.json();
	rep.check(r.status() === 200 && body.ok === true, 'GET /license reachable for admin', { s: r.status(), body });
	rep.check(body.state === 'none' || body.status === 'none' || (body.license === null), 'baseline: no license stored', body);

	// Non-admin is collapsed to 404.
	r = await user.api('/index.php/apps/memocheck/api/v1/admin/license');
	rep.check(r.status() === 404, 'non-admin GET /license → uniform 404', { s: r.status() });

	// Apply a 1-seat license.
	const key = mint(1);
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { licenseKey: key },
	});
	body = await r.json();
	rep.check(r.status() === 200 && body.ok === true, 'POST /license accepts signed MMC2', { s: r.status(), body });

	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license');
	body = await r.json();
	rep.check(body.mobileSeatsLimit === 1 && body.license && body.license.customerId === 'lab-e2e' && body.license.active === true,
		'GET /license reports payload', body.license || body);

	// Tampered key rejected.
	const tampered = key.slice(0, -4) + 'AAAA';
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { licenseKey: tampered },
	});
	body = await r.json();
	rep.check(r.status() === 422 && body.ok === false, 'tampered key → 422 invalid_signature', { s: r.status(), body });

	// Seat inventory + assign.
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license/seats');
	body = await r.json();
	rep.check(r.status() === 200 && (body.seats || []).length === 0 && body.mobileSeatsLimit === 1 && body.mobileSeatsUsed === 0,
		'seat inventory empty, limit=1', { s: r.status(), body });

	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license/seats', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { userId: 'mmc_e2e' },
	});
	body = await r.json();
	rep.check(r.status() === 200 && body.ok === true, 'assign seat → mmc_e2e', { s: r.status(), body });

	// Cap enforcement: second seat must fail.
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license/seats', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { userId: 'mmc_e2e_b' },
	});
	body = await r.json();
	rep.check(r.status() === 409 && body.ok === false && body.error === 'seat_limit_exceeded', 'second seat over cap → 409 seat_limit_exceeded', { s: r.status(), body });

	// Unknown uid rejected.
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license/seats', {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { userId: 'mmc_nobody_xyz' },
	});
	rep.check(r.status() === 422, 'unknown uid → 422', { s: r.status() });

	// Remove seat, re-list.
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license/seats/mmc_e2e', { method: 'DELETE' });
	rep.check(r.status() === 200, 'seat removal', { s: r.status() });
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license/seats');
	body = await r.json();
	rep.check((body.seats || []).length === 0, 'seat list empty after removal', body);

	// Search-users picker endpoint.
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/users?q=mmc_e2e');
	body = await r.json();
	rep.check(r.status() === 200 && (body.users || []).some(u => (u.userId || u.uid) === 'mmc_e2e'),
		'search-users finds mmc_e2e', body.users || body);

	// Remove license → state back to none, seats purged.
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license', { method: 'DELETE' });
	rep.check(r.status() === 200, 'DELETE /license', { s: r.status() });
	r = await admin.api('/index.php/apps/memocheck/api/v1/admin/license');
	body = await r.json();
	rep.check(body.state === 'none' || body.license === null, 'license state back to none', body);
} catch (e) {
	rep.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(rep.finish() ? 0 : 1);
