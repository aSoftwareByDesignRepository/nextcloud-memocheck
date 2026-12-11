<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Controller;

use OCA\MemoCheck\AppInfo\Application;
use OCA\MemoCheck\Http\AttachmentResponse;
use OCA\MemoCheck\Service\AccessControlService;
use OCA\MemoCheck\Service\LicenseService;
use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\OpLogService;
use OCA\MemoCheck\Service\SettingsService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\DataResponse;
use OCP\IRequest;
use OCP\Util;

/**
 * Companion API (SPEC.md §5.15) under /api/mobile/v1 — same service layer
 * as the web API, but authenticated by a Login Flow v2 app password via
 * CompanionAuthMiddleware (never session+CSRF).
 *
 * Auth annotations: every method is #[PublicPage]+#[NoCSRFRequired]
 * because companion clients hold an app password, not a session cookie —
 * the middleware is the auth gate and rejects cookie-only requests.
 *
 * Seat gate layering (FM-08):
 *  - capabilities + bootstrap are reachable without a seat so the app can
 *    render honest licensing state (bootstrap then reports the seat state
 *    and syncs no content until a seat exists).
 *  - all other routes are seat-gated in CompanionAuthMiddleware.
 */
class MobileApiController extends Controller {
	private const PROTOCOL_MIN = 1;
	private const PROTOCOL_MAX = 1;

