// @ts-check
/**
 * ATLAS screenshot-matrix capture for MemoCheck (design-system §VISUAL gate).
 *
 * Drives every surface in e2e/screenshot-matrix.json through the declared
 * viewport × state grid and writes PNGs into
 * .cursor/atlas-farm-v3/artifacts/memocheck/craft/web/. The gate script
 * check-screenshot-matrix.py verifies every declared cell exists and is a
 * real PNG (>4 KiB — blank/error frames fail).
 *
 * Fixtures: creates a timestamped notebook + page through the real API before
 * capture and deletes the notebook again afterwards — populated cells are
 * honest renders, not staged DOM.
 *
 * Dark cells: captured under emulated prefers-color-scheme dark (the e2e
 * user's theme follows the system scheme), reset afterwards.
 *
 * Run (from the app dir):
 *   node e2e/capture-screenshot-matrix.spec.js
 */
const fs = require('fs');
const path = require('path');

const MANIFEST = JSON.parse(
	fs.readFileSync(path.join(__dirname, 'screenshot-matrix.json'), 'utf8'));
const OUT = path.resolve(
	__dirname, '../../../../.cursor/atlas-farm-v3/artifacts/memocheck', MANIFEST.outDir);

/** Selector that proves the surface rendered. */
// Populated surfaces must show real rows, not the loading spinner — the
// fixture guarantees the notebook tile / section tree / editor state exist.
const READY = {
	'dashboard': { populated: '.mmc-note-tile' },
	'notebook': { populated: '.mmc-list-link' },
	'page': { populated: '.mmc-block__ed' },
	'settings-access': { current: '#mmc-access-save' },
	'settings-ai': { current: '#mmc-ai-section' },
	'settings-diagnostics': { current: '#mmc-reindex' },
};

const capturedFiles = [];
const failures = [];

async function shot(page, name, meta) {
	fs.mkdirSync(OUT, { recursive: true });
	const file = path.join(OUT, name);
	await page.screenshot({ path: file, fullPage: false });
	const size = fs.statSync(file).size;
	if (size < 4096) {
		failures.push(`${name} implausibly small (${size}B) — blank/error frame`);
	}
	capturedFiles.push({ file: name, ...meta });
}

async function main() {
	const { chromium, login, stamp, APP, BASE } = await import('../tests/e2e/helpers.mjs');
	const browser = await chromium.launch();
	const fixture = `matrix-${stamp()}`;
	let notebookUuid = null;
	let pageUuid = null;
	try {
		const { context, page, api } = await login(browser);
		// Admin-gated surfaces (access/ai settings) need an admin session.
		const admin = await login(browser, {
			user: process.env.NC_E2E_ADMIN_USER || 'admin',
			pass: process.env.NC_E2E_ADMIN_PASS || 'mmc-admin-pass-2026',
		});
		const pageFor = (surface) => (surface.admin ? admin.page : page);

		// Fixture: real notebook + page so populated cells show true content.
		const nbRes = await api(`${APP}/api/v1/notebooks`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			data: { title: `Matrix ${fixture}` },
		});
		const nb = await nbRes.json().catch(() => ({}));
		notebookUuid = nb?.notebook?.uuid || nb?.data?.notebook?.uuid || null;
		if (!notebookUuid) {
			throw new Error(`notebook fixture failed: ${nbRes.status()} ${JSON.stringify(nb)}`);
		}
		// Unfiled page at notebook root (no section) — same call the UI makes.
		const pgRes = await api(`${APP}/api/v1/pages`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			data: { notebookUuid, sectionUuid: '', title: `Matrix page ${fixture}` },
		});
		const pg = await pgRes.json().catch(() => ({}));
		pageUuid = pg?.page?.uuid || pg?.data?.page?.uuid || null;
		if (!pageUuid) {
			throw new Error(`page fixture failed: ${pgRes.status()} ${JSON.stringify(pg)}`);
		}

		const resolvePath = (surface) => {
			let p = surface.path;
			if (p.includes('{fixture}')) {
				const id = surface.fixture === 'page' ? pageUuid : notebookUuid;
				p = p.replace('{fixture}', id);
			}
			return `${APP}${p}`;
		};

		for (const surface of MANIFEST.surfaces) {
			for (const state of surface.states || ['current']) {
				const url = resolvePath(surface);
				const ready = (READY[surface.id] || {})[state] || '#mmc-main';
				const sPage = pageFor(surface);
				for (const vp of MANIFEST.viewports) {
					await sPage.setViewportSize({ width: vp.width, height: vp.height });
					await sPage.goto(`${BASE}${url}`, { waitUntil: 'domcontentloaded' });
					await sPage.waitForSelector(ready, { timeout: 30000 }).catch(() => {
						failures.push(`${surface.id} ${state} @${vp.name}: ready selector ${ready} not found (${url})`);
					});
					await shot(
						sPage,
						`${MANIFEST.prefix}-${surface.id}-${state}-${vp.name}.png`,
						{ surface: surface.id, state, viewport: vp.name });
				}
			}
		}

		// Dark cells: emulated dark color scheme at desktop width.
		await page.emulateMedia({ colorScheme: 'dark' });
		await admin.page.emulateMedia({ colorScheme: 'dark' });
		await page.setViewportSize({ width: 1280, height: 800 });
		for (const surface of MANIFEST.surfaces.filter((s) => s.dark)) {
			const firstState = (surface.states || ['current'])[0];
			const url = resolvePath(surface);
			const ready = (READY[surface.id] || {})[firstState] || '#mmc-main';
			const sPage = pageFor(surface);
			await sPage.goto(`${BASE}${url}`, { waitUntil: 'domcontentloaded' });
			await sPage.waitForSelector(ready, { timeout: 30000 }).catch(() => {
				failures.push(`${surface.id} dark: ready selector ${ready} not found`);
			});
			await shot(
				sPage,
				`${MANIFEST.prefix}-${surface.id}-${firstState}-desktop-dark.png`,
				{ surface: surface.id, state: firstState, viewport: 'desktop', theme: 'dark' });
		}
		await page.emulateMedia({ colorScheme: 'light' }).catch(() => {});
		await admin.context.close().catch(() => {});
		await context.close();
	} finally {
		if (notebookUuid) {
			const { context, api } = await login(browser);
			await api(`${APP}/api/v1/notebooks/${notebookUuid}`, { method: 'DELETE' }).catch(() => {});
			await context.close();
		}
		await browser.close();
		fs.mkdirSync(OUT, { recursive: true });
		fs.writeFileSync(
			path.join(OUT, '_screenshot-matrix-manifest.json'),
			JSON.stringify(
				{ lane: 'ds_chrome', stage: 'craft', spec: 'capture-screenshot-matrix', shots: capturedFiles },
				null, 2));
	}
	if (failures.length) {
		console.log(`screenshot-matrix: ${capturedFiles.length} shots, ${failures.length} FAILURE(S)`);
		for (const f of failures) console.log(`FAIL  ${f}`);
		process.exit(1);
	}
	console.log(`screenshot-matrix: ALL PASS (${capturedFiles.length} shots → ${OUT})`);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
