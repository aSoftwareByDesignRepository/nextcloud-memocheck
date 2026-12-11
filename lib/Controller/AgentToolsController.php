<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Controller;

use OCA\MemoCheck\Agent\AgentContext;
use OCA\MemoCheck\Agent\AgentException;
use OCA\MemoCheck\AppInfo\Application;
use OCA\MemoCheck\Document\Mmd1;
use OCA\MemoCheck\Service\NotebookService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\DataResponse;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;

/**
 * Agent/MCP tool surface (SPEC.md FM-16): the 9 product tools declared in
 * appinfo/agent-manifest.json. AgentAuthMiddleware has already verified the
 * token, seat, scope, confirm gate and mutation budget before these run;
 * requireUid() then treats the armed AgentContext as the acting owner, so an
 * agent is just another sync client — every write lands through the ordinary
 * service paths (validation, merge, conflict copies, revisioning).
 *
 * Uniform-404 semantics: reads that cannot resolve the uuid return the same
 * not_found a missing entity gets — the agent never learns whether a
 * notebook/page exists but is forbidden.
 *
 * #[PublicPage] is required on every method: SecurityMiddleware's isLoggedIn
 * gate runs before app middlewares, and agent credentials establish no
 * session. Clients must send `OCS-APIRequest: true` (cookieless-API
 * assertion) — session users keep their CSRF protection unchanged.
 */
class AgentToolsController extends Controller {
	private const TEXT_KINDS = ['paragraph', 'heading1', 'heading2', 'heading3', 'bulletItem', 'orderedItem'];
	private const MAX_BLOCKS = 100;

	public function __construct(
		IRequest $request,
		private NotebookService $notebooks,
		private AgentContext $agentContext,
		private IUserSession $userSession,
		private IURLGenerator $urlGenerator,
		private ?string $userId,
	) {
		parent::__construct(Application::APP_ID, $request);
	}

	private function uid(): string {
		// Scoped agent tokens carry a verified uid — the middleware arms the
		// context only after token, seat and scope checks pass.
		if ($this->agentContext->isArmed()) {
			return (string)$this->agentContext->uid();
		}
		$sessionUid = $this->userSession->getUser()?->getUID() ?? $this->userId;
		if ($sessionUid === null || $sessionUid === '') {
			throw new AgentException('unauthenticated', 'Authentication required.', 401);
		}
		return $sessionUid;
	}

