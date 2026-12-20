/**
 * Shared Playwright helper for MemoCheck executable UI/API proofs.
 *
 * Runs against the lab Nextcloud container (docker compose service `nextcloud`,
 * http://127.0.0.1:8081). Playwright resolves from the workspace `website`
 * node_modules by default; override with PLAYWRIGHT_MODULE=/abs/path/index.mjs.
 */
import { existsSync } from 'node:fs';

const modulePath = process.env.PLAYWRIGHT_MODULE
	|| new URL('../../../../../website/node_modules/playwright/index.mjs', import.meta.url).pathname;

if (!existsSync(modulePath)) {
	throw new Error(`Playwright not found at ${modulePath}. Set PLAYWRIGHT_MODULE to its index.mjs.`);
}

const { chromium: _chromium } = await import(modulePath);

// Cache may hold a browser build for a different playwright version (the lab
// updates playwright independently). PLAYWRIGHT_CHROMIUM_EXECUTABLE pins a
// known-good binary instead of forcing a re-download.
export const chromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
	? { ..._chromium, launch: (opts = {}) => _chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, ...opts }) }
	: _chromium;

export const BASE = process.env.NC_BASE_URL || 'http://127.0.0.1:8081';
export const USER = process.env.NC_E2E_USER || 'mmc_e2e';
export const PASS = process.env.NC_E2E_PASS || 'mmc-e2e-passphrase-2026';
export const OTHER_USER = process.env.NC_E2E_OTHER_USER || 'mmc_e2e_b';
export const OTHER_PASS = process.env.NC_E2E_OTHER_PASS || 'mmc-e2e-passphrase-2026-b';
/* Dedicated lab admin (occ user:add --group admin mmc_admin). The pre-existing
 * `admin` account is shared with other sessions and its password drifts, so
 * the harness owns its own admin instead of depending on that one. */
export const ADMIN_USER = process.env.NC_E2E_ADMIN || 'mmc_admin';
export const ADMIN_PASS = process.env.NC_E2E_ADMIN_PASS || 'mmc-admin-pass-2026';

export function reporter(label) {
	const rows = [];
	return {
		check(ok, message, detail) {
			rows.push([ok, message]);
			console.log(`${ok ? 'PASS' : 'FAIL'}  ${message}${ok || detail === undefined ? '' : '  ' + JSON.stringify(detail)}`);
		},
		finish() {
			const failures = rows.filter(([ok]) => !ok).length;
			console.log(`\n${label}: ${failures === 0 ? 'ALL PASS' : failures + ' FAILURE(S)'} (${rows.length} checks)`);
			return failures === 0;
		},
	};
}

export async function login(browser, { user = USER, pass = PASS, appPath = '/index.php/apps/memocheck/' } = {}) {
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
	if (page.url().includes('/login')) {
		await page.waitForSelector('#user', { timeout: 60000 });
		await page.fill('#user', user);
		await page.fill('#password', pass);
		await page.locator('form[name=login] button[type=submit]').click();
		try {
			await page.waitForURL((url) => !url.pathname.includes('/login'), { timeout: 60000 });
		} catch (e) {
			const body = await page.locator('body').innerText().catch(() => '');
			throw new Error('login did not complete for ' + user + ' at ' + BASE + ' (url=' + page.url() + '): ' + body.slice(0, 300).replace(/\s+/g, ' '));
		}
	}
	await page.goto(BASE + appPath, { waitUntil: 'domcontentloaded' });
	const token = await page.evaluate(() => window.OC?.requestToken || '');
	const api = (path, options = {}) => context.request.fetch(BASE + path, {
		...options,
		headers: { requesttoken: token, ...(options.headers || {}) },
	});
	return { context, page, token, api };
}

/** Unique suffix for fixtures; keeps reruns independent. */
export function stamp() {
	return new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 17);
}

export const APP = '/index.php/apps/memocheck';
