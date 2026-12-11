/**
 * OT-03 — Notion export importer (live fixture).
 *
 * A synthetic Notion "Markdown & CSV" export is built in-test (wrapper
 * folder, nested sections incl. a depth-4 tree, one table DB with a
 * Status column + row pages, an image attachment, a truncatable cell).
 * Drills: dry-run detection + honest loss report → commit → tree/pages/
 * properties/index-page verification → board view groups by status →
 * idempotent replay → rename-commit + undo → hostile archives refused.
 *
 * Run: node tests/e2e/notion-import-smoke.mjs
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';
import { execSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';

const rep = reporter('notion-import-smoke');
const ts = stamp();
const json = async (r) => r.json().catch(() => ({}));

const HEX = '4f01a2b3c4d5e6f7a8b9c0d1e2f3a4b5';
const hex2 = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const hex3 = 'bbccddee00112233445566778899aabb';
const NB_TITLE = 'Imported Workspace'; // cleanName strips " <32hex>"

function runPy(src) {
	const f = `${process.env.TMPDIR || '/tmp'}/notion-fixture-${ts}-${Math.random().toString(36).slice(2, 8)}.py`;
	writeFileSync(f, src);
	return execSync(`python3 ${f}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** Build the fixture zip with python zipfile (no node zip dep). */
function buildFixtureZip() {
	const py = `
import zipfile, os
big = 'y' * 400  # >256 codepoints → truncation report line
z = zipfile.ZipFile('${process.env.TMPDIR || '/tmp'}/notion-export-${ts}.zip', 'w', zipfile.ZIP_DEFLATED)
root = '${NB_TITLE} ${HEX}'
def add(name, content):
    z.writestr(root + '/' + name, content)

add('Welcome ${hex2}.md', """# Welcome

A normal paragraph with <u>inline html</u>.

> 💡 A callout that must become a callout block

> a plain quote stays a quote

- [ ] an unchecked todo
- a bullet

<details><summary>Toggle title</summary>
toggle inner text
</details>

| Col A | Col B |
|-------|-------|
| 1 | 2 |

![the pic](pic e2e${ts}.png)
""")
add('pic e2e' + '${ts}' + '.png', b'\\x89PNG\\r\\x1a\\n' + b'0' * 64)
add('Section A ${hex2}/Note One ${hex3}.md', '# Note One\\n\\nNested content.\\n')
add('Section A ${hex2}/Deep ${hex2}/Deeper ${hex3}/TooDeep ${HEX}/Deepest Page ${hex3}.md',
    '# Deepest\\n\\nThis page lives too deep — it must flatten.\\n')
add('Tasks ${hex2}.csv', 'Name,Status,Due Date,Big Field\\nTask Alpha,In progress,2026-01-01,"' + big + '"\\nTask Beta,Done,,x\\n')
add('Tasks ${hex2}/Task Alpha ${hex3}.md', '# Task Alpha\\n\\nRow content alpha.\\n')
add('Tasks ${hex2}/Task Beta ${HEX}.md', '# Task Beta\\n\\nRow content beta.\\n')
z.close()
print(z.filename)
`;
	return runPy(py);
}

/** HTML-flavor export: callout div, script + inline handlers, an image. */
function buildHtmlZip() {
	const path = `${process.env.TMPDIR || '/tmp'}/notion-html-${ts}.zip`;
	const py = `
import zipfile
z = zipfile.ZipFile('${path}', 'w', zipfile.ZIP_DEFLATED)
root = 'Html Export ${HEX}'
z.writestr(root + '/Page One ${hex2}.html', """<html><body>
<h1>Page One</h1>
<script>alert('xss')</script>
<div class="callout"><span>💡</span><div>callout body text</div></div>
<p onclick="steal()">para with handler</p>
<img src="shot e2e.png" alt="shot"/>
</body></html>""")
z.writestr(root + '/shot e2e.png', b'\\x89PNG\\r\\x1a\\n' + b'0' * 64)
z.close()
`;
	runPy(py);
	return path;
}

/** OT-04 Path B fixture: OneNote-style document bundle. */
function buildBundleZip() {
	const path = `${process.env.TMPDIR || '/tmp'}/onenote-bundle-${ts}.zip`;
	const py = `
import zipfile, zlib
z = zipfile.ZipFile('${path}', 'w', zipfile.ZIP_DEFLATED)
root = 'OneNote Export ${HEX}'
pdf = b'%PDF-1.4\\nstream\\n' + zlib.compress(b'BT (Section One exported text) Tj ET') + b'\\nendstream\\n%%EOF'
z.writestr(root + '/Section One.pdf', pdf)
z.writestr(root + '/Scanned Page.pdf', b'%PDF-1.4\\n<</>>\\n%%EOF')
docx = zipfile.ZipFile('${path}.docx', 'w')
docx.writestr('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Report body text</w:t></w:r></w:p></w:body></w:document>')
docx.close()
z.write('${path}.docx', root + '/Quarterly Report.docx')
z.writestr(root + '/notes.txt', 'plain text notes body')
z.writestr(root + '/evil.exe', 'MZ fake')
z.close()
`;
	runPy(py);
	return path;
}