	public function __construct(
		IRequest $request,
		private NotebookService $notebooks,
		private OpLogService $opLog,
		private SettingsService $settings,
		private AccessControlService $access,
		private LicenseService $license,
		private \OCP\App\IAppManager $appManager,
		private ?string $userId,
		private ?\OCA\MemoCheck\Service\AiService $ai = null,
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

	private function error(string $error, string $message, int $status): DataResponse {
		return new DataResponse([
			'ok' => false,
			'success' => false,
			'error' => $error,
			'message' => $message,
			'fields' => (object)[],
		], $status);
	}

	/** @return array<string,mixed> */
	private function body(): array {
		$body = $this->request->getParams();
		return is_array($body) ? $body : [];
	}

	/**
	 * Opaque change-feed cursor: base64url JSON {seq:int, gen:uuid}.
	 */
	private function encodeCursor(int $seq): string {
		return rtrim(strtr(base64_encode(json_encode([
			'seq' => $seq,
			'gen' => $this->opLog->syncGeneration(),
		]) ?: ''), '+/', '-_'), '=');
	}

	/**
	 * @return array{seq:int,gen:string}|null
	 */
	private function decodeCursor(string $cursor): ?array {
		$raw = base64_decode(strtr($cursor, '-_', '+/'), true);
		if (!is_string($raw)) {
			return null;
		}
		$data = json_decode($raw, true);
		if (!is_array($data) || !is_int($data['seq'] ?? null) || !is_string($data['gen'] ?? null)) {
			return null;
		}
		return ['seq' => $data['seq'], 'gen' => $data['gen']];
	}

	/**
	 * Licensing summary for bootstrap/capabilities — booleans + quota only;
	 * the key never leaves the settings surface (SPEC.md FM-13).
	 *
	 * @return array<string,mixed>
	 */
	private function licenseSummary(string $uid): array {
		$seatError = $this->license->seatGateError($uid);
		$inventory = $this->license->seatInventory();
		return [
			'seatError' => $seatError,
			'hasSeat' => $seatError === '',
			'seatsUsed' => $inventory['used'],
			'seatsLimit' => $inventory['total'],
		];
	}

	/* --------------------------------------------------------------------- */
	/* Seat-exempt bootstrap surface                                         */
	/* --------------------------------------------------------------------- */

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function capabilities(): DataResponse {
		$uid = $this->uid();
		$version = Util::getVersion();
		return new DataResponse([
			'ok' => true,
			'success' => true,
			'data' => [
				'protocol' => ['min' => self::PROTOCOL_MIN, 'max' => self::PROTOCOL_MAX],
				'serverVersion' => $version[0] ?? 0,
				'serverVersionString' => implode('.', array_map('strval', $version)),
				'appVersion' => $this->appManager->getAppVersion(Application::APP_ID),
				'limits' => [
					'maxSectionDepth' => NotebookService::MAX_SECTION_DEPTH,
					'maxPageBytes' => NotebookService::MAX_PAGE_BYTES,
					'maxAttachmentBytes' => NotebookService::MAX_ATTACHMENT_BYTES,
					'maxPageAttachmentBytes' => NotebookService::MAX_PAGE_ATTACHMENT_BYTES,
					'maxOpsPerBatch' => 100,
					'changesPageSize' => [1, 200, 50],
				],
				'featureFlags' => [
					'insertFromFiles' => true,
					'operationsSync' => true,
					'snapshots' => true,
					'conflictCopies' => true,
					'clientPageUuid' => true,
					'agent' => true,
					// WB-06/WB-07 (BQ-1): server accepts frame/connector objects;
					// older companions preserve-and-placeholder them.
					'framesConnectors' => true,
				],
				'accessDoor' => $this->settings->accessDoorSummary(),
				'license' => $this->licenseSummary($uid),
			],
		]);
	}

	/**
	 * Bootstrap: metadata + page deltas since an opaque cursor, plus
	 * syncGeneration. Empty cursor = full snapshot. cursor_expired forces
	 * re-bootstrap (never silent partial sync).
	 *
	 * Seat-exempt: without a seat the app still gets the honest licensing
	 * state (and empty content) instead of a dead login screen.
	 */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function bootstrap(string $cursor = ''): DataResponse {
		$uid = $this->uid();
		$generation = $this->opLog->syncGeneration();
		$seatError = $this->license->seatGateError($uid);

		$sinceSeq = 0;
		if ($cursor !== '') {
			$decoded = $this->decodeCursor($cursor);
			if ($decoded === null || $decoded['gen'] !== $generation) {
				return new DataResponse([
					'ok' => false,
					'success' => false,
					'error' => 'cursor_expired',
					'message' => 'cursor_expired',
					'syncGeneration' => $generation,
					'fields' => (object)[],
				], Http::STATUS_CONFLICT);
			}
			$sinceSeq = $decoded['seq'];
		}

		$payload = [
			'ok' => true,
			'success' => true,
			'data' => [
				'syncGeneration' => $generation,
				'license' => $this->licenseSummary($uid),
				'accessDoor' => $this->settings->accessDoorSummary(),
				'notebooks' => [],
				'pages' => [],
				'changedPages' => [],
				'cursor' => null,
			],
		];

		if ($seatError !== '') {
			// No content sync without a seat — the app renders licensing
			// state from `license.seatError` and keeps local data read-only.
			return new DataResponse($payload);
		}

		$pages = $this->notebooks->listPages($uid);
		if ($cursor === '') {
			$payload['data']['notebooks'] = $this->notebooks->listNotebooks($uid);
			$payload['data']['pages'] = $pages;
		} else {
			// Delta: pages touched by ops since the cursor's sequence.
			$uuids = array_map(static fn (array $p) => (string)($p['uuid'] ?? ''), $pages);
			$ops = $this->opLog->opsForPages($uuids, $sinceSeq, 200);
			$changed = array_unique(array_map(static fn (array $op) => (string)($op['page_uuid'] ?? ''), $ops));
			$byUuid = [];
			foreach ($pages as $p) {
				$byUuid[(string)($p['uuid'] ?? '')] = $p;
			}
			$payload['data']['changedPages'] = array_values(array_intersect_key($byUuid, array_flip($changed)));
			foreach ($ops as $op) {
				$sinceSeq = max($sinceSeq, (int)($op['id'] ?? 0));
			}
		}
		$payload['data']['cursor'] = $this->encodeCursor(max($sinceSeq, $this->opLog->maxOpId()));
		return new DataResponse($payload);
	}

	/* --------------------------------------------------------------------- */
	/* Seat-gated sync surface                                               */
	/* --------------------------------------------------------------------- */

	/**
	 * Change feed ordered by server sequence (SPEC §5.15): limit 1–200,
	 * default 50. cursor/generation invalid → cursor_expired.
	 */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function changes(string $cursor = '', string $limit = '50'): DataResponse {
		$uid = $this->uid();
		$generation = $this->opLog->syncGeneration();
		$limitN = is_string($limit) && ctype_digit($limit) ? (int)$limit : 50;
		$limitN = max(1, min(200, $limitN));

		$sinceSeq = 0;
		if ($cursor !== '') {
			$decoded = $this->decodeCursor($cursor);
			if ($decoded === null || $decoded['gen'] !== $generation) {
				return new DataResponse([
					'ok' => false,
					'success' => false,
					'error' => 'cursor_expired',
					'message' => 'cursor_expired',
					'syncGeneration' => $generation,
					'fields' => (object)[],
				], Http::STATUS_CONFLICT);
			}
			$sinceSeq = $decoded['seq'];
		}

		$pages = $this->notebooks->listPages($uid);
		$uuids = array_values(array_filter(array_map(
			static fn (array $p) => is_string($p['uuid'] ?? null) ? (string)$p['uuid'] : null,
			$pages,
		)));
		$ops = $this->opLog->opsForPages($uuids, $sinceSeq, $limitN);
		$next = $sinceSeq;
		foreach ($ops as $op) {
			$next = max($next, (int)($op['id'] ?? 0));
		}
		return new DataResponse([
			'ok' => true,
			'success' => true,
			'syncGeneration' => $generation,
			'changes' => $ops,
			'cursor' => $this->encodeCursor($next),
			'hasMore' => count($ops) === $limitN,
		]);
	}

	/* --------------------------------------------------------------------- */
	/* Mirrored page ops (identical semantics to the web API)                */
	/* --------------------------------------------------------------------- */

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function listNotebooks(): DataResponse {
		return new DataResponse(['ok' => true, 'success' => true, 'notebooks' => $this->notebooks->listNotebooks($this->uid())]);
	}

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function listPages(string $notebookUuid = ''): DataResponse {
		$nb = $notebookUuid !== '' ? $notebookUuid : null;
		return new DataResponse(['ok' => true, 'success' => true, 'pages' => $this->notebooks->listPages($this->uid(), $nb)]);
	}

	/**
	 * Companion page create (SPEC §5.15): accepts
	 * {clientPageUuid,title,createdOfflineAt,idempotencyKey} for offline
	 * capture — the page is created with the client-generated UUID so
	 * already-queued operations referencing it apply cleanly, and the
	 * idempotency key dedups retries. Never accepts a document containing
	 * unsatisfied embedded-attachment references.
	 */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function createPageInSection(string $sectionUuid): DataResponse {
		$body = $this->body();
		$title = isset($body['title']) && is_string($body['title']) ? $body['title'] : '';
		$clientPageUuid = isset($body['clientPageUuid']) && is_string($body['clientPageUuid']) ? $body['clientPageUuid'] : '';
		$idempotencyKey = isset($body['idempotencyKey']) && is_string($body['idempotencyKey']) ? $body['idempotencyKey'] : '';
		$templateUuid = isset($body['templateUuid']) && is_string($body['templateUuid']) ? $body['templateUuid'] : '';

		if ($idempotencyKey !== '') {
			$claim = $this->opLog->getClaim($this->uid(), $idempotencyKey);
			if (is_array($claim)) {
				$claim['idempotentReplay'] = true;
				return $this->respond($claim);
			}
		}
		$result = $this->notebooks->createPageInSection($this->uid(), $sectionUuid, $title, $templateUuid, $clientPageUuid);
		if ($idempotencyKey !== '' && ($result['success'] ?? false)) {
			$this->opLog->storeClaim($this->uid(), $idempotencyKey, (string)($result['page']['uuid'] ?? ''), 0, $result);
		}
		$response = $this->respond($result);
		if ($response->getStatus() === 200) {
			$response->setStatus(201);
		}
		return $response;
	}

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function createPage(string $notebookUuid = ''): DataResponse {
		$body = $this->body();
		$title = isset($body['title']) && is_string($body['title']) ? $body['title'] : '';
		$clientPageUuid = isset($body['clientPageUuid']) && is_string($body['clientPageUuid']) ? $body['clientPageUuid'] : '';
		$idempotencyKey = isset($body['idempotencyKey']) && is_string($body['idempotencyKey']) ? $body['idempotencyKey'] : '';
		$templateUuid = isset($body['templateUuid']) && is_string($body['templateUuid']) ? $body['templateUuid'] : '';
		$sectionUuid = isset($body['sectionUuid']) && is_string($body['sectionUuid']) ? $body['sectionUuid'] : '';

		if ($idempotencyKey !== '') {
			$claim = $this->opLog->getClaim($this->uid(), $idempotencyKey);
			if (is_array($claim)) {
				$claim['idempotentReplay'] = true;
				return $this->respond($claim);
			}
		}
		$result = $sectionUuid !== '' && $notebookUuid === ''
			? $this->notebooks->createPageInSection($this->uid(), $sectionUuid, $title, $templateUuid, $clientPageUuid)
			: $this->notebooks->createPage($this->uid(), $notebookUuid, $sectionUuid, $title, $templateUuid, $clientPageUuid);
		if ($idempotencyKey !== '' && ($result['success'] ?? false)) {
			$this->opLog->storeClaim($this->uid(), $idempotencyKey, (string)($result['page']['uuid'] ?? ''), 0, $result);
		}
		$response = $this->respond($result);
		if ($response->getStatus() === 200) {
			$response->setStatus(201);
		}
		return $response;
	}

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function getPage(string $pageUuid): DataResponse {
		return $this->respond($this->notebooks->getPage($this->uid(), $pageUuid));
	}

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function applyOperations(string $pageUuid): DataResponse {
		return $this->respond($this->notebooks->applyOperations($this->uid(), $pageUuid, $this->body()));
	}

	#[PublicPage]
	#[NoCSRFRequired]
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

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function versions(string $pageUuid): DataResponse {
		$cursorRaw = $this->request->getParam('cursor', '0');
		$cursor = is_string($cursorRaw) && ctype_digit($cursorRaw) ? (int)$cursorRaw : 0;
		$limitRaw = $this->request->getParam('limit', '50');
		$limit = is_string($limitRaw) && ctype_digit($limitRaw) ? (int)$limitRaw : 50;
		return $this->respond($this->notebooks->listVersions($this->uid(), $pageUuid, $cursor, $limit));
	}

	#[PublicPage]
	#[NoCSRFRequired]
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
		$result = $this->notebooks->uploadAttachment(
			$this->uid(),
			$pageUuid,
			$upload,
			is_string($clientAttachmentUuid) && $clientAttachmentUuid !== '' ? $clientAttachmentUuid : null,
		);
		$response = $this->respond($result);
		if ($response->getStatus() === 200) {
			$response->setStatus(201);
		}
		return $response;
	}

