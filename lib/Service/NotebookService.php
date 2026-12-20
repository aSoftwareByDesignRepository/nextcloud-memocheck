<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\Document\Mmd1;
use OCA\MemoCheck\Service\SnapshotService;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\IRootFolder;
use OCP\Files\Node;
use OCP\Constants;
use OCP\Files\NotFoundException;
use OCP\Files\NotPermittedException;
use OCP\IDBConnection;
use OCP\IConfig;
use OCP\IL10N;
use OCP\IUserManager;
use OCP\L10N\IFactory;
use Psr\Log\LoggerInterface;

/**
 * File-native notebook/section/page model (SPEC.md FM-01, FM-06, FM-10, FM-14).
 *
 * Canonical content always lives in Nextcloud Files. The mmc_* tables are
 * rebuildable derived indexes. This service never recursively walks the whole
 * user tree blindly: discovery uses the file-cache search API and the index.
 */
class NotebookService {
	public const ROOT = 'MemoCheck';
	public const TEMPLATES = '.templates';
	public const ATTACHMENTS = '.attachments';
	public const BOOK_MARKER = '.mmbook.json';
	public const SECTION_MARKER = '.mmsection.json';
	public const MAX_SECTION_DEPTH = 3;
	public const MAX_TITLE = 200;
	/** WB-05: notebook colour palette. 'none' is the legacy default and is
	 *  never written to the marker, so pre-WB-05 markers stay byte-identical. */
	public const NOTEBOOK_COLORS = ['none', 'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'];
	public const MAX_PAGE_BYTES = 5 * 1024 * 1024;
	public const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
	public const MAX_PAGE_ATTACHMENT_BYTES = 100 * 1024 * 1024;
	public const MAX_NOTEBOOK_ATTACHMENT_BYTES = 1024 * 1024 * 1024;

	private const FORBIDDEN_NAME = '/[\\\\\/:?*"<>|\\x00-\\x1F\\x7F]+/u';
	private const DANGEROUS_EXT = [
		'php', 'php3', 'php4', 'php5', 'phtml', 'phar', 'cgi', 'pl', 'py', 'rb', 'jsp', 'asp', 'aspx',
		'sh', 'bash', 'zsh', 'bat', 'cmd', 'exe', 'com', 'dll', 'so', 'msi', 'scr', 'jar', 'app', 'apk',
		'html', 'htm', 'xhtml', 'svg', 'svgz', 'js', 'mjs', 'vbs', 'ps1', 'psm1',
	];

	public function __construct(
		private IRootFolder $rootFolder,
		private LoggerInterface $logger,
		private IDBConnection $db,
		private IFactory $l10nFactory,
		private OpLogService $opLog,
		private IndexService $index,
		private SnapshotService $snapshots,
		private ?ActivityEventService $activity = null,
		private ?IUserManager $userManager = null,
		private ?IConfig $config = null,
	) {
	}

	private function l10n(): IL10N {
		return $this->l10nFactory->get('memocheck');
	}

	private function userFolder(string $userId): Folder {
		return $this->rootFolder->getUserFolder($userId);
	}

	private function ensureRoot(string $userId): Folder {
		$userFolder = $this->userFolder($userId);
		try {
			$node = $userFolder->get(self::ROOT);
			if ($node instanceof Folder) {
				return $node;
			}
		} catch (NotFoundException $e) {
			// create below
		}
		return $userFolder->newFolder(self::ROOT);
	}

	/* --------------------------------------------------------------------- */
	/* Notebooks                                                             */
	/* --------------------------------------------------------------------- */

	/** @return list<array<string,mixed>> */
	public function listNotebooks(string $userId): array {
		if ($userId === '') {
			return [];
		}
		try {
			$root = $this->ensureRoot($userId);
			$userFolder = $this->userFolder($userId);
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck: cannot open root', ['exception' => $e]);
			return [];
		}
		$out = [];
		$seen = [];
		$collect = function (Folder $node) use (&$out, &$seen, $userId): void {
			$marker = $this->readMarker($node, self::BOOK_MARKER);
			if ($marker === null || ($marker['format'] ?? null) !== 'mmbook') {
				return;
			}
			$uuid = (string)($marker['notebookUuid'] ?? '');
			if ($uuid === '' || isset($seen[$uuid])) {
				return;
			}
			$marker = $this->reconcileNotebook($node, $marker);
			if (!$node->isReadable()) {
				return;
			}
			$seen[$uuid] = true;
			$out[] = $this->notebookRow($node, $marker, $userId);
		};
		foreach ($root->getDirectoryListing() as $node) {
			if ($node instanceof Folder && $node->getName() !== self::TEMPLATES) {
				$collect($node);
			}
		}
		// FM-11: notebooks shared to this user mount outside MemoCheck/ — scan the
		// whole user-visible tree for markers, exactly like reindex() does.
		try {
			foreach ($userFolder->search(self::BOOK_MARKER) as $markerFile) {
				if (!($markerFile instanceof File) || !$markerFile->isReadable()) {
					continue;
				}
				$folder = $markerFile->getParent();
				if ($folder instanceof Folder) {
					$collect($folder);
				}
			}
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: notebook marker search failed', ['exception' => $e]);
		}
		usort($out, static fn($a, $b) => strcmp((string)$b['updatedAt'], (string)$a['updatedAt']));
		return $out;
	}

	/** @param array<string,mixed> $marker */
	private function notebookRow(Folder $node, array $marker, string $userId): array {
		$owner = '';
		try {
			$owner = (string)($node->getOwner()?->getUID() ?? '');
		} catch (\Throwable) {
		}
		$canUpdate = $node->isUpdateable();
		$canCreate = $node->isCreatable();
		$role = $owner !== '' && $owner !== $userId
			? (($canUpdate || $canCreate) ? 'editor' : 'viewer')
			: 'owner';
		return [
			'uuid' => (string)($marker['notebookUuid'] ?? ''),
			'title' => (string)($marker['title'] ?? $node->getName()),
			// WB-05: additive, tolerated-when-absent (legacy markers).
			'color' => in_array($marker['color'] ?? 'none', self::NOTEBOOK_COLORS, true) ? (string)($marker['color'] ?? 'none') : 'none',
			'icon' => isset($marker['icon']) && is_string($marker['icon']) && IconCatalog::has($marker['icon']) ? $marker['icon'] : '',
			'path' => $node->getName(),
			'createdAt' => (string)($marker['createdAt'] ?? ''),
			'updatedAt' => (string)($marker['updatedAt'] ?? $marker['createdAt'] ?? ''),
			'startPageUuid' => isset($marker['startPageUuid']) ? (string)$marker['startPageUuid'] : null,
			'canCreate' => $canCreate,
			'canUpdate' => $canUpdate,
			'canShare' => ($node->getPermissions() & Constants::PERMISSION_SHARE) !== 0,
			'role' => $role,
			'owner' => $owner !== '' && $owner !== $userId ? $owner : null,
		];
	}

	/** @return array<string,mixed> */
	public function createNotebook(string $userId, string $title, string $blueprint = 'blank', string $color = 'none', string $icon = ''): array {
		$title = $this->cleanTitle($title);
		if ($title === '') {
			return $this->fail('invalid_title', 'Please enter a notebook name (1–200 characters).', ['title' => 'invalid']);
		}
		if (!in_array($color, self::NOTEBOOK_COLORS, true)) {
			return $this->fail('invalid_color', 'Please choose a notebook color from the palette.', ['color' => 'invalid'], 422);
		}
		if ($icon !== '' && !IconCatalog::has($icon)) {
			return $this->fail('invalid_icon', 'Please choose a notebook icon from the catalog.', ['icon' => 'invalid'], 422);
		}
		$root = $this->ensureRoot($userId);
		if (!$root->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to create notebooks here.');
		}
		$now = $this->now();
		$uuid = $this->uuid();
		$folderName = $this->uniqueChildName($root, $this->safeName($title, 'Notebook'));
		$folder = $root->newFolder($folderName);
		$marker = [
			'format' => 'mmbook',
			'version' => 1,
			'notebookUuid' => $uuid,
			'title' => $title,
			'createdAt' => $now,
			'createdBy' => $userId,
			'updatedAt' => $now,
			'childSectionOrder' => [],
			'pageOrder' => [],
		];
		// WB-05: defaults are omitted so legacy markers stay byte-identical.
		if ($color !== 'none') {
			$marker['color'] = $color;
		}
		if ($icon !== '') {
			$marker['icon'] = $icon;
		}
		$startPageUuid = null;
		if ($blueprint === 'second-brain' || $blueprint === 'team') {
			$scaffold = $this->scaffoldBlueprint($userId, $folder, $marker, $blueprint, $now);
			$marker = $scaffold['marker'];
			$startPageUuid = $scaffold['startPageUuid'];
		}
		if ($startPageUuid !== null) {
			$marker['startPageUuid'] = $startPageUuid;
		}
		$this->writeMarker($folder, self::BOOK_MARKER, $marker);
		$this->index->indexNotebook($folder, $marker, (string)$marker['updatedAt']);
		$this->activity?->notebookEvent($userId, $uuid, 'notebook_created', ['title' => $title], $folder);
		return [
			'success' => true,
			'notebook' => [
				'uuid' => $uuid,
				'title' => $title,
				'color' => $color,
				'icon' => $icon,
				'path' => $folderName,
				'updatedAt' => $now,
				'startPageUuid' => $startPageUuid,
			],
		];
	}

	/** @return list<array<string,mixed>> */
	public function listSections(string $userId, string $notebookUuid): array {
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if ($nb === null) {
			return [];
		}
		$marker = $this->readMarker($nb, self::BOOK_MARKER);
		if ($marker === null) {
			return [];
		}
		$marker = $this->reconcileNotebook($nb, $marker);
		$out = [];
		$byUuid = [];
		foreach ($marker['childSectionOrder'] as $sectionUuid) {
			$folder = $this->findSectionFolder($nb, (string)$sectionUuid);
			$sm = $folder !== null ? $this->readMarker($folder, self::SECTION_MARKER) : null;
			if ($folder === null || $sm === null) {
				continue;
			}
			$sm = $this->reconcileSection($folder, $sm);
			$row = $this->sectionRow($folder, $sm, 1);
			$out[] = $row;
			$byUuid[(string)($sm['sectionUuid'] ?? '')] = $row;
			$this->collectNestedSections($folder, $sm, 2, $out);
		}
		return $out;
	}

	/**
	 * @param list<array<string,mixed>> $out
	 */
	private function collectNestedSections(Folder $folder, array $marker, int $depth, array &$out): void {
		if ($depth > self::MAX_SECTION_DEPTH) {
			return;
		}
		foreach (($marker['childSectionOrder'] ?? []) as $childUuid) {
			$child = $this->findSectionFolder($folder, (string)$childUuid);
			$cm = $child !== null ? $this->readMarker($child, self::SECTION_MARKER) : null;
			if ($child === null || $cm === null) {
				continue;
			}
			$cm = $this->reconcileSection($child, $cm);
			$out[] = $this->sectionRow($child, $cm, $depth);
			$this->collectNestedSections($child, $cm, $depth + 1, $out);
		}
	}

	/** @return array<string,mixed> */
	private function sectionRow(Folder $folder, array $marker, int $depth): array {
		return [
			'uuid' => (string)($marker['sectionUuid'] ?? ''),
			'title' => (string)($marker['title'] ?? $folder->getName()),
			'path' => $folder->getName(),
			'depth' => $depth,
			'updatedAt' => (string)($marker['updatedAt'] ?? $marker['createdAt'] ?? ''),
			'canCreate' => $folder->isCreatable(),
		];
	}

	/** @return array<string,mixed> */
	public function createSection(string $userId, string $notebookUuid, string $parentSectionUuid, string $title): array {
		$title = $this->cleanTitle($title);
		if ($title === '') {
			return $this->fail('invalid_title', 'Please enter a section name (1–200 characters).', ['title' => 'invalid']);
		}
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if ($nb === null) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		$parent = $nb;
		$parentMarkerName = self::BOOK_MARKER;
		$depth = 1;
		if ($parentSectionUuid !== '') {
			$parent = $this->findSectionFolder($nb, $parentSectionUuid);
			if ($parent === null || $this->sectionDepth($parent, $nb) >= self::MAX_SECTION_DEPTH) {
				return $this->fail('invalid_path', 'Sections can be nested at most three levels deep.');
			}
			$parentMarkerName = self::SECTION_MARKER;
			$depth = $this->sectionDepth($parent, $nb) + 1;
		}
		if (!$parent->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to create sections here.');
		}
		$now = $this->now();
		$uuid = $this->uuid();
		$folder = $parent->newFolder($this->uniqueChildName($parent, $this->safeName($title, 'Section')));
		$marker = [
			'format' => 'mmsection',
			'version' => 1,
			'sectionUuid' => $uuid,
			'title' => $title,
			'createdAt' => $now,
			'updatedAt' => $now,
			'childSectionOrder' => [],
			'pageOrder' => [],
		];
		$this->writeMarker($folder, self::SECTION_MARKER, $marker);
		$this->appendToOrder($parent, $parentMarkerName, 'childSectionOrder', $uuid);
		$this->index->indexSection($folder, $marker, $notebookUuid, (string)$now);
		$this->activity?->notebookEvent($userId, $notebookUuid, 'section_created', ['title' => $title], $nb);
		return [
			'success' => true,
			'section' => [
				'uuid' => $uuid,
				'title' => $title,
				'path' => $folder->getName(),
				'depth' => $depth,
				'updatedAt' => $now,
			],
		];
	}

	/** Create a page directly inside a section (SPEC.md FM-01). */
	public function createPageInSection(string $userId, string $sectionUuid, string $title, string $templateUuid = '', string $clientPageUuid = ''): array {
		$root = $this->ensureRoot($userId);
		$notebooks = [];
		foreach ($root->getDirectoryListing() as $node) {
			if ($node instanceof Folder && $node->getName() !== self::TEMPLATES) {
				$notebooks[] = $node;
			}
		}
		// Shared/relocated notebooks mount outside MemoCheck/ — find them too.
		try {
			foreach ($this->userFolder($userId)->search(self::BOOK_MARKER) as $markerFile) {
				if (!($markerFile instanceof File) || !$markerFile->isReadable()) {
					continue;
				}
				$folder = $markerFile->getParent();
				if ($folder instanceof Folder) {
					$notebooks[] = $folder;
				}
			}
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: notebook marker search failed', ['exception' => $e]);
		}
		foreach ($notebooks as $node) {
			$bookMarker = $this->readMarker($node, self::BOOK_MARKER);
			if ($bookMarker === null || !isset($bookMarker['notebookUuid'])) {
				continue;
			}
			if ($this->findSectionFolderRecursive($node, $sectionUuid) !== null) {
				return $this->createPage($userId, (string)$bookMarker['notebookUuid'], $sectionUuid, $title, $templateUuid, $clientPageUuid);
			}
		}
		return $this->fail('not_found', 'Section not found.');
	}

	/** @return Folder|null */
	private function findSectionFolderRecursive(Folder $folder, string $sectionUuid): ?Folder {
		$marker = $this->readMarker($folder, self::SECTION_MARKER);
		if ($marker !== null && ($marker['sectionUuid'] ?? '') === $sectionUuid) {
			return $folder;
		}
		foreach ($folder->getDirectoryListing() as $node) {
			if ($node instanceof Folder) {
				$found = $this->findSectionFolderRecursive($node, $sectionUuid);
				if ($found !== null) {
					return $found;
				}
			}
		}
		return null;
	}

	/* --------------------------------------------------------------------- */
	/* Pages                                                                 */
	/* --------------------------------------------------------------------- */

	/** @return list<array<string,mixed>> */
	public function listPages(string $userId, ?string $notebookUuid = null): array {
		if ($userId === '') {
			return [];
		}
		$out = [];
		$seen = [];
		$indexRows = $this->index->pageRows($userId);
		foreach ($indexRows as $row) {
			$pageUuid = (string)($row['entity_uuid'] ?? '');
			if ($pageUuid === '' || isset($seen[$pageUuid])) {
				continue;
			}
			if ($notebookUuid !== null && (string)($row['notebook_uuid'] ?? '') !== $notebookUuid) {
				continue;
			}
			$page = $this->loadPageByIndexRow($userId, $row);
			if ($page === null) {
				continue;
			}
			$seen[$pageUuid] = true;
			$out[] = [
				'uuid' => $pageUuid,
				'title' => (string)($page['document']['page']['title'] ?? $pageUuid),
				'path' => (string)$page['path'],
				'notebookUuid' => (string)($row['notebook_uuid'] ?? ''),
				'sectionUuid' => (string)($page['sectionUuid'] ?? ''),
				'updatedAt' => (string)($page['document']['page']['updatedAt'] ?? ''),
				'tags' => array_values(array_filter((array)($page['document']['page']['tags'] ?? []), 'is_string')),
				'properties' => is_array($page['document']['page']['properties'] ?? null) ? $page['document']['page']['properties'] : new \stdClass(),
				'indexState' => (string)($row['index_state'] ?? 'current'),
				'readOnly' => (bool)$page['readOnly'],
			];
		}
		usort($out, static fn($a, $b) => strcmp((string)$b['updatedAt'], (string)$a['updatedAt']));
		return $out;
	}

	/**
	 * Ordered page uuids inside one section (the section marker's pageOrder).
	 * Used by the agent list_pages tool's section filter (SPEC.md FM-16).
	 *
	 * @return list<string>
	 */
	public function pageUuidsInSection(string $userId, string $notebookUuid, string $sectionUuid): array {
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if ($nb === null) {
			return [];
		}
		$folder = $this->findSectionFolder($nb, $sectionUuid);
		if ($folder === null) {
			return [];
		}
		$sm = $this->readMarker($folder, self::SECTION_MARKER);
		return array_values(array_map('strval', $sm['pageOrder'] ?? []));
	}

	/** @return array{document:array<string,mixed>,path:string,readOnly:bool}|null */
	private function loadPageByIndexRow(string $userId, array $row): ?array {
		$fileId = (int)($row['file_id'] ?? 0);
		if ($fileId <= 0) {
			return null;
		}
		try {
			$nodes = $this->userFolder($userId)->getById($fileId);
		} catch (\Throwable $e) {
			return null;
		}
		foreach ($nodes as $node) {
			if (!($node instanceof File) || !$node->isReadable() || !str_ends_with($node->getName(), '.mmpage')) {
				continue;
			}
			$doc = $this->readDocument($node);
			if ($doc === null) {
				return null;
			}
			$state = (string)($row['index_state'] ?? 'current');
			return [
				'document' => $doc,
				'path' => $this->relativePath($node),
				'readOnly' => $state !== 'current' || !$node->isUpdateable(),
				// Alignment pass (2026-12-11): the immediate parent folder
				// is authoritative for section membership (pages are files
				// directly inside their section folder). Without this the
				// tree rendered every section page loose at notebook depth.
				'sectionUuid' => $this->sectionUuidOfParent($node),
			];
		}
		return null;
	}

	/** Section uuid of a page file's immediate parent folder ('' when the
	 *  page sits loose in its notebook). Same parent-marker read as
	 *  removePageFromParentOrder; failures degrade to loose, never throw. */
	private function sectionUuidOfParent(File $file): string {
		try {
			$parent = $file->getParent();
			if (!($parent instanceof Folder)) {
				return '';
			}
			$marker = $this->readMarker($parent, self::SECTION_MARKER);
			if ($marker === null || ($marker['format'] ?? '') !== 'mmsection') {
				return '';
			}
			return (string)($marker['sectionUuid'] ?? '');
		} catch (\Throwable $e) {
			return '';
		}
	}

	/** @return array<string,mixed> */
	public function createPage(string $userId, string $notebookUuid, string $sectionUuid, string $title, string $templateUuid = '', string $clientPageUuid = ''): array {
		if ($clientPageUuid !== '' && !$this->isUuid($clientPageUuid)) {
			return $this->fail('invalid_uuid', 'clientPageUuid must be a UUID.', ['clientPageUuid' => 'invalid']);
		}
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if ($nb === null) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		$templateDoc = null;
		if ($templateUuid !== '') {
			$templateDoc = $this->templateDocumentFor($userId, $templateUuid);
			if ($templateDoc === null) {
				return $this->fail('not_found', 'Template not found.');
			}
			if ($title === '' || trim($title) === '') {
				$title = (string)($templateDoc['page']['title'] ?? '');
			}
		}
		$title = $this->cleanTitle($title);
		if ($title === '') {
			return $this->fail('invalid_title', 'Please enter a page title (1–200 characters).', ['title' => 'invalid']);
		}
		$parent = $nb;
		$markerName = self::BOOK_MARKER;
		if ($sectionUuid !== '') {
			$parent = $this->findSectionFolder($nb, $sectionUuid);
			if ($parent === null) {
				return $this->fail('not_found', 'Section not found.');
			}
			$markerName = self::SECTION_MARKER;
		}
		if (!$parent->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to create pages here.');
		}
		$now = $this->now();
		$pageUuid = $clientPageUuid !== '' ? $clientPageUuid : $this->uuid();
		if ($clientPageUuid !== '' && $this->index->pageRowsByUuid($clientPageUuid) !== []) {
			return $this->fail('conflict', 'A page with this id already exists.');
		}
		if ($templateDoc !== null) {
			$doc = $this->instantiateTemplateDoc($templateDoc, $pageUuid, $title, $now, $userId);
			$this->copyTemplateAttachments($userId, $nb, $templateUuid, $pageUuid, $doc);
		} else {
			$doc = $this->newPageDocument($pageUuid, $title, $now, $userId);
		}
		$filename = $this->uniqueChildName($parent, $this->pageFilename($title));
		$file = $parent->newFile($filename, Mmd1::canonicalizeDocument($doc) . "\n");
		$this->appendToOrder($parent, $markerName, 'pageOrder', $pageUuid);
		$this->index->indexPage($userId, $file, $pageUuid, $notebookUuid, $sectionUuid, $doc);
		$this->activity?->pageEvent($userId, $pageUuid, 'page_created', ['title' => $title], $nb);
		return [
			'success' => true,
			'page' => [
				'uuid' => $pageUuid,
				'title' => $title,
				'path' => $file->getName(),
				'notebookUuid' => $notebookUuid,
				'sectionUuid' => $sectionUuid,
				'updatedAt' => $now,
			],
		];
	}

