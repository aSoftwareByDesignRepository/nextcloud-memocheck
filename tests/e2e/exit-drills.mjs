/**
 * OT-05 — Exit-path drills (live fixture).
 *
 *   D1 full-account export: POST /exports/account → one zip; every notebook
 *     ships as a self-contained .mmx, manifest checksums verify, and the
 *     drill cross-checks totals against the index.
 *   D2 uninstall→reindex: the derived index tables are truncated (simulated
 *     DB loss); POST /reindex rebuilds pages/sections/refs/remind rows from
 *     canonical files — the file-native promise.
 *   D3 seat revocation: an assigned seat is removed → companion sync routes
 *     deny with honest codes, bootstrap stays reachable, and the SAME user's
 *     web read+export is untouched — "sync-blocks are the only restriction".
 *
 * Drill 4 (the leave-us doc) is a manual artifact, not exercised here.
 *
 * Run: node tests/e2e/exit-drills.mjs
 */
import { APP, BASE, chromium, login, reporter, stamp, ADMIN_USER, ADMIN_PASS } from './helpers.mjs';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';

// argus SF-01: revoke app-passwords minted by this run (admin uid)
const __apxIds = () => ([...(__apx_exec('docker compose -f /home/alex/Development/nextcloud-dev/nextcloud/docker-compose.yml exec -T -u www-data nextcloud php occ user:auth-tokens:list admin', {encoding:'utf8'}).matchAll(/\|\s*(\d+)\s*\|/g))].map(m => +m[1]));
const __apxPre = new Set(__apxIds());
process.on('exit', () => { try { for (const i of __apxIds()) if (!__apxPre.has(i)) __apx_exec('docker compose -f /home/alex/Development/nextcloud-dev/nextcloud/docker-compose.yml exec -T -u www-data nextcloud php occ user:auth-tokens:delete admin ' + i); } catch {} });


const rep = reporter('exit-drills');
const ts = stamp();
const composeDir = new URL('../../../../', import.meta.url).pathname;

const oc = (cmd, extraEnv = '') => execSync(
	`docker compose -f docker-compose.yml exec -T ${extraEnv} -u www-data nextcloud ${cmd}`,
	{ cwd: composeDir, encoding: 'utf8' },
).trim();

