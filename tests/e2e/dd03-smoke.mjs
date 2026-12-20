/**
 * DD-03 executable proof: dates, Upcoming, reminders, resurface digest.
 *
 *   - due/remind reserved props: format-validated server-side and inline
 *   - /api/v1/upcoming lanes (overdue/today/week/later) + rendered view
 *   - ReminderJob: setter-only notification, dedupe on rerun, due never notifies
 *   - Send-to-Tasks hidden + 404 when Tasks is not installed
 *   - resurface digest preference round-trip + nudges settings toggle
 *
 * DB ground truth via mariadb for mmc_remind_sent / oc_notifications;
 * the job runs through `occ background-job:execute`.
 *
 * Run: node tests/e2e/dd03-smoke.mjs
 */
import { execSync } from 'node:child_process';
import { APP, BASE, chromium, login, reporter, stamp, USER } from './helpers.mjs';

const ts = stamp();
const { check, finish } = reporter('DD-03 smoke');
const uid = () => crypto.randomUUID();

/* Repo root = nextcloud/ (tests/e2e → apps/memocheck → apps → nextcloud). */
const COMPOSE = new URL('../../../../docker-compose.yml', import.meta.url).pathname;
const sh = (cmd) => execSync(cmd, { encoding: 'utf8', shell: '/bin/bash' }).trim();
/* DB credential follows the lab's nextcloud/.env (NCDEV_MYSQL_PASSWORD);
 * the old hardcoded default drifted when the lab password rotated. */
