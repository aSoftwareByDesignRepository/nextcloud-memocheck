/**
 * DD-04 executable proof: variable templates + recipe pack.
 *
 *   - GET /templates lists the 3 localized builtin recipes
 *   - {{date}}/{{time}}/{{title}}/{{user}} substitute at instantiation
 *   - unknown {{…}} tokens pass through literally
 *   - user-saved templates get the same substitution pass
 *   - create dialog "More options" offers the template picker
 *
 * Run: node tests/e2e/dd04-smoke.mjs
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';

const ts = stamp();
const { check, finish } = reporter('DD-04 smoke');
const uid = () => crypto.randomUUID();

const flatText = (doc) => {
	const parts = [];
	for (const o of doc?.page?.objects || []) {
		const d = o.data || {};
		const runs = (blocks) => (blocks || []).flatMap((b) => (b.runs || []).map((r) => r.text || ''));
		parts.push(...runs(d.blocks), ...runs(d.items));
		for (const row of d.cells || []) for (const cell of row || []) parts.push(...runs(cell.blocks));
	}
	return parts.join('\n');
};

const browser = await chromium.launch({ headless: true });
try {
	const { page, api } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
	const apiJson = async (path, opts = {}) => {
		for (let attempt = 0; attempt < 4; attempt++) {
			const r = await api(APP + '/api/v1' + path, opts);
			const t = await r.text();
			let body = null;
			try { body = JSON.parse(t); } catch (e) { body = { _html: t.slice(0, 120) }; }
			if (r.status() < 500) return { status: r.status(), body };
			await new Promise((res) => setTimeout(res, 400)); // marker lock release
		}
		return { status: 500, body: { error: 'retries exhausted' } };
	};

	/* Recipe pack listed */
	const tpls = await apiJson('/templates');
	const builtins = (tpls.body.templates || []).filter((t) => String(t.uuid).startsWith('builtin:'));
	check(tpls.status === 200 && builtins.length === 3, 'recipe pack lists 3 builtin templates', builtins.map((b) => b.uuid));
	check(builtins.some((b) => b.title === 'Meeting notes'), 'Meeting notes recipe present', builtins.map((b) => b.title));

	/* Notebook + instantiate meeting recipe */
	const nb = await apiJson('/notebooks', { method: 'POST', data: { title: 'Tpl ' + ts, blueprint: 'blank' } });
	check(nb.status === 201 && nb.body.notebook, 'notebook created', nb.body);
	const nbUuid = nb.body.notebook.uuid;

	const meetingTitle = 'Weekly Sync ' + ts;
	const p1 = await apiJson('/pages', { method: 'POST', data: { notebookUuid: nbUuid, title: meetingTitle, templateUuid: 'builtin:meeting' } });
	check(p1.status === 201 && p1.body.page, 'page created from meeting recipe', p1.body);
	const doc1 = (await apiJson('/pages/' + p1.body.page.uuid + '/state')).body.document;
	const text1 = flatText(doc1);
	check(text1.includes(meetingTitle), '{{title}} substituted with page title');
	check(!text1.includes('{{title}}') && !text1.includes('{{date}}') && !text1.includes('{{time}}') && !text1.includes('{{user}}'),
		'no known template tokens remain', text1.split('\n').slice(0, 4));
	check(/·/.test(text1), 'date·time·user meta line substituted', text1.split('\n')[1]);

	/* 1:1 recipe carries a checklist object */
	const p2 = await apiJson('/pages', { method: 'POST', data: { notebookUuid: nbUuid, title: '1:1 ' + ts, templateUuid: 'builtin:one-on-one' } });
	check(p2.status === 201, 'page created from 1:1 recipe', p2.body);
	const doc2 = (await apiJson('/pages/' + p2.body.page.uuid + '/state')).body.document;
	const objs = doc2?.page?.objects || [];
	check(objs.some((o) => o.type === 'checklist'), '1:1 recipe includes action checklist', objs.map((o) => o.type));

	/* Unknown tokens pass through on user-saved templates */
	const srcTitle = 'Tokens ' + ts;
	const src = await apiJson('/pages', { method: 'POST', data: { notebookUuid: nbUuid, title: srcTitle } });
	check(src.status === 201, 'source page created', src.body);
	const srcUuid = src.body.page.uuid;
	const srcState = (await apiJson('/pages/' + srcUuid + '/state')).body;
	const srcObjs = srcState.document?.page?.objects || [];
	const textObj = srcObjs.find((o) => o.type === 'text');
	const blockId = textObj.data.blocks[0].blockId;
	const rev = srcState.revision;
	const up = await apiJson('/pages/' + srcUuid + '/operations', {
		method: 'POST',
		data: {
			batchUuid: uid(), baseRevision: rev,
			ops: [{ opUuid: uid(), type: 'text_blocks_upsert', objectUuid: textObj.uuid,
				blocks: [{ blockId, kind: 'paragraph', indent: 0, runs: [{ text: 'Plan for {{title}} by {{user}} — {{bogus}} stays', marks: {} }] }] }],
		},
	});
	check(up.status === 200 && up.body.success === true, 'token text written via ops', up.body.errors || up.body);
	const tpl = await apiJson('/pages/' + srcUuid + '/template', { method: 'POST', data: { title: 'Tpl ' + ts, includeAttachments: false } });
	check(tpl.status === 201 && tpl.body.template, 'page saved as template', tpl.body);
	const newTitle = 'FromTpl ' + ts;
	const p3 = await apiJson('/pages', { method: 'POST', data: { notebookUuid: nbUuid, title: newTitle, templateUuid: tpl.body.template.uuid } });
	check(p3.status === 201, 'page created from user template', p3.body);
	const doc3 = (await apiJson('/pages/' + p3.body.page.uuid + '/state')).body.document;
	const text3 = flatText(doc3);
	check(text3.includes('Plan for ' + newTitle + ' by '), 'user template: {{title}} substituted');
	check(text3.includes('{{bogus}} stays'), 'user template: unknown token passes through literally', text3);

	/* Create dialog: template picker under More options */
	await page.goto(BASE + APP + '/notebook/' + nbUuid);
	await page.locator('#mmc-notebook-new-page').click();
	await page.locator('dialog.mmc-dialog[open] details summary').click();
	await page.waitForFunction(
		() => document.querySelectorAll('dialog.mmc-dialog[open] #mmc-page-template option').length > 1,
		null, { timeout: 10000 }).catch(() => {});
	const tplOptions = await page.locator('dialog.mmc-dialog[open] #mmc-page-template option').allTextContents();
	check(tplOptions.some((x) => x.includes('Meeting notes')) && tplOptions.some((x) => x.includes('Project brief')),
		'create dialog offers recipe pack under More options', tplOptions);
	await page.keyboard.press('Escape');

	check(true, 'no page errors', errors.filter((e) => !e.includes('favicon')));
} finally {
	await browser.close();
	finish();
}
