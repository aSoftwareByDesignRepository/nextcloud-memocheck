<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Controller;

use OCA\MemoCheck\AppInfo\Application;
use OCA\MemoCheck\Service\AccessControlService;
use OCA\MemoCheck\Service\LicenseService;
use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\SettingsService;
use OCA\MemoCheck\Support\AssetRegistrar;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\NotFoundResponse;
use OCP\AppFramework\Http\RedirectResponse;
use OCP\AppFramework\Http\Response;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\AppFramework\Services\IInitialState;
use OCP\IConfig;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\L10N\IFactory;
use OCP\Util;

class PageController extends Controller {
	public function __construct(
		IRequest $request,
		private IURLGenerator $urlGenerator,
		private IFactory $l10nFactory,
		private NotebookService $notebooks,
		private SettingsService $settings,
		private AccessControlService $access,
		private LicenseService $license,
		private \OCA\MemoCheck\Agent\AgentSettingsPayload $agentSettings,
		private IInitialState $initialState,
		private IConfig $config,
		private \OCP\App\IAppManager $appManager,
		private ?string $userId,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function index(): TemplateResponse {
		$l = $this->l10nFactory->get(Application::APP_ID);
		return $this->page('workspace', $l->t('Notebooks'), 'workspace', 'home',
			$l->t('Capture notes, link ideas, and keep everything in Nextcloud Files.'), [
				'view' => 'home',
			]);
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function inbox(): TemplateResponse {
		$l = $this->l10nFactory->get(Application::APP_ID);
		return $this->page('workspace', $l->t('Inbox'), 'workspace', 'inbox',
			$l->t('Process captured pages one at a time — file, tag, or delete.'), [
				'view' => 'inbox',
			]);
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function upcoming(): TemplateResponse {
		$l = $this->l10nFactory->get(Application::APP_ID);
		return $this->page('workspace', $l->t('Upcoming'), 'workspace', 'calendar',
			$l->t('Pages with a due date, grouped by when they need attention.'), [
				'view' => 'upcoming',
			]);
	}

	/**
	 * Legacy /map bookmark target — the graph-map page was removed
	 * 2026-12-11 (owner decision); send stale links Home instead of
	 * serving a surface (or a bare 404).
	 */
	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function map(): RedirectResponse {
		return new RedirectResponse($this->urlGenerator->linkToRoute('memocheck.page.index'));
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function notebook(string $notebookUuid): TemplateResponse {
		$l = $this->l10nFactory->get(Application::APP_ID);
		return $this->page('workspace', $l->t('Notebook'), 'workspace', 'file-text', '', [
			'view' => 'notebook', 'notebookUuid' => $notebookUuid,
		]);
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function pageView(string $pageUuid): TemplateResponse {
		$l = $this->l10nFactory->get(Application::APP_ID);
		return $this->page('workspace', $l->t('Page'), 'workspace', 'file-text',
			$l->t('Write here. Everything saves automatically to a file in Nextcloud Files.'), [
				'view' => 'page', 'pageUuid' => $pageUuid,
			]);
	}

	/**
	 * Files open action target (FM-12): resolve a Files node id to its
	 * page uuid and hand off to the page route. Unresolvable or
	 * inaccessible ids collapse to a uniform 404 — this route must not
	 * distinguish "not a MemoCheck page" from "no permission".
	 */
	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function openFile(string $fileId): Response {
		$uid = $this->userId ?? '';
		if ($uid === '' || !ctype_digit($fileId)) {
			return new NotFoundResponse();
		}
		try {
			$found = $this->notebooks->pageUuidForFileId($uid, (int)$fileId);
		} catch (\Throwable) {
			$found = null;
		}
		$uuid = (string)($found['pageUuid'] ?? '');
		if ($found === null || $uuid === '') {
			return new NotFoundResponse();
		}
		return new RedirectResponse($this->urlGenerator->linkToRoute('memocheck.page.pageView', ['pageUuid' => $uuid]));
	}

	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function settings(string $section): TemplateResponse {
		$l = $this->l10nFactory->get(Application::APP_ID);
		$allowed = ['access', 'license', 'ai', 'agent', 'diagnostics', 'nudges'];
		if (!in_array($section, $allowed, true)) {
			$section = 'diagnostics';
		}
		if ($section === 'nudges') {
			Util::addScript(Application::APP_ID, 'nudges');
		}
		$uid = $this->userId ?? '';
		$isAppAdmin = $uid !== '' && $this->access->isAppAdmin($uid);
		$params = [
			'settingsSection' => $section,
			'isAppAdmin' => $isAppAdmin,
		];
		if ($section === 'license') {
			Util::addStyle(Application::APP_ID, 'common/license-page');
			Util::addScript(Application::APP_ID, 'common/license-page');
			$params = array_merge($params, $this->licensePageParams());
		}
		if ($section === 'agent') {
			Util::addScript(Application::APP_ID, 'agent-access');
			Util::addStyle(Application::APP_ID, 'agent-access');
			$params['agentAccess'] = $this->agentSettings->payload($uid);
		}
		$sectionTitles = [
			'access' => $l->t('Access'),
			'license' => $l->t('License'),
			'ai' => $l->t('AI'),
			'agent' => $l->t('AI access (MCP)'),
			'diagnostics' => $l->t('Diagnostics'),
			'nudges' => $l->t('Nudges'),
		];
		return $this->page('settings', $l->t('Settings'), 'settings', 'settings',
			(string)($sectionTitles[$section] ?? ''), ['section' => $section], $params);
	}

	/**
	 * Shared page builder — shell assets, nav groups, boot state.
	 */
	private function page(string $pageId, string $title, string $template, string $icon, string $help = '', array $boot = [], array $templateParams = []): TemplateResponse {
		$l = $this->l10nFactory->get(Application::APP_ID);
		if ($template === 'workspace') {
			// App-specific workspace pack (kept out of the synced
			// AssetRegistrar so the shell file stays drift-free):
			// icons (via registerScripts) → files-picker → file-drop →
			// editor modules → pages/workspace. Editor modules must load
			// BEFORE pages/workspace.js — it destructures
			// window.MMCEditorModel at IIFE top-level.
			AssetRegistrar::register('');
			Util::addScript(Application::APP_ID, 'common/files-picker');
			if (is_file(__DIR__ . '/../../css/common/file-drop.css')) {
				Util::addStyle(Application::APP_ID, 'common/file-drop');
				Util::addScript(Application::APP_ID, 'common/file-drop');
			}
			foreach (['editor/model', 'editor/embeds', 'editor/board', 'editor/shapes', 'editor/ink', 'editor/canvas'] as $mod) {
				if (is_file(__DIR__ . '/../../js/' . $mod . '.js')) {
					Util::addScript(Application::APP_ID, $mod);
				}
			}
			Util::addScript(Application::APP_ID, 'pages/workspace');
		} else {
			AssetRegistrar::register($template);
		}
		// The Ctrl+K jump launcher lives on every app page.
		Util::addScript(Application::APP_ID, 'launcher');

		$uid = $this->userId ?? '';
		$isAppAdmin = $uid !== '' && $this->access->isAppAdmin($uid);
		$home = $this->urlGenerator->linkToRoute('memocheck.page.index');
		$section = (string)($boot['section'] ?? '');
		// Two groups: the workspace.js tree region mounts between them —
		// Home sits above the notebook tree, Diagnostics below it.
		$nav = [
			['label' => $l->t('Workspace'), 'items' => [
				['id' => 'dashboard', 'label' => $l->t('Home'), 'hint' => $l->t('Overview and quick capture'), 'href' => $home, 'icon' => 'home', 'active' => $pageId === 'workspace' && ($boot['view'] ?? '') !== 'inbox'],
				['id' => 'inbox', 'label' => $l->t('Process inbox'), 'hint' => $l->t('File, tag, or clear captured pages'), 'href' => $this->urlGenerator->linkToRoute('memocheck.page.inbox'), 'icon' => 'inbox', 'active' => ($boot['view'] ?? '') === 'inbox'],
				['id' => 'upcoming', 'label' => $l->t('Upcoming'), 'hint' => $l->t('Pages with a due date'), 'href' => $this->urlGenerator->linkToRoute('memocheck.page.upcoming'), 'icon' => 'calendar', 'active' => ($boot['view'] ?? '') === 'upcoming'],
			]],
			['label' => $l->t('Tools'), 'items' => [
				['id' => 'diagnostics', 'label' => $l->t('Diagnostics'), 'hint' => $l->t('Index and unfiled pages'), 'href' => $this->urlGenerator->linkToRoute('memocheck.page.settings', ['section' => 'diagnostics']), 'icon' => 'activity', 'active' => $pageId === 'settings' && $section === 'diagnostics'],
			]],
		];

		// Personal settings are available to everyone; admin sections only to app admins.
		$settingsNav = [[
			'id' => 'settings-nudges',
			'label' => $l->t('Nudges'),
			'hint' => $l->t('Reminders and resurfacing'),
			'href' => $this->urlGenerator->linkToRoute('memocheck.page.settings', ['section' => 'nudges']),
			'icon' => 'bell',
			'active' => $pageId === 'settings' && $section === 'nudges',
		]];
		if ($isAppAdmin) {
			$settingsItems = [
				'access' => [$l->t('Access'), $l->t('Who may open MemoCheck'), 'lock'],
				'license' => [$l->t('License'), $l->t('Organisation license'), 'file-check'],
				'ai' => [$l->t('AI'), $l->t('Assistance features'), 'activity'],
				'agent' => [$l->t('AI access (MCP)'), $l->t('Agent tokens'), 'handshake'],
			];
			foreach ($settingsItems as $id => $meta) {
				$settingsNav[] = [
					'id' => 'settings-' . $id,
					'label' => $meta[0],
					'hint' => $meta[1],
					'href' => $this->urlGenerator->linkToRoute('memocheck.page.settings', ['section' => $id]),
					'icon' => $meta[2],
					'active' => $pageId === 'settings' && $section === $id,
				];
			}
		}

		$this->initialState->provideInitialState('boot', [
			'apiBase' => '/api/v1',
			'role' => ['appAdmin' => $isAppAdmin],
			'page' => $pageId,
			'params' => $boot,
			'features' => ['tasks' => $uid !== '' && $this->appManager->isEnabledForUser('tasks'), 'calendar' => $uid !== '' && $this->appManager->isEnabledForUser('calendar'), 'siblings' => ['calendar' => $uid !== '' && $this->appManager->isEnabledForUser('calendar'), 'tasks' => $uid !== '' && $this->appManager->isEnabledForUser('tasks'), 'deck' => $uid !== '' && $this->appManager->isEnabledForUser('deck'), 'ticketcheck' => $uid !== '' && $this->appManager->isEnabledForUser('ticketcheck'), 'customercheck' => $uid !== '' && $this->appManager->isEnabledForUser('customercheck'), 'projectcheck' => $uid !== '' && $this->appManager->isEnabledForUser('projectcheck')]],
		]);

		return new TemplateResponse(Application::APP_ID, 'main', array_merge([
			'pageId' => $pageId,
			'pageTemplate' => $template,
			'pageTitle' => $title,
			'pageHelp' => $help,
			'pageIcon' => $icon,
			'roleLabel' => $isAppAdmin ? $l->t('App admin') : $l->t('Member'),
			'brandIcon' => 'file-text',
			'brandTitle' => $l->t('MemoCheck'),
			'brandSubtitle' => $l->t('Second brain'),
			'navGroups' => $nav,
			'settingsNav' => $settingsNav,
			'footerPartial' => __DIR__ . '/../../templates/parts/feedback-nav-footer.php',
			'urls' => ['home' => $home],
			'clientHints' => $this->clientHints($uid),
		], $templateParams));
	}

	/** Real per-user locale/timezone hints — never hardcoded en-US/UTC. */
	private function clientHints(string $uid): array {
		$locale = trim($uid !== '' ? (string)$this->config->getUserValue($uid, 'core', 'locale', '') : '');
		$timezone = trim($uid !== '' ? (string)$this->config->getUserValue($uid, 'core', 'timezone', '') : '');
		if ($locale === '') {
			$locale = trim((string)$this->config->getSystemValue('default_locale', 'en'));
		}
		if ($timezone === '') {
			$timezone = trim((string)$this->config->getSystemValue('default_timezone', 'UTC'));
		}
		$locale = str_replace('_', '-', $locale !== '' ? $locale : 'en');
		$lang = strtolower((string)preg_split('/[-_]/', $locale)[0]);
		return ['locale' => $locale, 'htmlLang' => $lang !== '' ? $lang : 'en', 'timezone' => $timezone !== '' ? $timezone : 'UTC'];
	}

	/** @return array<string,mixed> license-page pack params (SPEC.md FM-13). */
	private function licensePageParams(): array {
		$state = $this->license->state();
		$inv = $this->license->seatInventory();
		$l = $this->l10nFactory->get(Application::APP_ID);
		return [
			'license' => $state === null ? null : [
				'active' => true,
				'cryptographicallyValid' => true,
				'dateValid' => $state['valid'],
				'validUntil' => $state['validUntil'],
				'customerId' => $state['customerId'],
			],
			'productCode' => 'MMC2',
			'companionText' => $l->t('the MemoCheck mobile companion app'),
			'seatAppName' => $l->t('the MemoCheck mobile companion app'),
			'mobileSeatsUsed' => (int)$inv['used'],
			'mobileSeatsLimit' => (int)$inv['total'],
			'mobileSeats' => array_map(static fn ($s) => [
				'userId' => $s['uid'],
				'displayName' => $s['uid'],
				'assignedAt' => $s['assigned_at'],
			], $inv['seats']),
			'showMobileSeats' => true,
			'showTerminal' => false,
			'terminals' => [],
			'instanceId' => $this->license->getInstanceIdForBinding(),
			'instanceBound' => true,
			'licenseRenewMailto' => 'mailto:info@software-by-design.de?subject=' . rawurlencode('MemoCheck License (MMC2)'),
			'productsUrl' => 'https://nextcloud.software-by-design.de/',
			'apiLicenseUrl' => $this->urlGenerator->linkToRoute('memocheck.api.applyLicense'),
			'apiClearLicenseUrl' => $this->urlGenerator->linkToRoute('memocheck.api.removeLicense'),
			'apiSeatsUrl' => $this->urlGenerator->linkToRoute('memocheck.api.listSeats'),
			'apiSeatsBatchUrl' => $this->urlGenerator->linkToRoute('memocheck.api.assignSeatsBatch'),
			'apiRemoveSeatUrl' => $this->urlGenerator->linkToRoute('memocheck.api.removeSeatPost'),
			'apiSearchUsersUrl' => $this->urlGenerator->linkToRoute('memocheck.api.searchDirectoryUsers'),
			'requesttoken' => Util::callRegister(),
		];
	}
}
