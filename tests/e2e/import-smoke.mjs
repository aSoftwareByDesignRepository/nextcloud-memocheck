/* FM-10 import-batch smoke: .mmx export→dry-run→commit→undo round trip,
 * traversal + checksum-mismatch rejection before writes, markdown batch
 * with dropped-construct count, idempotent replay, decision gate. */
import { chromium, BASE, USER, PASS, login, reporter, stamp, APP } from './helpers.mjs';
import { execSync as exec2 } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';

const { check, finish } = reporter('import-smoke');
const ts = stamp();
const browser = await chromium.launch();
const { api, context } = await login(browser, { user: USER, pass: PASS });
const json = async (r) => r.json().catch(() => ({}));
// Import dry-runs/commits are typed-retryable under lock contention:
// the collision check reconciles notebook markers (writes .mmbook.json
// on read), and losing that race answers 409 {"error":"locked"} with
// "try the same import again" guidance — the honest successor of the
// bare 500 the canvas smokes already retry on. Retry ONLY 409/500
// statuses, bounded; every other response passes through untouched,
// so all assertions below keep full strength.
const apiRetry = async (api, path, options, tries = 6) => {
	let r;
	for (let i = 0; i < tries; i++) {
		r = await api(path, options);
		if (r.status() !== 409 && r.status() !== 500) return r;
		await new Promise((res) => setTimeout(res, 700));
	}
	return r;
};

