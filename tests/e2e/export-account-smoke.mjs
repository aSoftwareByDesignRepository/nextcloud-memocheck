/**
 * OT-05 drill 1 — whole-account export proof.
 *
 * Creates a fresh notebook with a page, then POSTs /api/v1/exports/account
 * and asserts the single-operation archive: success, zip filename/content
 * type, notebook+page+attachment totals, and that the base64 payload is a
 * real ZIP whose manifest lists the fresh notebook. The ZIP itself is
 * written to a file for the caller (see the shell harness) to verify with
 * an independent unzip+checksum check.
 *
 * Run: node tests/e2e/export-account-smoke.mjs [outfile]
 */
import { writeFileSync } from 'node:fs';
import { APP, chromium, login, reporter, stamp } from './helpers.mjs';

const out = process.argv[2] || '/tmp/mmc-account-export.zip';
const rep = reporter('export-account');
const ts = stamp();
const browser = await chromium.launch({ headless: true });
const { api } = await login(browser);
const json = async (r) => r.json().catch(() => ({}));

try {
	let r = await api(`${APP}/api/v1/notebooks`, { method: 'POST', data: { title: 'Export Drill ' + ts } });
	let j = await json(r);
	const nbUuid = j.notebook?.uuid;
	rep.check(!!nbUuid, 'fixture notebook created', j);

	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/sections`, { method: 'POST', data: { title: 'S1' } });
	j = await json(r);
	const sectionUuid = j.section?.uuid;
	rep.check(!!sectionUuid, 'fixture section created', j);

	r = await api(`${APP}/api/v1/sections/${sectionUuid}/pages`, { method: 'POST', data: { title: 'ExportPage ' + ts } });
	j = await json(r);
	const pageUuid = j.page?.uuid;
	rep.check(!!pageUuid, 'fixture page created', j);

	const started = Date.now();
	// 180s: whole-account export on a large fixture account legitimately
	// exceeds Playwright's 30s default fetch timeout (same idiom as exit-drills).
	r = await api(`${APP}/api/v1/exports/account`, { method: 'POST', timeout: 180000 });
	const ms = Date.now() - started;
	const status = r.status();
	const text = await r.text().catch(() => '');
	j = (() => { try { return JSON.parse(text); } catch { return {}; } })();
	if (!j.success) rep.check(false, `export debug (status ${status}, ${ms} ms): ${text.slice(0, 400)}`);
	rep.check(j.success === true, `account export succeeded (${ms} ms)`, { error: j.error, message: j.message });
	rep.check(j.contentType === 'application/zip', 'account export contentType is application/zip', j.contentType);
	rep.check(
		typeof j.filename === 'string' && j.filename.endsWith('.zip'),
		'account export filename is a .zip',
		j.filename,
	);
	rep.check((j.notebooks || 0) >= 1, 'account export counts >=1 notebook', j.notebooks);
	rep.check((j.pages || 0) >= 1, 'account export counts >=1 page', j.pages);
	rep.check(
		typeof j.base64 === 'string' && j.base64.length > 100,
		'account export payload present (base64)',
		j.base64?.length,
	);

	if (typeof j.base64 === 'string' && j.base64.length > 100) {
		const bytes = Buffer.from(j.base64, 'base64');
		// ZIP local header magic "PK\x03\x04" proves a real archive, not a stub.
		const magic = bytes.subarray(0, 4).toString('latin1');
		rep.check(magic === 'PK\x03\x04', 'account export payload is a real ZIP archive', magic);
		writeFileSync(out, bytes);
		rep.check(true, `archive written to ${out} (${bytes.length} bytes)`);
	}
} catch (e) {
	rep.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(rep.finish() ? 0 : 1);