function buildHostileZip(kind) {
	const path = `${process.env.TMPDIR || '/tmp'}/notion-hostile-${kind}-${ts}.zip`;
	const body = kind === 'onepkg'
		? `import zipfile\nz=zipfile.ZipFile('${path}','w')\nz.writestr('Export x/MyNotebook.onepkg', b'PK fake')\nz.writestr('Export x/Page ${HEX}.md', '# hi')\nz.close()`
		: kind === 'traversal'
			? `import zipfile\nz=zipfile.ZipFile('${path}','w')\nz.writestr('../evil-${ts}.md', '# escape')\nz.writestr('Export x/Page ${HEX}.md', '# hi')\nz.close()`
			: `import zipfile\nz=zipfile.ZipFile('${path}','w',zipfile.ZIP_DEFLATED)\nz.writestr('Export x/Page ${HEX}.md', '# hi')\nz.writestr('Export x/big.bin', b'0'*290_000_000)\nz.close()`;
	runPy(body);
	return path;
}

const browser = await chromium.launch({ headless: true });
const { page, api } = await login(browser);

// Self-clean: leftovers from previous runs would trip the collision gate.
// Verified loop, not best-effort: a single unchecked DELETE raced a marker
// lock under load (2026-12-11: commit 409 title-collision despite cleanup).
for (let round = 0; round < 4; round++) {
	const nbJ = await json(await api(`${APP}/api/v1/notebooks`));
	const leftovers = (nbJ.notebooks || []).filter((n) => /^(Imported Workspace|Notion Again|Html Import|DbgImport|OneNote Export|Document import)/.test(n.title || ''));
	if (!leftovers.length) break;
	for (const n of leftovers) {
		await api(`${APP}/api/v1/notebooks/${n.uuid}`, { method: 'DELETE' });
	}
	await new Promise((res) => setTimeout(res, 400)); // marker lock release
}
{
	const nbJ = await json(await api(`${APP}/api/v1/notebooks`));
	const leftovers = (nbJ.notebooks || []).filter((n) => /^(Imported Workspace|Notion Again|Html Import|DbgImport|OneNote Export|Document import)/.test(n.title || ''));
	rep.check(leftovers.length === 0, 'fixture self-clean: no leftover import notebooks', leftovers.map((n) => n.title));
}