/* DB credential follows the lab's nextcloud/.env (password rotates). */
const dbPass = (() => {
	if (process.env.NCDEV_MYSQL_PASSWORD) return process.env.NCDEV_MYSQL_PASSWORD;
	try {
		const line = execSync(`grep -m1 '^NCDEV_MYSQL_PASSWORD=' ${composeDir}.env`, { encoding: 'utf8' }).trim();
		return line.replace(/^NCDEV_MYSQL_PASSWORD=/, '').replace(/^["']|["']$/g, '');
	} catch (e) {
		return 'nextcloud_password';
	}
})();

const sql = (q) => execSync(
	`docker compose -f docker-compose.yml exec -T mariadb mariadb -unextcloud -p'${dbPass}' nextcloud -e ${JSON.stringify(q)}`,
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

const browser = await chromium.launch({ headless: true });
const { api } = await login(browser);
const admin = await login(browser, { user: ADMIN_USER, pass: ADMIN_PASS });
const json = async (r) => r.json().catch(() => ({}));

try {
	/* ================= DRILL 1 — full-account export ================= */
	// Zipping a whole account is slow on the lab box — this is a drill for
	// correctness, not latency, so give it headroom.
	let r = await api(`${APP}/api/v1/exports/account`, { method: 'POST', timeout: 180000 });
	let j = await json(r);
	rep.check(r.status() === 200 && j.success === true && typeof j.base64 === 'string' && j.notebooks > 0,
		'D1 account export returns one archive', { status: r.status(), notebooks: j.notebooks, pages: j.pages, error: j.error });

	const zipPath = `/tmp/mmc-account-${ts}.zip`;
	writeFileSync(zipPath, Buffer.from(j.base64, 'base64'));
	const listing = execSync(`unzip -l ${zipPath} | awk '{print $4}'`, { encoding: 'utf8' });
	const manifest = JSON.parse(execSync(`unzip -p ${zipPath} manifest.json`, { encoding: 'utf8' }));
	rep.check(
		manifest.format === 'memocheck-account-export' && manifest.checksums && (manifest.notebooks || []).length === j.notebooks,
		'D1 manifest format + per-notebook entries', { format: manifest.format, nbs: (manifest.notebooks || []).length },
	);

	// Every .mmx payload's sha256 must match the manifest — the checksum
	// manifest is the verifiable receipt, not a claim.
	let shaOk = true;
	for (const [path, expected] of Object.entries(manifest.checksums || {})) {
		const actual = execSync(`unzip -p ${zipPath} ${JSON.stringify(path)} | sha256sum | cut -d' ' -f1`, { encoding: 'utf8' }).trim();
		if (actual !== expected) { shaOk = false; break; }
	}
	rep.check(shaOk, 'D1 every payload checksum verifies against manifest');

	// Spot-check one inner .mmx: it must itself be a valid zip with its own
	// page-manifest — drill proves round-trip, not just container bytes.
	const inner = (manifest.notebooks || [])[0];
	if (inner?.file) {
		execSync(`unzip -p ${zipPath} ${JSON.stringify(inner.file)} > /tmp/mmc-inner-${ts}.mmx`);
		const innerManifest = JSON.parse(execSync(`unzip -p /tmp/mmc-inner-${ts}.mmx manifest.json`, { encoding: 'utf8' }));
		rep.check(
			innerManifest.format === 'mmx' && innerManifest.notebook?.uuid === inner.uuid && (innerManifest.pages || []).length === inner.pages,
			'D1 inner .mmx is a self-contained notebook export', { uuid: inner.uuid, pages: inner.pages },
		);
	} else {
		rep.check(false, 'D1 no notebook payload found in account archive');
	}

	/* ================= DRILL 2 — wipe derived index → reindex ================= */
	// The drill must not borrow another smoke's fixture (it used to search
	// for sync-storm's "StormPage" and silently 0-hit when that smoke had
	// not run first): create + index-check our own searchable page.
	const drillTitle = `DrillLanding ${ts}`;
	const nbR = await api(`${APP}/api/v1/notebooks`, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		data: { title: 'Drill D2 ' + ts, blueprint: 'blank' },
	});
	const nbJ = await json(nbR);
	let pageR = null;
	for (let attempt = 0; attempt < 4; attempt++) {
		pageR = await api(`${APP}/api/v1/pages`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			data: { notebookUuid: nbJ.notebook?.uuid, title: drillTitle },
		});
		if (pageR.status() < 500) break;
		await new Promise((res) => setTimeout(res, 400)); // marker lock release
	}
	rep.check(pageR && pageR.status() === 201, 'D2 drill fixture page created', { s: pageR?.status() });

	// reindex() is per-user: scope the before/after ground truth to this
	// user's own page uuids, not the shared tables' global counts.
	r = await api(`${APP}/api/v1/pages`);
	j = await json(r);
	const myUuids = (j.pages || []).map((p) => p.uuid).filter(Boolean);
	rep.check(myUuids.length > 0, 'D2 fixture has pages to reindex', { n: myUuids.length, s: r.status() });
	const inList = myUuids.map((u) => `'${u}'`).join(',') || "''";
	const countSql = (table, col) => Number(
		sql(`select count(*) from ${table} where ${col} in (${inList})`).split('\n').pop() || 0,
	);
	const pagesBefore = countSql('oc_mmc_file_index', 'entity_uuid');
	const refsBefore = countSql('oc_mmc_ref_idx', 'source_page_uuid');
	const myPageUuid = myUuids[0]; // stable handle for D3, decoupled from search

	// Simulate reinstall-without-DB: the rebuildable indexes are gone; only
	// canonical files remain.
	sql('truncate oc_mmc_file_index');
	sql('truncate oc_mmc_ref_idx');
	sql('truncate oc_mmc_remind_idx');
	// Reindexing a populated shared lab exceeds Playwright's 30 s default;
	// same explicit budget as the account export above. Not an assertion change.
	r = await api(`${APP}/api/v1/reindex`, { method: 'POST', timeout: 180000 });
	j = await json(r);
	rep.check(j.success === true && (j.stats?.pages || 0) > 0, 'D2 reindex rebuilds index from canonical files', j.stats);

	const pagesAfter = countSql('oc_mmc_file_index', 'entity_uuid');
	const refsAfter = countSql('oc_mmc_ref_idx', 'source_page_uuid');
	rep.check(
		pagesAfter >= pagesBefore && refsAfter >= refsBefore,
		'D2 page+ref indexes fully rebuilt without DB backup',
		{ pagesBefore, pagesAfter, refsBefore, refsAfter },
	);

	// Canonical content survives: a search hit + full document read.
	r = await api(`${APP}/api/v1/search?q=${encodeURIComponent(drillTitle)}`);
	j = await json(r);
	const hit = (j.results || [])[0];
	rep.check(!!hit, 'D2 search works on rebuilt index', { hits: (j.results || []).length });
	if (hit) {
		r = await api(`${APP}/api/v1/pages/${hit.uuid}/state`);
		j = await json(r);
		rep.check(j.success === true && j.document?.format === 'mmpage' && (j.document.page.objects || []).length > 0,
			'D2 canonical documents readable after index loss', { rev: j.revision });
	}

	/* ================= DRILL 3 — seat revocation ================= */
	const lic = await admin.api(`${APP}/api/v1/admin/license`, {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { licenseKey: mintLicense(1) },
	});
	rep.check(lic.status() === 200, 'D3 license applied', { s: lic.status() });
	// Seat residue from other runs (e.g. companion-smoke assigning the
	// admin user) survives license removal and would eat our single seat
	// (409 seat_limit_exceeded, reproduced 2026-12-11): start from empty.
	const seatsNow = await (await admin.api(`${APP}/api/v1/admin/license/seats`)).json().catch(() => ({}));
	for (const seat of seatsNow.seats || []) {
		const holder = typeof seat === 'string' ? seat : (seat.userId ?? seat.uid ?? '');
		if (holder) {
			await admin.api(`${APP}/api/v1/admin/license/seats/${encodeURIComponent(holder)}`, { method: 'DELETE' });
		}
	}
	r = await admin.api(`${APP}/api/v1/admin/license/seats`, {
		method: 'POST', headers: { 'content-type': 'application/json' }, data: { userId: 'mmc_e2e' },
	});
	rep.check(r.status() === 200, 'D3 seat assigned to mmc_e2e', { s: r.status(), body: await r.text().catch(() => '') });

	let appPassword = '';
	try {
		const out = oc(`php occ user:add-app-password mmc_e2e --password-from-env`, '-e NC_PASS=mmc-e2e-passphrase-2026');
		appPassword = (out.match(/app password:\s*(\S+)/) || [])[1] || '';
	} catch { /* env fallback */ }
	appPassword = appPassword || process.env.MMC_APP_PASSWORD || '';
	rep.check(appPassword !== '', 'D3 app password minted');

	const ctx = await browser.newContext();
	const comp = (path) => ctx.request.fetch(BASE + path, {
		headers: { Authorization: 'Basic ' + Buffer.from(`mmc_e2e:${appPassword}`).toString('base64'), 'OCS-APIRequest': 'true' },
	});

	// With a seat: companion sync works.
	let resp = await comp('/index.php/apps/memocheck/api/mobile/v1/pages');
	rep.check(resp.status() === 200, 'D3 seated companion can sync pages', { s: resp.status() });

	// Revoke the seat.
	r = await admin.api(`${APP}/api/v1/admin/license/seats/mmc_e2e`, { method: 'DELETE' });
	rep.check(r.status() === 200, 'D3 seat revoked', { s: r.status() });

	// Companion: content sync denied with the honest code — never a crash,
	// never silent data loss; bootstrap stays reachable so the app can show
	// honest licensing state and keep local data read-only. The middleware
	// answers 402 payment_required (licensing denial), not a generic 403.
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/pages');
	const compBody = await resp.text();
	rep.check(
		(resp.status() === 402 || resp.status() === 403) && compBody.includes('NO_MOBILE_SEAT'),
		'D3 revoked seat: companion sync denied with honest NO_MOBILE_SEAT',
		{ s: resp.status(), body: compBody.slice(0, 200) },
	);
	resp = await comp('/index.php/apps/memocheck/api/mobile/v1/bootstrap');
	rep.check(resp.status() === 200, 'D3 bootstrap still reachable (honest licensing state)', { s: resp.status() });

	// Web: read + export unaffected — seats gate only the companion lane.
	r = await api(`${APP}/api/v1/pages/${myPageUuid}/export.mmx`);
	rep.check(r.status() === 200, 'D3 web export unaffected by seat revocation', { s: r.status() });
	r = await api(`${APP}/api/v1/pages/${myPageUuid}/state`);
	j = await json(r);
	rep.check(j.success === true && !!j.document, 'D3 web read unaffected by seat revocation', { s: r.status() });

	// Restore baseline: remove the test license (seats purge with it).
	r = await admin.api(`${APP}/api/v1/admin/license`, { method: 'DELETE' });
	rep.check(r.status() === 200, 'D3 cleanup: license removed', { s: r.status() });
} catch (e) {
	rep.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(rep.finish() ? 0 : 1);