	/**
	 * Agent-tool page creation with initial content (SPEC.md FM-16). Same file
	 * path as createPage — agent writes are ordinary content, never a second
	 * writer. `$channel` records the 'agent:<tokenId>' marker on the objects so
	 * machine-written content stays attributable.
	 *
	 * @param list<array<string,mixed>> $textBlocks  validated text blocks
	 * @param list<array<string,mixed>> $checklistItems  validated checklist items
	 * @param list<string> $tags
	 * @param array<string,mixed> $properties
	 * @param string $idempotencyKey  derived clientRequestId batch-uuid; '' = no dedup
	 * @return array<string,mixed>
	 */
	public function createPageWithContent(
		string $userId,
		string $notebookUuid,
		string $sectionUuid,
		string $title,
		array $textBlocks,
		array $checklistItems,
		array $tags,
		array $properties,
		string $channel = '',
		string $idempotencyKey = '',
		string $clientPageUuid = '',
	): array {
		if ($idempotencyKey !== '') {
			$claim = $this->opLog->getClaim($userId, $idempotencyKey);
			if (is_array($claim)) {
				return $claim;
			}
		}
		if ($clientPageUuid !== '' && !$this->isUuid($clientPageUuid)) {
			return $this->fail('invalid_uuid', 'clientPageUuid must be a UUID.', ['clientPageUuid' => 'invalid']);
		}
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if ($nb === null) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		$title = $this->cleanTitle($title);
		if ($title === '') {
			return $this->fail('invalid_title', 'Please enter a page title (1–200 characters).', ['title' => 'invalid']);
		}
		$parent = $nb;
		$markerName = self::BOOK_MARKER;
		if ($sectionUuid !== '') {
			$parent = $this->findSectionFolder($nb, $sectionUuid);
			if ($parent === null) {
				return $this->fail('not_found', 'Section not found.');
			}
			$markerName = self::SECTION_MARKER;
		}
		if (!$parent->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to create pages here.');
		}
		$now = $this->now();
		$pageUuid = $clientPageUuid !== '' ? $clientPageUuid : $this->uuid();
		if ($clientPageUuid !== '' && $this->index->pageRowsByUuid($clientPageUuid) !== []) {
			return $this->fail('conflict', 'A page with this id already exists.');
		}
		$doc = $this->newPageDocument($pageUuid, $title, $now, $userId);
		if ($textBlocks !== []) {
			$doc['page']['objects'][0]['data']['blocks'] = $textBlocks;
		}
		$objects = $doc['page']['objects'];
		if ($checklistItems !== []) {
			$listObject = Mmd1::createObject('checklist', $this->uuid(), $now, $userId, [
				'blockId' => $this->blockId(),
				'x' => 40, 'y' => 220, 'w' => 560, 'h' => 160, 'z' => 2,
			]);
			$listObject['data']['items'] = $checklistItems;
			$objects[] = $listObject;
		}
		$doc['page']['objects'] = $objects;
		$doc['page']['tags'] = $tags;
		$doc['page']['properties'] = $properties;
		$badProp = $this->reservedPropError($properties);
		if ($badProp !== null) {
			return $this->fail('invalid_document', $badProp, ['properties' => 'invalid']);
		}
		$doc = Mmd1::normalizeDocument($doc);
		$validation = Mmd1::validateDocument($doc);
		if (!($validation['ok'] ?? false)) {
			return $this->fail('invalid_document', 'The page content is invalid.', ['content' => $validation['errors'] ?? []]);
		}
		$filename = $this->uniqueChildName($parent, $this->pageFilename($title));
		$file = $parent->newFile($filename, Mmd1::canonicalizeDocument($doc) . "\n");
		$this->appendToOrder($parent, $markerName, 'pageOrder', $pageUuid);
		$this->index->indexPage($userId, $file, $pageUuid, $notebookUuid, $sectionUuid, $doc);
		$this->activity?->pageEvent($userId, $pageUuid, 'page_created', ['title' => $title, 'via' => $channel !== '' ? 'agent' : 'user'], $nb);
		$response = [
			'success' => true,
			'page' => [
				'uuid' => $pageUuid,
				'title' => $title,
				'path' => $file->getName(),
				'notebookUuid' => $notebookUuid,
				'sectionUuid' => $sectionUuid,
				'updatedAt' => $now,
			],
		];
		if ($idempotencyKey !== '') {
			$this->opLog->storeClaim($userId, $idempotencyKey, $pageUuid, 0, $response);
		}
		return $response;
	}

	/**
	 * Agent quick-capture into the owner's Inbox notebook (SPEC.md FM-16).
	 * Same folder convention as openDailyNote.
	 *
	 * @param list<array<string,mixed>> $textBlocks
	 * @param list<array<string,mixed>> $checklistItems
	 * @param list<string> $tags
	 * @param array<string,mixed> $properties
	 * @return array<string,mixed>
	 */
	public function captureIntoInbox(
		string $userId,
		string $title,
		array $textBlocks,
		array $checklistItems,
		array $tags,
		array $properties,
		string $channel = '',
		string $idempotencyKey = '',
	): array {
		$root = $this->ensureRoot($userId);
		$inbox = $this->findOrCreateNotebook($root, $userId, 'Inbox');
		$nbMarker = $this->readMarker($inbox, self::BOOK_MARKER);
		if ($nbMarker === null) {
			return $this->fail('index_stale', 'Inbox notebook needs repair.');
		}
		return $this->createPageWithContent(
			$userId,
			(string)$nbMarker['notebookUuid'],
			'',
			$title,
			$textBlocks,
			$checklistItems,
			$tags,
			$properties,
			$channel,
			$idempotencyKey,
		);
	}

	/** @return array<string,mixed> */
	public function getPage(string $userId, string $pageUuid): array {
		if (!$this->isUuid($pageUuid)) {
			return $this->fail('not_found', 'Page not found.');
		}
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		$doc = $this->readDocument($found['file']);
		if ($doc === null) {
			return [
				'success' => true,
				'page' => [
					'uuid' => $pageUuid,
					'path' => $found['path'],
					'etag' => (string)$found['file']->getEtag(),
					'revision' => $this->revision($pageUuid),
					'readOnly' => true,
					'repair' => 'invalid_document',
					'document' => null,
				],
			];
		}
		$rev = $this->revision($pageUuid);
		return [
			'success' => true,
			'page' => [
				'uuid' => $pageUuid,
				'path' => $found['path'],
				'notebookUuid' => $found['notebookUuid'],
				'etag' => (string)$found['file']->getEtag(),
				'revision' => $rev['revision'],
				'syncGeneration' => $rev['syncGeneration'],
				'readOnly' => $found['readOnly'],
				'document' => $doc,
			],
		];
	}