try {
	const zipPath = buildFixtureZip();
	const base64 = execSync(`base64 -w0 ${zipPath}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();

	/* ---------- dry-run: detection + honest report ---------- */
	let r = await api(`${APP}/api/v1/imports/notion/dry-run`, {
		method: 'POST', data: { base64 }, timeout: 120000,
	});
	let j = await json(r);
	rep.check(r.status() === 200 && j.success === true && typeof j.batchUuid === 'string',
		'dry-run accepts a Notion export', { s: r.status(), err: j.error, msg: j.message });
	const batchUuid = j.batchUuid || '';
	const s = j.summary || {};
	rep.check(s.flavor === 'markdown_csv' && s.databases === 1 && s.rows === 2 && s.pages >= 3,
		'dry-run detects markdown_csv flavor + counts', { flavor: s.flavor, dbs: s.databases, rows: s.rows, pages: s.pages });
	const report = (s.report || []).join('\n');
	rep.check(report.includes('deeper than 3 levels'), 'loss report names the flattened page');
	rep.check(report.includes('256') && /truncat/i.test(report), 'loss report names the truncated cell');
	rep.check(/formula and rollup columns import as static text/i.test(report), 'loss report marks formula/rollup as static');

	r = await api(`${APP}/api/v1/imports/${batchUuid}/report`);
	j = await json(r);
	rep.check(r.status() === 200 && j.success === true && (j.report || []).length > 0 && j.kind === 'notion',
		'report endpoint returns the dry-run accounting', { s: r.status(), n: (j.report || []).length });

	/* ---------- commit: tree, properties, index, attachments ---------- */
	r = await api(`${APP}/api/v1/imports/notion/commit`, {
		method: 'POST', data: { batchUuid }, timeout: 120000,
	});
	j = await json(r);
	rep.check(r.status() === 201 && j.success === true && (j.result?.created || 0) >= 6,
		'commit creates the import', { s: r.status(), res: j.result, err: j.error, msg: j.message });

	r = await api(`${APP}/api/v1/notebooks`);
	j = await json(r);
	const nb = (j.notebooks || []).find((n) => n.title === NB_TITLE);
	rep.check(!!nb, 'notebook created with cleaned export title', { title: nb?.title });
	const nbUuid = nb?.uuid || '';

	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/sections`);
	j = await json(r);
	const secTitles = (j.sections || []).map((x) => x.title);
	rep.check(secTitles.includes('Section A') && secTitles.includes('Tasks'),
		'sections mirror the export tree + database', { secTitles });

	r = await api(`${APP}/api/v1/pages`);
	j = await json(r);
	const pages = j.pages || [];
	const rowA = pages.find((p) => p.title === 'Task Alpha');
	const rowB = pages.find((p) => p.title === 'Task Beta');
	const idx = pages.find((p) => p.title === 'Tasks index');
	const welcome = pages.find((p) => p.title === 'Welcome');
	const deepest = pages.find((p) => p.title === 'Deepest Page');
	rep.check(!!rowA && !!rowB && !!idx && !!welcome && !!deepest,
		'all expected pages exist', { rowA: !!rowA, rowB: !!rowB, idx: !!idx, welcome: !!welcome, deepest: !!deepest });

	// Row properties: CSV columns mapped, status survives for board grouping.
	r = await api(`${APP}/api/v1/pages/${rowA?.uuid}/state`);
	j = await json(r);
	const propsA = j.document?.page?.properties || {};
	rep.check(propsA.status === 'In progress' && propsA['due-date'] === '2026-01-01'
		&& propsA['imported-from'] === 'notion' && typeof propsA.source === 'string',
		'row page carries CSV properties + provenance', { props: propsA });
	rep.check(typeof propsA['big-field'] === 'string' && propsA['big-field'].length === 256,
		'oversized cell truncated at the property limit', { len: (propsA['big-field'] || '').length });

	r = await api(`${APP}/api/v1/pages/${rowB?.uuid}/state`);
	j = await json(r);
	rep.check(j.document?.page?.properties?.status === 'Done', 'second row carries its own status');

	// Index page: bullet links to every row.
	r = await api(`${APP}/api/v1/pages/${idx?.uuid}/state`);
	j = await json(r);
	const idxBlocks = j.document?.page?.objects?.[0]?.data?.blocks || [];
	const idxLinks = idxBlocks.flatMap((b) => (b.runs || []).map((x) => x.link?.href)).filter(Boolean);
	rep.check(idxLinks.includes(`memocheck:page/${rowA?.uuid}`) && idxLinks.includes(`memocheck:page/${rowB?.uuid}`),
		'index page wikilinks every row', { idxLinks });

	// Welcome page: callout kind, marked toggle, image object + attachment.
	r = await api(`${APP}/api/v1/pages/${welcome?.uuid}/state`);
	j = await json(r);
	const wBlocks = (j.document?.page?.objects || []).flatMap((o) => o.data?.blocks || []);
	rep.check(wBlocks.some((b) => b.kind === 'callout'), 'callout maps to the callout block kind');
	rep.check(wBlocks.some((b) => (b.runs?.[0]?.text || '').startsWith('[Toggle]')), 'toggle becomes a marked plain block');
	rep.check(wBlocks.some((b) => b.kind === 'quote'), 'plain quote stays a quote');
	const imgObj = (j.document?.page?.objects || []).find((o) => o.type === 'image');
	rep.check(!!imgObj && typeof imgObj.data?.embeddedAttachmentId === 'string',
		'markdown image became an image object bound to an attachment');
	if (imgObj) {
		r = await api(`${APP}/api/v1/pages/${welcome.uuid}/attachments/${imgObj.data.embeddedAttachmentId}/content`);
		rep.check(r.status() === 200, 'attachment content is downloadable', { s: r.status() });
	}

	// Deepest page: flattened into the depth-3 section, reachable.
	r = await api(`${APP}/api/v1/pages/${deepest?.uuid}/state`);
	j = await json(r);
	rep.check(j.success === true, 'flattened deep page is readable');

	/* ---------- idempotent replay ---------- */
	r = await api(`${APP}/api/v1/imports/notion/commit`, {
		method: 'POST', data: { batchUuid }, timeout: 120000,
	});
	j = await json(r);
	rep.check(j.idempotentReplay === true, 're-commit replays the recorded result, nothing duplicated');

	/* ---------- collision → rename + undo ---------- */
	r = await api(`${APP}/api/v1/imports/notion/dry-run`, {
		method: 'POST', data: { base64 }, timeout: 120000,
	});
	j = await json(r);
	rep.check(j.decisionRequired === true && !!j.existingNotebookUuid,
		'second dry-run detects the notebook collision');
	const batchUuid2 = j.batchUuid || '';
	r = await api(`${APP}/api/v1/imports/notion/commit`, {
		method: 'POST', data: { batchUuid: batchUuid2 }, timeout: 60000,
	});
	j = await json(r);
	rep.check(r.status() === 409, 'commit without a decision is refused', { s: r.status() });
	r = await api(`${APP}/api/v1/imports/notion/commit`, {
		method: 'POST', data: { batchUuid: batchUuid2, decision: 'rename', newTitle: 'Notion Again ' + ts }, timeout: 120000,
	});
	j = await json(r);
	rep.check(r.status() === 201 && j.success === true, 'rename decision commits a second notebook', { s: r.status() });
	r = await api(`${APP}/api/v1/imports/${batchUuid2}/undo`, { method: 'POST' });
	j = await json(r);
	rep.check(j.success === true, 'undo removes the second import');
	r = await api(`${APP}/api/v1/notebooks`);
	j = await json(r);
	rep.check(!(j.notebooks || []).some((n) => n.title === 'Notion Again ' + ts)
		&& (j.notebooks || []).some((n) => n.title === NB_TITLE),
		'undo removed only the batch entities');

	/* ---------- board view groups by imported status ---------- */
	if (nbUuid !== '') {
		await page.goto(`${BASE}${APP}/notebook/${nbUuid}`, { waitUntil: 'domcontentloaded' });
		const boardBtn = page.locator('button', { hasText: 'Board' }).first();
		await boardBtn.waitFor({ timeout: 30000 }).catch(() => {});
		if (await boardBtn.isVisible().catch(() => false)) {
			await boardBtn.click();
			await page.waitForTimeout(1500);
			const colText = await page.locator('.mmc-board').innerText().catch(() => '');
			rep.check(colText.includes('In progress') && colText.includes('Done'),
				'board view groups rows by imported status', { cols: colText.slice(0, 200) });
		} else {
			rep.check(false, 'board view toggle not found');
		}
	}

	/* ---------- HTML flavor + script hostility ---------- */
	const htmlZip = buildHtmlZip();
	const b64h = execSync(`base64 -w0 ${htmlZip}`, { encoding: 'utf8' }).trim();
	r = await api(`${APP}/api/v1/imports/notion/dry-run`, { method: 'POST', data: { base64: b64h }, timeout: 60000 });
	j = await json(r);
	rep.check(r.status() === 200 && j.summary?.flavor === 'html',
		'HTML-flavor export detected by structure', { s: r.status(), flavor: j.summary?.flavor });
	const hBatch = j.batchUuid || '';
	r = await api(`${APP}/api/v1/imports/notion/commit`, {
		method: 'POST', data: { batchUuid: hBatch, decision: 'rename', newTitle: 'Html Import ' + ts }, timeout: 120000,
	});
	j = await json(r);
	rep.check(r.status() === 201, 'HTML import commits', { s: r.status(), errs: j.result?.errors });
	r = await api(`${APP}/api/v1/pages`);
	j = await json(r);
	const hPage = (j.pages || []).find((p) => p.title === 'Page One' && (p.notebookUuid || '') !== nbUuid);
	r = await api(`${APP}/api/v1/pages/${hPage?.uuid}/state`);
	j = await json(r);
	const hJson = JSON.stringify(j.document || {});
	rep.check(!/script|onclick|alert/i.test(hJson), 'no script/event markup survives HTML conversion');
	rep.check((j.document?.page?.objects || []).flatMap((o) => o.data?.blocks || []).some((b) => b.kind === 'callout'),
		'HTML callout maps to the callout kind');
	// Undo it — keep the fixture for the merge check clean.
	r = await api(`${APP}/api/v1/imports/${hBatch}/undo`, { method: 'POST' });
	j = await json(r);
	rep.check(j.success === true, 'HTML import batch undoes cleanly');

	/* ---------- merge decision ---------- */
	const zip2 = buildFixtureZip();
	const b64b = execSync(`base64 -w0 ${zip2}`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
	r = await api(`${APP}/api/v1/imports/notion/dry-run`, { method: 'POST', data: { base64: b64b }, timeout: 60000 });
	j = await json(r);
	const mergeBatch = j.batchUuid || '';
	r = await api(`${APP}/api/v1/imports/notion/commit`, {
		method: 'POST', data: { batchUuid: mergeBatch, decision: 'merge', targetNotebookUuid: nbUuid }, timeout: 120000,
	});
	j = await json(r);
	rep.check(r.status() === 201 && j.success === true, 'merge decision lands pages in the target notebook', { s: r.status() });
	r = await api(`${APP}/api/v1/pages`);
	j = await json(r);
	rep.check((j.pages || []).some((p) => p.title === 'Welcome' && p.notebookUuid === nbUuid)
		&& (j.pages || []).filter((p) => p.title === 'Welcome').length >= 2,
		'merged content lands inside the existing notebook');
	r = await api(`${APP}/api/v1/imports/${mergeBatch}/undo`, { method: 'POST' });
	await json(r);

	/* ---------- OT-04 Path B: document bundle ---------- */
	const bundleZip = buildBundleZip();
	const b64z = execSync(`base64 -w0 ${bundleZip}`, { encoding: 'utf8' }).trim();
	r = await api(`${APP}/api/v1/imports/bundle/dry-run`, { method: 'POST', data: { base64: b64z }, timeout: 60000 });
	j = await json(r);
	rep.check(r.status() === 200 && j.summary?.files === 4,
		'bundle dry-run counts importable documents', { s: r.status(), files: j.summary?.files });
	const bReport = (j.summary?.report || []).join('\n');
	rep.check(/evil\.exe.*skipped/i.test(bReport) && /Scanned Page\.pdf.*still imports/i.test(bReport),
		'bundle report names per-file outcome', { report: bReport });
	const zBatch = j.batchUuid || '';
	r = await api(`${APP}/api/v1/imports/bundle/commit`, {
		method: 'POST', data: { batchUuid: zBatch }, timeout: 120000,
	});
	j = await json(r);
	rep.check(r.status() === 201 && j.success === true, 'bundle commit creates the import', { s: r.status(), errs: j.result?.errors });
	r = await api(`${APP}/api/v1/pages`);
	j = await json(r);
	const bundlePages = j.pages || [];
	const s1 = bundlePages.find((p) => p.title === 'Section One');
	r = await api(`${APP}/api/v1/pages/${s1?.uuid}/state`);
	j = await json(r);
	const s1Objs = j.document?.page?.objects || [];
	const fileObj = s1Objs.find((o) => o.type === 'file');
	rep.check(!!fileObj && fileObj.data?.previewKind === 'pdf' && typeof fileObj.data?.embeddedAttachmentId === 'string',
		'PDF lands as a file object with preview kind', { fileObj: !!fileObj });
	const s1Text = JSON.stringify(j.document || {});
	rep.check(s1Text.includes('Section One exported text'), 'extracted PDF text lands searchable on the page');
	rep.check(j.document?.page?.properties?.['imported-from'] === 'onenote-bundle', 'bundle page carries provenance');
	const scanned = bundlePages.find((p) => p.title === 'Scanned Page');
	rep.check(!!scanned, 'scanned PDF still imports as a readable attachment page');
	r = await api(`${APP}/api/v1/imports/${zBatch}/undo`, { method: 'POST' });
	j = await json(r);
	rep.check(j.success === true, 'bundle import undoes cleanly');

	/* ---------- hostile fixtures ---------- */
	for (const kind of ['traversal', 'onepkg']) {
		const z = buildHostileZip(kind);
		const b64 = execSync(`base64 -w0 ${z}`, { encoding: 'utf8' }).trim();
		r = await api(`${APP}/api/v1/imports/notion/dry-run`, { method: 'POST', data: { base64: b64 }, timeout: 60000 });
		j = await json(r);
		rep.check(r.status() === 422,
			`hostile fixture (${kind}) refused before writes`, { s: r.status(), err: j.error });
	}
	// Over-limit zip: sparse ~283 MiB uncompressed → staged-cap refusal.
	const bigZip = buildHostileZip('oversize');
	const b64Big = execSync(`base64 -w0 ${bigZip}`, { encoding: 'utf8', maxBuffer: 400 * 1024 * 1024 }).trim();
	r = await api(`${APP}/api/v1/imports/notion/dry-run`, { method: 'POST', data: { base64: b64Big }, timeout: 120000 });
	j = await json(r);
	rep.check(r.status() === 422 && /too large|split/i.test(j.message || ''),
		'over-limit archive refuses with a one-sentence fix', { s: r.status(), msg: (j.message || '').slice(0, 160) });
} catch (e) {
	rep.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(rep.finish() ? 0 : 1);
