<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Controller;

use OCA\MemoCheck\AppInfo\Application;
use OCA\MemoCheck\Http\AttachmentResponse;
use OCA\MemoCheck\Service\AccessControlService;
use OCA\MemoCheck\Service\LicenseService;
use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\ReferenceCardService;
use OCA\MemoCheck\Service\OpLogService;
use OCA\MemoCheck\Service\ReminderService;
use OCA\MemoCheck\Service\SettingsService;
use OCA\MemoCheck\Service\ShareService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\DataResponse;
use OCP\IRequest;
use OCP\IUserManager;

/**
 * JSON API for the file-native notebook model (SPEC.md §5.15, FM-01/06/07/10/14).
 *
 * All failures use the canonical envelope {success:false,error,message,fields}.
 * Inaccessible or missing UUIDs uniformly collapse to 404 not_found.
 */
class ApiController extends Controller {
	public function __construct(
		IRequest $request,
		private NotebookService $notebooks,
		private ReferenceCardService $refCards,
		private OpLogService $opLog,
		private ShareService $shares,
		private SettingsService $settings,
		private AccessControlService $access,
		private LicenseService $license,
		private IUserManager $userManager,
		private \OCP\IGroupManager $groupManager,
		private ?ReminderService $reminders = null,
		private ?string $userId = null,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	private function uid(): string {
		return $this->userId ?? '';
	}

	/** @param array<string,mixed> $result */
	private function respond(array $result): DataResponse {
		$status = (int)($result['_status'] ?? 0);
		unset($result['_status']);
		$ok = (bool)($result['success'] ?? false);
		$result['ok'] = $ok;
		if (!isset($result['fields'])) {
			$result['fields'] = (object)[];
		}
		return new DataResponse($result, $status > 0 ? $status : ($ok ? 200 : 422));
	}

	private function created(array $result): DataResponse {
		$response = $this->respond($result);
		if ($response->getStatus() === 200) {
			$response->setStatus(201);
		}
		return $response;
	}

	/** @return array<string,mixed> */
	private function body(): array {
		$body = $this->request->getParams();
		return is_array($body) ? $body : [];
	}

	private function error(string $error, string $message, int $status): DataResponse {
		return new DataResponse([
			'ok' => false,
			'success' => false,
			'error' => $error,
			'message' => $message,
			'fields' => (object)[],
		], $status);
	}

	/* --------------------------------------------------------------------- */
	/* Bootstrap / state / versions                                          */
	/* --------------------------------------------------------------------- */

	#[NoAdminRequired]
	public function bootstrap(): DataResponse {
		$uid = $this->uid();
		$notebooks = $this->notebooks->listNotebooks($uid);
		$pages = $this->notebooks->listPages($uid);
		usort($pages, static fn($a, $b) => strcmp((string)$b['updatedAt'], (string)$a['updatedAt']));
		return new DataResponse([
			'ok' => true,
			'success' => true,
			'data' => [
				'accessDoor' => $this->settings->accessDoorSummary() + ['isAppAdmin' => $this->access->isAppAdmin($uid)],
				'capabilities' => [
					'createNotebook' => true,
					'createSection' => true,
					'createPage' => true,
					'uploadAttachment' => true,
					'exportMarkdown' => true,
				],
				'limits' => [
					'maxSectionDepth' => NotebookService::MAX_SECTION_DEPTH,
					'maxPageBytes' => NotebookService::MAX_PAGE_BYTES,
					'maxAttachmentBytes' => NotebookService::MAX_ATTACHMENT_BYTES,
					'maxPageAttachmentBytes' => NotebookService::MAX_PAGE_ATTACHMENT_BYTES,
				],
				'syncGeneration' => $this->opLog->syncGeneration(),
				'notebooks' => $notebooks,
				'pages' => array_slice($pages, 0, 20),
				'featureFlags' => [
					'operationsSync' => true,
					'snapshots' => false,
					'mobileProtocol' => false,
					'ai' => false,
					'clipper' => false,
				],
			],
		]);
	}

	#[NoAdminRequired]
	public function state(string $pageUuid, string $sinceRevision = ''): DataResponse {
		$result = $this->notebooks->getPage($this->uid(), $pageUuid);
		if (!($result['success'] ?? false)) {
			return $this->respond($result);
		}
		$page = $result['page'];
		$revision = (int)($page['revision'] ?? 0);
		$base = $sinceRevision !== '' ? (int)$sinceRevision : null;
		if ($base !== null && $base === $revision) {
			return new DataResponse([
				'ok' => true,
				'success' => true,
				'unchanged' => true,
				'pageUuid' => $pageUuid,
				'revision' => $revision,
				'syncGeneration' => $page['syncGeneration'] ?? '',
			]);
		}
		return new DataResponse([
			'ok' => true,
			'success' => true,
			'unchanged' => false,
			'pageUuid' => $pageUuid,
			'revision' => $revision,
			'syncGeneration' => $page['syncGeneration'] ?? '',
			'document' => $page['document'] ?? null,
			'readOnly' => (bool)($page['readOnly'] ?? false),
			'etag' => (string)($page['etag'] ?? ''),
		]);
	}

	#[NoAdminRequired]
	public function versions(string $pageUuid): DataResponse {
		$cursorRaw = $this->request->getParam('cursor', '0');
		$cursor = is_string($cursorRaw) && ctype_digit($cursorRaw) ? (int)$cursorRaw : 0;
		$limitRaw = $this->request->getParam('limit', '50');
		$limit = is_string($limitRaw) && ctype_digit($limitRaw) ? (int)$limitRaw : 50;
		return $this->respond($this->notebooks->listVersions($this->uid(), $pageUuid, $cursor, $limit));
	}

	#[NoAdminRequired]
	public function restore(string $pageUuid): DataResponse {
		$body = $this->body();
		$snapshotId = $body['snapshotId'] ?? 0;
		if (is_string($snapshotId) && ctype_digit($snapshotId)) {
			$snapshotId = (int)$snapshotId;
		}
		return $this->respond($this->notebooks->restoreSnapshot(
			$this->uid(),
			$pageUuid,
			is_int($snapshotId) ? $snapshotId : 0,
			($body['confirm'] ?? false) === true
		));
	}

	/* --------------------------------------------------------------------- */
	/* Notebooks / sections / pages                                          */
	/* --------------------------------------------------------------------- */

	#[NoAdminRequired]
	public function listNotebooks(): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'notebooks' => $this->notebooks->listNotebooks($this->uid())]);
	}

	#[NoAdminRequired]
	public function createNotebook(string $title = '', string $blueprint = 'blank', string $color = 'none', string $icon = ''): DataResponse {
		return $this->created($this->notebooks->createNotebook($this->uid(), $title, $blueprint, $color, $icon));
	}

	#[NoAdminRequired]
	public function renameNotebook(string $notebookUuid): DataResponse {
		$body = $this->body();
		$title = isset($body['title']) && is_string($body['title']) ? $body['title'] : '';
		// WB-05: color/icon are independently optional; absent = unchanged.
		$color = array_key_exists('color', $body) && is_string($body['color']) ? $body['color'] : null;
		$icon = array_key_exists('icon', $body) && is_string($body['icon']) ? $body['icon'] : null;
		return $this->respond($this->notebooks->renameNotebook($this->uid(), $notebookUuid, $title, $color, $icon));
	}

	#[NoAdminRequired]
	public function deleteNotebook(string $notebookUuid): DataResponse {
		return $this->respond($this->notebooks->deleteNotebook($this->uid(), $notebookUuid));
	}

	#[NoAdminRequired]
	public function listSections(string $notebookUuid): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'sections' => $this->notebooks->listSections($this->uid(), $notebookUuid)]);
	}

	#[NoAdminRequired]
	public function createSection(string $notebookUuid, string $title = '', string $parentSectionUuid = ''): DataResponse {
		return $this->created($this->notebooks->createSection($this->uid(), $notebookUuid, $parentSectionUuid, $title));
	}

	#[NoAdminRequired]
	public function renameSection(string $sectionUuid): DataResponse {
		$body = $this->body();
		$title = isset($body['title']) && is_string($body['title']) ? $body['title'] : '';
		return $this->respond($this->notebooks->renameSection($this->uid(), $sectionUuid, $title));
	}

	#[NoAdminRequired]
	public function deleteSection(string $sectionUuid): DataResponse {
		return $this->respond($this->notebooks->deleteSection($this->uid(), $sectionUuid));
	}

	#[NoAdminRequired]
	public function moveSection(string $sectionUuid): DataResponse {
		$body = $this->body();
		$targetParentUuid = isset($body['targetParentUuid']) && is_string($body['targetParentUuid']) ? $body['targetParentUuid'] : '';
		$targetIndex = $body['targetIndex'] ?? null;
		if (is_string($targetIndex) && ctype_digit($targetIndex)) { $targetIndex = (int)$targetIndex; }
		return $this->respond($this->notebooks->moveSection($this->uid(), $sectionUuid, $targetParentUuid, is_int($targetIndex) ? $targetIndex : null));
	}

	#[NoAdminRequired]
	public function createPageInSection(string $sectionUuid, string $title = '', string $templateUuid = ''): DataResponse {
		return $this->created($this->notebooks->createPageInSection($this->uid(), $sectionUuid, $title, $templateUuid));
	}

	#[NoAdminRequired]
	public function listPages(string $notebookUuid = ''): DataResponse {
		$nb = $notebookUuid !== '' ? $notebookUuid : null;
		return new DataResponse(['ok' => true, 'success' => true, 'pages' => $this->notebooks->listPages($this->uid(), $nb)]);
	}

	#[NoAdminRequired]
	public function createPage(string $notebookUuid = '', string $title = '', string $sectionUuid = '', string $templateUuid = ''): DataResponse {
		if ($sectionUuid !== '' && $notebookUuid === '') {
			return $this->created($this->notebooks->createPageInSection($this->uid(), $sectionUuid, $title, $templateUuid));
		}
		return $this->created($this->notebooks->createPage($this->uid(), $notebookUuid, $sectionUuid, $title, $templateUuid));
	}

	#[NoAdminRequired]
	public function getPage(string $pageUuid): DataResponse {
		return $this->respond($this->notebooks->getPage($this->uid(), $pageUuid));
	}

	/**
	 * Legacy whole-document save. Clients use the operations endpoint; this
	 * path requires an explicit base etag so it can never silently overwrite.
	 */
	#[NoAdminRequired]
	public function savePage(string $pageUuid): DataResponse {
		$document = $this->request->getParam('document');
		if (!is_array($document)) {
			return $this->error('invalid_document', 'The page content is missing or invalid.', 422);
		}
		$baseEtag = $this->request->getParam('baseEtag');
		if (!is_string($baseEtag) || $baseEtag === '') {
			$baseEtag = $this->request->getHeader('If-Match');
		}
		if (!is_string($baseEtag) || $baseEtag === '') {
			return $this->error('precondition_failed', 'A base etag is required for whole-document saves.', 412);
		}
		return $this->respond($this->notebooks->savePage($this->uid(), $pageUuid, $document, $baseEtag));
	}

	#[NoAdminRequired]
	public function renamePage(string $pageUuid): DataResponse {
		$body = $this->body();
		$title = isset($body['title']) && is_string($body['title']) ? $body['title'] : '';
		return $this->respond($this->notebooks->renamePage($this->uid(), $pageUuid, $title));
	}

	#[NoAdminRequired]
	public function deletePage(string $pageUuid): DataResponse {
		return $this->respond($this->notebooks->deletePage($this->uid(), $pageUuid));
	}

	#[NoAdminRequired]
	public function movePage(string $pageUuid): DataResponse {
		$body = $this->body();
		$targetSectionUuid = isset($body['targetSectionUuid']) && is_string($body['targetSectionUuid']) ? $body['targetSectionUuid'] : '';
		$targetIndex = $body['targetIndex'] ?? null;
		if (is_string($targetIndex) && ctype_digit($targetIndex)) { $targetIndex = (int)$targetIndex; }
		return $this->respond($this->notebooks->movePage(
			$this->uid(),
			$pageUuid,
			$targetSectionUuid,
			is_int($targetIndex) ? $targetIndex : null,
		));
	}

	/* --------------------------------------------------------------------- */
	/* Operations (FM-07)                                                    */
	/* --------------------------------------------------------------------- */

	#[NoAdminRequired]
	public function applyOperations(string $pageUuid): DataResponse {
		return $this->respond($this->notebooks->applyOperations($this->uid(), $pageUuid, $this->body()));
	}

	#[NoAdminRequired]
	public function listOperations(string $pageUuid): DataResponse {
		$since = $this->request->getParam('since', '0');
		$sinceId = is_string($since) && ctype_digit($since) ? (int)$since : 0;
		$limitRaw = $this->request->getParam('limit', '100');
		$limit = is_string($limitRaw) && ctype_digit($limitRaw) ? (int)$limitRaw : 100;
		$generation = $this->request->getParam('generation', '');
		return $this->respond($this->notebooks->listOperations(
			$this->uid(),
			$pageUuid,
			$sinceId,
			$limit,
			is_string($generation) ? $generation : ''
		));
	}

	/* --------------------------------------------------------------------- */
	/* Search / daily / backlinks / export                                   */
	/* --------------------------------------------------------------------- */

	#[NoAdminRequired]
	public function search(string $q = ''): DataResponse {
		$q = trim($q);
		if ($q === '' || mb_strlen($q) > 200) {
			return new DataResponse(['ok' => true, 'success' => true, 'results' => []]);
		}
		return new DataResponse(['ok' => true, 'success' => true, 'results' => $this->notebooks->search($this->uid(), $q)]);
	}

	#[NoAdminRequired]
	public function dailyNote(): DataResponse {
		return $this->respond($this->notebooks->openDailyNote($this->uid()));
	}

	#[NoAdminRequired]
	public function backlinks(string $pageUuid): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'pageUuid' => $pageUuid, 'backlinks' => $this->notebooks->backlinks($this->uid(), $pageUuid)]);
	}

	/** DD-05: unlinked-mention suggestions (never auto-applied). */
	#[NoAdminRequired]
	public function mentions(string $pageUuid): DataResponse {
		return $this->respond($this->notebooks->unlinkedMentions($this->uid(), $pageUuid));
	}

	/** DD-06: graph map data — readable page nodes + wikilink edges. */
	#[NoAdminRequired]
	public function graph(): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true] + $this->notebooks->linkGraph($this->uid()));
	}

	#[NoAdminRequired]
	public function setStartPage(string $notebookUuid): DataResponse {
		$body = $this->body();
		$pageUuid = $body['pageUuid'] ?? null;
		if ($pageUuid !== null && !is_string($pageUuid)) {
			return $this->error('validation', 'pageUuid must be a string or null.', 422);
		}
		return $this->respond($this->notebooks->setStartPage(
			$this->uid(),
			$notebookUuid,
			is_string($pageUuid) && $pageUuid !== '' ? $pageUuid : null,
		));
	}

	#[NoAdminRequired]
	public function pagePicker(string $q = '', string $writable = ''): DataResponse {
		if (mb_strlen($q) > 200) {
			return $this->error('validation', 'Query too long.', 422);
		}
		return new DataResponse(['ok' => true, 'success' => true, 'pages' => $this->notebooks->pagePicker($this->uid(), $q, $writable === '1')]);
	}

	#[NoAdminRequired]
	public function resolveLink(string $pageUuid): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'link' => $this->notebooks->resolveLinkTarget($this->uid(), $pageUuid)]);
	}

	#[NoAdminRequired]
	public function createRefCard(string $pageUuid): DataResponse {
		$body = $this->body();
		$built = $this->refCards->buildCard(
			$this->uid(),
			is_string($body['cardType'] ?? null) ? $body['cardType'] : '',
			is_string($body['foreignId'] ?? null) ? $body['foreignId'] : '',
			is_string($body['displayLabel'] ?? null) ? $body['displayLabel'] : '',
		);
		if (!($built['ok'] ?? false)) {
			return $this->error('validation_failed', implode('; ', $built['errors'] ?? []), 422);
		}
		$now = gmdate('c');
		$objectUuid = $this->uuid();
		// Placement (owner report 2026-12-11: cards landed on top of the
		// first text object): the client sends a free spot it picked for
		// the 280x72 footprint; when x/y are absent (API clients) the
		// server finds the first free spot itself — left column at x=40,
		// pushed below every colliding object — instead of the old blind
		// (40,40) that buried the card under the seed text object. A
		// foreign/invalid page yields no objects here and still collapses
		// to the uniform 404 inside applyOperations below (no leak: the
		// computed spot never appears in an error response). z is always
		// on top, never the old fixed 1 (painted under other objects).
		$pageRes = $this->notebooks->getPage($this->uid(), $pageUuid);
		$existing = [];
		if (($pageRes['success'] ?? false) && ($pageRes['page']['document'] ?? null) !== null) {
			$existing = $pageRes['page']['document']['page']['objects'] ?? [];
		}
		$maxZ = 0;
		foreach ($existing as $o) {
			if (is_array($o) && !($o['deleted'] ?? false)) {
				$maxZ = max($maxZ, (int)($o['z'] ?? 0));
			}
		}
		$hasX = is_numeric($body['x'] ?? null);
		$hasY = is_numeric($body['y'] ?? null);
		if (!$hasX || !$hasY) {
			$spotX = 40;
			$spotY = 40;
			for ($guard = 0; $guard < 500; $guard++) {
				$floor = null;
				foreach ($existing as $o) {
					if (!is_array($o) || ($o['deleted'] ?? false)) {
						continue;
					}
					$ox = (float)($o['x'] ?? 0);
					$oy = (float)($o['y'] ?? 0);
					if ($spotX < $ox + (float)($o['w'] ?? 0) && $spotX + 280 > $ox
						&& $spotY < $oy + (float)($o['h'] ?? 0) && $spotY + 72 > $oy) {
						$floor = max($floor ?? 0, $oy + (float)($o['h'] ?? 0) + 16);
					}
				}
				if ($floor === null) {
					break;
				}
				$spotY = $floor;
			}
			if (!$hasX) {
				$body['x'] = $spotX;
			}
			if (!$hasY) {
				$body['y'] = $spotY;
			}
		}
		$object = [
			'uuid' => $objectUuid,
			'type' => 'refcard',
			'x' => is_numeric($body['x'] ?? null) ? max(0.0, (float)$body['x']) : 40,
			'y' => is_numeric($body['y'] ?? null) ? max(0.0, (float)$body['y']) : 40,
			'w' => 280, 'h' => 72, 'rotation' => 0, 'z' => min(10000, $maxZ + 1),
			'createdBy' => $this->uid(), 'updatedBy' => $this->uid(),
			'createdAt' => $now, 'updatedAt' => $now,
			'deleted' => false,
			'data' => $built['data'],
		];
		return $this->respond($this->notebooks->applyOperations($this->uid(), $pageUuid, [
			'batchUuid' => $this->uuid(),
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'object_create', 'object' => $object]],
		]));
	}

	#[NoAdminRequired]
	public function refCardState(string $pageUuid, string $objectUuid): DataResponse {
		$page = $this->notebooks->getPage($this->uid(), $pageUuid);
		if (!($page['success'] ?? false)) return $this->error('not_found', 'Page not found.', 404);
		foreach (($page['page']['document']['page']['objects'] ?? []) as $o) {
			if (($o['uuid'] ?? null) === $objectUuid && ($o['type'] ?? null) === 'refcard' && !($o['deleted'] ?? false)) {
				return new DataResponse(['ok' => true, 'success' => true, 'state' => $this->refCards->resolveState($o['data'] ?? [])]);
			}
		}
		return $this->error('not_found', 'Reference card not found.', 404);
	}

	#[NoAdminRequired]
	public function exportMarkdown(string $pageUuid): DataResponse {
		$page = $this->notebooks->getPage($this->uid(), $pageUuid);
		if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
			return $this->error('not_found', 'Page not found.', 404);
		}
		$title = (string)($page['page']['document']['page']['title'] ?? 'page');
		return new DataResponse([
			'ok' => true,
			'success' => true,
			'uuid' => $pageUuid,
			'filename' => $this->safeFilename($title) . '.md',
			'markdown' => $this->notebooks->exportMarkdown($page['page']['document']),
		]);
	}

	#[NoAdminRequired]
	public function exportMmx(string $pageUuid): DataResponse {
		$page = $this->notebooks->getPage($this->uid(), $pageUuid);
		if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
			return $this->error('not_found', 'Page not found.', 404);
		}
		$doc = $page['page']['document'];
		$title = (string)($doc['page']['title'] ?? 'page');
		$tmp = tempnam(sys_get_temp_dir(), 'mmx');
		$zip = new \ZipArchive();
		if ($zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) !== true) {
			return $this->error('storage_full', 'Could not create export.', 507);
		}
		$manifest = [
			'format' => 'mmx',
			'version' => 1,
			'exportedAt' => gmdate('Y-m-d\TH:i:s\Z'),
			'pages' => [['uuid' => $pageUuid, 'title' => $title, 'file' => 'page.mmpage']],
		];
		$zip->addFromString('manifest.json', json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
		$zip->addFromString('page.mmpage', json_encode($doc, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n");
		$zip->close();
		$data = file_get_contents($tmp);
		@unlink($tmp);
		if (!is_string($data)) {
			return $this->error('storage_full', 'Could not create export.', 507);
		}
		return new DataResponse([
			'ok' => true,
			'success' => true,
			'uuid' => $pageUuid,
			'filename' => $this->safeFilename($title) . '.mmx',
			'contentType' => 'application/zip',
			'base64' => base64_encode($data),
		]);
	}

	/* --------------------------------------------------------------------- */
	/* Templates + notebook export (FM-10)                                    */
	/* --------------------------------------------------------------------- */

	#[NoAdminRequired]
	public function listTemplates(): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'templates' => $this->notebooks->listTemplates($this->uid())]);
	}

	/* --------------------------------------------------------------------- */
	/* DD-03 — dates & nudges                                                */
	/* --------------------------------------------------------------------- */

	/** Upcoming surface: readable pages with a `due` property, lane-grouped. */
	#[NoAdminRequired]
	public function upcoming(): DataResponse {
		$up = $this->notebooks->upcomingWithSkipped($this->uid());
		return new DataResponse(['ok' => true, 'success' => true, 'items' => $up['items'], 'skipped' => $up['skipped']]);
	}

	/** PU-12c: actor's writable calendars (picker source; re-validated on send). */
	#[NoAdminRequired]
	public function listCalendars(): DataResponse {
		if ($this->reminders === null) {
			return new DataResponse(['ok' => true, 'success' => true, 'calendars' => []]);
		}
		return new DataResponse(['ok' => true, 'success' => true, 'calendars' => $this->reminders->writableCalendarChoices($this->uid())]);
	}

	/** PU-12c: page → all-day calendar event (hidden/404 when Calendar absent). */
	#[NoAdminRequired]
	public function sendPageToCalendar(string $pageUuid): DataResponse {
		if ($this->reminders === null) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$body = $this->body();
		$calendarId = $body['calendarId'] ?? null;
		$result = $this->reminders->sendToCalendar($this->uid(), $pageUuid, is_string($calendarId) && $calendarId !== '' ? $calendarId : null);
		if (($result['error'] ?? '') === 'calendar_unavailable' && ($result['message'] ?? '') === 'The Calendar app is not available.') {
			return $this->error('not_found', 'Not found.', 404);
		}
		return $this->respond($result);
	}

	/** PU-12a: copy a Files node into this page (web). */
	#[NoAdminRequired]
	public function copyAttachmentFromFile(string $pageUuid): DataResponse {
		$fileIdRaw = $this->request->getParam('fileId');
		if (!is_int($fileIdRaw) && !(is_string($fileIdRaw) && ctype_digit($fileIdRaw))) {
			$err = $this->respond(['success' => false, 'error' => 'validation', 'message' => 'A file is required.', 'fields' => ['fileId' => 'A valid fileId is required.']]);
			return $err;
		}
		$clientAttachmentUuid = $this->request->getParam('clientAttachmentUuid');
		if (!is_string($clientAttachmentUuid) || $clientAttachmentUuid === '') {
			$clientAttachmentUuid = $this->request->getParam('idempotencyKey');
		}
		return $this->created($this->notebooks->copyAttachmentFromFile(
			$this->uid(), $pageUuid, (int)$fileIdRaw,
			is_string($clientAttachmentUuid) && $clientAttachmentUuid !== '' ? $clientAttachmentUuid : null,
		));
	}

	/** Page → Nextcloud Tasks link-out (hidden/404 when Tasks is absent). */
	#[NoAdminRequired]
	public function sendPageToTasks(string $pageUuid): DataResponse {
		if ($this->reminders === null) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$result = $this->reminders->sendToTasks($this->uid(), $pageUuid);
		if (($result['error'] ?? '') === 'tasks_unavailable') {
			return $this->error('not_found', 'Not found.', 404);
		}
		return $this->respond($result);
	}

	#[NoAdminRequired]
	public function getPreferences(): DataResponse {
		return new DataResponse([
			'ok' => true,
			'success' => true,
			'preferences' => [
				'resurfaceDigest' => $this->reminders !== null && $this->reminders->resurfaceDigestEnabled($this->uid()),
			],
		]);
	}

	#[NoAdminRequired]
	public function savePreferences(): DataResponse {
		$body = $this->body();
		if ($this->reminders !== null && array_key_exists('resurfaceDigest', $body)) {
			$this->reminders->setResurfaceDigest($this->uid(), $body['resurfaceDigest'] === true || $body['resurfaceDigest'] === '1' || $body['resurfaceDigest'] === 1);
		}
		return $this->getPreferences();
	}

	#[NoAdminRequired]
	public function saveAsTemplate(string $pageUuid): DataResponse {
		$body = $this->body();
		$title = isset($body['title']) && is_string($body['title']) ? $body['title'] : '';
		$include = ($body['includeEmbeddedAttachments'] ?? false) === true;
		return $this->created($this->notebooks->saveAsTemplate($this->uid(), $pageUuid, $title, $include));
	}

	#[NoAdminRequired]
	public function exportNotebookMmx(string $notebookUuid): DataResponse {
		return $this->respond($this->notebooks->exportNotebookMmx($this->uid(), $notebookUuid));
	}

	/* OT-05 drill 1: whole-account export (one archive, manifest+checksums). */
	#[NoAdminRequired]
	public function exportAccount(): DataResponse {
		return $this->respond($this->notebooks->exportAllNotebooks($this->uid()));
	}

	/* --------------------------------------------------------------------- */
	/* Attachments (FM-06)                                                   */
	/* --------------------------------------------------------------------- */


	/** Human-readable HTML ZIP export (FM-10). */
	#[NoAdminRequired]
	public function exportNotebookHtml(string $notebookUuid): DataResponse {
		return $this->respond($this->notebooks->exportNotebookHtml($this->uid(), $notebookUuid));
	}

	#[NoAdminRequired]
	public function uploadAttachment(string $pageUuid): DataResponse {
		$upload = $this->request->getUploadedFile('file');
		if (!is_array($upload)) {
			return $this->error('invalid_file_type', 'No file was uploaded.', 422);
		}
		$clientAttachmentUuid = $this->request->getParam('clientAttachmentUuid');
		if (!is_string($clientAttachmentUuid) || $clientAttachmentUuid === '') {
			$clientAttachmentUuid = $this->request->getParam('idempotencyKey');
		}
		return $this->created($this->notebooks->uploadAttachment(
			$this->uid(),
			$pageUuid,
			$upload,
			is_string($clientAttachmentUuid) && $clientAttachmentUuid !== '' ? $clientAttachmentUuid : null,
		));
	}

	// NoCSRFRequired: <img>/<audio>/download links cannot send requesttoken.
	// Read-only binary GET; ownership + uniform-404 enforced in the service.
	#[NoAdminRequired]
	#[NoCSRFRequired]
	public function getAttachment(string $pageUuid, string $attachmentId): AttachmentResponse|DataResponse {
		$file = $this->notebooks->getAttachment($this->uid(), $pageUuid, $attachmentId);
		if ($file === null) {
			return $this->error('not_found', 'Attachment not found.', 404);
		}
		// AttachmentResponse, not FileDisplayResponse: the latter sizes
		// Content-Length from the filecache (stale 0 for stream-written
		// attachments), which makes browsers discard the body. The service
		// fstats the real size.
		$stream = $file['file']->fopen('rb');
		if (!is_resource($stream)) {
			return $this->error('not_found', 'Attachment not found.', 404);
		}
		return new AttachmentResponse($stream, (int)$file['size'], (string)$file['mime'], (string)$file['name'], $file['etag'] ?? null);
	}

	#[NoAdminRequired]
	public function linkFile(string $pageUuid): DataResponse {
		$fileId = $this->request->getParam('fileId');
		if (is_string($fileId) && $fileId !== '' && ctype_digit($fileId)) {
			$fileId = (int)$fileId;
		}
		if (!is_int($fileId) || $fileId <= 0) {
			return $this->error('invalid_file', 'Choose a file to link.', 422);
		}
		$objectUuid = $this->request->getParam('objectUuid');
		return $this->respond($this->notebooks->linkFile(
			$this->uid(),
			$pageUuid,
			$fileId,
			is_string($objectUuid) ? $objectUuid : '',
		));
	}

	#[NoAdminRequired]
	public function getFileLink(string $pageUuid, string $objectUuid): DataResponse {
		return $this->respond($this->notebooks->getFileLink($this->uid(), $pageUuid, $objectUuid));
	}

	/* --------------------------------------------------------------------- */
	/* Sharing (FM-11) — platform folder shares; no parallel ACL.            */
	/* --------------------------------------------------------------------- */

	#[NoAdminRequired]
	public function listShares(string $notebookUuid): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'shares' => $this->shares->listShares($this->uid(), $notebookUuid)]);
	}

	#[NoAdminRequired]
	public function createShare(string $notebookUuid): DataResponse {
		$body = $this->body();
		$shareType = isset($body['shareType']) && is_string($body['shareType']) ? strtolower(trim($body['shareType'])) : '';
		if ($shareType === '') {
			$shareType = isset($body['type']) && is_string($body['type']) ? strtolower(trim($body['type'])) : '';
		}
		if ($this->shares->isUnsupportedShareType($shareType)) {
			return $this->error('unsupported', 'Public or federated links are not supported in this version.', 422);
		}
		$target = isset($body['target']) && is_string($body['target']) ? $body['target'] : '';
		$permissions = $body['permissions'] ?? 0;
		if (is_string($permissions) && ctype_digit($permissions)) {
			$permissions = (int)$permissions;
		}
		$role = isset($body['role']) && is_string($body['role']) ? $body['role'] : null;
		return $this->created($this->shares->createShare(
			$this->uid(),
			$notebookUuid,
			$shareType,
			$target,
			is_int($permissions) ? $permissions : 0,
			$role,
		));
	}

	#[NoAdminRequired]
	public function deleteShare(string $notebookUuid, string $shareId): DataResponse {
		return $this->respond($this->shares->deleteShare($this->uid(), $notebookUuid, $shareId));
	}

	/* --------------------------------------------------------------------- */
	/* Index / repair                                                        */
	/* --------------------------------------------------------------------- */

	#[NoAdminRequired]
	public function reindex(): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'stats' => $this->notebooks->reindex($this->uid())]);
	}

	#[NoAdminRequired]
	public function importMarkdown(): DataResponse {
		$body = $this->body();
		$notebookUuid = isset($body['notebookUuid']) && is_string($body['notebookUuid']) ? $body['notebookUuid'] : '';
		$sectionUuid = isset($body['sectionUuid']) && is_string($body['sectionUuid']) ? $body['sectionUuid'] : '';
		$title = isset($body['title']) && is_string($body['title']) ? $body['title'] : '';
		$content = isset($body['content']) && is_string($body['content']) ? $body['content'] : '';
		return $this->created($this->notebooks->importMarkdown($this->uid(), $notebookUuid, $sectionUuid, $title, $content));
	}

	#[NoAdminRequired]
	public function importMmx(): DataResponse {
		$body = $this->body();
		$notebookUuid = isset($body['notebookUuid']) && is_string($body['notebookUuid']) ? $body['notebookUuid'] : '';
		$sectionUuid = isset($body['sectionUuid']) && is_string($body['sectionUuid']) ? $body['sectionUuid'] : '';
		$base64 = isset($body['base64']) && is_string($body['base64']) ? $body['base64'] : '';
		if ($base64 === '' || strlen($base64) > 8 * 1024 * 1024) {
			return $this->error('invalid_document', 'Import data is missing or too large.', 422);
		}
		$data = base64_decode($base64, true);
		if (!is_string($data) || $data === '') {
			return $this->error('invalid_document', 'Import data is invalid.', 422);
		}
		$tmp = tempnam(sys_get_temp_dir(), 'mmx');
		file_put_contents($tmp, $data);
		$zip = new \ZipArchive();
		if ($zip->open($tmp) !== true) {
			@unlink($tmp);
			return $this->error('invalid_document', 'The import file is not a valid MMX archive.', 422);
		}
		// Reject path traversal / unexpected entries.
		for ($i = 0; $i < $zip->numFiles; $i++) {
			$name = (string)$zip->getNameIndex($i);
			if (str_contains($name, '..') || str_starts_with($name, '/') || str_contains($name, '\\')) {
				$zip->close(); @unlink($tmp);
				return $this->error('invalid_document', 'The import archive contains unsafe paths.', 422);
			}
		}
		$manifestRaw = $zip->getFromName('manifest.json');
		$pageRaw = $zip->getFromName('page.mmpage');
		$zip->close(); @unlink($tmp);
		if (!is_string($manifestRaw) || !is_string($pageRaw)) {
			return $this->error('invalid_document', 'The import archive is missing required files.', 422);
		}
		$manifest = json_decode($manifestRaw, true);
		$doc = json_decode($pageRaw, true);
		if (!is_array($manifest) || ($manifest['format'] ?? '') !== 'mmx' || !is_array($doc)) {
			return $this->error('invalid_document', 'The import archive is invalid.', 422);
		}
		// Validate/canonicalize via shared Mmd1.
		$doc = \OCA\MemoCheck\Document\Mmd1::normalizeDocument($doc);
		$validation = \OCA\MemoCheck\Document\Mmd1::validateDocument($doc);
		if (!($validation['ok'] ?? false)) {
			return $this->error('invalid_document', 'The imported page is not valid.', 422);
		}
		$title = (string)($doc['page']['title'] ?? 'Imported page');
		// Create a fresh page then save validated content (keeps UUID stable inside doc but page is new file identity).
		$created = $sectionUuid !== ''
			? $this->notebooks->createPageInSection($this->uid(), $sectionUuid, $title)
			: $this->notebooks->createPage($this->uid(), $notebookUuid, '', $title);
		if (!($created['success'] ?? false)) {
			return $this->respond($created);
		}
		$pageUuid = (string)($created['page']['uuid'] ?? '');
		// Save imported content onto the new page id to preserve stable new UUID.
		$doc['page']['uuid'] = $pageUuid;
		$doc = \OCA\MemoCheck\Document\Mmd1::normalizeDocument($doc);
		$saved = $this->notebooks->savePage($this->uid(), $pageUuid, $doc, null);
		if (!($saved['success'] ?? false)) {
			// fallback: return created page even if content save failed
			return $this->respond($saved);
		}
		return $this->created(['success' => true, 'page' => ['uuid' => $pageUuid, 'title' => $title]]);
	}

	#[NoAdminRequired]
	public function unfiledPages(): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'pages' => $this->notebooks->unfiledPages($this->uid())]);
	}

	#[NoAdminRequired]
	public function adoptUnfiledPage(string $pageUuid): DataResponse {
		$body = $this->body();
		$targetSectionUuid = isset($body['targetSectionUuid']) && is_string($body['targetSectionUuid']) ? $body['targetSectionUuid'] : '';
		$notebookUuid = isset($body['notebookUuid']) && is_string($body['notebookUuid']) ? $body['notebookUuid'] : '';
		return $this->respond($this->notebooks->adoptUnfiledPage($this->uid(), $pageUuid, $notebookUuid, $targetSectionUuid));
	}

	/* --------------------------------------------------------------------- */
	/* Conflicts (FM-07) + access door admin (FM-13)                          */
	/* --------------------------------------------------------------------- */

	/** Per-page conflict tray: conflict copies awaiting resolution. */
	#[NoAdminRequired]
	public function listConflicts(string $pageUuid): DataResponse {
		return $this->respond($this->notebooks->listConflicts($this->uid(), $pageUuid));
	}

	#[NoAdminRequired]
	public function getAccessDoor(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		return new DataResponse(['ok' => true, 'success' => true, 'accessDoor' => $this->settings->accessDoorSummary()]);
	}

	#[NoAdminRequired]
	public function saveAccessDoor(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$body = $this->body();
		$mode = isset($body['mode']) && is_string($body['mode']) ? strtolower(trim($body['mode'])) : '';
		if (!in_array($mode, ['open', 'restricted'], true)) {
			return $this->error('validation_failed', 'Access mode must be open or restricted.', 422);
		}
		$userIds = isset($body['allowedUserIds']) && is_array($body['allowedUserIds']) ? $body['allowedUserIds'] : [];
		$groupIds = isset($body['allowedGroupIds']) && is_array($body['allowedGroupIds']) ? $body['allowedGroupIds'] : [];
		$adminIds = isset($body['appAdminUserIds']) && is_array($body['appAdminUserIds']) ? $body['appAdminUserIds'] : [];
		$this->settings->saveAccessDoor($mode, $userIds, $groupIds, $adminIds);
		return new DataResponse(['ok' => true, 'success' => true, 'accessDoor' => $this->settings->accessDoorSummary()]);
	}

	/* --------------------------------------------------------------------- */
	/* License + seats (FM-13) — app-admin only, uniform 404 otherwise        */
	/* --------------------------------------------------------------------- */

	private function licenseStatePayload(): array {
		$state = $this->license->state();
		$inv = $this->license->seatInventory();
		return [
			'license' => $state === null ? null : [
				'active' => true,
				'cryptographicallyValid' => true,
				'dateValid' => $state['valid'],
				'validUntil' => $state['validUntil'],
				'customerId' => $state['customerId'],
			],
			'hasStoredKey' => $this->license->hasStoredKey(),
			'instanceId' => $this->license->getInstanceIdForBinding(),
			'mobileSeatsUsed' => $inv['used'],
			'mobileSeatsLimit' => $inv['total'],
			'seats' => $inv['seats'],
		];
	}

	#[NoAdminRequired]
	public function getLicense(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		return new DataResponse(array_merge(['ok' => true, 'success' => true], $this->licenseStatePayload()));
	}

	#[NoAdminRequired]
	public function applyLicense(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$body = $this->body();
		$key = isset($body['licenseKey']) && is_string($body['licenseKey']) ? $body['licenseKey']
			: (isset($body['key']) && is_string($body['key']) ? $body['key'] : '');
		if ($key === '') {
			return $this->error('validation_failed', 'A license key is required.', 422);
		}
		$result = $this->license->apply($key);
		if (!($result['ok'] ?? false)) {
			return $this->error((string)($result['error'] ?? 'license_invalid'), (string)($result['message'] ?? 'The license key is invalid.'), 422);
		}
		return new DataResponse(array_merge(['ok' => true, 'success' => true], $this->licenseStatePayload()));
	}

	#[NoAdminRequired]
	public function removeLicense(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$this->license->remove();
		return new DataResponse(array_merge(['ok' => true, 'success' => true], $this->licenseStatePayload()));
	}

	#[NoAdminRequired]
	public function listSeats(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		return new DataResponse(array_merge(['ok' => true, 'success' => true], $this->licenseStatePayload()));
	}

	#[NoAdminRequired]
	public function assignSeat(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$body = $this->body();
		$uid = isset($body['userId']) && is_string($body['userId']) ? trim($body['userId']) : '';
		if ($uid === '' || !$this->userManager->userExists($uid)) {
			return $this->error('validation_failed', 'Choose a person from the picker.', 422);
		}
		$result = $this->license->assignSeat($uid, $this->uid());
		if (!($result['ok'] ?? false)) {
			return $this->error((string)($result['error'] ?? 'seat_limit_exceeded'), (string)($result['message'] ?? 'Seat could not be assigned.'), 409);
		}
		return new DataResponse(array_merge(['ok' => true, 'success' => true], $this->licenseStatePayload()));
	}

	#[NoAdminRequired]
	public function assignSeatsBatch(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$body = $this->body();
		$userIds = isset($body['userIds']) && is_array($body['userIds']) ? $body['userIds'] : [];
		$summary = ['assigned' => 0, 'skipped' => 0, 'failed' => 0];
		foreach ($userIds as $uid) {
			if (!is_string($uid) || !$this->userManager->userExists($uid)) {
				$summary['failed']++;
				continue;
			}
			$had = $this->license->hasSeat($uid);
			$result = $this->license->assignSeat($uid, $this->uid());
			if (!($result['ok'] ?? false)) {
				$summary['failed']++;
			} elseif ($had) {
				$summary['skipped']++;
			} else {
				$summary['assigned']++;
			}
		}
		return new DataResponse(array_merge(['ok' => true, 'success' => true, 'summary' => $summary], $this->licenseStatePayload()));
	}

	#[NoAdminRequired]
	public function removeSeatPost(): DataResponse {
		$body = $this->body();
		return $this->removeSeatFor(is_string($body['userId'] ?? null) ? $body['userId'] : '');
	}

	#[NoAdminRequired]
	public function removeSeat(string $uid): DataResponse {
		return $this->removeSeatFor($uid);
	}

	private function removeSeatFor(string $uid): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		if ($uid === '') {
			return $this->error('validation_failed', 'A user is required.', 422);
		}
		$this->license->removeSeat($uid);
		return new DataResponse(array_merge(['ok' => true, 'success' => true], $this->licenseStatePayload()));
	}

	/** People-picker search for seat assignment — never raw UID typing. */
	#[NoAdminRequired]
	public function searchDirectoryUsers(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$q = trim((string)$this->request->getParam('q', ''));
		$users = [];
		if (mb_strlen($q) >= 2) {
			foreach ($this->userManager->search($q, 25) as $user) {
				$users[] = [
					'userId' => $user->getUID(),
					'displayName' => $user->getDisplayName(),
					'hasSeat' => $this->license->hasSeat($user->getUID()),
				];
			}
		}
		return new DataResponse(['ok' => true, 'success' => true, 'users' => $users]);
	}

	/** Group-picker search for the access-door allowlist. */
	#[NoAdminRequired]
	public function searchDirectoryGroups(): DataResponse {
		if (!$this->access->isAppAdmin($this->uid())) {
			return $this->error('not_found', 'Not found.', 404);
		}
		$q = trim((string)$this->request->getParam('q', ''));
		$groups = [];
		foreach ($this->groupManager->search($q, 25) as $group) {
			$groups[] = ['gid' => $group->getGID(), 'displayName' => $group->getDisplayName()];
		}
		return new DataResponse(['ok' => true, 'success' => true, 'groups' => $groups]);
	}

	private function safeFilename(string $title): string {
		$name = (string)preg_replace('/[\\\\\/:?*"<>|\x00-\x1F\x7F]+/u', '-', trim($title));
		$name = trim($name, " .\t\n\r\0\x0B");
		return $name === '' ? 'page' : mb_substr($name, 0, 80);
	}

	private function uuid(): string {
		$data = random_bytes(16);
		$data[6] = chr((ord($data[6]) & 0x0f) | 0x40);
		$data[8] = chr((ord($data[8]) & 0x3f) | 0x80);
		return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($data), 4));
	}
}