	/**
	 * Legacy whole-document save. FM-04 requires operations; this path remains
	 * for import/repair tooling and returns a conflict instead of overwriting.
	 *
	 * @param array<string,mixed> $document
	 * @return array<string,mixed>
	 */
	public function savePage(string $userId, string $pageUuid, array $document, ?string $baseEtag = null): array {
		if (!$this->isUuid($pageUuid)) {
			return $this->fail('invalid_uuid', 'Invalid page id.');
		}
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($found['readOnly'] || !$found['file']->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		}
		$currentEtag = (string)$found['file']->getEtag();
		if ($baseEtag !== null && $baseEtag !== '' && $baseEtag !== $currentEtag) {
			return $this->fail('conflict', 'This page changed somewhere else. Reload to see the latest version, then try again.', [], 409);
		}
		if (($document['page']['uuid'] ?? null) !== $pageUuid) {
			return $this->fail('invalid_document', 'Page ID does not match.');
		}
		$document = Mmd1::normalizeDocument($document);
		$document['page']['updatedAt'] = $this->now();
		$validation = Mmd1::validateDocument($document);
		if (!($validation['ok'] ?? false)) {
			return $this->fail('invalid_document', 'The page content is invalid.', ['document' => $validation['errors'] ?? []]);
		}
		$json = Mmd1::canonicalizeDocument($document) . "\n";
		if (strlen($json) > Mmd1::MAX_PAGE_BYTES) {
			return $this->fail('invalid_document', 'The page is too large.');
		}
		try {
			$this->putContentCas($found['file'], $json, $baseEtag);
		} catch (NotPermittedException $e) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		} catch (ConflictException $e) {
			return $this->fail('conflict', 'This page changed somewhere else. Reload to see the latest version, then try again.', [], 409);
		}
		$rev = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag());
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), '', $document);
		return [
			'success' => true,
			'page' => [
				'uuid' => $pageUuid,
				'path' => $found['path'],
				'etag' => (string)$found['file']->getEtag(),
				'revision' => $rev,
				'document' => $document,
			],
		];
	}

	/* --------------------------------------------------------------------- */
	/* Operations (FM-07)                                                    */
	/* --------------------------------------------------------------------- */

	/**
	 * @param array{batchUuid?:string,baseRevision?:int,ops?:list<array<string,mixed>>} $batch
	 * @return array<string,mixed>
	 */
	public function applyOperations(string $userId, string $pageUuid, array $batch): array {
		if (!$this->isUuid($pageUuid)) {
			return $this->fail('invalid_uuid', 'Invalid page id.');
		}
		$batchUuid = isset($batch['batchUuid']) && is_string($batch['batchUuid']) ? $batch['batchUuid'] : '';
		if ($batchUuid === '' || strlen($batchUuid) > 64 || !preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i', $batchUuid)) {
			return $this->fail('invalid_document', 'A valid batch UUID is required.');
		}
		$ops = $batch['ops'] ?? null;
		if (!is_array($ops) || !array_is_list($ops) || $ops === []) {
			return $this->fail('invalid_document', 'At least one operation is required.');
		}
		if (count($ops) > 100) {
			return $this->fail('invalid_document', 'A batch may contain at most 100 operations.');
		}
		foreach ($ops as $op) {
			if (is_array($op) && ($op['type'] ?? '') === 'page_meta_update' && array_key_exists('properties', $op)) {
				$bad = $this->reservedPropError($op['properties']);
				if ($bad !== null) {
					return $this->fail('invalid_document', $bad, ['properties' => 'invalid']);
				}
			}
		}
		$baseRevision = $batch['baseRevision'] ?? 0;
		if (!is_int($baseRevision) || $baseRevision < 0) {
			return $this->fail('invalid_document', 'baseRevision must be a non-negative integer.');
		}
		$claim = $this->opLog->getClaim($userId, $batchUuid);
		if (is_array($claim)) {
			return $claim;
		}
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($found['readOnly'] || !$found['file']->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		}
		$current = $this->readDocument($found['file']);
		if ($current === null) {
			return $this->fail('index_stale', 'This page needs repair before it can be edited.', ['page' => 'invalid_document']);
		}
		$rev = $this->revision($pageUuid);
		$currentRevision = $rev['revision'];
		if ($currentRevision === 0) {
			// Genesis snapshot makes stale-base reconstruction possible (FM-07).
			$this->snapshots->writeSnapshot($pageUuid, 0, Mmd1::canonicalizeDocument($current), $userId);
		}
		if ($baseRevision !== $currentRevision) {
			$merged = $this->mergeStaleBatch($userId, $pageUuid, $found, $current, $baseRevision, $ops, $batchUuid, $this->now());
			if ($merged !== null) {
				return $merged;
			}
			// Safe behaviour: reject without applying so the client keeps its local
			// operations and retries against the new revision. No content is lost.
			return $this->fail(
				'conflict',
				'This page was changed on another device. Reload and retry; your local edits are kept.',
				['baseRevision' => (string)$baseRevision, 'currentRevision' => (string)$currentRevision],
				409,
				['currentRevision' => $currentRevision, 'conflicts' => []]
			);
		}
		$serverNow = $this->now();
		$result = Mmd1::applyBatch($current, $this->withServerFields($ops, $userId, $serverNow), $serverNow);
		if (!($result['ok'] ?? false)) {
			// A replay of an already-committed batch can fail late (e.g. duplicate
			// object uuid) — if the claim exists now, return its recorded result.
			$claim = $this->opLog->getClaim($userId, $batchUuid);
			if (is_array($claim)) {
				return $claim;
			}
			return $this->fail('invalid_document', 'The operation batch is invalid.', ['ops' => $result['errors'] ?? []]);
		}
		$next = $result['value'];
		$next['page']['updatedAt'] = $serverNow;
		$validation = Mmd1::validateDocument($next);
		if (!($validation['ok'] ?? false)) {
			return $this->fail('invalid_document', 'The operation batch is invalid.', ['ops' => $validation['errors'] ?? []]);
		}
		$json = Mmd1::canonicalizeDocument($next) . "\n";
		if (strlen($json) > Mmd1::MAX_PAGE_BYTES) {
			return $this->fail('invalid_document', 'The page is too large.');
		}
		try {
			$this->putContentCas($found['file'], $json, (string)$found['file']->getEtag());
		} catch (NotPermittedException $e) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		} catch (ConflictException $e) {
			return $this->fail('conflict', 'This page changed somewhere else. Reload and retry.', [], 409);
		}
		$newRevision = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag(), hash('sha256', Mmd1::canonicalizeDocument($next)));
		$this->opLog->appendBatch($pageUuid, $userId, $batchUuid, $baseRevision, $newRevision, $ops);
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), '', $next);
		$this->snapshots->maybeWriteSnapshot($pageUuid, $newRevision, Mmd1::canonicalizeDocument($next), $userId);
		$this->indexConflictResolutions($pageUuid, $ops);
		$response = [
			'success' => true,
			'pageUuid' => $pageUuid,
			'revision' => $newRevision,
			'applied' => count($ops),
			'conflicts' => [],
			'batchUuid' => $batchUuid,
			'canonical' => Mmd1::canonicalizeDocument($next),
		];
		$this->opLog->storeClaim($userId, $batchUuid, $pageUuid, $newRevision, $response);
		return $response;
	}

	/** conflict_resolve ops update the rebuildable conflict-tray index. */
	private function indexConflictResolutions(string $pageUuid, array $ops): void {
		foreach ($ops as $op) {
			if (!is_array($op) || ($op['type'] ?? '') !== 'conflict_resolve') {
				continue;
			}
			$copyUuid = (string)($op['objectUuid'] ?? '');
			if ($copyUuid !== '') {
				$this->opLog->resolveConflict($pageUuid, $copyUuid, (string)($op['resolution'] ?? 'resolved'));
			}
		}
	}

	/**
	 * Operation pull for companion/web clients.
	 */
	public function listOperations(string $userId, string $pageUuid, int $sinceId = 0, int $limit = 100, string $generation = ''): array {
		$page = $this->getPage($userId, $pageUuid);
		if (!($page['success'] ?? false)) {
			return $page;
		}
		$syncGeneration = (string)($page['page']['syncGeneration'] ?? '');
		if ($generation !== '' && $generation !== $syncGeneration) {
			return [
				'success' => true,
				'pageUuid' => $pageUuid,
				'revision' => (int)($page['page']['revision'] ?? 0),
				'syncGeneration' => $syncGeneration,
				'generationChanged' => true,
				'ops' => [],
				'cursor' => null,
			];
		}
		$ops = $this->opLog->listOps($pageUuid, max(0, $sinceId), $limit);
		$cursor = $sinceId;
		foreach ($ops as $op) {
			$cursor = max($cursor, (int)($op['id'] ?? 0));
		}
		return [
			'success' => true,
			'pageUuid' => $pageUuid,
			'revision' => (int)($page['page']['revision'] ?? 0),
			'syncGeneration' => $syncGeneration,
			'generationChanged' => false,
			'ops' => $ops,
			'cursor' => $cursor,
		];
	}

	/**
	 * Snapshot metadata list with opaque numeric cursor (newest first).
	 */
	public function listVersions(string $userId, string $pageUuid, int $cursor = 0, int $limit = 50): array {
		$page = $this->getPage($userId, $pageUuid);
		if (!($page['success'] ?? false)) {
			return $page;
		}
		$versions = $this->opLog->listSnapshots($pageUuid, $limit, $cursor);
		$next = $versions === [] ? null : (int)($versions[count($versions) - 1]['snapshotId'] ?? 0);
		return [
			'success' => true,
			'pageUuid' => $pageUuid,
			'revision' => (int)($page['page']['revision'] ?? 0),
			'syncGeneration' => (string)($page['page']['syncGeneration'] ?? ''),
			'versions' => $versions,
			'cursor' => $next,
		];
	}

	/**
	 * Restore a retained snapshot. The current state is snapshotted first so a
	 * restore is itself undoable.
	 */
	public function restoreSnapshot(string $userId, string $pageUuid, int $snapshotId, bool $confirm): array {
		if (!$this->isUuid($pageUuid)) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($snapshotId <= 0) {
			return $this->fail('invalid_document', 'Choose a version to restore.', ['snapshotId' => 'required'], 422);
		}
		if (!$confirm) {
			return $this->fail('confirmation_required', 'Restoring a version requires confirmation.', ['confirm' => 'required'], 422);
		}
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($found['readOnly'] || !$found['file']->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		}
		$row = $this->opLog->getSnapshot($pageUuid, $snapshotId);
		if ($row === null) {
			return $this->fail('not_found', 'Version not found.');
		}
		$canonical = $this->snapshots->readSnapshot($row);
		if ($canonical === null) {
			return $this->fail('snapshot_unavailable', 'This version is unavailable; its snapshot may have been removed.', ['snapshotId' => 'unavailable'], 409);
		}
		$doc = json_decode($canonical, true);
		if (!is_array($doc)) {
			return $this->fail('snapshot_unavailable', 'This version is unavailable.', ['snapshotId' => 'invalid'], 409);
		}
		$doc = Mmd1::normalizeDocument($doc);
		$validation = Mmd1::validateDocument($doc);
		if (!($validation['ok'] ?? false)) {
			return $this->fail('snapshot_unavailable', 'This version is not valid.', ['snapshotId' => 'invalid'], 409);
		}
		$restoredCanonical = Mmd1::canonicalizeDocument($doc);
		$current = $this->readDocument($found['file']);
		$currentRevision = $this->revision($pageUuid)['revision'];
		$preRestoreSnapshotId = null;
		if ($current !== null) {
			$preRestoreSnapshotId = $this->snapshots->writeSnapshot($pageUuid, $currentRevision, Mmd1::canonicalizeDocument($current), $userId);
		}
		try {
			$this->putContentCas($found['file'], $restoredCanonical . "\n", (string)$found['file']->getEtag());
		} catch (\Throwable $e) {
			return $this->fail('conflict', 'This page changed somewhere else. Reload and retry.', [], 409);
		}
		$newRevision = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag(), hash('sha256', $restoredCanonical));
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), '', $doc);
		$newSnapshotId = $this->snapshots->writeSnapshot($pageUuid, $newRevision, $restoredCanonical, $userId);
		$this->activity?->pageEvent($userId, $pageUuid, 'page_restored', ['title' => (string)($doc['page']['title'] ?? $pageUuid)], $this->notebookFolderFor($found['file']));
		return [
			'success' => true,
			'pageUuid' => $pageUuid,
			'revision' => $newRevision,
			'snapshotId' => $newSnapshotId,
			'restoredFromSnapshotId' => $snapshotId,
			'restoredFromRevision' => (int)($row['revision'] ?? 0),
			'preRestoreSnapshotId' => $preRestoreSnapshotId,
			'canonical' => $restoredCanonical,
		];
	}

	/**
	 * Link a Files original to a page object. Creates a new file-type object or
	 * rebinds an existing one. Permission is checked on create/rebind; the
	 * snapshot fields (displayName/mime/sizeBytes) are best-effort and never
	 * refreshed on unauthorized reads (FM-06 no-metadata-leak).
	 *
	 * @return array<string,mixed>
	 */
	public function linkFile(string $userId, string $pageUuid, int $fileId, ?string $objectUuid = null): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($found['readOnly'] || !$found['file']->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		}
		if ($fileId <= 0) {
			return $this->fail('invalid_request', 'A valid file is required.');
		}
		$userFolder = $this->userFolder($userId);
		$nodes = $userFolder->getById($fileId);
		$node = null;
		foreach ($nodes as $candidate) {
			if ($candidate instanceof \OCP\Files\File) {
				$node = $candidate;
				break;
			}
		}
		if ($node === null) {
			return $this->fail('not_found', 'File not found.');
		}
		// Verify the node is within the user's folder (ownership/access boundary).
		$userPath = $userFolder->getPath();
		$nodePath = $node->getPath();
		if ($nodePath !== $userPath && strpos($nodePath, $userPath . '/') !== 0) {
			return $this->fail('not_found', 'File not found.');
		}
		if (!$node->isReadable()) {
			return $this->fail('not_found', 'File not found.');
		}

		$current = $this->readDocument($found['file']);
		if ($current === null) {
			return $this->fail('index_stale', 'This page needs repair before it can be edited.', ['page' => 'invalid_document']);
		}
		$now = $this->now();
		$displayName = $node->getName();
		$mime = $node->getMimeType() ?: 'application/octet-stream';
		$sizeBytes = (int)$node->getSize();

		$objects = $current['page']['objects'] ?? [];
		$target = null;
		$targetIndex = -1;
		if (is_string($objectUuid) && $objectUuid !== '') {
			foreach ($objects as $i => $obj) {
				if (is_array($obj) && (string)($obj['uuid'] ?? '') === $objectUuid && ($obj['type'] ?? '') === 'file') {
					$target = $obj;
					$targetIndex = $i;
					break;
				}
			}
			if ($target === null) {
				return $this->fail('not_found', 'Linked object not found.');
			}
		}

		$previewKind = 'none';
		if ($mime === 'application/pdf') { $previewKind = 'pdf'; }
		elseif (str_starts_with($mime, 'text/')) { $previewKind = str_contains($mime, 'csv') ? 'csv' : 'text'; }

		if ($target !== null) {
			$target['data'] = is_array($target['data'] ?? null) ? $target['data'] : [];
			$target['data']['linkedFileId'] = $fileId;
			$target['data']['displayName'] = $displayName;
			$target['data']['mime'] = $mime;
			$target['data']['sizeBytes'] = $sizeBytes;
			$target['data']['previewKind'] = $previewKind;
			unset($target['data']['embeddedAttachmentId']);
			$target['updatedAt'] = $now;
			$target['updatedBy'] = $userId;
			$target['deleted'] = false;
			$objects[$targetIndex] = $target;
			$current['page']['objects'] = $objects;
		} else {
			$newUuid = $this->uuid();
			$maxZ = 0;
			foreach ($objects as $obj) {
				if (is_array($obj)) {
					$maxZ = max($maxZ, (int)($obj['z'] ?? 0));
				}
			}
			$fileObject = Mmd1::createObject('file', $newUuid, $now, $userId, [
				'x' => 40, 'y' => 40, 'w' => 320, 'h' => 80, 'z' => min(10000, $maxZ + 1),
			]);
			$previewKind = 'none';
			if ($mime === 'application/pdf') { $previewKind = 'pdf'; }
			elseif (str_starts_with($mime, 'text/')) { $previewKind = str_contains($mime, 'csv') ? 'csv' : 'text'; }
			$fileObject['data'] = [
				'linkedFileId' => $fileId,
				'displayName' => $displayName,
				'mime' => $mime,
				'sizeBytes' => $sizeBytes,
				'previewKind' => $previewKind,
			];
			$objects[] = $fileObject;
			$current['page']['objects'] = $objects;
			$objectUuid = $newUuid;
			$target = $fileObject;
		}

		$current['page']['updatedAt'] = $now;
		$current = Mmd1::normalizeDocument($current);
		$validation = Mmd1::validateDocument($current);
		if (!($validation['ok'] ?? false)) {
			return $this->fail('invalid_document', 'The linked file could not be saved.', ['document' => $validation['errors'] ?? []]);
		}
		$canonical = Mmd1::canonicalizeDocument($current);
		$json = $canonical . "\n";
		try {
			$this->putContentCas($found['file'], $json, (string)$found['file']->getEtag());
		} catch (ConflictException $e) {
			return $this->fail('conflict', 'This page changed somewhere else. Reload and retry.', [], 409);
		}
		$newRevision = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag(), hash('sha256', $canonical));
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), '', $current);
		$this->snapshots->maybeWriteSnapshot($pageUuid, $newRevision, $canonical, $userId);

		$response = [
			'success' => true,
			'pageUuid' => $pageUuid,
			'revision' => $newRevision,
			'objectUuid' => $objectUuid,
			'object' => $target,
		];
		return $response;
	}

	/**
	 * Resolve a linked Files original for display/open. Re-checks permission at
	 * read time. Returns unavailable without leaking file metadata when access is
	 * missing or the file is gone (FM-06).
	 *
	 * @return array<string,mixed>
	 */
	public function getFileLink(string $userId, string $pageUuid, string $objectUuid): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		$current = $this->readDocument($found['file']);
		if ($current === null) {
			return $this->fail('index_stale', 'This page needs repair before it can be opened.');
		}
		$target = null;
		foreach (($current['page']['objects'] ?? []) as $obj) {
			if (is_array($obj) && (string)($obj['uuid'] ?? '') === $objectUuid) {
				$target = $obj;
				break;
			}
		}
		if ($target === null || ($target['type'] ?? '') !== 'file') {
			return $this->fail('not_found', 'Linked object not found.');
		}
		$data = is_array($target['data'] ?? null) ? $target['data'] : [];
		$fileId = isset($data['linkedFileId']) ? (int)$data['linkedFileId'] : 0;
		if ($fileId <= 0) {
			return ['success' => true, 'available' => false, 'reason' => 'unavailable'];
		}
		$userFolder = $this->userFolder($userId);
		$nodes = $userFolder->getById($fileId);
		$node = null;
		foreach ($nodes as $candidate) {
			if ($candidate instanceof \OCP\Files\File) {
				$node = $candidate;
				break;
			}
		}
		if ($node === null) {
			return ['success' => true, 'available' => false, 'reason' => 'unavailable'];
		}
		$userPath = $userFolder->getPath();
		$nodePath = $node->getPath();
		if ($nodePath !== $userPath && strpos($nodePath, $userPath . '/') !== 0) {
			return ['success' => true, 'available' => false, 'reason' => 'unavailable'];
		}
		if (!$node->isReadable()) {
			return ['success' => true, 'available' => false, 'reason' => 'unavailable'];
		}
		return [
			'success' => true,
			'available' => true,
			'fileId' => $fileId,
			'displayName' => $node->getName(),
			'mime' => $node->getMimeType() ?: 'application/octet-stream',
			'sizeBytes' => (int)$node->getSize(),
		];
	}
	/**
	 * Client-supplied timestamps are diagnostic only; application stamps server
	 * receive time on page and touched objects through the core.
	 *
	 * @param list<array<string,mixed>> $ops
	 * @return list<array<string,mixed>>
	 */
	private function withServerFields(array $ops, string $userId, string $now): array {
		$out = [];
		foreach ($ops as $op) {
			if (!is_array($op)) {
				$out[] = $op;
				continue;
			}
			$op['actorUid'] = $userId;
			$op['occurredAt'] = $now;
			$out[] = $op;
		}
		return $out;
	}

	/**
	 * Reconstruct the client base revision and merge the stale batch without
	 * discarding either side (SPEC.md FM-07). Returns null when no safe merge is
	 * possible; the caller then returns a conflict and the client keeps its ops.
	 *
	 * @param list<array<string,mixed>> $ops
	 * @return array<string,mixed>|null
	 */
	private function mergeStaleBatch(string $userId, string $pageUuid, array $found, array $current, int $baseRevision, array $ops, string $batchUuid, string $serverNow): ?array {
		$base = $this->reconstructBase($pageUuid, $baseRevision);
		if ($base === null) {
			return $this->quarantineStaleBatch($userId, $pageUuid, $found, $current, $ops, $batchUuid, $serverNow);
		}
		$applied = Mmd1::applyBatch($base, $this->withServerFields($ops, $userId, $serverNow), $serverNow);
		if (!($applied['ok'] ?? false)) {
			return null;
		}
		$merge = Mmd1::mergeDocument($base, $current, $applied['value'], $serverNow, $userId, $batchUuid);
		if (!($merge['ok'] ?? false)) {
			return null;
		}
		$next = $merge['value'];
		$validation = Mmd1::validateDocument($next);
		if (!($validation['ok'] ?? false)) {
			return null;
		}
		$canonical = Mmd1::canonicalizeDocument($next);
		$json = $canonical . "\n";
		if (strlen($json) > Mmd1::MAX_PAGE_BYTES) {
			return null;
		}
		try {
			$this->putContentCas($found['file'], $json, (string)$found['file']->getEtag());
		} catch (\Throwable $e) {
			return null;
		}
		$newRevision = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag(), hash('sha256', $canonical));
		$this->opLog->appendBatch($pageUuid, $userId, $batchUuid, $baseRevision, $newRevision, $ops);
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), '', $next);
		$this->snapshots->maybeWriteSnapshot($pageUuid, $newRevision, $canonical, $userId);
		$this->indexConflictResolutions($pageUuid, $ops);
		$this->onConflictsProduced($userId, $pageUuid, (string)($found['notebookUuid'] ?? ''), $merge['conflicts'] ?? [], $batchUuid, $found['file']);
		$response = [
			'success' => true,
			'pageUuid' => $pageUuid,
			'revision' => $newRevision,
			'applied' => count($ops),
			'merged' => true,
			'conflicts' => $merge['conflicts'] ?? [],
			'batchUuid' => $batchUuid,
			'canonical' => $canonical,
		];
		$this->opLog->storeClaim($userId, $batchUuid, $pageUuid, $newRevision, $response);
		return $response;
	}

	/**
	 * Record produced conflicts into the rebuildable tray index and notify
	 * collaborators (FM-11: conflict-created notice, no content).
	 *
	 * @param list<array<string,mixed>> $conflicts
	 */
	private function onConflictsProduced(string $userId, string $pageUuid, string $notebookUuid, array $conflicts, string $batchUuid, ?Node $file = null): void {
		if ($conflicts === []) {
			return;
		}
		$this->opLog->recordConflicts($pageUuid, $conflicts, $batchUuid);
		$notebook = $file instanceof Node ? $this->notebookFolderFor($file) : null;
		$this->activity?->pageEvent($userId, $pageUuid, 'conflict_created', ['title' => $pageUuid], $notebook);
		// The stale submitter's own edit is the one preserved as a copy, and
		// they are the one who must choose a resolution. Notifying only the
		// actor keeps the notice precise and un-abusive: any user who creates
		// conflicts can only notify themselves (DD-03's setter-only principle).
		$this->activity?->conflictNotice($userId, $pageUuid);
	}

	/**
	 * Base state at $baseRevision: nearest snapshot plus replayed operations.
	 * Null means the base is outside retained merge input.
	 *
	 * @return array<string,mixed>|null
	 */
	private function reconstructBase(string $pageUuid, int $baseRevision): ?array {
		$snapshot = $this->opLog->nearestSnapshot($pageUuid, $baseRevision);
		if ($snapshot === null) {
			return null;
		}
		$canonical = $this->snapshots->readSnapshot($snapshot);
		if ($canonical === null) {
			return null;
		}
		$base = json_decode($canonical, true);
		if (!is_array($base)) {
			return null;
		}
		$snapshotRevision = (int)($snapshot['revision'] ?? 0);
		foreach ($this->opLog->opsAfterRevision($pageUuid, $snapshotRevision) as $row) {
			if ((int)($row['resultRevision'] ?? 0) <= $baseRevision) {
				$applied = Mmd1::applyBatch($base, [$row], null);
				if (!($applied['ok'] ?? false)) {
					return null;
				}
				$base = $applied['value'];
			}
		}
		return $base;
	}

	/**
	 * When the base revision is no longer reconstructable, additive content is
	 * kept and modifications of existing objects become conflict copies rather
	 * than overwriting canonical state.
	 *
	 * @param list<array<string,mixed>> $ops
	 * @return array<string,mixed>|null
	 */
	private function quarantineStaleBatch(string $userId, string $pageUuid, array $found, array $current, array $ops, string $batchUuid, string $serverNow): ?array {
		$applied = Mmd1::applyBatch($current, $ops, $serverNow);
		if (!($applied['ok'] ?? false)) {
			return null;
		}
		$temp = $applied['value'];
		$touched = [];
		foreach ($ops as $op) {
			if (!is_array($op)) {
				continue;
			}
			if (is_string($op['objectUuid'] ?? null)) {
				$touched[(string)$op['objectUuid']] = true;
			}
			if (($op['type'] ?? '') === 'object_create' && is_array($op['object'] ?? null) && is_string($op['object']['uuid'] ?? null)) {
				$touched[(string)$op['object']['uuid']] = true;
			}
		}
		$currentByUuid = [];
		foreach (($current['page']['objects'] ?? []) as $o) {
			if (is_array($o)) {
				$currentByUuid[(string)($o['uuid'] ?? '')] = $o;
			}
		}
		$tempByUuid = [];
		$maxZ = 0;
		foreach (($temp['page']['objects'] ?? []) as $o) {
			if (is_array($o)) {
				$tempByUuid[(string)($o['uuid'] ?? '')] = $o;
				$maxZ = max($maxZ, (int)($o['z'] ?? 0));
			}
		}
		$next = $current;
		$conflicts = [];
		$seq = 0;
		foreach (array_keys($touched) as $uuid) {
			$source = $tempByUuid[$uuid] ?? null;
			if (!is_array($source) || !empty($source['deleted'])) {
				continue;
			}
			if (!isset($currentByUuid[$uuid])) {
				$next['page']['objects'][] = $source;
				continue;
			}
			$seq++;
			$copy = Mmd1::conflictCopy($source, $uuid, $serverNow, $userId, $batchUuid, $seq, $maxZ);
			$next['page']['objects'][] = $copy;
			$conflicts[] = [
				'objectUuid' => $uuid,
				'conflictUuid' => (string)$copy['uuid'],
				'type' => (string)($source['type'] ?? ''),
				'reason' => 'unreconstructable_base',
			];
		}
		if ($conflicts === [] && count($next['page']['objects'] ?? []) === count($current['page']['objects'] ?? [])) {
			return null;
		}
		$next['page']['updatedAt'] = $serverNow;
		$next = Mmd1::normalizeDocument($next);
		$validation = Mmd1::validateDocument($next);
		if (!($validation['ok'] ?? false)) {
			return null;
		}
		$canonical = Mmd1::canonicalizeDocument($next);
		try {
			$this->putContentCas($found['file'], $canonical . "\n", (string)$found['file']->getEtag());
		} catch (\Throwable $e) {
			return null;
		}
		$newRevision = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag(), hash('sha256', $canonical));
		$this->opLog->appendBatch($pageUuid, $userId, $batchUuid, 0, $newRevision, $ops);
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), '', $next);
		$this->snapshots->maybeWriteSnapshot($pageUuid, $newRevision, $canonical, $userId);
		$this->indexConflictResolutions($pageUuid, $ops);
		$this->onConflictsProduced($userId, $pageUuid, (string)($found['notebookUuid'] ?? ''), $conflicts, $batchUuid, $found['file']);
		$response = [
			'success' => true,
			'pageUuid' => $pageUuid,
			'revision' => $newRevision,
			'applied' => count($ops),
			'merged' => true,
			'unreconstructableBase' => true,
			'conflicts' => $conflicts,
			'batchUuid' => $batchUuid,
			'canonical' => $canonical,
		];
		$this->opLog->storeClaim($userId, $batchUuid, $pageUuid, $newRevision, $response);
		return $response;
	}

	/* --------------------------------------------------------------------- */
	/* Search / daily / backlinks / export                                   */
	/* --------------------------------------------------------------------- */

	/** @return list<array<string,mixed>> */
	public function search(string $userId, string $query): array {
		$query = trim($query);
		if ($query === '' || mb_strlen($query) > 200) {
			return [];
		}
		$tagFilter = null;
		$propFilter = null;
		if (preg_match('/^tag:([^\s]+)\s*(.*)$/u', $query, $m)) {
			$tagFilter = mb_strtolower($m[1]);
			$query = trim($m[2]);
		} elseif (preg_match('/^prop:([a-z0-9-]+)=([^\s]+)\s*(.*)$/u', $query, $m)) {
			$propFilter = [$m[1], $m[2]];
			$query = trim($m[3]);
		}
		$needle = mb_strtolower($query);
		$out = [];
		foreach ($this->listPages($userId) as $row) {
			$page = $this->getPage($userId, (string)$row['uuid']);
			if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
				continue;
			}
			$doc = $page['page']['document'];
			$p = $doc['page'];
			if ($tagFilter !== null) {
				$tags = array_map(static fn($t) => mb_strtolower((string)$t), $p['tags'] ?? []);
				if (!in_array($tagFilter, $tags, true)) {
					continue;
				}
			}
			if ($propFilter !== null) {
				$props = $p['properties'] ?? [];
				if (mb_strtolower((string)($props[$propFilter[0]] ?? '')) !== mb_strtolower($propFilter[1])) {
					continue;
				}
			}
			$title = (string)($p['title'] ?? '');
			$text = Mmd1::extractPlainText($doc);
			$hay = mb_strtolower($title . "\n" . $text);
			$pos = $needle === '' ? 0 : mb_strpos($hay, $needle);
			if ($pos === false) {
				continue;
			}
			$snippet = '';
			if ($text !== '') {
				$start = max(0, $pos - 60);
				$snippet = trim(mb_substr($text, $start, 160));
			}
			$out[] = [
				'uuid' => (string)$p['uuid'],
				'title' => $title,
				'path' => (string)$page['page']['path'],
				'notebookUuid' => (string)($row['notebookUuid'] ?? ''),
				'snippet' => $snippet,
				'updatedAt' => (string)($p['updatedAt'] ?? ''),
				'tags' => array_values(array_map('strval', $p['tags'] ?? [])),
			];
			if (count($out) >= 50) {
				break;
			}
		}
		return $out;
	}

	/**
	 * DD-03: reserved property keys carry a format contract — `due` is a
	 * calendar date, `remind` a date or ISO datetime. Invalid values are
	 * rejected with the expected format stated (inline editor shows the
	 * same message). All other keys stay untyped strings (FM-02).
	 *
	 * @param mixed $props  properties map from an op or create payload
	 */
	private function reservedPropError(mixed $props): ?string {
		if (!is_array($props)) {
			return null;
		}
		foreach (['due', 'remind'] as $key) {
			if (array_key_exists($key, $props)) {
				$v = $props[$key];
				if (!is_string($v)) {
					return $this->l10n()->t('The "%s" property needs a date value.', [$key]);
				}
				if (ReminderService::reservedPropError($key, $v) !== null) {
					return $key === 'due'
						? $this->l10n()->t('Due dates use the format YYYY-MM-DD (for example %s).', [gmdate('Y-m-d')])
						: $this->l10n()->t('Reminders use the format YYYY-MM-DD or a full date-time (for example %s).', [gmdate('Y-m-d\TH:i\Z')]);
				}
			}
		}
		return null;
	}

	/**
	 * DD-03: Upcoming surface — readable pages carrying a `due` property,
	 * grouped into overdue / today / this week / later lanes in the
	 * reader's timezone. Same permission-filtered query machinery as
	 * search (listPages resolves only readable rows).
	 *
	 * @return list<array{uuid:string,title:string,due:string,lane:string,notebookUuid:string,updatedAt:string}>
	 */
	public function listUpcoming(string $userId): array {
		return $this->upcomingWithSkipped($userId)['items'];
	}

	/**
	 * Failure-isolated Upcoming read (PU-01): a page whose file cannot be
	 * read degrades to a `skipped` count, never a whole-list failure.
	 *
	 * @return array{items:list<array<string,string>>,skipped:int}
	 */
	public function upcomingWithSkipped(string $userId): array {
		$tz = trim($this->config !== null ? (string)$this->config->getUserValue($userId, 'core', 'timezone', '') : '');
		if ($tz === '') {
			$tz = trim($this->config !== null ? (string)$this->config->getSystemValue('default_timezone', 'UTC') : 'UTC');
		}
		try {
			$today = (new \DateTimeImmutable('now', new \DateTimeZone($tz !== '' ? $tz : 'UTC')))->format('Y-m-d');
		} catch (\Throwable) {
			$today = gmdate('Y-m-d');
		}
		$out = [];
		$skipped = 0;
		$attempted = [];
		try {
			$rows = $this->index->pageRows($userId);
		} catch (\Throwable) {
			$rows = [];
		}
		foreach ($rows as $row) {
			$pageUuid = (string)($row['entity_uuid'] ?? '');
			if ($pageUuid === '' || isset($attempted[$pageUuid])) {
				continue;
			}
			$attempted[$pageUuid] = true;
			try {
				$page = $this->loadPageByIndexRow($userId, $row);
			} catch (\Throwable) {
				$page = null;
			}
			if ($page === null) {
				$skipped++;
				continue;
			}
			$doc = $page['document'] ?? [];
			$props = is_array($doc['page']['properties'] ?? null) ? $doc['page']['properties'] : [];
			$due = $props['due'] ?? null;
			if (!is_string($due) || !ReminderService::isDate($due)) {
				continue;
			}
			$out[] = [
				'uuid' => $pageUuid,
				'title' => (string)($doc['page']['title'] ?? $pageUuid),
				'due' => $due,
				'lane' => ReminderService::laneFor($due, $today),
				'notebookUuid' => (string)($row['notebook_uuid'] ?? ''),
				'updatedAt' => (string)($doc['page']['updatedAt'] ?? ''),
			];
		}
		$order = ['overdue' => 0, 'today' => 1, 'week' => 2, 'later' => 3];
		usort($out, static function (array $a, array $b) use ($order): int {
			return [$order[$a['lane']] ?? 9, $a['due'], $a['title']] <=> [$order[$b['lane']] ?? 9, $b['due'], $b['title']];
		});
		return ['items' => $out, 'skipped' => $skipped];
	}

	/** @return array<string,mixed> */
	public function openDailyNote(string $userId): array {
		$today = gmdate('Y-m-d');
		// Exactly-once under double-tap/retry (FM-14): a deterministic claim
		// dedups concurrent creation the same way op batches dedup replays.
		$claimKey = 'daily:' . $userId . ':' . $today;
		$claim = $this->opLog->getClaim($userId, $claimKey);
		if (is_array($claim) && is_string($claim['page']['uuid'] ?? null)) {
			$claimed = $this->getPage($userId, (string)$claim['page']['uuid']);
			if (($claimed['success'] ?? false) === true) {
				return $claimed;
			}
		}
		foreach ($this->listPages($userId) as $row) {
			$page = $this->getPage($userId, (string)$row['uuid']);
			if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
				continue;
			}
			$p = $page['page']['document']['page'];
			$props = $p['properties'] ?? [];
			if ((string)($props['type'] ?? '') === 'daily-note' && (string)($props['date'] ?? '') === $today) {
				return $page;
			}
			if ((string)($p['title'] ?? '') === $today && in_array('daily', array_map('strval', $p['tags'] ?? []), true)) {
				return $page;
			}
		}
		$root = $this->ensureRoot($userId);
		$inbox = $this->findOrCreateNotebook($root, $userId, 'Inbox');
		$nbMarker = $this->readMarker($inbox, self::BOOK_MARKER);
		if ($nbMarker === null) {
			return $this->fail('index_stale', 'Inbox notebook needs repair.');
		}
		$journal = $this->findOrCreateSection($inbox, $userId, 'Journal');
		$now = $this->now();
		$pageUuid = $this->uuid();
		$doc = $this->newPageDocument($pageUuid, $today, $now, $userId);
		$doc['page']['tags'] = ['daily'];
		$doc['page']['properties'] = ['type' => 'daily-note', 'date' => $today];
		$doc['page']['objects'][0]['data']['blocks'] = [
			['blockId' => $this->blockId(), 'kind' => 'heading1', 'indent' => 0, 'runs' => [['text' => $today, 'marks' => ['bold' => true]]]],
			['blockId' => $this->blockId(), 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => $this->l10n()->t('What matters today?'), 'marks' => []]]],
		];
		$doc = Mmd1::normalizeDocument($doc);
		$filename = $this->uniqueChildName($journal, $this->pageFilename($today));
		$file = $journal->newFile($filename, Mmd1::canonicalizeDocument($doc) . "\n");
		$this->appendToOrder($journal, self::SECTION_MARKER, 'pageOrder', $pageUuid);
		$this->index->indexPage($userId, $file, $pageUuid, (string)($nbMarker['notebookUuid'] ?? ''), '', $doc);
		$page = $this->getPage($userId, $pageUuid);
		$this->opLog->storeClaim($userId, $claimKey, $pageUuid, 0, $page);
		return $page;
	}

	/** @return list<array<string,mixed>> */
	/**
	 * Designate/unset a notebook's start page (FM-14). Editor+ permission
	 * required; `null` unsets. Exactly one start page per notebook.
	 *
	 * @return array<string,mixed>
	 */
	public function setStartPage(string $userId, string $notebookUuid, ?string $pageUuid): array {
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if ($nb === null) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		if (!$nb->isUpdateable()) {
			return $this->fail('read_only', 'You need edit permission to set the start page.');
		}
		$marker = $this->readMarker($nb, self::BOOK_MARKER);
		if ($marker === null) {
			return $this->fail('index_stale', 'Notebook marker needs repair.');
		}
		if ($pageUuid !== null) {
			$page = $this->getPage($userId, $pageUuid);
			if (!($page['success'] ?? false)) {
				return $this->fail('not_found', 'Page not found.');
			}
			if ((string)($page['page']['notebookUuid'] ?? '') !== $notebookUuid) {
				return $this->fail('validation', 'The start page must belong to this notebook.', ['pageUuid' => 'wrong_notebook']);
			}
			$marker['startPageUuid'] = $pageUuid;
		} else {
			unset($marker['startPageUuid']);
		}
		$marker['updatedAt'] = $this->now();
		$this->writeMarker($nb, self::BOOK_MARKER, $marker);
		return [
			'success' => true,
			'notebookUuid' => $notebookUuid,
			'startPageUuid' => $marker['startPageUuid'] ?? null,
		];
	}

	/**
	 * Wikilink picker search (FM-14): page titles across notebooks the user
	 * can read, ranked by recency of update, max 8 results. The terminal
	 * "create" row is a client-side affordance (captureIntoInbox).
	 *
	 * @return list<array<string,mixed>>
	 */
	public function pagePicker(string $userId, string $query, bool $writableOnly = false): array {
		$query = mb_strtolower(trim($query));
		$out = [];
		foreach ($this->listPages($userId) as $row) {
			if ($writableOnly && ($row['readOnly'] ?? true)) {
				continue;
			}
			$title = (string)($row['title'] ?? '');
			if ($query !== '' && !str_contains(mb_strtolower($title), $query)) {
				continue;
			}
			$out[] = [
				'uuid' => (string)$row['uuid'],
				'title' => $title,
				'notebookUuid' => (string)($row['notebookUuid'] ?? ''),
				'updatedAt' => (string)($row['updatedAt'] ?? ''),
			];
		}
		// listPages already sorts by updatedAt desc — cap at the contract's 8.
		return array_slice($out, 0, 8);
	}

	/**
	 * Resolve a memocheck:page/<uuid> link target for pill rendering (FM-14).
	 * Uniform 'broken' for deleted/inaccessible targets — never leaks
	 * whether the page exists to a viewer without read access.
	 *
	 * @return array{state:string,title:?string}
	 */
	public function resolveLinkTarget(string $userId, string $targetPageUuid): array {
		if (!$this->isUuid($targetPageUuid)) {
			return ['state' => 'broken', 'title' => null];
		}
		$page = $this->getPage($userId, $targetPageUuid);
		if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
			return ['state' => 'broken', 'title' => null];
		}
		return [
			'state' => 'ok',
			'title' => (string)($page['page']['document']['page']['title'] ?? ''),
		];
	}

	/**
	 * Backlinks from mmc_ref_idx (FM-14): every row is permission-filtered
	 * at query time — a viewer never learns that a page they cannot read
	 * exists or links here. Rows vanish uniformly, never a locked marker.
	 *
	 * @return list<array<string,mixed>>
	 */
	public function backlinks(string $userId, string $targetPageUuid): array {
		if (!$this->isUuid($targetPageUuid)) {
			return [];
		}
		$out = [];
		$seen = [];
		foreach ($this->index->backlinksForTarget($targetPageUuid) as $row) {
			$uuid = (string)$row['source_page_uuid'];
			if ($uuid === '' || $uuid === $targetPageUuid || isset($seen[$uuid])) {
				continue;
			}
			$seen[$uuid] = true;
			$page = $this->getPage($userId, $uuid); // uniform-404 when unreadable
			if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
				continue;
			}
			$out[] = [
				'uuid' => $uuid,
				'title' => (string)($page['page']['document']['page']['title'] ?? ''),
				'path' => (string)$page['page']['path'],
				'notebookUuid' => (string)($page['page']['notebookUuid'] ?? ''),
				'snippet' => (string)($row['snippet'] ?? ''),
				'blockId' => (string)($row['block_id'] ?? ''),
			];
		}
		return $out;
	}

	/**
	 * DD-05: unlinked-mention suggestions — readable pages whose title
	 * appears verbatim (≥4 chars, case-insensitive) in this page's
	 * plaintext but is not already a forward link. Bounded to 100
	 * candidates; permission-filtered via listPages/getPage.
	 *
	 * @return list<array{uuid:string,title:string}>|array{error:string}
	 */
	public function unlinkedMentions(string $userId, string $pageUuid) {
		$page = $this->getPage($userId, $pageUuid);
		if (!($page['success'] ?? false)) {
			return $page; // uniform 404 on unreadable/unknown
		}
		$doc = $page['page']['document'] ?? null;
		if (!is_array($doc)) {
			return ['success' => true, 'mentions' => []];
		}
		$plain = mb_strtolower(Mmd1::extractPlainText($doc));
		if ($plain === '') {
			return ['success' => true, 'mentions' => []];
		}
		$linked = array_flip($this->index->forwardRefTargets($pageUuid));
		$out = [];
		foreach ($this->listPages($userId) as $row) {
			$cand = (string)($row['uuid'] ?? '');
			$title = trim((string)($row['title'] ?? ''));
			if ($cand === '' || $cand === $pageUuid || isset($linked[$cand]) || mb_strlen($title) < 4) {
				continue;
			}
			if (mb_stripos($plain, mb_strtolower($title)) !== false) {
				$out[] = ['uuid' => $cand, 'title' => $title];
				if (count($out) >= 100) {
					break;
				}
			}
		}
		return ['success' => true, 'mentions' => $out];
	}

	/**
	 * DD-06: graph map — page nodes + wikilink edges from mmc_ref_idx,
	 * both endpoints restricted to pages the user can read.
	 *
	 * @return array{nodes:list<array{uuid:string,title:string}>,edges:list<array{from:string,to:string}>}
	 */
	public function linkGraph(string $userId): array {
		$nodes = [];
		foreach ($this->listPages($userId) as $row) {
			$nodes[(string)$row['uuid']] = (string)($row['title'] ?? $row['uuid']);
		}
		$edges = [];
		$seen = [];
		foreach ($this->index->allPageRefs() as $ref) {
			$from = (string)$ref['source_page_uuid'];
			$to = (string)$ref['target_uuid'];
			if (!isset($nodes[$from], $nodes[$to]) || $from === $to || isset($seen[$from . '|' . $to])) {
				continue;
			}
			$seen[$from . '|' . $to] = true;
			$edges[] = ['from' => $from, 'to' => $to];
		}
		return [
			'nodes' => array_map(static fn($uuid, $title) => ['uuid' => $uuid, 'title' => $title], array_keys($nodes), $nodes),
			'edges' => $edges,
		];
	}

	/** @param array<string,mixed> $doc */
	/** @return array<string,mixed> */
	public function importMarkdown(string $userId, string $notebookUuid, string $sectionUuid, string $title, string $content): array {
		$content = str_replace(["\r\n", "\r"], "\n", $content);
		if (strlen($content) > self::MAX_PAGE_BYTES) {
			return $this->fail('invalid_document', 'The import is too large for one page.');
		}
		// Strip scripts/html tags crudely; keep plain text/markdown.
		$content = preg_replace('/<script\b[^>]*>.*?<\/script>/is', '', $content) ?? $content;
		$content = strip_tags($content);
		$lines = explode("\n", $content);
		if ($title === '') {
			foreach ($lines as $line) {
				$line = trim($line);
				if ($line !== '') {
					$title = preg_replace('/^#{1,6}\s+/', '', $line) ?? $line;
					break;
				}
			}
		}
		$title = $this->cleanTitle($title);
		if ($title === '') {
			$title = $this->l10n()->t('Imported note');
		}
		$created = $sectionUuid !== ''
			? $this->createPageInSection($userId, $sectionUuid, $title)
			: $this->createPage($userId, $notebookUuid, '', $title);
		if (!($created['success'] ?? false)) {
			return $created;
		}
		$pageUuid = (string)($created['page']['uuid'] ?? '');
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'The imported page could not be opened.');
		}
		$doc = $this->readDocument($found['file']);
		if ($doc === null) {
			return $this->fail('index_stale', 'The imported page could not be prepared.');
		}
		$blocks = [];
		foreach ($lines as $line) {
			$line = rtrim($line);
			if ($line === '') {
				continue;
			}
			$kind = 'paragraph';
			$text = $line;
			if (preg_match('/^###\s+(.*)$/', $line, $m)) { $kind='heading3'; $text=$m[1]; }
			elseif (preg_match('/^##\s+(.*)$/', $line, $m)) { $kind='heading2'; $text=$m[1]; }
			elseif (preg_match('/^#\s+(.*)$/', $line, $m)) { $kind='heading1'; $text=$m[1]; }
			elseif (preg_match('/^\s*[-*]\s+\[(x|X| )\]\s+(.*)$/', $line, $m)) { $kind = 'bulletItem'; $text = (strtolower($m[1]) === 'x' ? '[x] ' : '[ ] ') . $m[2]; }
			elseif (preg_match('/^\s*[-*]\s+(.*)$/', $line, $m)) { $kind='bulletItem'; $text=$m[1]; }
			elseif (preg_match('/^\s*\d+\.\s+(.*)$/', $line, $m)) { $kind='orderedItem'; $text=$m[1]; }
			$blocks[] = ['blockId' => $this->blockId(), 'kind' => $kind, 'indent' => 0, 'runs' => [['text' => $text, 'marks' => []]]];
		}
		if ($blocks === []) {
			$blocks[] = ['blockId' => $this->blockId(), 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => '', 'marks' => []]]];
		}
		// Replace first text object or add one.
		$objects = is_array($doc['page']['objects'] ?? null) ? $doc['page']['objects'] : [];
		$replaced = false;
		foreach ($objects as $i => $obj) {
			if (is_array($obj) && ($obj['type'] ?? '') === 'text') {
				$obj['data'] = is_array($obj['data'] ?? null) ? $obj['data'] : [];
				$obj['data']['blocks'] = array_slice($blocks, 0, 500);
				$obj['updatedAt'] = $this->now();
				$objects[$i] = $obj;
				$replaced = true;
				break;
			}
		}
		if (!$replaced) {
			$objects[] = Mmd1::createObject('text', $this->uuid(), $this->now(), $userId, ['x'=>40,'y'=>40,'w'=>560,'h'=>200,'z'=>1]) + [];
		}
		$doc['page']['objects'] = $objects;
		if (!$replaced) {
			// set blocks on created object
			foreach ($doc['page']['objects'] as $i => $obj) {
				if (is_array($obj) && ($obj['type'] ?? '') === 'text') {
					$doc['page']['objects'][$i]['data']['blocks'] = array_slice($blocks, 0, 500);
					break;
				}
			}
		}
		$doc['page']['title'] = $title;
		$doc['page']['updatedAt'] = $this->now();
		$doc = Mmd1::normalizeDocument($doc);
		$validation = Mmd1::validateDocument($doc);
		if (!($validation['ok'] ?? false)) {
			return $this->fail('invalid_document', 'The imported content could not be saved as a page.', ['document' => $validation['errors'] ?? []]);
		}
		$canonical = Mmd1::canonicalizeDocument($doc);
		try {
			$this->putContentCas($found['file'], $canonical . "\n", (string)$found['file']->getEtag());
		} catch (\Throwable $e) {
			return $this->fail('conflict', 'The imported page could not be saved.', [], 409);
		}
		$newRevision = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag(), hash('sha256', $canonical));
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), $sectionUuid, $doc);
		$this->snapshots->maybeWriteSnapshot($pageUuid, $newRevision, $canonical, $userId);
		return ['success' => true, 'page' => ['uuid' => $pageUuid, 'title' => $title, 'revision' => $newRevision]];
	}

	public function exportMarkdown(array $doc): string {
		$p = $doc['page'] ?? [];
		$title = trim((string)($p['title'] ?? 'Untitled'));
		$lines = ['# ' . $title, ''];
		$tags = is_array($p['tags'] ?? null) ? $p['tags'] : [];
		if ($tags) {
			$lines[] = 'Tags: ' . implode(', ', array_map('strval', $tags));
			$lines[] = '';
		}
		$props = is_array($p['properties'] ?? null) ? $p['properties'] : [];
		if ($props) {
			foreach ($props as $k => $v) {
				$lines[] = '- **' . $k . ':** ' . $v;
			}
			$lines[] = '';
		}
		$objects = is_array($p['objects'] ?? null) ? $p['objects'] : [];
		usort($objects, static fn($a, $b) => ((int)($a['z'] ?? 0)) <=> ((int)($b['z'] ?? 0)));
		foreach ($objects as $obj) {
			if (!is_array($obj) || ($obj['deleted'] ?? false) === true) {
				continue;
			}
			$data = is_array($obj['data'] ?? null) ? $obj['data'] : [];
			$type = (string)($obj['type'] ?? '');
			if ($type === 'text' || $type === 'checklist') {
				$items = $type === 'text' ? ($data['blocks'] ?? []) : ($data['items'] ?? []);
				foreach ($items as $b) {
					$text = $this->runsToText(is_array($b['runs'] ?? null) ? $b['runs'] : []);
					$kind = (string)($b['kind'] ?? ($type === 'checklist' ? (((bool)($b['checked'] ?? false)) ? 'checked' : 'unchecked') : 'paragraph'));
					$line = match ($kind) {
						'heading1' => '# ' . $text,
						'heading2' => '## ' . $text,
						'heading3' => '### ' . $text,
						'bulletItem' => '- ' . $text,
						'orderedItem' => '1. ' . $text,
						'checked' => '- [x] ' . $text,
						'unchecked' => '- [ ] ' . $text,
						default => $text,
					};
					$lines[] = $line;
				}
				$lines[] = '';
			} elseif ($type === 'table') {
				foreach (($data['cells'] ?? []) as $r => $row) {
					$cells = [];
					foreach (($row ?? []) as $cell) {
						$cellText = '';
						foreach (($cell['blocks'] ?? []) as $b) {
							$cellText .= $this->runsToText(is_array($b['runs'] ?? null) ? $b['runs'] : []);
						}
						$cells[] = str_replace('|', '\\|', trim($cellText));
					}
					$lines[] = '| ' . implode(' | ', $cells) . ' |';
					if ($r === 0 && ($data['headerRow'] ?? false)) {
						$lines[] = '| ' . implode(' | ', array_fill(0, count($cells), '---')) . ' |';
					}
				}
				$lines[] = '';
			} elseif ($type === 'image') {
				$alt = (string)($data['altText'] ?? '');
				$lines[] = '![' . $alt . '](attachment:' . (string)($data['embeddedAttachmentId'] ?? $data['linkedFileId'] ?? '') . ')';
				$lines[] = '';
			} elseif ($type === 'file') {
				$lines[] = '- File: ' . (string)($data['displayName'] ?? '');
			} elseif ($type === 'audio') {
				$lines[] = '- Audio: ' . (string)($data['durationMs'] ?? 0) . ' ms';
				if (is_string($data['transcript'] ?? null) && $data['transcript'] !== '') {
					$lines[] = '  > ' . str_replace("\n", "\n  > ", $data['transcript']);
				}
				$lines[] = '';
			} elseif ($type === 'shape') {
				$lines[] = '- Shape: ' . (string)($data['shapeKind'] ?? '');
			} elseif ($type === 'ink') {
				$lines[] = '- Ink: ' . count($data['strokes'] ?? []) . ' stroke(s)';
			}
		}
		$out = trim(implode("\n", $lines));
		if ($out === '' || $out === '# ' . $title) {
			$out = Mmd1::extractPlainText($doc);
		}
		return $out . "\n";
	}

	/* --------------------------------------------------------------------- */
	/* Attachments (FM-06)                                                   */
	/* --------------------------------------------------------------------- */

	/**
	 * Stream-written attachment nodes keep a stale 0 filecache size (and no
	 * fresh mimetype/etag) until scanned — that poisons Content-Length,
	 * quota sums and DAV sizes. Rescan the single file after the write so
	 * the cache tells the truth. Best-effort: the bytes are already stored.
	 */
	private function repairAttachmentCache(File $file): void {
		try {
			$file->getStorage()->getScanner()->scanFile($file->getInternalPath());
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck: attachment cache repair failed', ['exception' => $e]);
		}
	}

	/**
	 * @param array{name:string,type:string,tmp_name:string,error:int,size:int} $upload
	 * @return array<string,mixed>
	 */
	public function uploadAttachment(string $userId, string $pageUuid, array $upload, ?string $clientAttachmentUuid = null): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($found['readOnly'] || !$found['file']->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		}
		if (($upload['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK) {
			return $this->fail('storage_full', 'The upload did not complete. Please retry.');
		}
		$name = (string)($upload['name'] ?? 'file');
		$ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
		if ($ext !== '' && in_array($ext, self::DANGEROUS_EXT, true)) {
			return $this->fail('invalid_file_type', 'This file type is not allowed.');
		}
		$tmp = (string)($upload['tmp_name'] ?? '');
		if ($tmp === '' || !is_file($tmp)) {
			return $this->fail('storage_full', 'The upload did not complete. Please retry.');
		}
		// Use real server-side size (client-declared size is untrusted).
		$size = filesize($tmp);
		if (!is_int($size) || $size <= 0) {
			return $this->fail('invalid_file_type', 'Empty files cannot be attached.');
		}
		if ($size > self::MAX_ATTACHMENT_BYTES) {
			return $this->fail('storage_full', 'The file exceeds the 25 MiB attachment limit.');
		}
		$finfo = new \finfo(FILEINFO_MIME_TYPE);
		$mime = (string)$finfo->file($tmp);
		if (in_array($mime, ['text/html', 'image/svg+xml', 'application/x-php', 'application/x-httpd-php', 'application/javascript'], true)) {
			return $this->fail('invalid_file_type', 'This file type is not allowed.');
		}
		$nbFolder = $this->notebookFolderFor($found['file']);
		if ($nbFolder === null) {
			return $this->fail('read_only', 'This page is outside a notebook. Move it into a notebook before attaching files.');
		}
		$attachFolder = $this->ensureAttachmentFolder($nbFolder, $pageUuid);
		$attachmentId = $this->uuid();
		if (is_string($clientAttachmentUuid) && $clientAttachmentUuid !== '') {
			if (!preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i', $clientAttachmentUuid)) {
				return $this->fail('invalid_uuid', 'Attachment id must be a valid UUID.', ['clientAttachmentUuid' => 'uuid required'], 422);
			}
			$attachmentId = $clientAttachmentUuid;
			$existing = $this->findAttachmentFile($attachFolder, $attachmentId);
			if ($existing !== null) {
				$this->repairAttachmentCache($existing);
				$this->index->indexAttachment($userId, $existing, $attachmentId, $pageUuid, (int)$existing->getSize());
				return [
					'success' => true,
					'idempotentReplay' => true,
					'attachment' => [
						'attachmentId' => $attachmentId,
						'name' => $name,
						'mime' => $existing->getMimeType() ?: $mime,
						'sizeBytes' => (int)$existing->getSize(),
						'fileId' => (int)$existing->getId(),
					],
				];
			}
		}
		$used = $this->pageAttachmentBytes($attachFolder);
		if ($used + $size > self::MAX_PAGE_ATTACHMENT_BYTES) {
			return $this->fail('storage_full', 'This page has reached its 100 MiB attachment limit.');
		}
		$notebookUsed = $this->notebookAttachmentBytes($nbFolder);
		if ($notebookUsed + $size > self::MAX_NOTEBOOK_ATTACHMENT_BYTES) {
			return $this->fail('storage_full', 'This notebook has reached its 1 GiB attachment limit.');
		}
		$safeExt = $ext === '' ? '' : '.' . preg_replace('/[^a-z0-9]/', '', $ext);
		$file = $attachFolder->newFile($attachmentId . $safeExt);
		$in = fopen($tmp, 'rb');
		$out = $file->fopen('wb');
		if ($in === false || $out === false) {
			if (is_resource($in)) fclose($in);
			if (is_resource($out)) fclose($out);
			try { $file->delete(); } catch (\Throwable $e) { /* best-effort compensation */ }
			return $this->fail('storage_full', 'The upload could not be stored.');
		}
		$copied = stream_copy_to_stream($in, $out);
		fclose($in);
		fclose($out);
		if ($copied === false || (int)$copied !== $size) {
			try { $file->delete(); } catch (\Throwable $e) { /* best-effort compensation */ }
			return $this->fail('storage_full', 'The upload could not be stored completely.');
		}
		$this->repairAttachmentCache($file);
		$this->index->indexAttachment($userId, $file, $attachmentId, $pageUuid, $size);
		$attachment = [
			'attachmentId' => $attachmentId,
			'name' => $name,
			'mime' => $mime,
			'sizeBytes' => $size,
			'fileId' => (int)$file->getId(),
		];
		if (str_starts_with($mime, 'image/')) {
			$dims = @getimagesize($tmp);
			if (is_array($dims) && $dims[0] > 0 && $dims[1] > 0) {
				$attachment['width'] = (int)$dims[0];
				$attachment['height'] = (int)$dims[1];
			}
		}
		return [
			'success' => true,
			'attachment' => $attachment,
		];
	}

	/**
	 * PU-12a/12e: copy an existing caller-owned Files node into a page's
	 * attachment storage. Resolved only inside the caller's user folder;
	 * foreign/missing/folder/non-readable all collapse to uniform
	 * not_found (no existence oracle). Streamed with byte-cap abort +
	 * partial delete; clientAttachmentUuid idempotency mirrors upload.
	 *
	 * @return array<string,mixed>
	 */
	public function copyAttachmentFromFile(string $userId, string $pageUuid, int $fileId, ?string $clientAttachmentUuid = null): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($found['readOnly'] || !$found['file']->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		}
		$source = null;
		try {
			$nodes = $this->userFolder($userId)->getById($fileId);
		} catch (\Throwable $e) {
			$nodes = [];
		}
		foreach ($nodes as $node) {
			if ($node instanceof File && $node->isReadable()) {
				$source = $node;
				break;
			}
		}
		if ($source === null) {
			return $this->fail('not_found', 'File not found.');
		}
		$name = $source->getName();
		$ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
		if ($ext !== '' && in_array($ext, self::DANGEROUS_EXT, true)) {
			return $this->fail('invalid_file_type', 'This file type is not allowed.');
		}
		try {
			// Advisory only: app-uploaded attachments carry a stale 0 in the
			// filecache (stream-written nodes), so emptiness and the byte cap
			// are enforced authoritatively from the streamed count below.
			$size = (int)$source->getSize();
		} catch (\Throwable $e) {
			return $this->fail('not_found', 'File not found.');
		}
		if ($size > self::MAX_ATTACHMENT_BYTES) {
			return $this->fail('storage_full', 'The file exceeds the 25 MiB attachment limit.');
		}
		$nbFolder = $this->notebookFolderFor($found['file']);
		if ($nbFolder === null) {
			return $this->fail('read_only', 'This page is outside a notebook. Move it into a notebook before attaching files.');
		}
		$attachFolder = $this->ensureAttachmentFolder($nbFolder, $pageUuid);
		$attachmentId = $this->uuid();
		if (is_string($clientAttachmentUuid) && $clientAttachmentUuid !== '') {
			if (!preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i', $clientAttachmentUuid)) {
				return $this->fail('invalid_uuid', 'Attachment id must be a valid UUID.', ['clientAttachmentUuid' => 'uuid required'], 422);
			}
			$attachmentId = $clientAttachmentUuid;
			$existing = $this->findAttachmentFile($attachFolder, $attachmentId);
			if ($existing !== null) {
				$this->repairAttachmentCache($existing);
				$this->index->indexAttachment($userId, $existing, $attachmentId, $pageUuid, (int)$existing->getSize());
				return [
					'success' => true,
					'idempotentReplay' => true,
					'attachment' => [
						'attachmentId' => $attachmentId,
						'name' => $name,
						'mime' => $existing->getMimeType() ?: 'application/octet-stream',
						'sizeBytes' => (int)$existing->getSize(),
						'fileId' => (int)$existing->getId(),
					],
				];
			}
		}
		$used = $this->pageAttachmentBytes($attachFolder);
		if ($used + $size > self::MAX_PAGE_ATTACHMENT_BYTES) {
			return $this->fail('storage_full', 'This page has reached its 100 MiB attachment limit.');
		}
		$notebookUsed = $this->notebookAttachmentBytes($nbFolder);
		if ($notebookUsed + $size > self::MAX_NOTEBOOK_ATTACHMENT_BYTES) {
			return $this->fail('storage_full', 'This notebook has reached its 1 GiB attachment limit.');
		}
		$safeExt = $ext === '' ? '' : '.' . preg_replace('/[^a-z0-9]/', '', $ext);
		$file = $attachFolder->newFile($attachmentId . $safeExt);
		$in = $source->fopen('rb');
		$out = $file->fopen('wb');
		if ($in === false || $out === false) {
			if (is_resource($in)) fclose($in);
			if (is_resource($out)) fclose($out);
			try { $file->delete(); } catch (\Throwable $e) { /* best-effort compensation */ }
			return $this->fail('storage_full', 'The file could not be copied.');
		}
		$copied = 0;
		$head = '';
		$failed = false;
		while (!feof($in)) {
			$chunk = fread($in, 65536);
			if ($chunk === false) { $failed = true; break; }
			if ($chunk === '') break;
			if ($head === '') $head = substr($chunk, 0, 8192);
			$copied += strlen($chunk);
			if ($copied > self::MAX_ATTACHMENT_BYTES) { $failed = true; break; }
			if (fwrite($out, $chunk) === false) { $failed = true; break; }
		}
		fclose($in);
		fclose($out);
		if ($failed || ($size > 0 && $copied !== $size)) {
			try { $file->delete(); } catch (\Throwable $e) { /* best-effort compensation */ }
			return $this->fail('storage_full', 'The file could not be copied completely.');
		}
		if ($copied === 0) {
			try { $file->delete(); } catch (\Throwable $e) { /* best-effort compensation */ }
			return $this->fail('invalid_file_type', 'Empty files cannot be attached.');
		}
		$finfo = new \finfo(FILEINFO_MIME_TYPE);
		$mime = $head !== '' ? (string)$finfo->buffer($head) : ($source->getMimeType() ?: 'application/octet-stream');
		if (in_array($mime, ['text/html', 'image/svg+xml', 'application/x-php', 'application/x-httpd-php', 'application/javascript'], true)) {
			try { $file->delete(); } catch (\Throwable $e) { /* best-effort compensation */ }
			return $this->fail('invalid_file_type', 'This file type is not allowed.');
		}
		$this->repairAttachmentCache($file);
		$this->index->indexAttachment($userId, $file, $attachmentId, $pageUuid, $copied);
		$attachment = [
			'attachmentId' => $attachmentId,
			'name' => $name,
			'mime' => $mime !== '' ? $mime : 'application/octet-stream',
			'sizeBytes' => $copied,
			'fileId' => (int)$file->getId(),
		];
		if (str_starts_with($attachment['mime'], 'image/') && $head !== '') {
			$dims = @getimagesizefromstring($head);
			if (is_array($dims) && $dims[0] > 0 && $dims[1] > 0) {
				$attachment['width'] = (int)$dims[0];
				$attachment['height'] = (int)$dims[1];
			}
		}
		return [
			'success' => true,
			'attachment' => $attachment,
		];
	}

	/** @return array{file:File,mime:string,name:string,size:int,etag:string}|null */
	public function getAttachment(string $userId, string $pageUuid, string $attachmentId): ?array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return null;
		}
		$nb = $this->notebookFolderFor($found['file']);
		if ($nb === null) {
			return null;
		}
		try {
			$folder = $nb->get(self::ATTACHMENTS . '/' . $pageUuid);
		} catch (\OCP\Files\NotFoundException $e) {
			return null;
		}
		if (!($folder instanceof Folder)) {
			return null;
		}
		$node = $this->findAttachmentFile($folder, $attachmentId);
		if ($node === null) {
			return null;
		}
		$mime = $node->getMimeType() ?: 'application/octet-stream';
		$size = 0;
		try {
			$stream = $node->fopen('rb');
			if (is_resource($stream)) {
				$stat = fstat($stream);
				if (is_array($stat) && isset($stat['size'])) {
					$size = (int)$stat['size'];
				}
				$head = fread($stream, 8192);
				fclose($stream);
				if (is_string($head) && $head !== '') {
					$finfo = new \finfo(FILEINFO_MIME_TYPE);
					$sniffed = (string)$finfo->buffer($head);
					// Trust the bytes when storage mime is generic, and trust
					// the sniff when both sides agree it is media (a .jpeg
					// name over PNG bytes must serve image/png — with
					// nosniff the browser would otherwise refuse to decode).
					$generic = in_array($mime, ['application/octet-stream', 'application/zip', 'text/plain'], true);
					$sameMediaFamily = (str_starts_with($mime, 'image/') && str_starts_with($sniffed, 'image/'))
						|| (str_starts_with($mime, 'audio/') && str_starts_with($sniffed, 'audio/'));
					if ($sniffed !== '' && $sniffed !== 'application/octet-stream' && ($generic || $sameMediaFamily)) {
						$mime = $sniffed;
					}
				}
			}
		} catch (\Throwable $e) {
			// keep storage mime/size
		}
		if ($size <= 0) {
			// The filecache size is stale-0 for stream-written attachments;
			// never size a response from it. Fall back to a fresh stat.
			try {
				$size = (int)$node->getStorage()->filesize($node->getInternalPath());
			} catch (\Throwable $e) {
				$size = 0;
			}
		}
		return ['file' => $node, 'mime' => $mime, 'name' => $node->getName(), 'size' => $size, 'etag' => $node->getEtag()];
	}

	/** @return array{folder:Folder,notebook:Folder,notebookUuid:string}|null */
	private function findSectionFolderInUser(string $userId, string $sectionUuid): ?array {
		try {
			$root = $this->ensureRoot($userId);
		} catch (\Throwable $e) {
			return null;
		}
		foreach ($root->getDirectoryListing() as $node) {
			if (!($node instanceof Folder) || $node->getName() === self::TEMPLATES) {
				continue;
			}
			$nbMarker = $this->readMarker($node, self::BOOK_MARKER);
			if ($nbMarker === null || ($nbMarker['format'] ?? null) !== 'mmbook') {
				continue;
			}
			$found = $this->findSectionFolderRecursive($node, $sectionUuid);
			if ($found !== null && $found->isReadable()) {
				return ['folder' => $found, 'notebook' => $node, 'notebookUuid' => (string)($nbMarker['notebookUuid'] ?? '')];
			}
		}
		return null;
	}

	private function ensureAttachmentsRoot(Folder $notebook): Folder {
		try {
			$node = $notebook->get(self::ATTACHMENTS);
			if ($node instanceof Folder) {
				return $node;
			}
		} catch (NotFoundException $e) {
			// create
		}
		return $notebook->newFolder(self::ATTACHMENTS);
	}

	private function removePageFromParentOrder(Folder $parent, string $pageUuid): void {
		$markerName = null;
		$key = 'pageOrder';
		$marker = $this->readMarker($parent, self::SECTION_MARKER);
		if ($marker !== null && ($marker['format'] ?? '') === 'mmsection') {
			$markerName = self::SECTION_MARKER;
		} else {
			$marker = $this->readMarker($parent, self::BOOK_MARKER);
			if ($marker !== null && ($marker['format'] ?? '') === 'mmbook') {
				$markerName = self::BOOK_MARKER;
			}
		}
		if ($markerName === null || $marker === null) {
			return;
		}
		$order = is_array($marker[$key] ?? null) ? array_values(array_map('strval', $marker[$key])) : [];
		$newOrder = array_values(array_filter($order, static fn($v) => $v !== $pageUuid));
		if ($newOrder !== $order) {
			$marker[$key] = $newOrder;
			$marker['updatedAt'] = $this->now();
			$this->writeMarker($parent, $markerName, $marker);
		}
	}

	private function addPageToSectionOrder(Folder $section, string $pageUuid, ?int $targetIndex): void {
		$marker = $this->readMarker($section, self::SECTION_MARKER);
		if ($marker === null) {
			return;
		}
		$order = is_array($marker['pageOrder'] ?? null) ? array_values(array_map('strval', $marker['pageOrder'])) : [];
		$order = array_values(array_filter($order, static fn($v) => $v !== $pageUuid));
		if ($targetIndex === null || $targetIndex < 0 || $targetIndex > count($order)) {
			$order[] = $pageUuid;
		} else {
			array_splice($order, $targetIndex, 0, [$pageUuid]);
		}
		$marker['pageOrder'] = $order;
		$marker['updatedAt'] = $this->now();
		$this->writeMarker($section, self::SECTION_MARKER, $marker);
	}

	private function removeSectionFromParentOrder(Folder $parent, string $sectionUuid): void {
		foreach ([self::SECTION_MARKER, self::BOOK_MARKER] as $markerName) {
			$marker = $this->readMarker($parent, $markerName);
			if ($marker === null) {
				continue;
			}
			$order = is_array($marker['childSectionOrder'] ?? null) ? array_values(array_map('strval', $marker['childSectionOrder'])) : [];
			$newOrder = array_values(array_filter($order, static fn($v) => $v !== $sectionUuid));
			if ($newOrder !== $order) {
				$marker['childSectionOrder'] = $newOrder;
				$marker['updatedAt'] = $this->now();
				$this->writeMarker($parent, $markerName, $marker);
			}
			return;
		}
	}

	private function addPageToNotebookOrder(Folder $notebook, string $pageUuid): void {
		$marker = $this->readMarker($notebook, self::BOOK_MARKER);
		if ($marker === null) {
			return;
		}
		$order = is_array($marker['pageOrder'] ?? null) ? array_values(array_map('strval', $marker['pageOrder'])) : [];
		$order = array_values(array_filter($order, static fn($v) => $v !== $pageUuid));
		$order[] = $pageUuid;
		$marker['pageOrder'] = $order;
		$marker['updatedAt'] = $this->now();
		$this->writeMarker($notebook, self::BOOK_MARKER, $marker);
	}

	private function addSectionToParentOrder(Folder $parent, string $markerName, string $sectionUuid, ?int $targetIndex): void {
		$marker = $this->readMarker($parent, $markerName);
		if ($marker === null) {
			return;
		}
		$order = is_array($marker['childSectionOrder'] ?? null) ? array_values(array_map('strval', $marker['childSectionOrder'])) : [];
		$order = array_values(array_filter($order, static fn($v) => $v !== $sectionUuid));
		if ($targetIndex === null || $targetIndex < 0 || $targetIndex > count($order)) {
			$order[] = $sectionUuid;
		} else {
			array_splice($order, $targetIndex, 0, [$sectionUuid]);
		}
		$marker['childSectionOrder'] = $order;
		$marker['updatedAt'] = $this->now();
		$this->writeMarker($parent, $markerName, $marker);
	}

	private function ensureAttachmentFolder(Folder $notebook, string $pageUuid): Folder {
		$rel = self::ATTACHMENTS . '/' . $pageUuid;
		try {
			$node = $notebook->get($rel);
			if ($node instanceof Folder) {
				return $node;
			}
		} catch (NotFoundException $e) {
			// create below
		}
		try {
			$attachments = $notebook->get(self::ATTACHMENTS);
			if (!($attachments instanceof Folder)) {
				throw new NotFoundException('attachments');
			}
		} catch (NotFoundException $e) {
			$attachments = $notebook->newFolder(self::ATTACHMENTS);
		}
		return $attachments->newFolder($pageUuid);
	}

	private function pageAttachmentBytes(Folder $folder): int {
		$total = 0;
		foreach ($folder->getDirectoryListing() as $node) {
			if ($node instanceof File) {
				$total += (int)$node->getSize();
			}
		}
		return $total;
	}

	private function notebookAttachmentBytes(Folder $notebook): int {
		try {
			$attachments = $notebook->get(self::ATTACHMENTS);
		} catch (NotFoundException $e) {
			return 0;
		}
		if (!($attachments instanceof Folder)) {
			return 0;
		}
		$total = 0;
		foreach ($attachments->getDirectoryListing() as $pageFolder) {
			if (!($pageFolder instanceof Folder)) {
				continue;
			}
			foreach ($pageFolder->getDirectoryListing() as $node) {
				if ($node instanceof File) {
					$total += (int)$node->getSize();
				}
			}
		}
		return $total;
	}

	private function findAttachmentFile(Folder $folder, string $attachmentId): ?File {
		foreach ($folder->getDirectoryListing() as $node) {
			if (!($node instanceof File)) {
				continue;
			}
			if (str_starts_with($node->getName(), $attachmentId . '.') || $node->getName() === $attachmentId) {
				return $node;
			}
		}
		return null;
	}

	/* --------------------------------------------------------------------- */
	/* Indexing / reindex                                                    */
	/* --------------------------------------------------------------------- */

	/** @return array<string,mixed> */
	public function reindex(string $userId): array {
		$stats = ['notebooks' => 0, 'sections' => 0, 'pages' => 0, 'invalid' => 0, 'duplicates' => 0, 'orphaned' => 0];
		if ($userId === '') {
			return $stats;
		}
		$userFolder = $this->userFolder($userId);
		$root = $this->ensureRoot($userId);
		$seenUuids = [];
		$markers = $userFolder->search(self::BOOK_MARKER);
		foreach ($markers as $markerFile) {
			if (!($markerFile instanceof File) || !$markerFile->isReadable()) {
				continue;
			}
			$folder = $markerFile->getParent();
			if (!($folder instanceof Folder)) {
				continue;
			}
			$marker = $this->readMarker($folder, self::BOOK_MARKER);
			if ($marker === null || ($marker['format'] ?? null) !== 'mmbook') {
				$this->index->markInvalid($userId, $markerFile, 'notebook');
				$stats['invalid']++;
				continue;
			}
			$marker = $this->reconcileNotebook($folder, $marker);
			$this->index->indexNotebook($folder, $marker, (string)($marker['updatedAt'] ?? $this->now()));
			$stats['notebooks']++;
			$stats['sections'] += $this->reindexSectionTree($userId, $folder, $marker, (string)($marker['notebookUuid'] ?? ''), $seenUuids, $stats);
		}
		// Pages outside a notebook tree are orphaned (or templates).
		$pages = $userFolder->search('.mmpage');
		foreach ($pages as $node) {
			if (!($node instanceof File) || !$node->isReadable()) {
				continue;
			}
			$uuid = $this->pageUuidFromFile($node);
			if ($uuid === null) {
				$this->index->markInvalid($userId, $node, 'page');
				$stats['invalid']++;
				continue;
			}
			$isTemplate = $this->isUnderPath($node, '/' . $root->getName() . '/' . self::TEMPLATES . '/');
			$nb = $this->notebookFolderFor($node);
			if ($nb === null) {
				$this->index->indexOrphan($userId, $node, $uuid, $isTemplate ? 'template' : 'orphaned');
				$doc = $this->readDocument($node);
				if ($doc !== null) {
					$this->index->syncPageDerived($userId, $uuid, $doc);
				}
				$stats['orphaned']++;
				continue;
			}
			$doc = $this->readDocument($node);
			if ($doc === null) {
				$this->index->markInvalid($userId, $node, 'page');
				$stats['invalid']++;
				continue;
			}
			// Stray .mmpage inside a notebook folder that no pageOrder
			// references: record it for duplicate detection; the tree walk
			// already indexed every reachable file of this uuid.
			$seenUuids[$uuid][(int)$node->getId()] = true;
		}
		foreach ($seenUuids as $uuid => $fileIdSet) {
			$fileIds = array_keys($fileIdSet);
			sort($fileIds, SORT_NUMERIC);
			$canonical = $fileIds[0];
			if (count($fileIds) > 1) {
				$stats['duplicates'] += count($fileIds) - 1;
			}
			foreach ($fileIds as $fid) {
				$this->index->setDuplicateState($userId, (string)$uuid, $fid, $fid === $canonical);
			}
			$stats['pages']++;
		}
		return $stats;
	}

	/** @param array<string,int> $stats */
	private function reindexSectionTree(string $userId, Folder $folder, array $marker, string $notebookUuid, array &$seenUuids, array &$stats): int {
		$count = 0;
		foreach (($marker['childSectionOrder'] ?? []) as $sectionUuid) {
			$section = $this->findSectionFolder($folder, (string)$sectionUuid);
			if ($section === null) {
				continue;
			}
			$sm = $this->readMarker($section, self::SECTION_MARKER);
			if ($sm === null || ($sm['format'] ?? null) !== 'mmsection') {
				$this->index->markInvalid($userId, $section, 'section');
				$stats['invalid']++;
				continue;
			}
			$sm = $this->reconcileSection($section, $sm);
			$this->index->indexSection($section, $sm, $notebookUuid, (string)($sm['updatedAt'] ?? $this->now()));
			$count++;
			$count += $this->reindexSectionTree($userId, $section, $sm, $notebookUuid, $seenUuids, $stats);
		}
		$ownSectionUuid = ($marker['format'] ?? '') === 'mmsection' ? (string)($marker['sectionUuid'] ?? '') : '';
		foreach (($marker['pageOrder'] ?? []) as $pageUuid) {
			$file = $this->findPageInFolder($folder, (string)$pageUuid);
			if ($file === null) {
				continue;
			}
			$this->reindexPageFile($userId, $file, (string)$pageUuid, $notebookUuid, $ownSectionUuid, $seenUuids, $stats);
		}
		return $count;
	}

	/**
	 * Reindex one reachable page file: full file_index row + ref/remind
	 * sidecars (indexPage), then record it for duplicate detection.
	 *
	 * @param array<string,array<int,true>> $seenUuids
	 * @param array<string,int> $stats
	 */
	private function reindexPageFile(string $userId, File $file, string $pageUuid, string $notebookUuid, string $sectionUuid, array &$seenUuids, array &$stats): void {
		$doc = $this->readDocument($file);
		if ($doc === null) {
			$this->index->markInvalid($userId, $file, 'page');
			$stats['invalid']++;
			return;
		}
		$this->index->indexPage($userId, $file, $pageUuid, $notebookUuid, $sectionUuid, $doc);
		$seenUuids[$pageUuid][(int)$file->getId()] = true;
	}

	/** @return list<array<string,mixed>> */
	public function unfiledPages(string $userId): array {
		$out = [];
		foreach ($this->index->rowsByState($userId, ['orphaned', 'template']) as $row) {
			$out[] = [
				'uuid' => (string)$row['entity_uuid'],
				'fileId' => (int)$row['file_id'],
				'pathHash' => (string)$row['path_hash'],
				'state' => (string)$row['index_state'],
			];
		}
		return $out;
	}

	/**
	 * Per-page conflict tray (SPEC.md FM-07): conflict copies live in the
	 * canonical document; the mmc_conflicts index adds batch/state metadata.
	 * The document is authoritative — copies tombstoned by resolution drop
	 * out even if a stale index row survives.
	 *
	 * @return array<string,mixed>
	 */
	public function listConflicts(string $userId, string $pageUuid): array {
		$page = $this->getPage($userId, $pageUuid);
		if (!($page['success'] ?? false)) {
			return $page;
		}
		$doc = $page['page']['document'] ?? [];
		$indexByCopy = [];
		foreach ($this->opLog->openConflicts($pageUuid) as $row) {
			$indexByCopy[(string)$row['conflict_object_uuid']] = $row;
		}
		$tray = [];
		foreach (($doc['page']['objects'] ?? []) as $o) {
			if (!is_array($o) || !is_string($o['conflictOf'] ?? null) || !empty($o['deleted'])) {
				continue;
			}
			$copyUuid = (string)($o['uuid'] ?? '');
			$row = $indexByCopy[$copyUuid] ?? null;
			$tray[] = [
				'conflictUuid' => $copyUuid,
				'objectUuid' => (string)$o['conflictOf'],
				'type' => (string)($o['type'] ?? ''),
				'conflictBatchUuid' => (string)($o['conflictBatchUuid'] ?? ($row['batch_uuid'] ?? '')),
				'createdAt' => (string)($o['createdAt'] ?? ''),
				'state' => 'open',
				'readOnly' => (bool)($page['page']['readOnly'] ?? false),
			];
		}
		return [
			'success' => true,
			'pageUuid' => $pageUuid,
			'conflicts' => $tray,
			'count' => count($tray),
		];
	}

	/**
	 * Orphan attachment scan (SPEC.md FM-13 retention): attachment folders
	 * under .attachments/<pageUuid> whose page file no longer resolves are
	 * removed once older than the grace window. Returns counts for job logs
	 * — never names or content.
	 *
	 * @return array{scanned:int,removed:int,kept:int}
	 */
	public function scanOrphanAttachments(string $userId, int $graceDays = 7): array {
		$stats = ['scanned' => 0, 'removed' => 0, 'kept' => 0];
		$cutoff = time() - max(1, $graceDays) * 86400;
		$seen = [];
		foreach ($this->listNotebooks($userId) as $nb) {
			$folder = $this->findNotebookFolder($userId, (string)($nb['uuid'] ?? ''));
			if (!($folder instanceof Folder)) {
				continue;
			}
			try {
				$attachments = $folder->get(self::ATTACHMENTS);
			} catch (\Throwable) {
				continue;
			}
			if (!($attachments instanceof Folder)) {
				continue;
			}
			foreach ($attachments->getDirectoryListing() as $pageDir) {
				if (!($pageDir instanceof Folder)) {
					continue;
				}
				$pageUuid = $pageDir->getName();
				if (isset($seen[$pageUuid])) {
					continue;
				}
				$seen[$pageUuid] = true;
				$stats['scanned']++;
				if ($this->findPageFile($userId, $pageUuid) !== null) {
					$stats['kept']++;
					continue;
				}
				if ($pageDir->getMTime() > $cutoff || !$pageDir->isDeletable()) {
					$stats['kept']++;
					continue;
				}
				try {
					$pageDir->delete();
					$stats['removed']++;
				} catch (\Throwable $e) {
					$this->logger->warning('MemoCheck: orphan attachment removal failed', ['exception' => $e]);
					$stats['kept']++;
				}
			}
		}
		return $stats;
	}

	/* --------------------------------------------------------------------- */
	/* Templates + notebook export (FM-10)                                    */
	/* --------------------------------------------------------------------- */

	/**
	 * Save a page as a personal template under MemoCheck/.templates/
	 * (SPEC.md FM-10). The template is an ordinary MMD1 file with its own
	 * page UUID so instantiations never collide with the source page.
	 * Linked files stay references; embedded attachments are only copied
	 * when the user asked for them — otherwise the binding is stripped so
	 * the template never references blobs it does not carry.
	 */
	public function saveAsTemplate(string $userId, string $pageUuid, string $title, bool $includeAttachments): array {
		$title = $this->cleanTitle($title);
		if ($title === '') {
			return $this->fail('invalid_title', 'Please enter a template name (1–200 characters).', ['title' => 'invalid']);
		}
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		$doc = $this->readDocument($found['file']);
		if (!is_array($doc) || !is_array($doc['page'] ?? null)) {
			return $this->fail('index_stale', 'This page needs repair before it can become a template.', [], 409);
		}
		$root = $this->ensureRoot($userId);
		if (!$root->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to create templates.');
		}
		$templates = $this->ensureTemplatesFolder($root);

		$now = $this->now();
		$templateUuid = $this->uuid();
		$doc['page']['uuid'] = $templateUuid;
		$doc['page']['title'] = $title;
		$doc['page']['createdAt'] = $now;
		$doc['page']['updatedAt'] = $now;
		foreach (($doc['page']['objects'] ?? []) as &$o) {
			if (!is_array($o)) {
				continue;
			}
			if (!$includeAttachments) {
				unset($o['data']['embeddedAttachmentId']);
			}
		}
		unset($o);

		if ($includeAttachments) {
			$nb = $this->notebookFolderFor($found['file']);
			if ($nb instanceof Folder) {
				try {
					$srcDir = $nb->get(self::ATTACHMENTS . '/' . $pageUuid);
					if ($srcDir instanceof Folder) {
						$destRoot = $this->ensureTemplatesAttachments($templates);
						$destDir = $destRoot->newFolder($templateUuid);
						foreach ($srcDir->getDirectoryListing() as $node) {
							if ($node instanceof File) {
								$destDir->newFile($node->getName(), $node->getContent());
							}
						}
					}
				} catch (NotFoundException $e) {
					// no attachments to carry
				} catch (\Throwable $e) {
					$this->logger->warning('MemoCheck: template attachment copy failed', ['exception' => $e]);
				}
			}
		} else {
			// Bindings removed above must not dangle: also drop any folder copy.
		}

		$doc = Mmd1::normalizeDocument($doc);
		$filename = $this->uniqueChildName($templates, $this->pageFilename($title));
		$file = $templates->newFile($filename, Mmd1::canonicalizeDocument($doc) . "\n");
		$this->index->indexOrphan($userId, $file, $templateUuid, 'template');
		return [
			'success' => true,
			'template' => ['uuid' => $templateUuid, 'title' => $title, 'path' => $file->getName()],
			'_status' => 201,
		];
	}

	/**
	 * DD-04 recipe pack — localized, in-memory starter templates listed under
	 * "More options" in the create dialog. Ids use a `builtin:` prefix so they
	 * can never collide with a user-saved template uuid.
	 *
	 * @return list<array{uuid:string,title:string,path:string,builtin:bool}>
	 */
	public function builtinTemplates(): array {
		$l = $this->l10n();
		return [
			['uuid' => 'builtin:meeting', 'title' => $l->t('Meeting notes'), 'path' => '', 'builtin' => true],
			['uuid' => 'builtin:project-brief', 'title' => $l->t('Project brief'), 'path' => '', 'builtin' => true],
			['uuid' => 'builtin:one-on-one', 'title' => $l->t('1:1 meeting'), 'path' => '', 'builtin' => true],
		];
	}

	/** Personal templates from the rebuildable index (state = template), plus the builtin recipe pack. */
	public function listTemplates(string $userId): array {
		$out = $this->builtinTemplates();
		foreach ($this->index->rowsByState($userId, ['template']) as $row) {
			$uuid = (string)($row['entity_uuid'] ?? '');
			$fid = (int)($row['file_id'] ?? 0);
			if ($uuid === '' || $fid <= 0) {
				continue;
			}
			try {
				$nodes = $this->userFolder($userId)->getById($fid);
			} catch (\Throwable) {
				continue;
			}
			foreach ($nodes as $node) {
				if ($node instanceof File && $node->isReadable() && str_ends_with($node->getName(), '.mmpage')) {
					$doc = $this->readDocument($node);
					$out[] = [
						'uuid' => $uuid,
						'title' => (string)($doc['page']['title'] ?? $node->getName()),
						'path' => $node->getName(),
					];
				}
			}
		}
		return $out;
	}

	/** @return array<string,mixed>|null */
	private function templateDocumentFor(string $userId, string $templateUuid): ?array {
		if (str_starts_with($templateUuid, 'builtin:')) {
			return $this->builtinTemplateDoc($templateUuid, $userId);
		}
		$found = $this->findPageFile($userId, $templateUuid);
		if ($found === null) {
			return null;
		}
		$doc = $this->readDocument($found['file']);
		return is_array($doc) && is_array($doc['page'] ?? null) ? $doc : null;
	}

	/** @param array<string,mixed> $templateDoc @return array<string,mixed> */
	private function instantiateTemplateDoc(array $templateDoc, string $pageUuid, string $title, string $now, string $userId): array {
		$doc = $templateDoc;
		$doc['page']['uuid'] = $pageUuid;
		$doc['page']['title'] = $title;
		$doc['page']['createdAt'] = $now;
		$doc['page']['updatedAt'] = $now;
		$doc = $this->substituteTemplateVars($doc, $this->templateVars($userId, $title));
		foreach (($doc['page']['objects'] ?? []) as &$o) {
			if (is_array($o)) {
				$o['createdAt'] = $o['createdAt'] ?? $now;
				$o['updatedAt'] = $now;
			}
		}
		unset($o);
		return Mmd1::normalizeDocument($doc);
	}

	/**
	 * DD-04: values for `{{date}}`/`{{time}}`/`{{title}}`/`{{user}}`. Date/time
	 * follow the user's locale + timezone; {{user}} resolves to the display
	 * name (falls back to the uid when the user record is unreachable).
	 *
	 * @return array<string,string>
	 */
	private function templateVars(string $userId, string $title): array {
		$l = $this->l10n();
		$tz = '';
		if ($this->config !== null && $userId !== '') {
			$tz = trim((string)$this->config->getUserValue($userId, 'core', 'timezone', ''));
		}
		if ($tz === '' && $this->config !== null) {
			$tz = trim((string)$this->config->getSystemValue('default_timezone', 'UTC'));
		}
		$options = $tz !== '' ? ['timezone' => $tz] : [];
		$ts = time();
		$user = $userId;
		if ($this->userManager !== null && $userId !== '') {
			$u = $this->userManager->get($userId);
			if ($u !== null) {
				$user = $u->getDisplayName();
			}
		}
		return [
			'{{date}}' => (string)$l->l('date', $ts, $options),
			'{{time}}' => (string)$l->l('time', $ts, $options),
			'{{title}}' => $title,
			'{{user}}' => (string)$user,
		];
	}

	/**
	 * DD-04: substitute known `{{var}}` tokens in run texts; unknown tokens
	 * pass through literally (strtr only rewrites listed keys).
	 *
	 * @param array<string,mixed> $doc @param array<string,string> $vars
	 * @return array<string,mixed>
	 */
	private function substituteTemplateVars(array $doc, array $vars): array {
		if ($vars === []) {
			return $doc;
		}
		$subRuns = static function (array $runs) use ($vars): array {
			foreach ($runs as $i => $r) {
				if (is_array($r) && is_string($r['text'] ?? null) && str_contains($r['text'], '{{')) {
					$runs[$i]['text'] = strtr($r['text'], $vars);
				}
			}
			return $runs;
		};
		$subBlocks = static function (array $blocks) use ($subRuns): array {
			foreach ($blocks as $i => $b) {
				if (is_array($b) && is_array($b['runs'] ?? null)) {
					$blocks[$i]['runs'] = $subRuns($b['runs']);
				}
			}
			return $blocks;
		};
		foreach (($doc['page']['objects'] ?? []) as $oi => $o) {
			if (!is_array($o) || !is_array($o['data'] ?? null)) {
				continue;
			}
			$data = $o['data'];
			if (is_array($data['blocks'] ?? null)) {
				$data['blocks'] = $subBlocks($data['blocks']);
			}
			if (is_array($data['items'] ?? null)) {
				$data['items'] = $subBlocks($data['items']);
			}
			if (is_array($data['cells'] ?? null)) {
				foreach ($data['cells'] as $r => $row) {
					if (!is_array($row)) {
						continue;
					}
					foreach ($row as $c => $cell) {
						if (is_array($cell) && is_array($cell['blocks'] ?? null)) {
							$data['cells'][$r][$c]['blocks'] = $subBlocks($cell['blocks']);
						}
					}
				}
			}
			$doc['page']['objects'][$oi]['data'] = $data;
		}
		return $doc;
	}

	/**
	 * Carry template embedded attachments into the new page's attachment
	 * dir; a binding whose blob never made it into the template is stripped
	 * (the endpoint never accepts unsatisfied embedded references).
	 *
	 * @param array<string,mixed> $doc
	 */
	private function copyTemplateAttachments(string $userId, Folder $nb, string $templateUuid, string $pageUuid, array &$doc): void {
		$wanted = [];
		foreach (($doc['page']['objects'] ?? []) as $o) {
			$id = is_array($o) ? (string)($o['data']['embeddedAttachmentId'] ?? '') : '';
			if ($id !== '') {
				$wanted[$id] = true;
			}
		}
		if ($wanted === []) {
			return;
		}
		try {
			$templates = $this->ensureRoot($userId)->get(self::TEMPLATES);
			$srcDir = $templates instanceof Folder ? $templates->get(self::ATTACHMENTS . '/' . $templateUuid) : null;
		} catch (\Throwable) {
			$srcDir = null;
		}
		foreach (array_keys($wanted) as $attachmentId) {
			$src = $srcDir instanceof Folder ? $this->findAttachmentFile($srcDir, $attachmentId) : null;
			if (!($src instanceof File)) {
				foreach (($doc['page']['objects'] ?? []) as &$o) {
					if (is_array($o) && (string)($o['data']['embeddedAttachmentId'] ?? '') === $attachmentId) {
						unset($o['data']['embeddedAttachmentId']);
					}
				}
				unset($o);
				continue;
			}
			$destDir = $this->ensureAttachmentFolder($nb, $pageUuid);
			try {
				if (!$destDir->nodeExists($src->getName())) {
					$destDir->newFile($src->getName(), $src->getContent());
				}
			} catch (\Throwable $e) {
				$this->logger->warning('MemoCheck: template attachment instantiate failed', ['exception' => $e]);
				foreach (($doc['page']['objects'] ?? []) as &$o) {
					if (is_array($o) && (string)($o['data']['embeddedAttachmentId'] ?? '') === $attachmentId) {
						unset($o['data']['embeddedAttachmentId']);
					}
				}
				unset($o);
			}
		}
	}

	/**
	 * Whole-notebook .mmx export (SPEC.md FM-10): manifest + original
	 * .mmpage files + marker JSON + referenced embedded attachments only +
	 * sha256 checksums. Historical snapshots are excluded.
	 *
	 * @return array<string,mixed>
	 */
	public function exportNotebookMmx(string $userId, string $notebookUuid): array {
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if (!($nb instanceof Folder)) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		if (!$nb->isReadable()) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		$marker = $this->readMarker($nb, self::BOOK_MARKER);
		$title = (string)($marker['title'] ?? $nb->getName());

		$entries = []; // zipPath => bytes
		$pages = [];
		$collectPages = function (Folder $folder) use (&$collectPages, &$entries, &$pages, $userId): void {
			foreach ($folder->getDirectoryListing() as $node) {
				if ($node instanceof Folder) {
					if ($node->getName() === self::ATTACHMENTS) {
						continue;
					}
					$m = $this->readMarker($node, self::SECTION_MARKER);
					if ($m !== null && ($m['format'] ?? '') === 'mmsection') {
						$entries['markers/' . (string)$m['sectionUuid'] . '.mmsection.json'] = json_encode($m, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
					}
					$collectPages($node);
					continue;
				}
				if (!($node instanceof File) || !str_ends_with($node->getName(), '.mmpage')) {
					continue;
				}
				$doc = $this->readDocument($node);
				$uuid = (string)($doc['page']['uuid'] ?? '');
				if ($doc === null || $uuid === '') {
					continue;
				}
				$bytes = Mmd1::canonicalizeDocument($doc) . "\n";
				$entries['pages/' . $uuid . '.mmpage'] = $bytes;
				$pages[] = ['uuid' => $uuid, 'title' => (string)($doc['page']['title'] ?? $node->getName()), 'file' => 'pages/' . $uuid . '.mmpage'];
			}
		};

		$bookMarkerJson = $marker !== null ? json_encode($marker, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n" : '';
		if ($bookMarkerJson !== '') {
			$entries['markers/notebook.mmbook.json'] = $bookMarkerJson;
		}
		$collectPages($nb);

		// Referenced embedded attachments only.
		$attachments = [];
		try {
			$attachRoot = $nb->get(self::ATTACHMENTS);
		} catch (\Throwable) {
			$attachRoot = null;
		}
		if ($attachRoot instanceof Folder) {
			foreach ($attachRoot->getDirectoryListing() as $pageDir) {
				if (!($pageDir instanceof Folder)) {
					continue;
				}
				$dirUuid = $pageDir->getName();
				if (!in_array($dirUuid, array_map(static fn($p) => $p['uuid'], $pages), true)) {
					continue;
				}
				$doc = json_decode((string)($entries['pages/' . $dirUuid . '.mmpage'] ?? ''), true);
				$ids = [];
				foreach (($doc['page']['objects'] ?? []) as $o) {
					$id = is_array($o) ? (string)($o['data']['embeddedAttachmentId'] ?? '') : '';
					if ($id !== '') {
						$ids[$id] = true;
					}
				}
				foreach ($pageDir->getDirectoryListing() as $file) {
					if (!($file instanceof File)) {
						continue;
					}
					$owner = '';
					foreach (array_keys($ids) as $id) {
						if (str_starts_with($file->getName(), $id . '.') || $file->getName() === $id) {
							$owner = $id;
							break;
						}
					}
					if ($owner === '') {
						continue;
					}
					$zipPath = 'attachments/' . $dirUuid . '/' . $file->getName();
					$entries[$zipPath] = $file->getContent();
					$attachments[] = ['pageUuid' => $dirUuid, 'attachmentId' => $owner, 'file' => $zipPath, 'sha256' => hash('sha256', $entries[$zipPath]), 'bytes' => strlen($entries[$zipPath])];
				}
			}
		}

		$checksums = [];
		foreach ($entries as $path => $bytes) {
			$checksums[$path] = hash('sha256', $bytes);
		}
		$manifest = [
			'format' => 'mmx',
			'version' => 1,
			'kind' => 'notebook',
			'exportedAt' => gmdate('Y-m-d\TH:i:s\Z'),
			'notebook' => ['uuid' => $notebookUuid, 'title' => $title],
			'pages' => $pages,
			'attachments' => $attachments,
			'checksums' => $checksums,
		];
		$entries['manifest.json'] = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";

		$tmp = tempnam(sys_get_temp_dir(), 'mmx');
		$zip = new \ZipArchive();
		if ($zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) !== true) {
			return $this->fail('storage_full', 'Could not create export.', [], 507);
		}
		$total = 0;
		foreach ($entries as $path => $bytes) {
			$total += strlen($bytes);
			if ($total > 256 * 1024 * 1024) {
				$zip->close();
				@unlink($tmp);
				return $this->fail('storage_full', 'The notebook is too large for a single export.', [], 507);
			}
			$zip->addFromString($path, $bytes);
		}
		$zip->close();
		$data = file_get_contents($tmp);
		@unlink($tmp);
		if (!is_string($data)) {
			return $this->fail('storage_full', 'Could not create export.', [], 507);
		}
		return [
			'success' => true,
			'uuid' => $notebookUuid,
			'filename' => $this->safeName($title, 'notebook') . '.mmx',
			'contentType' => 'application/zip',
			'pages' => count($pages),
			'attachments' => count($attachments),
			'base64' => base64_encode($data),
		];
	}

	/**
	 * Full-account export (OT-05 drill 1): one archive containing every
	 * readable notebook as a self-contained .mmx plus a top-level
	 * manifest.json with per-notebook checksums and page/attachment
	 * counts. Notebooks the exporter cannot read appear in the manifest
	 * with an error note rather than silently vanishing — the drill
	 * contract ("zero content loss or names the exact gap") requires the
	 * gap to be visible. No new storage class: the .mmx payloads are the
	 * exact bytes exportNotebookMmx produces per notebook.
	 *
	 * note: listNotebooks() reconciles every notebook (reads all page
	 * files) — on very large accounts this export is correspondingly
	 * slow and holds shared locks for the request duration. Acceptable
	 * for an exit-path operation (rare, user-initiated); a background
	 * job export is the scale-up path if accounts grow huge.
	 */
	public function exportAllNotebooks(string $userId): array {
		$notebooks = $this->listNotebooks($userId);
		$entries = [];
		$manifestNotebooks = [];
		$totals = ['notebooks' => 0, 'pages' => 0, 'attachments' => 0, 'bytes' => 0];
		foreach ($notebooks as $nbRow) {
			$uuid = (string)($nbRow['uuid'] ?? '');
			$title = (string)($nbRow['title'] ?? $uuid);
			if ($uuid === '') {
				continue;
			}
			$res = $this->exportNotebookMmx($userId, $uuid);
			if (!($res['success'] ?? false) || !isset($res['base64']) || !is_string($res['base64'])) {
				$manifestNotebooks[] = [
					'uuid' => $uuid,
					'title' => $title,
					'file' => null,
					'error' => (string)($res['message'] ?? 'export failed'),
				];
				continue;
			}
			$bytes = base64_decode($res['base64'], true);
			if ($bytes === false) {
				$manifestNotebooks[] = [
					'uuid' => $uuid,
					'title' => $title,
					'file' => null,
					'error' => 'export payload undecodable',
				];
				continue;
			}
			$fileName = $uuid . '.mmx';
			$entries[$fileName] = $bytes;
			$pages = (int)($res['pages'] ?? 0);
			$atts = (int)($res['attachments'] ?? 0);
			$manifestNotebooks[] = [
				'uuid' => $uuid,
				'title' => $title,
				'file' => $fileName,
				'sha256' => hash('sha256', $bytes),
				'pages' => $pages,
				'attachments' => $atts,
				'bytes' => strlen($bytes),
			];
			$totals['notebooks']++;
			$totals['pages'] += $pages;
			$totals['attachments'] += $atts;
			$totals['bytes'] += strlen($bytes);
		}

		$checksums = [];
		foreach ($entries as $path => $bytes) {
			$checksums[$path] = hash('sha256', $bytes);
		}
		$manifest = [
			'format' => 'memocheck-account-export',
			'version' => 1,
			'exportedAt' => gmdate('Y-m-d\TH:i:s\Z'),
			'notebooks' => $manifestNotebooks,
			'totals' => $totals,
			'checksums' => $checksums,
		];
		$entries['manifest.json'] = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";

		$tmp = tempnam(sys_get_temp_dir(), 'mmx-account');
		$zip = new \ZipArchive();
		if ($zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) !== true) {
			return $this->fail('storage_full', 'Could not create export.', [], 507);
		}
		$totalBytes = 0;
		foreach ($entries as $path => $bytes) {
			$totalBytes += strlen($bytes);
			if ($totalBytes > 256 * 1024 * 1024) {
				$zip->close();
				@unlink($tmp);
				return $this->fail('storage_full', 'The account is too large for a single export; export notebooks individually.', [], 507);
			}
			$zip->addFromString($path, $bytes);
		}
		$zip->close();
		$data = file_get_contents($tmp);
		@unlink($tmp);
		if (!is_string($data)) {
			return $this->fail('storage_full', 'Could not create export.', [], 507);
		}
		return [
			'success' => true,
			'uuid' => 'account',
			'filename' => 'memocheck-account-export-' . gmdate('Ymd-His') . '.zip',
			'contentType' => 'application/zip',
			'pages' => $totals['pages'],
			'attachments' => $totals['attachments'],
			'notebooks' => $totals['notebooks'],
			'base64' => base64_encode($data),
		];
	}

	/**
	 * Human-readable HTML ZIP export (FM-10): one HTML file per page plus
	 * an index. Objects are absolutely positioned for visual fidelity;
	 * DOM order follows z-index so the reading order matches the
	 * assistive object outline. Embedded media ship as files, never
	 * base64 data URLs.
	 */
	public function exportNotebookHtml(string $userId, string $notebookUuid): array {
		$nb = $this->findNotebookFolder($userId, $notebookUuid);
		if (!($nb instanceof Folder) || !$nb->isReadable()) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		$marker = $this->readMarker($nb, self::BOOK_MARKER);
		$title = (string)($marker['title'] ?? $nb->getName());

		$entries = [];
		$pageLinks = [];
		$collect = function (Folder $folder) use (&$collect, &$entries, &$pageLinks, $nb, $userId): void {
			foreach ($folder->getDirectoryListing() as $node) {
				if ($node instanceof Folder) {
					if ($node->getName() !== self::ATTACHMENTS) {
						$collect($node);
					}
					continue;
				}
				if (!($node instanceof File) || !str_ends_with($node->getName(), '.mmpage')) {
					continue;
				}
				$doc = $this->readDocument($node);
				$uuid = (string)($doc['page']['uuid'] ?? '');
				if (!is_array($doc) || $uuid === '') {
					continue;
				}
				$media = [];
				$html = $this->renderPageHtml($doc, $nb, $uuid, $media);
				$fname = 'pages/' . $uuid . '.html';
				$entries[$fname] = $html;
				foreach ($media as $zipPath => $bytes) {
					$entries[$zipPath] = $bytes;
				}
				$pageLinks[] = ['uuid' => $uuid, 'title' => (string)($doc['page']['title'] ?? ''), 'file' => $fname];
			}
		};
		$collect($nb);

		$css = 'body{font-family:system-ui,sans-serif;margin:2rem;max-width:60rem}'
			. '.mmc-obj{position:absolute;box-sizing:border-box}.mmc-ink svg{display:block}'
			. 'img{max-width:100%}mark{padding:0 .1em}a{color:var(--color-primary,#06c)}'
			. '.mmc-broken{text-decoration:line-through wavy #c00}';
		$idx = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>'
			. htmlspecialchars($title, ENT_QUOTES, 'UTF-8') . '</title><style>' . $css . '</style></head><body><h1>'
			. htmlspecialchars($title, ENT_QUOTES, 'UTF-8') . '</h1><ul>';
		foreach ($pageLinks as $p) {
			$idx .= '<li><a href="' . htmlspecialchars($p['file'], ENT_QUOTES, 'UTF-8') . '">'
				. htmlspecialchars($p['title'], ENT_QUOTES, 'UTF-8') . '</a></li>';
		}
		$idx .= '</ul></body></html>';
		$entries['index.html'] = $idx;

		$tmp = tempnam(sys_get_temp_dir(), 'mmh');
		$zip = new \ZipArchive();
		if ($zip->open($tmp, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) !== true) {
			return $this->fail('storage_full', 'Could not create export.', [], 507);
		}
		$total = 0;
		foreach ($entries as $path => $bytes) {
			$total += strlen($bytes);
			if ($total > 256 * 1024 * 1024) {
				$zip->close(); @unlink($tmp);
				return $this->fail('storage_full', 'The notebook is too large for a single export.', [], 507);
			}
			$zip->addFromString($path, $bytes);
		}
		$zip->close();
		$data = file_get_contents($tmp);
		@unlink($tmp);
		if (!is_string($data)) {
			return $this->fail('storage_full', 'Could not create export.', [], 507);
		}
		return [
			'success' => true,
			'uuid' => $notebookUuid,
			'filename' => $this->safeName($title, 'notebook') . '-html.zip',
			'contentType' => 'application/zip',
			'pages' => count($pageLinks),
			'base64' => base64_encode($data),
		];
	}

	/**
	 * Render one page document to a standalone HTML fragment. Embedded
	 * attachments are collected into $media (zipPath => bytes) so callers
	 * ship them as files. DOM order = z-sorted object order (assistive
	 * outline); positioning is absolute for visual fidelity.
	 */
	private function renderPageHtml(array $doc, Folder $nb, string $pageUuid, array &$media): string {
		$e = static fn(string $s): string => htmlspecialchars($s, ENT_QUOTES, 'UTF-8');
		$objects = array_values(array_filter(
			(array)($doc['page']['objects'] ?? []),
			static fn($o) => is_array($o) && empty($o['deleted'])));
		usort($objects, static fn($a, $b) => ((int)($a['z'] ?? 0)) <=> ((int)($b['z'] ?? 0)));

		$body = '';
		foreach ($objects as $o) {
			$type = (string)($o['type'] ?? '');
			$data = (array)($o['data'] ?? []);
			$style = sprintf('left:%spx;top:%spx;width:%spx;min-height:%spx%s',
				(int)($o['x'] ?? 0), (int)($o['y'] ?? 0), (int)($o['w'] ?? 400), (int)($o['h'] ?? 40),
				((float)($o['rotation'] ?? 0)) !== 0.0 ? ';transform:rotate(' . (float)$o['rotation'] . 'deg)' : '');
			$inner = '';
			if ($type === 'text') {
				foreach ((array)($data['blocks'] ?? []) as $block) {
					if (!is_array($block) || !empty($block['deleted'])) {
						continue;
					}
					$kind = (string)($block['kind'] ?? 'paragraph');
					$tag = match ($kind) {
						'heading1' => 'h1', 'heading2' => 'h2', 'heading3' => 'h3',
						'quote' => 'blockquote', 'code' => 'pre',
						default => 'p',
					};
					$runs = '';
					foreach ((array)($block['runs'] ?? []) as $run) {
						if (!is_array($run)) {
							continue;
						}
						$txt = $e((string)($run['text'] ?? ''));
						$m = (array)($run['marks'] ?? []);
						if (!empty($m['code'])) { $txt = '<code>' . $txt . '</code>'; }
						if (!empty($m['bold'])) { $txt = '<strong>' . $txt . '</strong>'; }
						if (!empty($m['italic'])) { $txt = '<em>' . $txt . '</em>'; }
						if (!empty($m['strike'])) { $txt = '<s>' . $txt . '</s>'; }
						if (!empty($m['underline'])) { $txt = '<u>' . $txt . '</u>'; }
						if (!empty($m['highlight'])) { $txt = '<mark>' . $txt . '</mark>'; }
						$href = (string)($run['link']['href'] ?? '');
						if ($href !== '') {
							if (str_starts_with($href, 'memocheck:page/')) {
								$t = substr($href, strlen('memocheck:page/'));
								$txt = '<a href="pages/' . $e($t) . '.html">' . $txt . '</a>';
							} elseif (preg_match('/^https?:/i', $href) === 1) {
								$txt = '<a href="' . $e($href) . '" rel="noopener noreferrer">' . $txt . '</a>';
							} else {
								$txt = '<span class="mmc-broken">' . $txt . '</span>';
							}
						}
						$runs .= $txt;
					}
					if ($kind === 'bullet' || $kind === 'checklist') {
						$inner .= '<ul><li>' . $runs . '</li></ul>';
					} else {
						$inner .= '<' . $tag . '>' . $runs . '</' . $tag . '>';
					}
				}
			} elseif ($type === 'ink') {
				$w = max(1, (int)($o['w'] ?? 200)); $h = max(1, (int)($o['h'] ?? 100));
				$paths = '';
				foreach ((array)($data['strokes'] ?? []) as $stroke) {
					$pts = array_map(static fn($p) => is_array($p) ? ((int)($p['x'] ?? 0)) . ',' . ((int)($p['y'] ?? 0)) : '', (array)($stroke['points'] ?? []));
					$paths .= '<polyline points="' . $e(implode(' ', array_filter($pts))) . '" fill="none" stroke="'
						. $e(preg_match('/^#[0-9a-f]{3,8}$/i', (string)($stroke['color'] ?? '#000') ? (string)$stroke['color'] : '#000'))
						. '" stroke-width="' . (float)($stroke['width'] ?? 2) . '"/>';
				}
				$inner = '<div class="mmc-ink"><svg viewBox="0 0 ' . $w . ' ' . $h . '" width="' . $w . '" height="' . $h . '">' . $paths . '</svg></div>';
			} elseif (in_array($type, ['image', 'file', 'audio'], true)) {
				$attId = (string)($data['embeddedAttachmentId'] ?? '');
				$zipPath = '';
				if ($attId !== '') {
					try {
						$dir = $nb->get(self::ATTACHMENTS . '/' . $pageUuid);
						if ($dir instanceof Folder) {
							foreach ($dir->getDirectoryListing() as $f) {
								if ($f instanceof File && (str_starts_with($f->getName(), $attId . '.') || $f->getName() === $attId)) {
									$zipPath = 'media/' . $pageUuid . '/' . $f->getName();
									$media[$zipPath] = $f->getContent();
									break;
								}
							}
						}
					} catch (\Throwable) { /* missing attachment renders as label */ }
				}
				$name = $e((string)($data['displayName'] ?? $data['altText'] ?? 'attachment'));
				if ($type === 'image' && $zipPath !== '') {
					$inner = '<img src="../' . $e($zipPath) . '" alt="' . $e((string)($data['altText'] ?? '')) . '">';
				} elseif ($type === 'audio' && $zipPath !== '') {
					$inner = '<audio controls src="../' . $e($zipPath) . '"></audio>'
						. (!empty($data['transcript']) ? '<p><em>' . $e((string)$data['transcript']) . '</em></p>' : '');
				} else {
					$inner = $zipPath !== '' ? '<a href="../' . $e($zipPath) . '">' . $name . '</a>' : '<span>' . $name . '</span>';
				}
			} else {
				$inner = '<span>' . $e(ucfirst($type) . ' object') . '</span>';
			}
			$body .= '<div class="mmc-obj mmc-obj-' . $e($type) . '" style="' . $e($style) . '">' . $inner . '</div>';
		}

		$title = (string)($doc['page']['title'] ?? '');
		return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>' . $e($title)
			. '</title><style>body{font-family:system-ui,sans-serif;margin:0}.mmc-canvas{position:relative;width:100%;min-height:100vh}.mmc-obj{position:absolute;box-sizing:border-box}img{max-width:100%}mark{padding:0 .1em}.mmc-broken{text-decoration:line-through wavy #c00}</style></head><body><div class="mmc-canvas" role="main" aria-label="'
			. $e($title) . '">' . $body . '</div></body></html>';
	}

	private function ensureTemplatesFolder(Folder $root): Folder {
		try {
			$node = $root->get(self::TEMPLATES);
			if ($node instanceof Folder) {
				return $node;
			}
		} catch (NotFoundException $e) {
			// create below
		}
		return $root->newFolder(self::TEMPLATES);
	}

	private function ensureTemplatesAttachments(Folder $templates): Folder {
		try {
			$node = $templates->get(self::ATTACHMENTS);
			if ($node instanceof Folder) {
				return $node;
			}
		} catch (NotFoundException $e) {
			// create below
		}
		return $templates->newFolder(self::ATTACHMENTS);
	}

	/* --------------------------------------------------------------------- */
	/* Structure helpers                                                     */
	/* --------------------------------------------------------------------- */

	/** @return array<string,mixed>|null */
	private function findNotebookFolder(string $userId, string $notebookUuid): ?Folder {
		if (!$this->isUuid($notebookUuid)) {
			return null;
		}
		try {
			$root = $this->ensureRoot($userId);
			$userFolder = $this->userFolder($userId);
		} catch (\Throwable $e) {
			return null;
		}
		foreach ($root->getDirectoryListing() as $node) {
			if (!($node instanceof Folder) || $node->getName() === self::TEMPLATES) {
				continue;
			}
			$marker = $this->readMarker($node, self::BOOK_MARKER);
			if ($marker !== null && (string)($marker['notebookUuid'] ?? '') === $notebookUuid && $node->isReadable()) {
				return $node;
			}
		}
		// FM-11: shared notebooks mount outside MemoCheck/ — resolve via marker search.
		try {
			foreach ($userFolder->search(self::BOOK_MARKER) as $markerFile) {
				if (!($markerFile instanceof File) || !$markerFile->isReadable()) {
					continue;
				}
				$folder = $markerFile->getParent();
				if (!($folder instanceof Folder) || !$folder->isReadable()) {
					continue;
				}
				$marker = $this->readMarker($folder, self::BOOK_MARKER);
				if ($marker !== null && (string)($marker['notebookUuid'] ?? '') === $notebookUuid) {
					return $folder;
				}
			}
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: notebook marker search failed', ['exception' => $e]);
		}
		return null;
	}

	/**
	 * Resolve the notebook folder for share management / file-open routing
	 * (FM-11/FM-12). Returns null when the uuid is unknown or unreadable.
	 */
	public function notebookFolderForUser(string $userId, string $notebookUuid): ?Folder {
		return $this->findNotebookFolder($userId, $notebookUuid);
	}

	/**
	 * Resolve a Files node id to its owning page (FM-12: Files open action).
	 * Uniform-404 semantics: callers must not distinguish "no page" from
	 * "no permission" to the client.
	 *
	 * @return array{pageUuid:string,state:string}|null
	 */
	public function pageUuidForFileId(string $userId, int $fileId): ?array {
		if ($fileId <= 0 || $userId === '') {
			return null;
		}
		try {
			$nodes = $this->userFolder($userId)->getById($fileId);
		} catch (\Throwable $e) {
			return null;
		}
		foreach ($nodes as $node) {
			if (!($node instanceof File) || !$node->isReadable() || !str_ends_with($node->getName(), '.mmpage')) {
				continue;
			}
			$uuid = $this->pageUuidFromFile($node);
			if ($uuid === null) {
				return ['pageUuid' => '', 'state' => 'invalid'];
			}
			return ['pageUuid' => $uuid, 'state' => 'current'];
		}
		return null;
	}

	private function findSectionFolder(Folder $notebook, string $sectionUuid): ?Folder {
		if ($sectionUuid === '') {
			return null;
		}
		$stack = [$notebook];
		while ($stack !== []) {
			$folder = array_pop($stack);
			foreach ($folder->getDirectoryListing() as $node) {
				if (!($node instanceof Folder)) {
					continue;
				}
				$marker = $this->readMarker($node, self::SECTION_MARKER);
				if ($marker !== null && (string)($marker['sectionUuid'] ?? '') === $sectionUuid) {
					return $node->isReadable() ? $node : null;
				}
				$stack[] = $node;
			}
		}
		return null;
	}

	private function sectionDepth(Folder $section, Folder $notebook): int {
		$depth = 1;
		$current = $section;
		while (true) {
			$parent = $current->getParent();
			if ($parent === null || $parent->getId() === $notebook->getId()) {
				return $depth;
			}
			if ($this->readMarker($parent, self::SECTION_MARKER) !== null) {
				$depth++;
			} else {
				return $depth;
			}
			$current = $parent;
		}
	}

	private function notebookFolderFor(Node $node): ?Folder {
		$current = $node;
		while (true) {
			$parent = $current->getParent();
			if ($parent === null) {
				return null;
			}
			$marker = $this->readMarker($parent, self::BOOK_MARKER);
			if ($marker !== null && ($marker['format'] ?? null) === 'mmbook') {
				return $parent;
			}
			if ($parent->getPath() === '/' || $parent->getName() === 'files') {
				return null;
			}
			$current = $parent;
		}
	}

	private function isUnderPath(Node $node, string $suffix): bool {
		return str_contains($node->getPath(), $suffix);
	}

	/** @return array{file:File,path:string,notebookUuid:?string,readOnly:bool}|null */
	private function findPageFile(string $userId, string $pageUuid): ?array {
		$rows = $this->index->pageRowsByUuid($pageUuid);
		$candidates = [];
		foreach ($rows as $row) {
			$fid = (int)$row['file_id'];
			try {
				$nodes = $this->userFolder($userId)->getById($fid);
			} catch (\Throwable $e) {
				continue;
			}
			foreach ($nodes as $node) {
				if ($node instanceof File && $node->isReadable() && str_ends_with($node->getName(), '.mmpage')) {
					$candidates[$fid] = $node;
				}
			}
		}
		if ($candidates === []) {
			// Fallback for files created before indexing: cheap filename hint then one scan.
			try {
				$userFolder = $this->userFolder($userId);
			} catch (\Throwable $e) {
				return null;
			}
			foreach ($userFolder->search($pageUuid) as $node) {
				if ($node instanceof File && str_ends_with($node->getName(), '.mmpage')) {
					$doc = $this->readDocument($node);
					if ($doc !== null && (string)($doc['page']['uuid'] ?? '') === $pageUuid) {
						$candidates[(int)$node->getId()] = $node;
					}
				}
			}
			if ($candidates === []) {
				foreach ($userFolder->search('.mmpage') as $node) {
					if (!($node instanceof File)) {
						continue;
					}
					$doc = $this->readDocument($node);
					if ($doc !== null && (string)($doc['page']['uuid'] ?? '') === $pageUuid) {
						$candidates[(int)$node->getId()] = $node;
						break;
					}
				}
			}
		}
		if ($candidates === []) {
			return null;
		}
		ksort($candidates, SORT_NUMERIC);
		$ids = array_keys($candidates);
		$canonicalId = (int)$ids[0];
		$fileId = (int)$ids[0];
		// Prefer a row whose state is current; still canonical is lowest file id.
		$file = $candidates[$fileId];
		$nb = $this->notebookFolderFor($file);
		$nbMarker = $nb !== null ? $this->readMarker($nb, self::BOOK_MARKER) : null;
		$readOnly = $fileId !== $canonicalId || $nb === null || !$file->isUpdateable();
		return [
			'file' => $file,
			'path' => $this->relativePath($file),
			'notebookUuid' => $nbMarker !== null ? (string)($nbMarker['notebookUuid'] ?? '') : null,
			'readOnly' => $readOnly,
		];
	}

	private function findPageInFolder(Folder $folder, string $pageUuid): ?File {
		foreach ($folder->getDirectoryListing() as $node) {
			if (!($node instanceof File) || !str_ends_with($node->getName(), '.mmpage')) {
				continue;
			}
			$doc = $this->readDocument($node);
			if ($doc !== null && (string)($doc['page']['uuid'] ?? '') === $pageUuid) {
				return $node;
			}
		}
		return null;
	}

	/** @return array<string,mixed>|null */
	private function readMarker(Folder $folder, string $name): ?array {
		try {
			$node = $folder->get($name);
		} catch (NotFoundException $e) {
			return null;
		}
		if (!($node instanceof File)) {
			return null;
		}
		try {
			$content = $node->getContent();
		} catch (\Throwable $e) {
			return null;
		}
		$data = json_decode($content, true);
		return is_array($data) ? $data : null;
	}

	/** @return array<string,mixed>|null */
	private function readDocument(File $file): ?array {
		try {
			$content = $file->getContent();
		} catch (\Throwable $e) {
			return null;
		}
		if ($content === '' || strlen($content) > self::MAX_PAGE_BYTES) {
			return null;
		}
		$data = json_decode($content, true);
		if (!is_array($data) || ($data['format'] ?? null) !== Mmd1::FORMAT) {
			return null;
		}
		$check = Mmd1::validateDocument($data);
		return ($check['ok'] ?? false) ? $data : null;
	}

	private function pageUuidFromFile(File $file): ?string {
		$doc = $this->readDocument($file);
		if ($doc === null) {
			return null;
		}
		$uuid = $doc['page']['uuid'] ?? null;
		return is_string($uuid) && $this->isUuid($uuid) ? $uuid : null;
	}

	/** @param array<string,mixed> $marker */
	private function reconcileNotebook(Folder $folder, array $marker): array {
		$sections = [];
		$pages = [];
		foreach ($folder->getDirectoryListing() as $node) {
			if ($node instanceof Folder) {
				if ($node->getName() === self::ATTACHMENTS || $node->getName() === self::TEMPLATES) {
					continue;
				}
				$sm = $this->readMarker($node, self::SECTION_MARKER);
				if ($sm !== null && is_string($sm['sectionUuid'] ?? null)) {
					$sections[(string)$sm['sectionUuid']] = (string)($sm['createdAt'] ?? '') . "\0" . $node->getName();
				}
			} elseif ($node instanceof File && str_ends_with($node->getName(), '.mmpage')) {
				$doc = $this->readDocument($node);
				if ($doc !== null && is_string($doc['page']['uuid'] ?? null)) {
					$pages[(string)$doc['page']['uuid']] = (string)($doc['page']['createdAt'] ?? '') . "\0" . $node->getName();
				}
			}
		}
		$changed = $this->reconcileOrder($marker, 'childSectionOrder', $sections);
		$changed = $this->reconcileOrder($marker, 'pageOrder', $pages) || $changed;
		if ($changed) {
			$marker['updatedAt'] = $this->now();
			$this->writeMarker($folder, self::BOOK_MARKER, $marker);
		}
		return $marker;
	}

	/** @param array<string,mixed> $marker */
	private function reconcileSection(Folder $folder, array $marker): array {
		$sections = [];
		$pages = [];
		foreach ($folder->getDirectoryListing() as $node) {
			if ($node instanceof Folder) {
				$sm = $this->readMarker($node, self::SECTION_MARKER);
				if ($sm !== null && is_string($sm['sectionUuid'] ?? null)) {
					$sections[(string)$sm['sectionUuid']] = (string)($sm['createdAt'] ?? '') . "\0" . $node->getName();
				}
			} elseif ($node instanceof File && str_ends_with($node->getName(), '.mmpage')) {
				$doc = $this->readDocument($node);
				if ($doc !== null && is_string($doc['page']['uuid'] ?? null)) {
					$pages[(string)$doc['page']['uuid']] = (string)($doc['page']['createdAt'] ?? '') . "\0" . $node->getName();
				}
			}
		}
		$changed = $this->reconcileOrder($marker, 'childSectionOrder', $sections);
		$changed = $this->reconcileOrder($marker, 'pageOrder', $pages) || $changed;
		if ($changed) {
			$marker['updatedAt'] = $this->now();
			$this->writeMarker($folder, self::SECTION_MARKER, $marker);
		}
		return $marker;
	}

	/**
	 * @param array<string,mixed> $marker
	 * @param array<string,string> $discovered uuid => sort key
	 */
	private function reconcileOrder(array &$marker, string $key, array $discovered): bool {
		$current = is_array($marker[$key] ?? null) ? array_values(array_map('strval', $marker[$key])) : [];
		$valid = [];
		foreach ($current as $id) {
			if (isset($discovered[$id]) && !in_array($id, $valid, true)) {
				$valid[] = $id;
			}
		}
		$missing = [];
		foreach ($discovered as $id => $sort) {
			if (!in_array($id, $valid, true)) {
				$missing[$id] = $sort;
			}
		}
		asort($missing);
		foreach (array_keys($missing) as $id) {
			$valid[] = $id;
		}
		if ($valid !== $current) {
			$marker[$key] = $valid;
			return true;
		}
		return false;
	}

	/** @return array<string,mixed> */
	private function scaffoldBlueprint(string $userId, Folder $notebook, array $marker, string $blueprint, string $now): array {
		$startTitle = $this->l10n()->t('Start here');
		$section = $notebook->newFolder($this->uniqueChildName($notebook, $this->safeName($startTitle, 'Start here')));
		$sectionUuid = $this->uuid();
		$sectionMarker = [
			'format' => 'mmsection', 'version' => 1, 'sectionUuid' => $sectionUuid,
			'title' => $startTitle, 'createdAt' => $now, 'updatedAt' => $now,
			'childSectionOrder' => [], 'pageOrder' => [],
		];
		$startPageUuid = $this->uuid();
		$pages = [
			$startPageUuid => [$startTitle, $this->l10n()->t('This notebook lives in your Nextcloud Files. Use pages, tags, and links to build your second brain.')],
			$this->uuid() => [$this->l10n()->t('Capture'), $this->l10n()->t('Write down the thought before it disappears. You can organize it later.')],
			$this->uuid() => [$this->l10n()->t('Connect'), $this->l10n()->t('Link related pages with wikilinks so your notes become a network instead of a pile.')],
		];
		if ($blueprint === 'team') {
			$pages[$this->uuid()] = [$this->l10n()->t('Team conventions'), $this->l10n()->t('Agree on tags and properties so shared pages stay findable.')];
		}
		foreach ($pages as $pageUuid => [$title, $intro]) {
			$doc = $this->newPageDocument($pageUuid, $title, $now, $userId);
			$doc['page']['objects'][0]['data']['blocks'] = [
				['blockId' => $this->blockId(), 'kind' => 'heading1', 'indent' => 0, 'runs' => [['text' => $title, 'marks' => ['bold' => true]]]],
				['blockId' => $this->blockId(), 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => $intro, 'marks' => []]]],
			];
			$doc = Mmd1::normalizeDocument($doc);
			$file = $section->newFile($this->uniqueChildName($section, $this->pageFilename($title)), Mmd1::canonicalizeDocument($doc) . "\n");
			$sectionMarker['pageOrder'][] = $pageUuid;
			$this->index->indexPage($userId, $file, $pageUuid, (string)$marker['notebookUuid'], '', $doc);
		}
		$this->writeMarker($section, self::SECTION_MARKER, $sectionMarker);
		$marker['childSectionOrder'][] = $sectionUuid;
		return ['marker' => $marker, 'startPageUuid' => $startPageUuid];
	}

	private function findOrCreateNotebook(Folder $root, string $userId, string $title): Folder {
		foreach ($root->getDirectoryListing() as $node) {
			if (!($node instanceof Folder)) {
				continue;
			}
			$marker = $this->readMarker($node, self::BOOK_MARKER);
			if ($marker !== null && (string)($marker['title'] ?? '') === $title) {
				return $node;
			}
		}
		$now = $this->now();
		$folder = $root->newFolder($this->uniqueChildName($root, $this->safeName($title, 'Inbox')));
		$this->writeMarker($folder, self::BOOK_MARKER, [
			'format' => 'mmbook', 'version' => 1, 'notebookUuid' => $this->uuid(), 'title' => $title,
			'createdAt' => $now, 'createdBy' => $userId, 'updatedAt' => $now,
			'childSectionOrder' => [], 'pageOrder' => [],
		]);
		return $folder;
	}

	private function findOrCreateSection(Folder $notebook, string $userId, string $title): Folder {
		foreach ($notebook->getDirectoryListing() as $node) {
			if (!($node instanceof Folder)) {
				continue;
			}
			$marker = $this->readMarker($node, self::SECTION_MARKER);
			if ($marker !== null && (string)($marker['title'] ?? '') === $title) {
				return $node;
			}
		}
		$now = $this->now();
		$folder = $notebook->newFolder($this->uniqueChildName($notebook, $this->safeName($title, 'Section')));
		$this->writeMarker($folder, self::SECTION_MARKER, [
			'format' => 'mmsection', 'version' => 1, 'sectionUuid' => $this->uuid(), 'title' => $title,
			'createdAt' => $now, 'updatedAt' => $now, 'childSectionOrder' => [], 'pageOrder' => [],
		]);
		return $folder;
	}

	/** @return array<string,mixed> */
	/**
	 * Rename and/or restyle (WB-05) a notebook. Title stays required when
	 * no other field is present, preserving the pre-WB-05 contract; color
	 * and icon are independently optional (null = leave unchanged).
	 */
	public function renameNotebook(string $userId, string $notebookUuid, string $title = '', ?string $color = null, ?string $icon = null): array {
		if (!$this->isUuid($notebookUuid)) {
			return $this->fail('invalid_uuid', 'Notebook id is invalid.', ['notebookUuid' => 'uuid required'], 422);
		}
		$hasTitle = $title !== '';
		$title = $hasTitle ? $this->cleanTitle($title) : '';
		if ($hasTitle && $title === '') {
			return $this->fail('invalid_title', 'Please enter a notebook title.', ['title' => 'required'], 422);
		}
		if (!$hasTitle && $color === null && $icon === null) {
			return $this->fail('invalid_title', 'Please enter a notebook title.', ['title' => 'required'], 422);
		}
		if ($color !== null && !in_array($color, self::NOTEBOOK_COLORS, true)) {
			return $this->fail('invalid_color', 'Please choose a notebook color from the palette.', ['color' => 'invalid'], 422);
		}
		if ($icon !== null && $icon !== '' && !IconCatalog::has($icon)) {
			return $this->fail('invalid_icon', 'Please choose a notebook icon from the catalog.', ['icon' => 'invalid'], 422);
		}
		$folder = $this->findNotebookFolder($userId, $notebookUuid);
		if ($folder === null) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		if (!$folder->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this notebook.');
		}
		$marker = $this->readMarker($folder, self::BOOK_MARKER);
		if ($marker === null) {
			return $this->fail('index_stale', 'This notebook needs repair before it can be changed.');
		}
		if ($hasTitle) {
			$marker['title'] = $title;
		}
		// WB-05: 'none'/'' clear the fields back to the omitted-default form.
		if ($color !== null) {
			if ($color === 'none') {
				unset($marker['color']);
			} else {
				$marker['color'] = $color;
			}
		}
		if ($icon !== null) {
			if ($icon === '') {
				unset($marker['icon']);
			} else {
				$marker['icon'] = $icon;
			}
		}
		$marker['updatedAt'] = $this->now();
		$this->writeMarker($folder, self::BOOK_MARKER, $marker);
		$this->index->indexNotebook($folder, $marker, (string)($marker['updatedAt'] ?? $this->now()));
		$this->activity?->notebookEvent($userId, $notebookUuid, $hasTitle ? 'notebook_renamed' : 'notebook_updated', ['title' => (string)($marker['title'] ?? $title)], $folder);
		return ['success' => true, 'notebook' => [
			'uuid' => $notebookUuid,
			'title' => (string)($marker['title'] ?? $title),
			'color' => (string)($marker['color'] ?? 'none'),
			'icon' => (string)($marker['icon'] ?? ''),
			'path' => $folder->getName(),
		]];
	}

	/** @return array<string,mixed> */
	public function deleteNotebook(string $userId, string $notebookUuid): array {
		if (!$this->isUuid($notebookUuid)) {
			return $this->fail('invalid_uuid', 'Notebook id is invalid.', ['notebookUuid' => 'uuid required'], 422);
		}
		$folder = $this->findNotebookFolder($userId, $notebookUuid);
		if ($folder === null) {
			return $this->fail('not_found', 'Notebook not found.');
		}
		if (!$folder->isDeletable()) {
			return $this->fail('read_only', 'You do not have permission to delete this notebook.');
		}
		try {
			$folder->delete();
		} catch (\Throwable $e) {
			return $this->fail('storage_full', 'The notebook could not be deleted.');
		}
		// Index rows are rebuildable; reindex cleans stale rows.
		$this->activity?->notebookEvent($userId, $notebookUuid, 'notebook_deleted', ['title' => $folder->getName()]);
		return ['success' => true, 'deleted' => true, 'notebookUuid' => $notebookUuid];
	}

	/** @return array<string,mixed> */
	public function renamePage(string $userId, string $pageUuid, string $title): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if ($found['readOnly'] || !$found['file']->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this page.');
		}
		$title = $this->cleanTitle($title);
		if ($title === '') {
			return $this->fail('invalid_title', 'Please enter a page title.', ['title' => 'required'], 422);
		}
		$doc = $this->readDocument($found['file']);
		if ($doc === null) {
			return $this->fail('index_stale', 'This page needs repair before it can be renamed.');
		}
		$doc['page']['title'] = $title;
		$doc['page']['updatedAt'] = $this->now();
		$doc = Mmd1::normalizeDocument($doc);
		$validation = Mmd1::validateDocument($doc);
		if (!($validation['ok'] ?? false)) {
			return $this->fail('invalid_document', 'The page could not be renamed.', ['document' => $validation['errors'] ?? []]);
		}
		$canonical = Mmd1::canonicalizeDocument($doc);
		try {
			$this->putContentCas($found['file'], $canonical . "\n", (string)$found['file']->getEtag());
		} catch (\Throwable $e) {
			return $this->fail('conflict', 'This page changed somewhere else. Reload and retry.', [], 409);
		}
		try {
			$parent = $found['file']->getParent();
			$desired = $this->uniqueChildName($parent, $this->pageFilename($title));
			if ($desired !== $found['file']->getName() && $parent->isUpdateable()) {
				$found['file']->move($parent->getPath() . '/' . $desired);
			}
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck: page file rename skipped', ['exception' => $e]);
		}
		$newRevision = $this->opLog->nextRevision($pageUuid, $userId, (string)$found['file']->getEtag(), hash('sha256', $canonical));
		$this->index->indexPage($userId, $found['file'], $pageUuid, (string)($found['notebookUuid'] ?? ''), '', $doc);
		$this->snapshots->maybeWriteSnapshot($pageUuid, $newRevision, $canonical, $userId);
		$this->activity?->pageEvent($userId, $pageUuid, 'page_renamed', ['title' => $title], $this->notebookFolderFor($found['file']));
		return ['success' => true, 'pageUuid' => $pageUuid, 'revision' => $newRevision, 'title' => $title];
	}

	/** @return array<string,mixed> */
	public function renameSection(string $userId, string $sectionUuid, string $title): array {
		if (!$this->isUuid($sectionUuid)) {
			return $this->fail('invalid_uuid', 'Section id is invalid.', ['sectionUuid' => 'uuid required'], 422);
		}
		$title = $this->cleanTitle($title);
		if ($title === '') {
			return $this->fail('invalid_title', 'Please enter a section title.', ['title' => 'required'], 422);
		}
		$found = $this->findSectionFolderInUser($userId, $sectionUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Section not found.');
		}
		$folder = $found['folder'];
		if (!$folder->isUpdateable()) {
			return $this->fail('read_only', 'You do not have permission to change this section.');
		}
		$marker = $this->readMarker($folder, self::SECTION_MARKER);
		if ($marker === null) {
			return $this->fail('index_stale', 'This section needs repair before it can be changed.');
		}
		$marker['title'] = $title;
		$marker['updatedAt'] = $this->now();
		$this->writeMarker($folder, self::SECTION_MARKER, $marker);
		$this->index->indexSection($folder, $marker, (string)$found['notebookUuid'], (string)$marker['updatedAt']);
		$this->activity?->notebookEvent($userId, (string)$found['notebookUuid'], 'section_renamed', ['title' => $title], $found['notebook']);
		return ['success' => true, 'section' => ['uuid' => $sectionUuid, 'title' => $title]];
	}

	/** @return array<string,mixed> */
	public function deleteSection(string $userId, string $sectionUuid): array {
		if (!$this->isUuid($sectionUuid)) {
			return $this->fail('invalid_uuid', 'Section id is invalid.', ['sectionUuid' => 'uuid required'], 422);
		}
		$found = $this->findSectionFolderInUser($userId, $sectionUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Section not found.');
		}
		$folder = $found['folder'];
		if (!$folder->isDeletable()) {
			return $this->fail('read_only', 'You do not have permission to delete this section.');
		}
		$parent = $folder->getParent();
		try {
			$folder->delete();
		} catch (\Throwable $e) {
			return $this->fail('storage_full', 'The section could not be deleted.');
		}
		$this->removeSectionFromParentOrder($parent, $sectionUuid);
		$this->activity?->notebookEvent($userId, (string)$found['notebookUuid'], 'section_deleted', ['title' => $folder->getName()], $found['notebook']);
		return ['success' => true, 'deleted' => true, 'sectionUuid' => $sectionUuid];
	}

	/** @return array<string,mixed> */
	public function moveSection(string $userId, string $sectionUuid, string $targetParentUuid, ?int $targetIndex = null): array {
		if (!$this->isUuid($sectionUuid)) {
			return $this->fail('invalid_uuid', 'Section id is invalid.', ['sectionUuid' => 'uuid required'], 422);
		}
		$found = $this->findSectionFolderInUser($userId, $sectionUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Section not found.');
		}
		$folder = $found['folder'];
		$notebook = $found['notebook'];
		if (!$folder->isDeletable()) {
			return $this->fail('read_only', 'You do not have permission to move this section.');
		}
		if ($targetParentUuid === '' || $targetParentUuid === (string)($this->readMarker($notebook, self::BOOK_MARKER)['notebookUuid'] ?? '')) {
			$targetParent = $notebook;
			$targetMarkerName = self::BOOK_MARKER;
		} else {
			if (!$this->isUuid($targetParentUuid)) {
				return $this->fail('invalid_uuid', 'Target parent id is invalid.', ['targetParentUuid' => 'uuid required'], 422);
			}
			$targetFound = $this->findSectionFolderInUser($userId, $targetParentUuid);
			if ($targetFound === null || $targetFound['notebook']->getId() !== $notebook->getId()) {
				return $this->fail('not_found', 'Target section not found.');
			}
			$targetParent = $targetFound['folder'];
			$targetMarkerName = self::SECTION_MARKER;
		}
		// Prevent moving into own subtree.
		if ($targetParent->getId() === $folder->getId() || str_starts_with($targetParent->getPath() . '/', $folder->getPath() . '/')) {
			return $this->fail('invalid_path', 'A section cannot be moved into itself.');
		}
		$depth = $this->sectionDepth($folder, $notebook);
		$targetDepthBase = $targetParent->getId() === $notebook->getId() ? 0 : $this->sectionDepth($targetParent, $notebook);
		if ($targetDepthBase + $depth > self::MAX_SECTION_DEPTH) {
			return $this->fail('invalid_path', 'This move would make the section nesting too deep.', ['targetParentUuid' => 'max_depth'], 422);
		}
		if (!$targetParent->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to add sections here.');
		}
		$sourceParent = $folder->getParent();
		$targetName = $folder->getName();
		if ($sourceParent->getId() !== $targetParent->getId()) {
			if ($targetParent->nodeExists($targetName)) {
				$targetName = $this->uniqueChildName($targetParent, $targetName);
			}
			try {
				$folder = $folder->move($targetParent->getPath() . '/' . $targetName);
			} catch (\Throwable $e) {
				return $this->fail('conflict', 'The section could not be moved. Please retry.', [], 409);
			}
		}
		$this->removeSectionFromParentOrder($sourceParent, $sectionUuid);
		$this->addSectionToParentOrder($targetParent, $targetMarkerName, $sectionUuid, $targetIndex);
		$this->activity?->notebookEvent($userId, (string)$found['notebookUuid'], 'section_moved', ['title' => $targetName], $notebook);
		return ['success' => true, 'sectionUuid' => $sectionUuid, 'targetParentUuid' => $targetParentUuid];
	}

	/** @return array<string,mixed> */
	public function adoptUnfiledPage(string $userId, string $pageUuid, string $notebookUuid, string $targetSectionUuid): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		$file = $found['file'];
		if (!$file->isDeletable()) {
			return $this->fail('read_only', 'You do not have permission to move this page.');
		}
		$targetFolder = null;
		$targetNotebook = null;
		$targetNotebookUuid = '';
		if ($targetSectionUuid !== '') {
			$target = $this->findSectionFolderInUser($userId, $targetSectionUuid);
			if ($target === null) {
				return $this->fail('not_found', 'Target section not found.');
			}
			$targetFolder = $target['folder'];
			$targetNotebook = $target['notebook'];
			$targetNotebookUuid = (string)$target['notebookUuid'];
		} else {
			if (!$this->isUuid($notebookUuid)) {
				return $this->fail('invalid_uuid', 'Choose a notebook or section.');
			}
			$targetNotebook = $this->findNotebookFolder($userId, $notebookUuid);
			if ($targetNotebook === null) {
				return $this->fail('not_found', 'Notebook not found.');
			}
			$targetFolder = $targetNotebook;
			$nbMarker = $this->readMarker($targetNotebook, self::BOOK_MARKER);
			$targetNotebookUuid = is_array($nbMarker) ? (string)($nbMarker['notebookUuid'] ?? '') : $notebookUuid;
		}
		if (!$targetFolder->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to add pages here.');
		}
		$targetName = $file->getName();
		if ($targetFolder->nodeExists($targetName)) {
			$targetName = $this->uniqueChildName($targetFolder, $targetName);
		}
		try {
			$moved = $file->move($targetFolder->getPath() . '/' . $targetName);
			if ($moved instanceof File) {
				$file = $moved;
			}
		} catch (\Throwable $e) {
			return $this->fail('conflict', 'The page could not be moved. Please retry.', [], 409);
		}
		if ($targetSectionUuid !== '') {
			$this->addPageToSectionOrder($targetFolder, $pageUuid, null);
		} else {
			$this->addPageToNotebookOrder($targetFolder, $pageUuid);
		}
		$doc = $this->readDocument($file);
		if ($doc !== null) {
			$this->index->indexPage($userId, $file, $pageUuid, $targetNotebookUuid, $targetSectionUuid, $doc);
		}
		return ['success' => true, 'pageUuid' => $pageUuid, 'notebookUuid' => $targetNotebookUuid, 'sectionUuid' => $targetSectionUuid];
	}

	/** @return array<string,mixed> */
	public function movePage(string $userId, string $pageUuid, string $targetSectionUuid, ?int $targetIndex = null): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		if (!$this->isUuid($targetSectionUuid)) {
			return $this->fail('invalid_uuid', 'Target section id is invalid.', ['targetSectionUuid' => 'uuid required'], 422);
		}
		$sourceFile = $found['file'];
		$sourceNotebook = $this->notebookFolderFor($sourceFile);
		if ($sourceNotebook === null) {
			return $this->fail('read_only', 'This page is outside a notebook and cannot be moved here.');
		}
		if (!$sourceFile->isDeletable()) {
			return $this->fail('read_only', 'You do not have permission to move this page.');
		}
		$target = $this->findSectionFolderInUser($userId, $targetSectionUuid);
		if ($target === null) {
			return $this->fail('not_found', 'Target section not found.');
		}
		$targetSection = $target['folder'];
		$targetNotebook = $target['notebook'];
		if (!$targetSection->isCreatable()) {
			return $this->fail('read_only', 'You do not have permission to add pages to this section.');
		}
		$sourceParent = $sourceFile->getParent();
		$targetName = $sourceFile->getName();
		if ($sourceParent->getId() !== $targetSection->getId() && $targetSection->nodeExists($targetName)) {
			$targetName = $this->uniqueChildName($targetSection, $targetName);
		}

		// Move page file first.
		try {
			if ($sourceParent->getId() !== $targetSection->getId()) {
				$movedNode = $sourceFile->move($targetSection->getPath() . '/' . $targetName);
				if ($movedNode instanceof File) {
					$sourceFile = $movedNode;
				}
			}
		} catch (\Throwable $e) {
			return $this->fail('conflict', 'The page could not be moved. Please retry.', [], 409);
		}

		// Cross-notebook attachment move (FM-06): carry .attachments/<pageUuid>.
		if ($sourceNotebook->getId() !== $targetNotebook->getId()) {
			try {
				$srcAttach = $sourceNotebook->get(self::ATTACHMENTS . '/' . $pageUuid);
				if ($srcAttach instanceof Folder) {
					$destAttachments = $this->ensureAttachmentsRoot($targetNotebook);
					$destPath = $destAttachments->getPath() . '/' . $pageUuid;
					if ($destAttachments->nodeExists($pageUuid)) {
						return $this->fail('conflict', 'The page attachments already exist in the target notebook.', [], 409);
					}
					$srcAttach->move($destPath);
				}
			} catch (NotFoundException $e) {
				// no attachments to move
			} catch (\Throwable $e) {
				$this->logger->error('MemoCheck: cross-notebook attachment move failed after page move', ['exception' => $e, 'pageUuid' => $pageUuid]);
				// Best-effort rollback of page move to avoid split-brain.
				try {
					if ($sourceParent->getId() !== $targetSection->getId()) {
						$sourceFile->move($sourceParent->getPath() . '/' . $targetName);
					}
				} catch (\Throwable $rollback) {
					$this->logger->error('MemoCheck: page move rollback also failed', ['exception' => $rollback, 'pageUuid' => $pageUuid]);
				}
				return $this->fail('conflict', 'The page could not be moved safely. Please retry.', [], 409);
			}
		}

		// Update pageOrder markers (best-effort ordering, marker is canonical).
		$this->removePageFromParentOrder($sourceParent, $pageUuid);
		$this->addPageToSectionOrder($targetSection, $pageUuid, $targetIndex);
		$this->index->indexPage($userId, $sourceFile, $pageUuid, (string)($target['notebookUuid'] ?? ''), $targetSectionUuid, $this->readDocument($sourceFile) ?? []);
		$this->activity?->pageEvent($userId, $pageUuid, 'page_moved', ['title' => $targetName], $targetNotebook);

		return [
			'success' => true,
			'pageUuid' => $pageUuid,
			'targetSectionUuid' => $targetSectionUuid,
			'targetNotebookUuid' => (string)($target['notebookUuid'] ?? ''),
		];
	}

	/** @return array<string,mixed> */
	public function deletePage(string $userId, string $pageUuid): array {
		$found = $this->findPageFile($userId, $pageUuid);
		if ($found === null) {
			return $this->fail('not_found', 'Page not found.');
		}
		$file = $found['file'];
		if (!$file->isDeletable()) {
			return $this->fail('read_only', 'You do not have permission to delete this page.');
		}
		// Remove embedded attachment dir (same notebook) before/with page delete.
		$nb = $this->notebookFolderFor($file);
		if ($nb instanceof Folder) {
			try {
				$attach = $nb->get(self::ATTACHMENTS . '/' . $pageUuid);
				if ($attach instanceof Folder && $attach->isDeletable()) {
					$attach->delete();
				}
			} catch (NotFoundException $e) {
				// no attachments
			} catch (\Throwable $e) {
				$this->logger->warning('MemoCheck: attachment folder cleanup failed on page delete', ['exception' => $e]);
			}
		}
		try {
			$file->delete();
		} catch (\Throwable $e) {
			return $this->fail('storage_full', 'The page could not be deleted.');
		}
		// Index rows are rebuildable; reindex cleans stale rows.
		$this->activity?->pageEvent($userId, $pageUuid, 'page_deleted', ['title' => $file->getName()], $nb instanceof Folder ? $nb : null);
		return ['success' => true, 'deleted' => true, 'pageUuid' => $pageUuid];
	}

	/** @param array<string,mixed> $data */
	private function writeMarker(Folder $folder, string $name, array $data): void {
		$json = json_encode($data, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
		try {
			$node = $folder->get($name);
			if ($node instanceof File) {
				$this->putContentCas($node, $json, null);
				return;
			}
		} catch (NotFoundException $e) {
			// create below
		}
		$attempts = 0;
		while (true) {
			try {
				$folder->newFile($name, $json);
				return;
			} catch (\OCP\Lock\LockedException $e) {
				if (++$attempts >= 30) {
					throw $e;
				}
				usleep(200000);
			}
		}
	}

	private function appendToOrder(Folder $folder, string $markerName, string $key, string $uuid): void {
		$marker = $this->readMarker($folder, $markerName);
		if ($marker === null) {
			return;
		}
		$order = is_array($marker[$key] ?? null) ? array_values(array_map('strval', $marker[$key])) : [];
		if (!in_array($uuid, $order, true)) {
			$order[] = $uuid;
			$marker[$key] = $order;
			$marker['updatedAt'] = $this->now();
			$this->writeMarker($folder, $markerName, $marker);
		}
	}

	private function putContentCas(File $file, string $content, ?string $baseEtag): void {
		// NC's DB locking provider is fail-fast (single attempt, no internal
		// wait): a reader's shared lock or a concurrent writer makes
		// putContent throw LockedException immediately. A held lock is not a
		// content change — the etag re-check below is the lost-update guard —
		// so retry before declaring a conflict. Uncontended writes never
		// sleep; only contended ones pay. The window must cover editor-load
		// reconcile bursts (observed ~4 s of shared locks across hundreds of
		// page files while the tree reconciles): 30 x 200 ms ≈ 6 s.
		$attempts = 0;
		while (true) {
			if ($baseEtag !== null && $baseEtag !== '' && $file->getEtag() !== $baseEtag) {
				throw new ConflictException();
			}
			try {
				$file->putContent($content);
				return;
			} catch (\OCP\Lock\LockedException $e) {
				if (++$attempts >= 30) {
					throw new ConflictException($e->getMessage(), 0, $e);
				}
				usleep(200000);
			}
		}
	}

	/** @return array{revision:int,syncGeneration:string} */
	private function revision(string $pageUuid): array {
		return $this->opLog->ensureRevision($pageUuid);
	}

	/** @return array<string,mixed> */
	private function newPageDocument(string $uuid, string $title, string $now, string $userId): array {
		$objUuid = $this->uuid();
		$textObject = Mmd1::createObject('text', $objUuid, $now, $userId, [
			'blockId' => $this->blockId(),
			'x' => 40, 'y' => 40, 'w' => 560, 'h' => 140, 'z' => 1,
		]);
		$textObject['data']['blocks'] = [
			['blockId' => $this->blockId(), 'kind' => 'heading1', 'indent' => 0, 'runs' => [['text' => $title, 'marks' => ['bold' => true]]]],
			['blockId' => $this->blockId(), 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => $this->l10n()->t('Start writing here.'), 'marks' => []]]],
		];
		return Mmd1::normalizeDocument([
			'format' => Mmd1::FORMAT,
			'version' => Mmd1::VERSION,
			'page' => [
				'uuid' => $uuid,
				'title' => $title,
				'createdAt' => $now,
				'updatedAt' => $now,
				'tags' => [],
				'properties' => [],
				'canvas' => ['background' => 'blank'],
				'objects' => [$textObject],
			],
		]);
	}

	/**
	 * DD-04: materialize a recipe-pack template doc on demand — never written
	 * to disk, so localization always follows the current user's language.
	 *
	 * @return array<string,mixed>|null
	 */
	private function builtinTemplateDoc(string $templateUuid, string $userId): ?array {
		$l = $this->l10n();
		$blocks = function (array $defs): array {
			$out = [];
			foreach ($defs as $d) {
				$out[] = ['blockId' => $this->blockId(), 'kind' => $d[0], 'indent' => $d[2] ?? 0, 'runs' => [['text' => $d[1], 'marks' => []]]];
			}
			return $out;
		};
		$items = function (array $defs): array {
			$out = [];
			foreach ($defs as $d) {
				$out[] = ['blockId' => $this->blockId(), 'indent' => 0, 'checked' => false, 'runs' => [['text' => $d, 'marks' => []]]];
			}
			return $out;
		};
		$mk = function (array $blockDefs, ?array $checklistItems = null) use ($blocks, $items, $userId): array {
			$now = $this->now();
			$objects = [];
			$text = Mmd1::createObject('text', $this->uuid(), $now, $userId, ['x' => 40, 'y' => 40, 'w' => 560, 'h' => 320, 'z' => 1]);
			$text['data']['blocks'] = $blocks($blockDefs);
			$objects[] = $text;
			if ($checklistItems !== null) {
				$cl = Mmd1::createObject('checklist', $this->uuid(), $now, $userId, ['x' => 40, 'y' => 380, 'w' => 560, 'h' => 160, 'z' => 2]);
				$cl['data']['items'] = $items($checklistItems);
				$objects[] = $cl;
			}
			return Mmd1::normalizeDocument([
				'format' => Mmd1::FORMAT,
				'version' => Mmd1::VERSION,
				'page' => [
					'uuid' => $templateUuid,
					'title' => '',
					'createdAt' => $now,
					'updatedAt' => $now,
					'tags' => [],
					'properties' => [],
					'canvas' => ['background' => 'blank'],
					'objects' => $objects,
				],
			]);
		};
		switch ($templateUuid) {
			case 'builtin:meeting':
				return $mk([
					['heading1', '{{title}}'],
					['paragraph', '{{date}} · {{time}} · {{user}}'],
					['heading2', $l->t('Agenda')],
					['bulletItem', ''],
					['heading2', $l->t('Decisions')],
					['bulletItem', ''],
					['heading2', $l->t('Action items')],
				], ['']);
			case 'builtin:project-brief':
				return $mk([
					['heading1', '{{title}}'],
					['paragraph', $l->t('Prepared by {{user}} on {{date}}')],
					['heading2', $l->t('Goal')],
					['paragraph', ''],
					['heading2', $l->t('Scope')],
					['bulletItem', ''],
					['heading2', $l->t('Risks')],
					['bulletItem', ''],
					['heading2', $l->t('Links')],
					['bulletItem', ''],
				]);
			case 'builtin:one-on-one':
				return $mk([
					['heading1', '{{title}}'],
					['paragraph', '{{date}} · {{user}}'],
					['heading2', $l->t('Talking points')],
					['bulletItem', ''],
					['heading2', $l->t('Actions')],
					['paragraph', $l->t('Tip: set a due date in the page properties so follow-ups show up in Upcoming.')],
				], ['']);
			default:
				return null;
		}
	}

	private function pageFilename(string $title): string {
		$name = $this->safeName($title, $this->l10n()->t('Untitled'));
		return $name . '.mmpage';
	}

	private function safeName(string $name, string $fallback): string {
		$name = \Normalizer::normalize(trim($name), \Normalizer::FORM_C) ?: trim($name);
		$name = (string)preg_replace(self::FORBIDDEN_NAME, '-', $name);
		$name = trim($name, " .\t\n\r\0\x0B");
		if ($name === '') {
			$name = $fallback;
		}
		return $this->limitBytes($name, 110);
	}

	private function cleanTitle(string $title): string {
		$title = \Normalizer::normalize(trim($title), \Normalizer::FORM_C) ?: trim($title);
		$title = (string)preg_replace('/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/u', '', $title);
		if (mb_strlen($title) > self::MAX_TITLE) {
			return '';
		}
		return $title;
	}

	private function uniqueChildName(Folder $folder, string $name): string {
		$candidate = $name;
		$dot = strrpos($name, '.');
		$base = $dot !== false ? substr($name, 0, $dot) : $name;
		$ext = $dot !== false ? substr($name, $dot) : '';
		$i = 2;
		while ($folder->nodeExists($candidate)) {
			$candidate = $this->limitBytes($base, 120 - strlen($ext) - strlen(' (' . $i . ')')) . ' (' . $i . ')' . $ext;
			$i++;
		}
		return $candidate;
	}

	private function limitBytes(string $value, int $maxBytes): string {
		if (strlen($value) <= $maxBytes) {
			return $value;
		}
		return rtrim(mb_strcut($value, 0, $maxBytes, 'UTF-8'), " .\t\n");
	}

	private function relativePath(File $file): string {
		$path = $file->getPath();
		$pos = strpos($path, '/files/');
		return $pos === false ? $file->getName() : substr($path, $pos + 7);
	}

	private function blockId(): string {
		return 'b' . bin2hex(random_bytes(8));
	}

	private function uuid(): string {
		$data = random_bytes(16);
		$data[6] = chr((ord($data[6]) & 0x0f) | 0x40);
		$data[8] = chr((ord($data[8]) & 0x3f) | 0x80);
		return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($data), 4));
	}

	private function isUuid(string $value): bool {
		return (bool)preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i', $value);
	}

	private function now(): string {
		return gmdate('Y-m-d\TH:i:s\Z');
	}

	/**
	 * Canonical error envelope from FM-01.
	 *
	 * @param array<string,string> $fields
	 * @param array<string,mixed> $extra
	 * @return array<string,mixed>
	 */
	private function fail(string $error, string $message, array $fields = [], int $status = 0, array $extra = []): array {
		if ($status <= 0) {
			$status = match ($error) {
				'not_found' => 404,
				'read_only' => 403,
				'conflict', 'index_stale' => 409,
				'precondition_failed' => 412,
				'storage_full' => 507,
				'invalid_title', 'invalid_uuid', 'invalid_path', 'invalid_document', 'invalid_file_type', 'invalid_file' => 422,
				'snapshot_unavailable', 'confirmation_required' => 409,
				default => 400,
			};
		}
		return array_merge([
			'success' => false,
			'error' => $error,
			'message' => $message,
			'fields' => (object)$fields,
			'_status' => $status,
		], $extra);
	}

	/** @param array<int,mixed> $runs */
	private function runsToText(array $runs): string {
		$out = '';
		foreach ($runs as $r) {
			if (is_array($r)) {
				$out .= (string)($r['text'] ?? '');
			}
		}
		return $out;
	}

	/**
	 * Resolve an audio object's embedded attachment to its Files node id
	 * for TaskProcessing AudioToText input (FM-15). Uniform failure:
	 * non-audio object, missing attachment or unreadable file all throw
	 * InvalidArgumentException — no existence leak to the caller.
	 */
	public function audioFileIdForObject(string $userId, string $pageUuid, string $objectUuid): int {
		$page = $this->getPage($userId, $pageUuid);
		$doc = $page['page']['document'] ?? null;
		$obj = null;
		if (is_array($doc)) {
			foreach ($doc['page']['objects'] ?? [] as $o) {
				if (($o['uuid'] ?? '') === $objectUuid && empty($o['deleted'])) {
					$obj = $o;
					break;
				}
			}
		}
		$attachmentId = (string)(($obj['data'] ?? [])['embeddedAttachmentId'] ?? ($obj['data'] ?? [])['attachmentId'] ?? '');
		if (($obj['type'] ?? '') !== 'audio' || $attachmentId === '') {
			throw new \InvalidArgumentException('not_an_audio_object');
		}
		$att = $this->getAttachment($userId, $pageUuid, $attachmentId);
		if ($att === null || !str_starts_with((string)$att['mime'], 'audio/')) {
			throw new \InvalidArgumentException('attachment_unavailable');
		}
		return (int)$att['file']->getId();
	}
}