	/** device/channel marker for op-log attribution ("via AI agent"). */
	private function channel(): string {
		return $this->agentContext->isArmed() ? 'agent:' . $this->agentContext->tokenId() : '';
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

	private function param(string $name): string {
		$v = $this->request->getParam($name);
		return is_string($v) ? trim($v) : '';
	}

	private function paramInt(string $name, int $default, int $min, int $max): int {
		$v = $this->request->getParam($name);
		if (is_int($v)) {
			return max($min, min($max, $v));
		}
		if (is_string($v) && ctype_digit($v)) {
			return max($min, min($max, (int)$v));
		}
		return $default;
	}

	/** @return list<mixed>|null */
	private function paramArray(string $name): ?array {
		$v = $this->request->getParam($name);
		return is_array($v) ? array_values($v) : null;
	}

	private function uuid4(): string {
		$b = random_bytes(16);
		$b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
		$b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
		$h = bin2hex($b);
		return substr($h, 0, 8) . '-' . substr($h, 8, 4) . '-' . substr($h, 12, 4) . '-' . substr($h, 16, 4) . '-' . substr($h, 20);
	}

	/**
	 * clientRequestId → deterministic valid batch uuid (dedup key). The claim
	 * table keys (actor, batchUuid) so a retried tool call replays the stored
	 * response instead of writing twice.
	 */
	private function idempotencyBatchUuid(): string {
		$id = $this->param('clientRequestId') !== '' ? $this->param('clientRequestId') : $this->param('client_request_id');
		if ($id === '' || strlen($id) > 128) {
			return $this->uuid4();
		}
		$h = hash('sha256', 'mmc-agent:' . $id);
		return substr($h, 0, 8) . '-' . substr($h, 8, 4) . '-4' . substr($h, 13, 3) . '-' . dechex(8 | (hexdec(substr($h, 16, 1)) & 3)) . substr($h, 17, 3) . '-' . substr($h, 20, 12);
	}

	private function deepLink(string $pageUuid): string {
		return $this->urlGenerator->linkToRoute('memocheck.page.pageView', ['pageUuid' => $pageUuid]);
	}

	/**
	 * Tool blocks: [{blockId, kind, indent?, text, checked?}]. kind
	 * 'checkItem' produces a checklist item, every other kind a text block.
	 * Runs carry no marks/links — agent capture is plain prose; richer marks
	 * stay a human-edit concern.
	 *
	 * @return array{0:list<array<string,mixed>>,1:list<array<string,mixed>>}|null [textBlocks, checklistItems]
	 */
	private function parseBlocks(): ?array {
		$raw = $this->request->getParam('blocks');
		$textBlocks = [];
		$checklistItems = [];
		if ($raw === null) {
			// `text` shorthand: one paragraph per line.
			$text = $this->param('text');
			if ($text !== '') {
				foreach (preg_split('/\R/', $text) as $line) {
					if (trim($line) === '') {
						continue;
					}
					$textBlocks[] = $this->textBlock('paragraph', (string)$line, 0);
				}
			}
			return [$textBlocks, $checklistItems];
		}
		if (!is_array($raw) || !array_is_list($raw) || count($raw) > self::MAX_BLOCKS) {
			return null;
		}
		foreach ($raw as $i => $b) {
			if (!is_array($b)) {
				return null;
			}
			$blockId = is_string($b['blockId'] ?? null) ? trim($b['blockId']) : '';
			if ($blockId === '' || strlen($blockId) > 64) {
				return null;
			}
			$kind = (string)($b['kind'] ?? 'paragraph');
			$indent = is_int($b['indent'] ?? null) ? $b['indent'] : 0;
			if ($indent < 0 || $indent > 8) {
				return null;
			}
			$text = (string)($b['text'] ?? '');
			if ($kind === 'checkItem') {
				$checklistItems[] = ['blockId' => $blockId, 'indent' => $indent, 'checked' => ($b['checked'] ?? null) === true, 'runs' => [['text' => $text, 'marks' => []]]];
				continue;
			}
			if (!in_array($kind, self::TEXT_KINDS, true)) {
				return null;
			}
			$textBlocks[] = $this->textBlock($kind, $text, $indent, $blockId);
		}
		return [$textBlocks, $checklistItems];
	}

	/** @return array<string,mixed> */
	private function textBlock(string $kind, string $text, int $indent, ?string $blockId = null): array {
		return ['blockId' => $blockId ?? $this->blockId(), 'kind' => $kind, 'indent' => $indent, 'runs' => [['text' => $text, 'marks' => []]]];
	}

	private function blockId(): string {
		return 'b_' . substr(bin2hex(random_bytes(8)), 0, 12);
	}

	/** @return list<string> */
	private function parseTags(): array {
		$tags = $this->paramArray('tags') ?? [];
		return array_values(array_filter(array_map('strval', $tags), static fn($t) => trim($t) !== ''));
	}

	/** @return array<string,mixed> */
	private function parseProperties(): array {
		$props = $this->request->getParam('properties');
		if (!is_array($props)) {
			return [];
		}
		$out = [];
		foreach ($props as $k => $v) {
			if (is_string($k) && preg_match('/^[a-z0-9-]{1,64}$/', $k)) {
				$out[$k] = is_scalar($v) ? (string)$v : json_encode($v);
			}
		}
		return $out;
	}

	/* ---------------------------------------------------------------- */
	/* read tools (risk 0)                                                */
	/* ---------------------------------------------------------------- */

	/** mmc_list_notebooks — notebooks visible to the token owner. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function listNotebooks(): DataResponse {
		$uid = $this->uid();
		$out = [];
		foreach ($this->notebooks->listNotebooks($uid) as $row) {
			$out[] = [
				'uuid' => (string)$row['uuid'],
				'title' => (string)$row['title'],
				'sectionCount' => count($this->notebooks->listSections($uid, (string)$row['uuid'])),
				'startPage' => $row['startPageUuid'] ?? null,
				'updatedAt' => (string)($row['updatedAt'] ?? ''),
				'role' => (string)($row['role'] ?? 'owner'),
			];
		}
		return $this->respond(['success' => true, 'notebooks' => $out]);
	}

	/** mmc_list_pages — pages in a notebook/section, ordered, ≤100 per page. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function listPages(): DataResponse {
		$uid = $this->uid();
		$notebookUuid = $this->param('notebookUuid');
		$sectionUuid = $this->param('sectionUuid');
		$limit = $this->paramInt('limit', 50, 1, 100);
		$cursor = max(0, $this->paramInt('cursor', 0, 0, 100000));

		$rows = $this->notebooks->listPages($uid, $notebookUuid !== '' ? $notebookUuid : null);
		if ($rows === [] && $notebookUuid !== '') {
			// A nonexistent/inaccessible notebook must not be distinguishable
			// from an empty one — return the same empty list.
			return $this->respond(['success' => true, 'pages' => [], 'nextCursor' => null]);
		}
		if ($sectionUuid !== '') {
			$order = $this->notebooks->pageUuidsInSection($uid, $notebookUuid, $sectionUuid);
			$rank = array_fill_keys($order, true);
			$rows = array_values(array_filter($rows, static fn($r) => isset($rank[(string)$r['uuid']])));
			$pos = array_flip($order);
			usort($rows, static fn($a, $b) => ($pos[(string)$a['uuid']] ?? PHP_INT_MAX) <=> ($pos[(string)$b['uuid']] ?? PHP_INT_MAX));
		}
		$slice = array_slice($rows, $cursor, $limit);
		$pages = [];
		foreach ($slice as $row) {
			$tags = [];
			$page = $this->notebooks->getPage($uid, (string)$row['uuid']);
			if (($page['success'] ?? false) && is_array($page['page']['document'] ?? null)) {
				$tags = array_values(array_map('strval', $page['page']['document']['page']['tags'] ?? []));
			}
			$pages[] = [
				'uuid' => (string)$row['uuid'],
				'title' => (string)$row['title'],
				'updatedAt' => (string)($row['updatedAt'] ?? ''),
				'tags' => $tags,
				'readOnly' => (bool)($row['readOnly'] ?? false),
				'deepLink' => $this->deepLink((string)$row['uuid']),
			];
		}
		$nextCursor = ($cursor + $limit) < count($rows) ? (string)($cursor + $limit) : null;
		return $this->respond(['success' => true, 'pages' => $pages, 'nextCursor' => $nextCursor]);
	}

	/** mmc_search_pages — free text + tag:/prop: qualifiers (FM-10), ≤50. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function searchPages(): DataResponse {
		$uid = $this->uid();
		$q = $this->param('q');
		$limit = $this->paramInt('limit', 25, 1, 50);
		$rows = $this->notebooks->search($uid, $q);
		$pages = [];
		foreach (array_slice($rows, 0, $limit) as $row) {
			$pages[] = [
				'uuid' => (string)($row['uuid'] ?? ''),
				'title' => (string)($row['title'] ?? ''),
				'snippet' => (string)($row['snippet'] ?? ''),
				'notebookUuid' => (string)($row['notebookUuid'] ?? ''),
				'deepLink' => $this->deepLink((string)($row['uuid'] ?? '')),
			];
		}
		return $this->respond(['success' => true, 'pages' => $pages]);
	}

	/** mmc_read_page — plaintext, object inventory, links, backlink count. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function readPage(string $pageUuid): DataResponse {
		$uid = $this->uid();
		$page = $this->notebooks->getPage($uid, $pageUuid);
		if (!($page['success'] ?? false)) {
			return $this->respond($page);
		}
		$doc = $page['page']['document'] ?? null;
		if (!is_array($doc)) {
			return $this->error('index_stale', 'This page needs repair before it can be read.', 409);
		}
		$p = $doc['page'];
		$inventory = [];
		foreach (($p['objects'] ?? []) as $o) {
			if (!is_array($o) || ($o['deleted'] ?? false) === true) {
				continue;
			}
			$t = (string)($o['type'] ?? 'unknown');
			$inventory[$t] = ($inventory[$t] ?? 0) + 1;
		}
		$links = [];
		foreach (Mmd1::extractReferences($doc) as $ref) {
			if (($ref['type'] ?? '') === 'page') {
				$links[] = (string)($ref['target'] ?? '');
			}
		}
		return $this->respond([
			'success' => true,
			'page' => [
				'uuid' => $pageUuid,
				'title' => (string)($p['title'] ?? ''),
				'plainText' => Mmd1::extractPlainText($doc),
				'objectInventory' => (object)$inventory,
				'tags' => array_values(array_map('strval', $p['tags'] ?? [])),
				'properties' => (object)($p['properties'] ?? []),
				'links' => array_values(array_unique($links)),
				'backlinkCount' => count($this->notebooks->backlinks($uid, $pageUuid)),
				'updatedAt' => (string)($p['updatedAt'] ?? ''),
				'deepLink' => $this->deepLink($pageUuid),
			],
		]);
	}

	/** mmc_list_backlinks — incoming links, permission-filtered as FM-14. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function listBacklinks(string $pageUuid): DataResponse {
		$uid = $this->uid();
		$rows = [];
		foreach ($this->notebooks->backlinks($uid, $pageUuid) as $row) {
			$rows[] = [
				'uuid' => (string)($row['uuid'] ?? ''),
				'title' => (string)($row['title'] ?? ''),
				'notebookUuid' => (string)($row['notebookUuid'] ?? ''),
				'snippet' => (string)($row['snippet'] ?? ''),
				'deepLink' => $this->deepLink((string)($row['uuid'] ?? '')),
			];
		}
		return $this->respond(['success' => true, 'backlinks' => $rows]);
	}

	/* ---------------------------------------------------------------- */
	/* write tools (risk 1+) — ordinary sync ops, agent channel marker     */
	/* ---------------------------------------------------------------- */

	/** mmc_capture_note — quick capture into the owner's Inbox notebook. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function captureNote(): DataResponse {
		$uid = $this->uid();
		$title = $this->param('title') !== '' ? $this->param('title') : 'Captured note';
		$mode = $this->param('mode') !== '' ? $this->param('mode') : 'article';
		if (!in_array($mode, ['article', 'selection', 'bookmark'], true)) {
			return $this->error('invalid_document', 'mode must be article|selection|bookmark.', 422);
		}
		$props = $this->parseProperties();
		$source = $this->param('source');
		if ($source !== '') {
			if (!preg_match('/^https?:\/\/[^"\'<>\s]{1,2000}$/i', $source)) {
				return $this->error('invalid_document', 'source must be an http(s) URL.', 422);
			}
			$props['source'] = $source;
			$props['capture-mode'] = $mode;
			$props['captured-at'] = gmdate('c');
		}
		[$textBlocks, $checklistItems] = [[], []];
		if ($mode === 'bookmark') {
			// bookmark = title + URL + user note only — never fabricated content.
			$note = $this->param('note') !== '' ? $this->param('note') : $this->param('text');
			if ($note !== '') {
				foreach (preg_split('/\R/', $note) as $line) {
					if (trim($line) !== '') $textBlocks[] = $this->textBlock('paragraph', (string)$line, 0);
				}
			}
			if ($source !== '') $textBlocks[] = $this->textBlock('paragraph', $source, 0);
		} elseif (($html = $this->param('html')) !== '') {
			$conv = \OCA\MemoCheck\Document\HtmlToBlocks::convert($html);
			if (!($conv['ok'] ?? false)) {
				return $this->error('invalid_document', 'html: ' . implode('; ', $conv['errors'] ?? ['invalid']), 422);
			}
			$textBlocks = $conv['blocks'] ?? [];
			$checklistItems = $conv['checklistItems'] ?? [];
			$dropped = (int)($conv['droppedImages'] ?? 0);
			if ($dropped > 0) {
				$props['dropped-images'] = (string)$dropped;
				$textBlocks[] = $this->textBlock('paragraph', $dropped . ' image(s) were not captured.', 0);
			}
		} else {
			$blocks = $this->parseBlocks();
			if ($blocks === null) {
				return $this->error('invalid_document', 'The blocks payload is invalid.', 422);
			}
			[$textBlocks, $checklistItems] = $blocks;
		}
		$result = $this->notebooks->captureIntoInbox(
			$uid,
			$title,
			$textBlocks,
			$checklistItems,
			$this->parseTags(),
			$props,
			$this->channel(),
			$this->idempotencyBatchUuid(),
		);
		if (($result['success'] ?? false) && isset($result['page']['uuid'])) {
			$result['page']['deepLink'] = $this->deepLink((string)$result['page']['uuid']);
		}
		return $this->respond($result);
	}

	/** mmc_create_page — create in target notebook/section with content. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function createPage(): DataResponse {
		$uid = $this->uid();
		$notebookUuid = $this->param('notebookUuid');
		if ($notebookUuid === '') {
			return $this->error('invalid_document', 'notebookUuid is required.', 422);
		}
		$blocks = $this->parseBlocks();
		if ($blocks === null) {
			return $this->error('invalid_document', 'The blocks payload is invalid.', 422);
		}
		[$textBlocks, $checklistItems] = $blocks;
		$result = $this->notebooks->createPageWithContent(
			$uid,
			$notebookUuid,
			$this->param('sectionUuid'),
			$this->param('title'),
			$textBlocks,
			$checklistItems,
			$this->parseTags(),
			$this->parseProperties(),
			$this->channel(),
			$this->idempotencyBatchUuid(),
		);
		if (($result['success'] ?? false) && isset($result['page']['uuid'])) {
			$result['page']['deepLink'] = $this->deepLink((string)$result['page']['uuid']);
		}
		return $this->respond($result);
	}

	/**
	 * mmc_append_blocks — additive-only text/checklist blocks. Text blocks
	 * upsert into the page's first text object (a new one when none exists);
	 * checkItem entries become a new checklist object. Fresh client blockIds
	 * make the batch structurally conflict-safe.
	 */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function appendBlocks(string $pageUuid): DataResponse {
		$uid = $this->uid();
		$blocks = $this->parseBlocks();
		if ($blocks === null || ($blocks[0] === [] && $blocks[1] === [])) {
			return $this->error('invalid_document', 'At least one block is required.', 422);
		}
		[$textBlocks, $checklistItems] = $blocks;
		$page = $this->notebooks->getPage($uid, $pageUuid);
		if (!($page['success'] ?? false)) {
			return $this->respond($page);
		}
		$doc = $page['page']['document'] ?? null;
		if (!is_array($doc)) {
			return $this->error('index_stale', 'This page needs repair before it can be edited.', 409);
		}
		$channel = $this->channel();
		$ops = [];
		$textObjectUuid = '';
		foreach (($doc['page']['objects'] ?? []) as $o) {
			if (is_array($o) && ($o['type'] ?? '') === 'text' && ($o['deleted'] ?? false) !== true) {
				$textObjectUuid = (string)$o['uuid'];
				break;
			}
		}
		$maxZ = 0;
		foreach (($doc['page']['objects'] ?? []) as $o) {
			$maxZ = max($maxZ, (int)($o['z'] ?? 0));
		}
		if ($textBlocks !== [] && $textObjectUuid === '') {
			$textObjectUuid = $this->uuid4();
			$obj = Mmd1::createObject('text', $textObjectUuid, gmdate('Y-m-d\TH:i:s\Z'), $uid, [
				'blockId' => $this->blockId(),
				'x' => 40, 'y' => 40, 'w' => 560, 'h' => 140, 'z' => $maxZ + 1,
			]);
			$obj['data']['blocks'] = $textBlocks;
			$ops[] = ['opUuid' => $this->uuid4(), 'type' => 'object_create', 'object' => $obj, 'channel' => $channel];
			$textBlocks = [];
		}
		if ($textBlocks !== []) {
			$ops[] = ['opUuid' => $this->uuid4(), 'type' => 'text_blocks_upsert', 'objectUuid' => $textObjectUuid, 'blocks' => $textBlocks, 'channel' => $channel];
		}
		if ($checklistItems !== []) {
			$obj = Mmd1::createObject('checklist', $this->uuid4(), gmdate('Y-m-d\TH:i:s\Z'), $uid, [
				'blockId' => $this->blockId(),
				'x' => 40, 'y' => 220, 'w' => 560, 'h' => 160, 'z' => $maxZ + 1,
			]);
			$obj['data']['items'] = $checklistItems;
			$ops[] = ['opUuid' => $this->uuid4(), 'type' => 'object_create', 'object' => $obj, 'channel' => $channel];
		}
		$result = $this->notebooks->applyOperations($uid, $pageUuid, [
			'batchUuid' => $this->idempotencyBatchUuid(),
			'baseRevision' => (int)($page['page']['revision'] ?? 0),
			'ops' => $ops,
		]);
		return $this->respond($result);
	}

	/** mmc_update_page_meta — risk 2: title/tags/properties replacement. */
	#[PublicPage]
	#[NoCSRFRequired]
	#[NoAdminRequired]
	public function updatePageMeta(string $pageUuid): DataResponse {
		$uid = $this->uid();
		$op = ['opUuid' => $this->uuid4(), 'type' => 'page_meta_update', 'channel' => $this->channel()];
		$hasField = false;
		if ($this->param('title') !== '') {
			$op['title'] = $this->param('title');
			$hasField = true;
		}
		if ($this->request->getParam('tags') !== null) {
			$op['tags'] = $this->parseTags();
			$hasField = true;
		}
		if ($this->request->getParam('properties') !== null) {
			$op['properties'] = $this->parseProperties();
			$hasField = true;
		}
		if (!$hasField) {
			return $this->error('invalid_document', 'Pass title, tags, or properties to update.', 422);
		}
		$page = $this->notebooks->getPage($uid, $pageUuid);
		if (!($page['success'] ?? false)) {
			return $this->respond($page);
		}
		$result = $this->notebooks->applyOperations($uid, $pageUuid, [
			'batchUuid' => $this->idempotencyBatchUuid(),
			'baseRevision' => (int)($page['page']['revision'] ?? 0),
			'ops' => [$op],
		]);
		return $this->respond($result);
	}
}
