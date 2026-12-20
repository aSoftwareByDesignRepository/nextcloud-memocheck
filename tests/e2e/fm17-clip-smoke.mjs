import { chromium, login, reporter, BASE, ADMIN_USER, ADMIN_PASS } from './helpers.mjs';
import { execSync } from 'node:child_process';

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
	const composeDir = new URL('../../../../', import.meta.url).pathname;
	return execSync(`docker compose -f docker-compose.yml exec -T -u www-data nextcloud php -r '${php.replace(/'/g, "'\\''")}'`, { cwd: composeDir, encoding: 'utf8' }).trim();
}

const { check, finish } = reporter('fm17');
const browser = await chromium.launch();
const { api, context } = await login(browser, { user: ADMIN_USER, pass: ADMIN_PASS });
const agentCtx = await browser.newContext();
const agent = (path, opts) => agentCtx.request.fetch(BASE + path, opts);

// seat + token
await api('/index.php/apps/memocheck/api/v1/admin/license', { method: 'POST', headers: { 'content-type': 'application/json' }, data: { licenseKey: mintLicense(2) } });
await api('/index.php/apps/memocheck/api/v1/admin/license/seats', { method: 'POST', headers: { 'content-type': 'application/json' }, data: { userId: ADMIN_USER } });
const mint = await api('/index.php/apps/memocheck/agent/v1/tokens', { method: 'POST', headers: { 'content-type': 'application/json' }, data: { label: 'clip-' + Date.now(), preset: 'act' } });
const TOKEN = (await mint.json()).secret;
check(typeof TOKEN === 'string', 'token minted');
const AG = { 'X-MemoCheck-Agent': TOKEN, 'content-type': 'application/json' };
const CAP = '/index.php/apps/memocheck/agent/v1/tools/capture';

// 2: article clip with html + source
const html = '<article><h1>Clip Title</h1><p>First <b>bold</b> para with <a href="https://ex.com/a">a link</a>.</p><ul><li>one</li><li>two</li></ul><script>alert(1)</script><img src="x"><img src="y"></article>';
let r = await agent(CAP, { method: 'POST', headers: AG, data: { title: 'Clip A', html, source: 'https://ex.com/post', mode: 'article', clientRequestId: 'clip-k1' } });
let j = await r.json();
check(r.status() === 200 && j.success === true, 'clip accepted', { s: r.status(), j });
const pageUuid = j.page?.uuid;

// 3-6: verify converted page content
const pg = await api('/index.php/apps/memocheck/api/v1/pages/' + pageUuid);
const pgj = await pg.json();
let doc = pgj.page?.document;
if (typeof doc === 'string') doc = JSON.parse(doc);
const text = JSON.stringify(doc);
check(text.includes('heading1'), 'h1 → heading1');
check(text.includes('"bold":true'), 'bold mark survived');
check(text.includes('https://ex.com/a'), 'link run preserved');
check(!text.includes('alert'), 'script dropped entirely');
check(text.includes('bulletItem'), 'list items → bulletItem');
check(JSON.stringify(doc.page.properties || {}).includes('"dropped-images":"2"') || text.includes('image(s) were not captured'), 'dropped images annotated');

// 9: provenance properties
const props = doc.page.properties || {};
check(props.source === 'https://ex.com/post', 'source property');
check(!!props['captured-at'] && props['capture-mode'] === 'article', 'captured-at + capture-mode');

// 11-12: bookmark mode
r = await agent(CAP, { method: 'POST', headers: AG, data: { title: 'BK', mode: 'bookmark', source: 'https://paywall.example/x', note: 'read later', clientRequestId: 'clip-k2' } });
j = await r.json();
check(r.status() === 200 && j.success === true, 'bookmark captured');
let bkDoc = (await (await api('/index.php/apps/memocheck/api/v1/pages/' + j.page.uuid)).json()).page.document;
if (typeof bkDoc === 'string') bkDoc = JSON.parse(bkDoc);
check(JSON.stringify(bkDoc).includes('read later') && JSON.stringify(bkDoc).includes('paywall.example'), 'bookmark has url+note, no fabricated content');

// 13-16: failure paths
check((await agent(CAP, { method: 'POST', headers: AG, data: { html: '<p>x</p>', source: 'javascript:alert(1)', clientRequestId: 'clip-k3' } })).status() === 422, 'bad source scheme → 422');
check((await agent(CAP, { method: 'POST', headers: AG, data: { html: '<p>x</p>', mode: 'everything', clientRequestId: 'clip-k4' } })).status() === 422, 'bad mode → 422');
check((await agent(CAP, { method: 'POST', headers: AG, data: { html: '   ', clientRequestId: 'clip-k5' } })).status() !== 500, 'empty html → no 500');
const huge = '<p>' + 'x'.repeat(2_100_000) + '</p>';
check((await agent(CAP, { method: 'POST', headers: AG, data: { html: huge, clientRequestId: 'clip-k6' } })).status() === 422, 'oversize html → 422');

// 17: idempotent replay — same key twice → one page
const a1 = await agent(CAP, { method: 'POST', headers: AG, data: { title: 'Dup', text: 'same', clientRequestId: 'clip-idem' } });
const a2 = await agent(CAP, { method: 'POST', headers: AG, data: { title: 'Dup', text: 'same', clientRequestId: 'clip-idem' } });
const [j1, j2] = [await a1.json(), await a2.json()];
check(j1.page?.uuid === j2.page?.uuid, 'idempotent replay → same page');

// cleanup: restore shared baseline (no seats, no license)
await api('/index.php/apps/memocheck/api/v1/admin/license/seats/admin', { method: 'DELETE' });
await api('/index.php/apps/memocheck/api/v1/admin/license', { method: 'DELETE' });
await context.close(); await agentCtx.close(); await browser.close();
finish();