	/** PU-12e: mobile mirror of web copyAttachmentFromFile (same service). */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function copyAttachmentFromFile(string $pageUuid): DataResponse {
		$fileIdRaw = $this->request->getParam('fileId');
		if (!is_int($fileIdRaw) && !(is_string($fileIdRaw) && ctype_digit($fileIdRaw))) {
			return new DataResponse([
				'ok' => false, 'success' => false, 'error' => 'validation',
				'message' => 'A file is required.',
				'fields' => ['fileId' => 'A valid fileId is required.'],
			], 422);
		}
		$clientAttachmentUuid = $this->request->getParam('clientAttachmentUuid');
		if (!is_string($clientAttachmentUuid) || $clientAttachmentUuid === '') {
			$clientAttachmentUuid = $this->request->getParam('idempotencyKey');
		}
		$result = $this->notebooks->copyAttachmentFromFile(
			$this->uid(), $pageUuid, (int)$fileIdRaw,
			is_string($clientAttachmentUuid) && $clientAttachmentUuid !== '' ? $clientAttachmentUuid : null,
		);
		$response = $this->respond($result);
		if ($response->getStatus() === 200) {
			$response->setStatus(201);
		}
		return $response;
	}

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function getAttachment(string $pageUuid, string $attachmentId): AttachmentResponse|DataResponse {
		$file = $this->notebooks->getAttachment($this->uid(), $pageUuid, $attachmentId);
		if ($file === null) {
			return $this->error('not_found', 'Attachment not found.', 404);
		}
		// AttachmentResponse: FileDisplayResponse sizes Content-Length from
		// the (stale-0) filecache; the service fstats the real size.
		$stream = $file['file']->fopen('rb');
		if (!is_resource($stream)) {
			return $this->error('not_found', 'Attachment not found.', 404);
		}
		return new AttachmentResponse($stream, (int)$file['size'], (string)$file['mime'], (string)$file['name'], $file['etag'] ?? null);
	}

