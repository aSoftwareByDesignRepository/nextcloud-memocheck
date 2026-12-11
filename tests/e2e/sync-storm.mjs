/**
 * OT-01 concurrency/idempotency matrix — live fixture proof.
 *
 *   1. Replay storm: N concurrent POSTs of the SAME batchUuid → exactly-once
 *      (one winning application; losers get honest 409; replaying losers
 *      re-observe the recorded result — never a double-apply).
 *   2. Distinct-batch storm: M concurrent different batchUuids → CAS losers
 *      retry with a fresh baseRevision until accepted; every op lands once.
 *   3. Post-hoc replay: re-posting the winning batch returns the recorded
 *      revision — the op log, not luck, is the dedup.
 *
 * Run: node tests/e2e/sync-storm.mjs
 */
import { APP, BASE, chromium, login, reporter, stamp } from './helpers.mjs';
import { randomUUID } from 'node:crypto';

const rep = reporter('sync-storm');
const ts = stamp();
const browser = await chromium.launch({ headless: true });
const { api } = await login(browser);

const json = async (r) => r.json().catch(() => ({}));

const opsUrl = (pageUuid) => `${APP}/api/v1/pages/${pageUuid}/operations`;

const getState = async (pageUuid) => {
	const r = await api(`${APP}/api/v1/pages/${pageUuid}/state`);
	const j = await json(r);
	return j;
};

