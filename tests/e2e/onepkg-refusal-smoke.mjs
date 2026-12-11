/**
 * OT-04 honesty contract — `.onepkg` refusal proof.
 *
 * A `.onepkg` uploaded through either import path (MMX zip dry-run or
 * Markdown file dry-run) must be refused with error `unsupported_format`
 * and the honest explanation naming both migration paths — never a parser
 * crash, never a silent drop, never a fake parse.
 *
 * Run: node tests/e2e/onepkg-refusal-smoke.mjs
 */
import { APP, chromium, login, reporter } from './helpers.mjs';

const rep = reporter('onepkg-refusal');
const browser = await chromium.launch({ headless: true });
const { api } = await login(browser);
const json = async (r) => r.json().catch(() => ({}));

// Real minimal ZIP (stored) containing one entry "MyNotebook.onepkg".
const ONEPKG_ZIP_B64 = 'UEsDBBQAAAAAAGQCil23noQaJQAAACUAAAARAAAATXlOb3RlYm9vay5vbmVwa2dQSy1mYWtlLW9uZXBrZy1ieXRlcy1ub3QtcmVhbC1vbmVub3RlUEsBAhQDFAAAAAAAZAKKXbeehBolAAAAJQAAABEAAAAAAAAAAAAAAIABAAAAAE15Tm90ZWJvb2sub25lcGtnUEsFBgAAAAABAAEAPwAAAFQAAAAAAA==';

const honest = (msg) =>
	typeof msg === 'string'
	&& msg.includes('Obsidian Importer')
	&& msg.includes('PDF')
	&& msg.includes('ink do not');

try {
	/* ---------- MMX path: zip with a .onepkg entry ---------- */
	let r = await api(`${APP}/api/v1/imports/mmx/dry-run`, {
		method: 'POST',
		data: { base64: ONEPKG_ZIP_B64 },
	});
	let j = await json(r);
	rep.check(r.status() === 422, 'mmx dry-run refuses .onepkg with 422', r.status());
	rep.check(j.error === 'unsupported_format', 'mmx refusal error code is unsupported_format', j.error);
	rep.check(honest(j.message), 'mmx refusal message names Path A + Path B honestly', (j.message || '').slice(0, 120));

	/* ---------- Markdown path: file named *.onepkg ---------- */
	r = await api(`${APP}/api/v1/imports/markdown/dry-run`, {
		method: 'POST',
		data: {
			files: [
				{ name: 'SecretNotebook.onepkg', base64: Buffer.from('not a real onenote package').toString('base64') },
			],
		},
	});
	j = await json(r);
	rep.check(r.status() === 422, 'markdown dry-run refuses .onepkg with 422', r.status());
	rep.check(j.error === 'unsupported_format', 'markdown refusal error code is unsupported_format', j.error);
	rep.check(honest(j.message), 'markdown refusal message names Path A + Path B honestly', (j.message || '').slice(0, 120));

	/* ---------- Control: a normal .md file is NOT refused ---------- */
	r = await api(`${APP}/api/v1/imports/markdown/dry-run`, {
		method: 'POST',
		data: {
			files: [
				{ name: 'ordinary-note.md', base64: Buffer.from('# A perfectly ordinary note\n\nwith text.').toString('base64') },
			],
		},
	});
	j = await json(r);
	rep.check(j.ok === true || j.success === true, 'ordinary markdown file still dry-runs fine (no over-refusal)', j.error);
} catch (e) {
	rep.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(rep.finish() ? 0 : 1);