const ENV_FILE = new URL('../../../../.env', import.meta.url).pathname;
const dbPass = (() => {
	if (process.env.NCDEV_MYSQL_PASSWORD) return process.env.NCDEV_MYSQL_PASSWORD;
	try {
		const line = execSync(`grep -m1 '^NCDEV_MYSQL_PASSWORD=' ${ENV_FILE}`, { encoding: 'utf8' }).trim();
		return line.replace(/^NCDEV_MYSQL_PASSWORD=/, '').replace(/^["']|["']$/g, '');
	} catch (e) { return 'nextcloud_password'; }
})();
const maria = (sql) => sh(`docker compose -f ${COMPOSE} exec -T mariadb mariadb -unextcloud -p'${dbPass}' nextcloud -N -e ${JSON.stringify(sql)}`);
const occ = (args) => sh(`docker compose -f ${COMPOSE} exec -T nextcloud php occ ${args}`);

/* `due` values are calendar dates in the reader's timezone (SPEC DD-03);
 * mmc_e2e's NC preference is Europe/Berlin. Deriving fixture dates in UTC
 * shifted every lane by one day during 23:00–24:00 UTC (00:00–01:00 Berlin) —
 * the product was right, the fixture was wrong. Anchor on Berlin's calendar
 * date, then offset in UTC date-space. */
const berlinToday = () => new Intl.DateTimeFormat('en-CA', {
	timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());
const ymd = (offsetDays) => {
	const [y, m, d] = berlinToday().split('-').map(Number);
	const date = new Date(Date.UTC(y, m - 1, d));
	date.setUTCDate(date.getUTCDate() + offsetDays);
	return date.toISOString().slice(0, 10);
};
const TODAY = ymd(0);

const browser = await chromium.launch({ headless: true });
try {
	const { page, api } = await login(browser);
	const errors = [];
	page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
	page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
	const apiJson = async (path, opts = {}) => {
		const r = await api(APP + '/api/v1' + path, opts);
		const t = await r.text();
		let body = null;
		try { body = JSON.parse(t); } catch (e) { body = { _html: t.slice(0, 120) }; }
		return { status: r.status(), body };
	};

	/* ---------------- fixture: notebook + dated pages ---------------- */
	const nb = await apiJson('/notebooks', { method: 'POST', data: { title: 'Dates ' + ts, blueprint: 'blank' } });
	check(nb.status === 201 && nb.body.notebook, 'notebook created', nb.body);
	const nbUuid = nb.body.notebook.uuid;
	const mk = {};
	for (const [key, title] of [['overdue', 'Over ' + ts], ['today', 'Tod ' + ts], ['week', 'Wk ' + ts], ['later', 'Lat ' + ts], ['dueonly', 'DueOnly ' + ts]]) {
		for (let attempt = 0; attempt < 4; attempt++) {
			const p = await apiJson('/pages', { method: 'POST', data: { notebookUuid: nbUuid, title } });
			if (p.status === 201) { mk[key] = p.body.page.uuid; break; }
			if (attempt === 3) { check(false, 'page created: ' + key, p.body); mk[key] = null; }
			await new Promise((res) => setTimeout(res, 400)); // marker lock release
		}
	}
	check(mk.overdue && mk.today && mk.week && mk.later && mk.dueonly, 'all 5 fixture pages created');

	const setProps = async (pageUuid, props) => {
		for (let attempt = 0; attempt < 4; attempt++) {
			const st = await apiJson('/pages/' + pageUuid + '/state');
			const r = await apiJson('/pages/' + pageUuid + '/operations', {
				method: 'POST',
				data: { batchUuid: uid(), baseRevision: st.body.revision, ops: [{ opUuid: uid(), type: 'page_meta_update', properties: props }] },
			});
			// Revision can advance between state fetch and ops post (indexer,
			// snapshot writer); refetch and retry on conflict.
			if (!(r.body && r.body.error === 'conflict')) return r;
			await new Promise((res) => setTimeout(res, 400));
		}
		return { status: 409, body: { error: 'conflict retries exhausted' } };
	};

	const dueMap = { overdue: ymd(-1), today: TODAY, week: ymd(3), later: ymd(30), dueonly: ymd(1) };
	const plan = {
		overdue: { due: dueMap.overdue, remind: TODAY },   // due today → must notify
		today: { due: dueMap.today },
		week: { due: dueMap.week },
		later: { due: dueMap.later },
		dueonly: { due: dueMap.dueonly },                 // due, no remind → never notifies
	};
	for (const k of Object.keys(plan)) {
		const r = await setProps(mk[k], plan[k]);
		check(r.status === 200 && r.body.success === true, 'props set: ' + k, r.body.errors || r.body);
	}

	/* Reserved-prop format contract is enforced server-side. */
	const bad = await setProps(mk.dueonly, { due: 'tomorrow' });
	check(bad.status >= 400 && (bad.body.error === 'invalid_document' || bad.body.ok === false), 'invalid due value rejected', bad.body);
	const badRemind = await setProps(mk.dueonly, { remind: 'soon' });
	check(badRemind.status >= 400, 'invalid remind value rejected', badRemind.body);

	/* ---------------- upcoming API lanes ---------------- */
	const up = await apiJson('/upcoming');
	check(up.status === 200 && Array.isArray(up.body.items), 'upcoming API responds', up.body);
	const items = (up.body.items || []).filter((i) => Object.values(mk).includes(i.uuid));
	const lanes = {};
	items.forEach((i) => { lanes[i.uuid] = i.lane; });
	check(items.length >= 5, 'upcoming lists all dated fixture pages', items.length);
	check(lanes[mk.overdue] === 'overdue' && lanes[mk.today] === 'today'
		&& lanes[mk.week] === 'week' && lanes[mk.later] === 'later' && lanes[mk.dueonly] === 'week',
		'lanes bucket dates correctly', lanes);

	/* ---------------- preferences round-trip ---------------- */
	const p0 = await apiJson('/preferences');
	check(p0.status === 200 && p0.body.preferences && p0.body.preferences.resurfaceDigest === false,
		'resurface digest defaults off', p0.body);
	const p1 = await apiJson('/preferences', { method: 'PUT', data: { resurfaceDigest: true } });
	check(p1.body.preferences && p1.body.preferences.resurfaceDigest === true, 'digest opt-in persists', p1.body);
	await apiJson('/preferences', { method: 'PUT', data: { resurfaceDigest: false } });

	/* ---------------- Send to Tasks (absent → hidden/404) ---------------- */
	const taskRes = await apiJson('/pages/' + mk.today + '/task', { method: 'POST', data: {} });
	const tasksEnabled = taskRes.status !== 404;
	check(true, 'tasks probe', { status: taskRes.status, enabled: tasksEnabled });
	if (!tasksEnabled) {
		check(taskRes.status === 404, 'send-to-tasks 404s when Tasks app absent', taskRes.status);
	}

	/* ---------------- reminder job: setter-only, dedupe, due-silent ---------------- */
	const jobRow = maria("SELECT id FROM oc_jobs WHERE class LIKE '%MemoCheck%ReminderJob%'");
	check(jobRow !== '', 'ReminderJob registered', jobRow);
	const runJob = () => occ(`background-job:execute --force-execute ${jobRow.split('\n')[0]}`);
	const sentCount = () => parseInt(maria(`SELECT COUNT(*) FROM oc_mmc_remind_sent WHERE uid='${USER}' AND page_uuid='${mk.overdue}'`), 10) || 0;
	const notifCount = (uuid) => parseInt(maria(`SELECT COUNT(*) FROM oc_notifications WHERE app='memocheck' AND user='${USER}' AND object_id='${uuid}'`), 10) || 0;

	// Clean slate for this page (earlier runs may have sent already).
	maria(`DELETE FROM oc_mmc_remind_sent WHERE page_uuid='${mk.overdue}'`);
	maria(`DELETE FROM oc_notifications WHERE app='memocheck' AND object_id IN ('${mk.overdue}','${mk.dueonly}','${mk.today}','${mk.week}','${mk.later}')`);

	runJob();
	const idxRow = maria(`SELECT set_by, remind FROM oc_mmc_remind_idx WHERE page_uuid='${mk.overdue}'`);
	check(idxRow.startsWith(USER), 'remind attribution recorded to setter', idxRow);
	check(sentCount() === 1, 'dedupe row written for due remind', sentCount());
	check(notifCount(mk.overdue) === 1, 'setter notified exactly once', notifCount(mk.overdue));
	check(notifCount(mk.dueonly) === 0, 'due-only page emits zero notifications', notifCount(mk.dueonly));
	check(notifCount(mk.today) + notifCount(mk.week) + notifCount(mk.later) === 0,
		'no notifications for pages without remind', '');

	runJob();
	check(sentCount() === 1 && notifCount(mk.overdue) === 1, 'second job run is a no-op (dedupe)', {
		sent: sentCount(), notif: notifCount(mk.overdue),
	});

	/* ---------------- UI: Upcoming view ---------------- */
	await page.goto(BASE + APP + '/upcoming', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('.mmc-upcoming__lane', { timeout: 30000 });
	const laneNames = await page.$$eval('.mmc-upcoming__lane-title', (els) => els.map((e) => e.textContent.trim()));
	check(laneNames.includes('Overdue') && laneNames.includes('Today') && laneNames.includes('This week') && laneNames.includes('Later'),
		'upcoming renders all four lanes', laneNames);
	await page.locator('.mmc-upcoming__lane--overdue .mmc-list-link', { hasText: 'Over ' + ts }).click();
	await page.waitForSelector('.mmc-block__ed', { timeout: 30000 });
	check(page.url().includes('/page/'), 'lane card opens its page', page.url());

	/* ---------------- UI: inline props validation + labels ---------------- */
	await page.click('#mmc-objects-details summary');
	await page.waitForSelector('#mmc-ed-props', { timeout: 15000 });
	await page.fill('#mmc-ed-props', 'due: bogus');
	await page.waitForSelector('.mmc-field-error', { timeout: 10000 });
	check(await page.getAttribute('#mmc-ed-props', 'aria-invalid') === 'true', 'invalid due marks field aria-invalid');
	await page.fill('#mmc-ed-props', 'due: ' + TODAY);
	await page.waitForFunction(() =>
		!document.querySelector('.mmc-field-error')
		&& document.querySelector('#mmc-ed-props-labels')?.textContent.startsWith('Due:'), null, { timeout: 10000 });
	check(true, 'valid due clears error and renders localized label');
	await page.waitForFunction(() => document.querySelector('#mmc-ed-status')?.textContent.includes('Saved'), null, { timeout: 30000 });

	/* Send-to-Tasks action absent from the page chrome when Tasks is off. */
	if (!tasksEnabled) {
		check(await page.locator('#mmc-send-tasks').count() === 0, 'no Tasks action in page chrome');
	}

	/* ---------------- UI: nudges settings toggle ---------------- */
	await page.goto(BASE + APP + '/settings/nudges', { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('#mmc-resurface-digest', { timeout: 30000 });
	await page.waitForFunction(() => document.querySelector('#mmc-resurface-digest')?.disabled === false
		|| document.querySelector('#mmc-resurface-digest') !== null, null, { timeout: 15000 });
	await page.click('label[for="mmc-resurface-digest"]');
	await page.waitForFunction(() => document.querySelector('#mmc-nudges-status')?.textContent.trim().length > 0, null, { timeout: 15000 });
	const pAfter = await apiJson('/preferences');
	check(pAfter.body.preferences.resurfaceDigest === true, 'nudges toggle writes preference', pAfter.body.preferences);
	await apiJson('/preferences', { method: 'PUT', data: { resurfaceDigest: false } }); // restore default

	check(errors.length === 0, 'no page errors', errors.slice(0, 5));
} finally {
	await browser.close();
}
process.exit(finish() ? 0 : 1);
