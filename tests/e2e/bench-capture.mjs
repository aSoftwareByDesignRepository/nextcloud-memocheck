/**
 * OT-02 capture-speed benchmark harness (server lanes).
 *
 * Measures the scriptable server/API paths on the dev fixture:
 *   1. capture  — create page + apply one text op (saved text note, server side)
 *   2. search   — GET /api/v1/search?q=… round-trip
 * Each flow runs N=20 times; reports p50/p75/p95 in ms.
 *
 * Device lanes (share-sheet photo, cold-start offline, web quick-capture UI
 * path) plug in the same way when the companion exists — currently env_gap.
 *
 * IMPORTANT (NFR-04): these numbers are `dev-fixture-server` measurements.
 * They must NEVER be published as device capture numbers. The comparison
 * page registers no capture-speed claim until physical-device numbers exist.
 *
 * Run: node tests/e2e/bench-capture.mjs [outfile.json] [reps]
 * Exit: 0 if all server-lane p75 ≤ 5000 ms budget, else 1.
 */
import { hostname, platform, arch } from 'node:os';
import { writeFileSync } from 'node:fs';
import { APP, chromium, login, stamp } from './helpers.mjs';
import { randomUUID } from 'node:crypto';

const OUT = process.argv[2] || '';
const REPS = Math.max(1, Number.parseInt(process.argv[3] || '20', 10) || 20);
const BUDGET_MS = 5000;

const pct = (samples, p) => {
	const s = [...samples].sort((a, b) => a - b);
	const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
	return Math.round(s[idx]);
};

const ts = stamp();
const browser = await chromium.launch({ headless: true });
const { api } = await login(browser);
const json = async (r) => r.json().catch(() => ({}));

// Fixture: one notebook + section reused by every capture rep (fresh page per rep).
// Setup is untimed, so it may retry typed lock contention (409 locked /
// 500) like the family smokes; the timed lanes below deliberately do
// NOT retry — a locked rep must fail loudly, never inflate/deflate a
// published-shape number.
const apiRetrySetup = async (path, options, tries = 6) => {
	let resp;
	for (let i = 0; i < tries; i++) {
		resp = await api(path, options);
		if (resp.status() !== 409 && resp.status() !== 500) return resp;
		await new Promise((res) => setTimeout(res, 700));
	}
	return resp;
};
let r = await apiRetrySetup(`${APP}/api/v1/notebooks`, { method: 'POST', data: { title: 'Bench ' + ts } });
let j = await json(r);
const nbUuid = j.notebook?.uuid;
if (!nbUuid) throw new Error('bench fixture notebook failed: ' + JSON.stringify(j).slice(0, 200));
r = await apiRetrySetup(`${APP}/api/v1/notebooks/${nbUuid}/sections`, { method: 'POST', data: { title: 'S1' } });
j = await json(r);
const sectionUuid = j.section?.uuid;
if (!sectionUuid) throw new Error('bench fixture section failed: ' + JSON.stringify(j).slice(0, 200));

const capture = async () => {
	const t0 = Date.now();
	r = await api(`${APP}/api/v1/sections/${sectionUuid}/pages`, { method: 'POST', data: { title: 'BenchPage ' + stamp() } });
	j = await json(r);
	const pageUuid = j.page?.uuid;
	if (!pageUuid) throw new Error('page create failed: ' + JSON.stringify(j).slice(0, 160));
	const st = await json(await api(`${APP}/api/v1/pages/${pageUuid}/state`));
	const textObject = st.document.page.objects.find((o) => o.type === 'text' && !o.deleted);
	const body = {
		batchUuid: randomUUID(),
		baseRevision: st.revision,
		ops: [{
			opUuid: randomUUID(), type: 'text_blocks_upsert', objectUuid: textObject.uuid,
			blocks: [{ blockId: 'bench-' + randomUUID(), kind: 'paragraph', indent: 0, runs: [{ text: 'bench capture ' + ts, marks: {} }] }],
		}],
	};
	r = await api(`${APP}/api/v1/pages/${pageUuid}/operations`, { method: 'POST', data: body });
	j = await json(r);
	if (!j.success) throw new Error('ops failed: ' + JSON.stringify(j).slice(0, 160));
	return Date.now() - t0;
};

const search = async () => {
	const t0 = Date.now();
	r = await api(`${APP}/api/v1/search?q=${encodeURIComponent('bench ' + ts)}`);
	j = await json(r);
	if (!j.success) throw new Error('search failed: ' + JSON.stringify(j).slice(0, 160));
	return Date.now() - t0;
};

const runLane = async (name, fn) => {
	const samples = [];
	for (let i = 0; i < REPS; i++) samples.push(await fn());
	const row = {
		flow: name,
		device: 'dev-fixture-server',
		n: samples.length,
		p50ms: pct(samples, 50),
		p75ms: pct(samples, 75),
		p95ms: pct(samples, 95),
		minMs: Math.min(...samples),
		maxMs: Math.max(...samples),
	};
	console.log(`${name}: n=${row.n} p50=${row.p50ms}ms p75=${row.p75ms}ms p95=${row.p95ms}ms (min ${row.minMs}, max ${row.maxMs})`);
	return row;
};

let rows = [];
let exit = 0;
try {
	rows.push(await runLane('capture-create-page+save-op (server)', capture));
	rows.push(await runLane('search-round-trip (server)', search));
	for (const row of rows) {
		if (row.p75ms > BUDGET_MS) {
			console.log(`BUDGET FAIL: ${row.flow} p75 ${row.p75ms}ms > ${BUDGET_MS}ms — capture-speed claim must not be published`);
			exit = 1;
		}
	}
} catch (e) {
	console.log('FAIL  bench exception: ' + e.message);
	exit = 1;
} finally {
	await browser.close();
}

const report = {
	protocol: 'OT-02 server lanes v1 (capture = create page + one text op; search = GET /api/v1/search)',
	device: 'dev-fixture-server',
	publishableAsDeviceNumbers: false,
	hardware: { hostname: hostname(), platform: platform(), arch: arch(), node: process.version },
	budgetMs: BUDGET_MS,
	rows,
};
const text = JSON.stringify(report, null, 2);
if (OUT) writeFileSync(OUT, text + '\n');
console.log(text);
process.exit(exit);