try {
	/* ---------- fixture ---------- */
	let r = await api(`${APP}/api/v1/notebooks`, { method: 'POST', data: { title: 'Storm NB ' + ts } });
	let j = await json(r);
	const nbUuid = j.notebook?.uuid;
	rep.check(!!nbUuid, 'notebook created', j);

	r = await api(`${APP}/api/v1/notebooks/${nbUuid}/sections`, { method: 'POST', data: { title: 'S1' } });
	j = await json(r);
	const sectionUuid = j.section?.uuid;
	rep.check(!!sectionUuid, 'section created', j);

	r = await api(`${APP}/api/v1/sections/${sectionUuid}/pages`, {
		method: 'POST', data: { title: 'StormPage ' + ts },
	});
	j = await json(r);
	const pageUuid = j.page?.uuid;
	rep.check(!!pageUuid, 'page created', j);

	let st = await getState(pageUuid);
	const textObject = st.document.page.objects.find((o) => o.type === 'text' && !o.deleted);
	const baseRev = st.revision;

	const opFor = (tag) => ({
		opUuid: randomUUID(),
		type: 'text_blocks_upsert',
		objectUuid: textObject.uuid,
		blocks: [{ blockId: 'storm-' + tag + '-' + ts, kind: 'paragraph', indent: 0, runs: [{ text: 'storm ' + tag + ' ' + ts, marks: {} }] }],
	});

	/* ---------- 1. replay storm (same batchUuid, 6 racers) ---------- */
	const stormBatch = { batchUuid: randomUUID(), baseRevision: baseRev, ops: [opFor('replay')] };
	const racers = await Promise.all(
		Array.from({ length: 6 }, () => api(opsUrl(pageUuid), { method: 'POST', data: stormBatch }).then(json).then((b) => ({ status: undefined, ...b }))),
	);
	const winners = racers.filter((b) => b.success === true);
	const conflicts = racers.filter((b) => b.success !== true);
	// Every racer must get a CLEAN outcome: accepted with the recorded
	// revision, or an honest 409 — never a 500/422 or divergent revisions.
	rep.check(
		conflicts.every((b) => b.error === 'conflict' || b.error === 'conflict_lost'),
		`replay storm: losers get honest conflict (${winners.length} won, ${conflicts.length} lost)`,
		racers.map((b) => b.error || b.revision),
	);
	rep.check(
		winners.every((b) => b.revision === winners[0].revision),
		'replay storm: all accepted racers report identical revision',
		winners.map((b) => b.revision),
	);

	// Whether a racer won in-burst or not, replaying the batch converges to
	// exactly one application — the op log is the dedup, not lock timing.
	const settle = await json(await api(opsUrl(pageUuid), { method: 'POST', data: stormBatch }));
	st = await getState(pageUuid);
	const replayBlocks = st.document.page.objects
		.flatMap((o) => o.data?.blocks || [])
		.filter((b) => (b.blockId || '').startsWith('storm-replay-'));
	rep.check(
		settle.success === true && replayBlocks.length === 1 && st.revision === baseRev + 1,
		'replay storm: op applied exactly once, revision +1',
		{ settle: settle.error || settle.revision, blocks: replayBlocks.length, revision: st.revision, expected: baseRev + 1 },
	);

	/* ---------- 2. distinct-batch storm with retry convergence ---------- */
	const tags = ['a', 'b', 'c', 'd'];
	const postBatch = async (tag) => {
		// Retry until accepted: a 409 means a concurrent batch won the CAS —
		// re-read the revision and re-post the same batch (exactly-once retry).
		for (let attempt = 0; attempt < 8; attempt++) {
			const cur = await getState(pageUuid);
			const body = { batchUuid: randomUUID(), baseRevision: cur.revision, ops: [opFor(tag)] };
			const resp = await api(opsUrl(pageUuid), { method: 'POST', data: body });
			const b = await json(resp);
			if (resp.status() !== 409) return { tag, body: b, attempts: attempt + 1 };
		}
		return { tag, body: { success: false, error: 'exhausted_retries' }, attempts: 8 };
	};
	const results = await Promise.all(tags.map(postBatch));
	rep.check(
		results.every((x) => x.body.success === true),
		`distinct storm: all ${tags.length} batches land after retry`,
		results.map((x) => ({ tag: x.tag, attempts: x.attempts, err: x.body.error })),
	);

	st = await getState(pageUuid);
	const landed = tags.filter((tag) =>
		st.document.page.objects.flatMap((o) => o.data?.blocks || []).some((b) => (b.blockId || '').startsWith('storm-' + tag + '-')),
	);
	rep.check(
		landed.length === tags.length && st.revision === baseRev + 1 + tags.length,
		'distinct storm: every op present, revision = base + storms',
		{ landed, revision: st.revision, expected: baseRev + 1 + tags.length },
	);

	/* ---------- 3. post-hoc replay ---------- */
	r = await api(opsUrl(pageUuid), { method: 'POST', data: stormBatch });
	j = await json(r);
	rep.check(
		j.success === true && j.revision === baseRev + 1,
		'post-hoc replay returns recorded revision (op-log dedup)',
		{ revision: j.revision, recorded: baseRev + 1 },
	);

	/* ---------- 4. stale same-block merge → conflict copy, no loss ---------- */
	// A edits against base R while B's change lands at R+1 first; A's batch
	// must merge — stored text stays canonical, A's edit survives as a
	// recorded conflict — never silently winning or silently lost.
	const cur = await getState(pageUuid);
	const blk = cur.document.page.objects
		.flatMap((o) => o.data?.blocks || [])
		.find((b) => (b.blockId || '').startsWith('storm-replay-'));
	const blockEdit = (tag, rev) => ({
		batchUuid: randomUUID(),
		baseRevision: rev,
		ops: [{
			opUuid: randomUUID(), type: 'text_blocks_upsert', objectUuid: textObject.uuid,
			blocks: [{ blockId: blk.blockId, kind: 'paragraph', indent: 0, runs: [{ text: 'edit-' + tag + ' ' + ts, marks: {} }] }],
		}],
	});
	r = await api(opsUrl(pageUuid), { method: 'POST', data: blockEdit('B', cur.revision) });
	j = await json(r);
	rep.check(j.success === true, 'stored edit lands at base revision', j);

	// A stale merge can still lose the file CAS transiently (the prior
	// request's whole-request lock may not have released yet) — retry the
	// same batchUuid; claim replay keeps it exactly-once.
	const aBatch = blockEdit('A', cur.revision);
	for (let i = 0; i < 8; i++) {
		r = await api(opsUrl(pageUuid), { method: 'POST', data: aBatch });
		j = await json(r);
		if (j.success === true) break;
	}
	rep.check(
		j.success === true && j.merged === true,
		'stale same-block edit merges (not a silent overwrite)',
		{ status: r.status(), merged: j.merged, error: j.error },
	);

	const final = await getState(pageUuid);
	const canonical = JSON.stringify(final.document.page.objects);
	rep.check(
		canonical.includes('edit-B ' + ts),
		'stored version stays canonical after merge',
		{ foundB: canonical.includes('edit-B ' + ts) },
	);

	r = await api(`${APP}/api/v1/pages/${pageUuid}/conflicts`);
	j = await json(r);
	// Tray rows name preserved copy objects; each copy lives in the canonical
	// document and carries its losing edit's text verbatim. (Other rows may
	// exist from earlier storm merges — match the copy holding edit-A.)
	const copyUuids = new Set((j.conflicts || []).map((c) => c.conflictUuid));
	const copies = final.document.page.objects.filter((o) => copyUuids.has(o.uuid));
	const hasA = copies.some((o) => JSON.stringify(o.data?.blocks || []).includes('edit-A ' + ts));
	rep.check(
		(j.count || 0) > 0 && hasA,
		'losing edit survives as a conflict-copy object',
		{ count: j.count, copies: copies.length, hasA },
	);
} catch (e) {
	rep.check(false, 'exception: ' + e.message);
} finally {
	await browser.close();
}

process.exit(rep.finish() ? 0 : 1);