let nbUuid, batchUndo = [];
try {
	/* ---- fixture: notebook + linked pages + attachment ---- */
	let r = await api(`${APP}/api/v1/notebooks`, { method: 'POST', data: { title: 'ImpSrc ' + ts, blueprint: 'second-brain' } });
	nbUuid = (await r.json()).notebook.uuid;
	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/sections`);
	const sec = (await r.json()).sections[0].uuid;
	r = await api(`${APP}/api/v1/sections/${sec}/pages`, { method: 'POST', data: { title: 'Src A ' + ts } });
	const pageA = (await r.json()).page.uuid;
	r = await api(`${APP}/api/v1/sections/${sec}/pages`, { method: 'POST', data: { title: 'Src B ' + ts } });
	const pageB = (await r.json()).page.uuid;
	r = await api(`${APP}/api/v1/pages/${pageA}/state`);
	const docA = (await r.json()).document;
	const textObj = docA.page.objects.find((o) => o.type === 'text' && !o.deleted);
	const bid = textObj.data.blocks[0].blockId;
	await api(`${APP}/api/v1/pages/${pageA}/operations`, {
		method: 'POST',
		data: { batchUuid: crypto.randomUUID(), baseRevision: 0, ops: [
			{ opUuid: crypto.randomUUID(), type: 'text_blocks_upsert', objectUuid: textObj.uuid, blocks: [{ blockId: bid, kind: 'paragraph', indent: 0, runs: [{ text: 'link ', marks: {} }, { text: 'to B', marks: {}, link: { href: `memocheck:page/${pageB}` } }] }] },
		]},
	});
	// Attachment on B (bytes verified via checksum in the export manifest).
	const buf = Buffer.from('attachment-proof-' + ts);
	r = await api(`${APP}/api/v1/pages/${pageB}/attachments`, { method: 'POST', multipart: { file: { name: 'proof.txt', mimeType: 'text/plain', buffer: buf } } });
	const attId = (await r.json()).attachment?.attachmentId;
	check(!!attId, 'fixture attachment uploaded', { status: r.status() });
	// Embed it into a file object so export includes it (referenced-only rule).
	r = await api(`${APP}/api/v1/pages/${pageB}/operations`, {
		method: 'POST',
		data: { batchUuid: crypto.randomUUID(), baseRevision: 0, ops: [
			{ opUuid: crypto.randomUUID(), type: 'object_create', object: { uuid: crypto.randomUUID(), type: 'file', x: 0, y: 0, w: 100, h: 60, rotation: 0, z: 10, data: { embeddedAttachmentId: attId, displayName: 'proof.txt', mime: 'text/plain', sizeBytes: buf.length, previewKind: 'none' } } },
		]},
	});
	check((await r.json()).success === true, 'attachment embedded into object', { status: r.status() });

	/* ---- export .mmx ---- */
	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/export`, { method: 'POST' });
	let j = await json(r);
	check(j.success === true && !!j.base64, 'notebook .mmx export produced', { status: r.status(), pages: j.pages, atts: j.attachments });
	const mmxB64 = j.base64;

	/* ---- hostile archive: traversal entry ---- */
	const hostileB64 = execSync(`python3 -c "
import zipfile, io, base64, json, hashlib
buf = io.BytesIO()
z = zipfile.ZipFile(buf, 'w')
m = {'format':'mmx','version':1,'kind':'notebook','notebook':{'uuid':'x','title':'evil'},'pages':[],'attachments':[],'checksums':{}}
z.writestr('manifest.json', json.dumps(m))
z.writestr('../escape.txt', 'owned')
z.close()
print(base64.b64encode(buf.getvalue()).decode())
"`, { encoding: 'utf8' }).trim();
	r = await apiRetry(api, `${APP}/api/v1/imports/mmx/dry-run`, { method: 'POST', data: { base64: hostileB64 } });
	j = await json(r);
	check(r.status() === 422 && j.error === 'invalid_document', 'traversal entry rejected before writes', { status: r.status(), j });

	/* ---- checksum-tampered archive ---- */
	const tamperedB64 = execSync(`python3 -c "
import zipfile, io, base64, json, hashlib
buf = io.BytesIO()
z = zipfile.ZipFile(buf, 'w')
page = {'format':'mmpage','page':{'uuid':'00000000-0000-4000-8000-000000000001','title':'t','objects':[]}}
pb = json.dumps(page).encode()
z.writestr('pages/x.mmpage', pb)
m = {'format':'mmx','version':1,'kind':'notebook','notebook':{'uuid':'x','title':'t'},'pages':[{'uuid':'00000000-0000-4000-8000-000000000001','title':'t','file':'pages/x.mmpage'}],'attachments':[],'checksums':{'pages/x.mmpage':'0'*64}}
z.writestr('manifest.json', json.dumps(m))
z.close()
print(base64.b64encode(buf.getvalue()).decode())
"`, { encoding: 'utf8' }).trim();
	r = await apiRetry(api, `${APP}/api/v1/imports/mmx/dry-run`, { method: 'POST', data: { base64: tamperedB64 } });
	j = await json(r);
	check(r.status() === 422 && (j.errors || []).some((e) => /checksum/i.test(e)), 'checksum mismatch rejected before writes', { status: r.status(), j });

	/* ---- honest dry-run of the real export ---- */
	r = await apiRetry(api, `${APP}/api/v1/imports/mmx/dry-run`, { method: 'POST', data: { base64: mmxB64 } });
	j = await json(r);
	check(j.success === true && j.summary?.pages >= 2 && j.summary?.attachments === 1, 'dry-run summary counts pages+attachments', j.summary);
	check(j.decisionRequired === true, 'title collision requires a decision', j);
	const batch = j.batchUuid;

	/* Commit without decision -> 409. */
	r = await api(`${APP}/api/v1/imports/mmx/commit`, { method: 'POST', data: { batchUuid: batch } });
	j = await json(r);
	check(r.status() === 409 && j.error === 'conflict', 'commit without decision is rejected', { status: r.status(), j });

	/* ---- commit as renamed notebook ---- */
	r = await apiRetry(api, `${APP}/api/v1/imports/mmx/commit`, { method: 'POST', data: { batchUuid: batch, decision: 'rename', newTitle: 'ImpDst ' + ts } });
	j = await json(r);
	check(j.success === true && j.result?.created >= 3 && j.result?.failed === 0, 'commit creates notebook + imported pages', j.result);
	const newNb = j.result.createdNotebooks?.[0];
	const newPages = j.result.createdPages || [];
	batchUndo.push(batch);

	/* Idempotent replay. */
	r = await apiRetry(api, `${APP}/api/v1/imports/mmx/commit`, { method: 'POST', data: { batchUuid: batch, decision: 'rename', newTitle: 'ImpDst ' + ts } });
	j = await json(r);
	check(j.success === true && j.idempotentReplay === true, 'commit replay is idempotent', j);

	/* Imported content: find the page carrying the attachment and the
	 * page carrying the wikilink (manifest order is filesystem order). */
	let attOk = false, linkTarget = null;
	for (const pu of newPages) {
		r = await api(`${APP}/api/v1/pages/${pu}/attachments/${attId}/content`);
		if (r.status() === 200 && (await r.body()).toString() === 'attachment-proof-' + ts) {
			attOk = true;
		}
		r = await api(`${APP}/api/v1/pages/${pu}/state`);
		const dj = await json(r);
		const m = JSON.stringify(dj.document).match(/memocheck:page\/([0-9a-f-]{36})/);
		if (m) {
			linkTarget = m[1];
		}
	}
	check(attOk, 'imported page carries its attachment with original id', null);
	check(linkTarget !== null && newPages.includes(linkTarget), 'intra-batch wikilink remapped to a new uuid inside the batch', linkTarget);
	r = await api(`${APP}/api/v1/links/${linkTarget ?? 'x'}/resolve`);
	j = await json(r);
	check(j.link?.state === 'ok', 'remapped link resolves ok', j);

	/* ---- undo removes only batch entities ---- */
	r = await apiRetry(api, `${APP}/api/v1/imports/${batch}/undo`, { method: 'POST' });
	j = await json(r);
	check(j.success === true && j.removed >= 1, 'undo removes batch entities', j);
	r = await api(`${APP}/api/v1/notebooks`);
	j = await json(r);
	check(!(j.notebooks || []).some((n) => n.uuid === newNb), 'undone notebook gone; source untouched', j.notebooks?.map((n) => n.title));
	r = await api(`${APP}/api/v1/pages/${pageA}/state`);
	j = await json(r);
	check(j.success === true && j.document?.page?.uuid === pageA, 'pre-existing source page intact after undo', { status: r.status() });

	/* ---- markdown batch: strip constructs + counts + undo ---- */
	const md1 = Buffer.from(`# Note One ${ts}\n\nHello <script>alert(1)</script> world <img src=x onerror=steal()>`).toString('base64');
	const md2 = Buffer.from(`plain body ${ts}`).toString('base64');
	r = await api(`${APP}/api/v1/imports/markdown/dry-run`, { method: 'POST', data: { files: [{ name: 'one.md', base64: md1 }, { name: 'two.txt', base64: md2 }] } });
	j = await json(r);
	check(j.success === true && j.summary?.files === 2 && j.summary?.droppedConstructs >= 2, 'markdown dry-run strips + counts constructs', j.summary);
	const mdBatch = j.batchUuid;
	r = await apiRetry(api, `${APP}/api/v1/imports/markdown/commit`, { method: 'POST', data: { batchUuid: mdBatch, notebookUuid: nbUuid, sectionUuid: sec } });
	j = await json(r);
	check(j.success === true && j.result?.created === 2 && j.result?.failed === 0, 'markdown commit creates both pages', j.result);
	batchUndo.push(mdBatch);
	r = await api(`${APP}/api/v1/pages/${j.result?.createdPages?.[0]}/state`);
	j = await json(r);
	check(!/<script|onerror/i.test(JSON.stringify(j.document)), 'imported markdown is script-free', null);

	r = await apiRetry(api, `${APP}/api/v1/imports/${mdBatch}/undo`, { method: 'POST' });
	j = await json(r);
	check(j.success === true && j.removed === 2, 'markdown undo removes only created pages', j);

	/* ---- HTML ZIP export (FM-10) ---- */
	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/export-html`, { method: 'POST' });
	j = await json(r);
	check(j.success === true && !!j.base64, 'html export produced', { status: r.status(), pages: j.pages });
	const hdir = mkdtempSync(join(tmpdir(), 'mmh-'));
	writeFileSync(join(hdir, 'nb.zip'), Buffer.from(j.base64, 'base64'));
	const listing = execSync(`python3 -c "import zipfile;z=zipfile.ZipFile('${hdir}/nb.zip');[print(n) for n in z.namelist()]"`, { encoding: 'utf8' });
	check(/index\.html/.test(listing) && /pages\/.+\.html/.test(listing), 'html zip has index + page files', listing.split('\n').slice(0, 6));
	const pageHtml = execSync(`python3 -c "import zipfile;z=zipfile.ZipFile('${hdir}/nb.zip');n=[x for x in z.namelist() if x.startswith('pages/')][0];print(z.read(n).decode())"`, { encoding: 'utf8' });
	check(!/data:.*base64/i.test(pageHtml) && /mmc-obj/.test(pageHtml), 'page html uses positioned objects, media as files (no data URLs)', null);
	check(/media\//.test(listing), 'embedded media shipped as files', null);

	/* ---- Ctrl/Cmd+K launcher present + opens (FM-10) ---- */
	const { page } = await login(browser, { user: USER, pass: PASS });
	const hasLauncher = await page.evaluate(() => !!document.getElementById('mmc-launcher'));
	check(hasLauncher === true, 'launcher dialog present in DOM', null);
	await page.keyboard.press('Control+k');
	await page.waitForTimeout(400);
	const launcherOpen = await page.evaluate(() => document.getElementById('mmc-launcher')?.open === true);
	check(launcherOpen === true, 'Ctrl+K opens the launcher', null);
} finally {
	if (nbUuid) await api(`${APP}/api/v1/notebooks/${nbUuid}`, { method: 'DELETE' });
	await context.close();
	await browser.close();
	process.exitCode = finish() ? 0 : 1;
}