	/* ---------------- DD-01: AI jobs (ask/summary/transcribe) ---------------- */

	/** Generic job submit — `feature:"ask"` takes `question`, others `pageUuid`/`objectUuid`. Same AiService gauntlet as web. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function submitAiJob(): DataResponse {
		if ($this->ai === null) {
			return $this->error('ai_provider_unavailable', 'AI is unavailable.', 503);
		}
		$body = $this->body();
		$feature = (string)($body['feature'] ?? '');
		$pageUuid = (string)($body['pageUuid'] ?? '');
		$objectUuid = isset($body['objectUuid']) && is_string($body['objectUuid']) ? $body['objectUuid'] : null;
		try {
			if ($feature === 'ask') {
				return new DataResponse($this->ai->ask($this->uid(), (string)($body['question'] ?? '')), 201);
			}
			return new DataResponse($this->ai->submit($this->uid(), $feature, $pageUuid, $objectUuid), 201);
		} catch (\OCA\MemoCheck\Exception\AiGateException $e) {
			return $this->error($e->errorCode, $e->errorCode, $e->getHttpStatus());
		}
	}

	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function aiJobStatus(int $id): DataResponse {
		if ($this->ai === null) {
			return $this->error('ai_provider_unavailable', 'AI is unavailable.', 503);
		}
		try {
			return new DataResponse($this->ai->statusOf($this->uid(), $id));
		} catch (\OCA\MemoCheck\Exception\AiGateException $e) {
			return $this->error($e->errorCode, $e->errorCode, $e->getHttpStatus());
		}
	}
}
