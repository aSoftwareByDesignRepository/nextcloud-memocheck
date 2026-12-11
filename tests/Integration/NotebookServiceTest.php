<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Integration;

use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\OpLogService;
use OCA\MemoCheck\Service\SnapshotService;
use OCP\Files\IRootFolder;
use OCP\Server;
use PHPUnit\Framework\TestCase;

/**
 * Integration proof against a booted Nextcloud server (SPEC §FM-01/06/07/10/14).
 *
 * Run inside the container:
 *   docker compose exec -T -u www-data nextcloud \
 *     php /var/www/html/custom_apps/memocheck/vendor/bin/phpunit --testsuite integration
 *
 * The test creates a timestamped notebook in the admin user's Files and removes
 * it afterwards; it never touches unrelated notebooks.
 */
final class NotebookServiceTest extends TestCase {
	private const UID = 'admin';

	private NotebookService $svc;
	private string $stamp;
	private ?string $notebookPath = null;
	private ?string $attachmentTmp = null;
	private ?string $linkedFilePath = null;

	private function uuid(): string {
		$data = random_bytes(16);
		$data[6] = chr((ord($data[6]) & 0x0f) | 0x40);
		$data[8] = chr((ord($data[8]) & 0x3f) | 0x80);
		return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($data), 4));
	}

	protected function setUp(): void {
		$this->svc = Server::get(NotebookService::class);
		$this->stamp = gmdate('YmdHis') . '-' . bin2hex(random_bytes(3));
	}

	protected function tearDown(): void {
		if ($this->attachmentTmp !== null && is_file($this->attachmentTmp)) {
			@unlink($this->attachmentTmp);
		}
		if ($this->linkedFilePath !== null) {
			try {
				$userFolder = Server::get(IRootFolder::class)->getUserFolder(self::UID);
				$userFolder->get($this->linkedFilePath)->delete();
			} catch (\Throwable) {
				// Best-effort cleanup.
			}
		}
		if ($this->notebookPath !== null) {
			try {
				$userFolder = Server::get(IRootFolder::class)->getUserFolder(self::UID);
				$node = $userFolder->get('MemoCheck/' . $this->notebookPath);
				$node->delete();
			} catch (\Throwable) {
				// Best-effort cleanup; a leftover timestamped notebook is harmless.
			}
		}
	}

	public function testInvalidTitleReturnsCanonicalError(): void {
		$r = $this->svc->createNotebook(self::UID, '   ');
		self::assertFalse($r['success']);
		self::assertSame('invalid_title', $r['error']);
		self::assertSame(422, $r['_status']);
	}

	public function testFileNativeLifecycleOperationsAndRepairs(): void {
		$title = 'PHPUnit ' . $this->stamp;
		$r = $this->svc->createNotebook(self::UID, $title, 'second-brain');
		self::assertTrue($r['success'], json_encode($r));
		$nb = $r['notebook'];
		$this->notebookPath = $nb['path'];
		self::assertNotEmpty($nb['startPageUuid'], 'second-brain blueprint curates a start page');

		$sections = $this->svc->listSections(self::UID, $nb['uuid']);
		self::assertNotEmpty($sections);
		$section = $sections[0];

		$created = $this->svc->createPageInSection(self::UID, $section['uuid'], 'Page ' . $this->stamp);
		self::assertTrue($created['success'], json_encode($created));
		$pageUuid = $created['page']['uuid'];

		$opened = $this->svc->getPage(self::UID, $pageUuid);
		self::assertTrue($opened['success']);
		self::assertSame('mmpage', $opened['page']['document']['format']);
		$text = null;
		foreach ($opened['page']['document']['page']['objects'] as $obj) {
			if (($obj['type'] ?? '') === 'text' && empty($obj['deleted'])) {
				$text = $obj;
				break;
			}
		}
		self::assertNotNull($text, 'new page has a starter text object');

		$marker = 'phpunit marker ' . $this->stamp;
		$batch = [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 0,
			'ops' => [
				['opUuid' => $this->uuid(), 'type' => 'page_meta_update', 'tags' => ['PHPUnit', 'Proof'], 'properties' => ['type' => 'integration']],
				['opUuid' => $this->uuid(), 'type' => 'text_blocks_upsert', 'objectUuid' => $text['uuid'], 'blocks' => [[
					'blockId' => $text['data']['blocks'][1]['blockId'],
					'kind' => 'paragraph',
					'indent' => 0,
					'runs' => [['text' => $marker, 'marks' => []]],
				]]],
			],
		];
		$applied = $this->svc->applyOperations(self::UID, $pageUuid, $batch);
		self::assertTrue($applied['success'], json_encode($applied));
		self::assertSame(1, $applied['revision']);
		self::assertSame(2, $applied['applied']);

		$replay = $this->svc->applyOperations(self::UID, $pageUuid, $batch);
		self::assertTrue($replay['success']);
		self::assertSame(1, $replay['revision'], 'batch replay must be exactly-once');

		$staleBatchUuid = $this->uuid();
		$staleOpUuid = $this->uuid();
		$staleBatch = [
			'batchUuid' => $staleBatchUuid,
			'baseRevision' => 0,
			'ops' => [['opUuid' => $staleOpUuid, 'type' => 'page_meta_update', 'title' => 'merged title']],
		];
		$stale = $this->svc->applyOperations(self::UID, $pageUuid, $staleBatch);
		self::assertTrue($stale['success'], json_encode($stale));
		self::assertTrue($stale['merged'] ?? false, 'reconstructable stale base merges instead of discarding');
		self::assertSame('merged title', json_decode($stale['canonical'], true)['page']['title']);
		$staleReplay = $this->svc->applyOperations(self::UID, $pageUuid, $staleBatch);
		self::assertSame($stale['revision'], $staleReplay['revision'], 'stale merge batch is exactly-once');

		$search = $this->svc->search(self::UID, $marker);
		self::assertNotEmpty(array_filter($search, static fn(array $row): bool => ($row['uuid'] ?? null) === $pageUuid));

		$missing = $this->svc->getPage(self::UID, '00000000-0000-4000-8000-000000000000');
		self::assertFalse($missing['success']);
		self::assertSame('not_found', $missing['error']);
		self::assertSame(404, $missing['_status']);
	}

	public function testAttachmentUploadReadAndRejection(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Attach ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$sections = $this->svc->listSections(self::UID, $nb['notebook']['uuid']);
		self::assertSame([], $sections, 'blank blueprint starts without sections');
		$page = $this->svc->createPage(self::UID, $nb['notebook']['uuid'], '', 'Attach page');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$this->attachmentTmp = (string)tempnam(sys_get_temp_dir(), 'mmcatt');
		file_put_contents($this->attachmentTmp, 'hello attachment ' . $this->stamp);
		$upload = [
			'name' => 'proof.txt',
			'type' => 'text/plain',
			'tmp_name' => $this->attachmentTmp,
			'error' => UPLOAD_ERR_OK,
			// Deliberately wrong client size: the server must use the real file size.
			'size' => 1,
		];
		$up = $this->svc->uploadAttachment(self::UID, $pageUuid, $upload);
		self::assertTrue($up['success'], json_encode($up));
		self::assertGreaterThan(1, $up['attachment']['sizeBytes']);

		$read = $this->svc->getAttachment(self::UID, $pageUuid, $up['attachment']['attachmentId']);
		self::assertNotNull($read);
		self::assertStringContainsString('hello attachment ' . $this->stamp, $read['file']->getContent());
		self::assertSame('text/plain', $read['mime']);
		// Content-Length source of truth: stream-fstat size must equal the
		// real byte count even though the client lied about size=1 above,
		// and the write path must have repaired the filecache size
		// (stream-written nodes otherwise sit at 0, which used to emit
		// Content-Length: 0 and blank every uploaded photo).
		$realSize = (int)filesize($this->attachmentTmp);
		self::assertSame($realSize, $read['size']);
		self::assertSame($realSize, (int)$read['file']->getSize());

		$bad = $this->svc->uploadAttachment(self::UID, $pageUuid, [
			'name' => 'evil.php',
			'type' => 'text/plain',
			'tmp_name' => $this->attachmentTmp,
			'error' => UPLOAD_ERR_OK,
			'size' => 10,
		]);
		self::assertFalse($bad['success']);
		self::assertSame('invalid_file_type', $bad['error']);
		self::assertSame(422, $bad['_status']);
	}

	public function testLinkOriginalFileAccessAndRevocation(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Link ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$page = $this->svc->createPage(self::UID, $nb['notebook']['uuid'], '', 'Link page');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$userFolder = Server::get(IRootFolder::class)->getUserFolder(self::UID);
		$this->linkedFilePath = 'mmc-linked-' . $this->stamp . '.txt';
		$file = $userFolder->newFile($this->linkedFilePath, 'linked payload ' . $this->stamp);
		$fileId = (int)$file->getId();

		$linked = $this->svc->linkFile(self::UID, $pageUuid, $fileId);
		self::assertTrue($linked['success'], json_encode($linked));
		$object = $linked['object'];
		self::assertSame('file', $object['type']);
		self::assertSame($fileId, $object['data']['linkedFileId']);
		self::assertSame($this->linkedFilePath, $object['data']['displayName']);

		$available = $this->svc->getFileLink(self::UID, $pageUuid, $object['uuid']);
		self::assertTrue($available['success']);
		self::assertTrue($available['available']);
		self::assertSame($fileId, $available['fileId']);
		self::assertSame($this->linkedFilePath, $available['displayName']);

		// Bind a second Files original to the existing object (attachment_bind link).
		$this->linkedFilePath = 'mmc-linked-2-' . $this->stamp . '.txt';
		$file2 = $userFolder->newFile($this->linkedFilePath, 'second payload');
		$rebound = $this->svc->linkFile(self::UID, $pageUuid, (int)$file2->getId(), (string)$object['uuid']);
		self::assertTrue($rebound['success'], json_encode($rebound));
		self::assertSame($object['uuid'], $rebound['objectUuid']);
		self::assertSame($this->linkedFilePath, $rebound['object']['data']['displayName']);

		// The first original is no longer referenced; clean it up.
		$userFolder->get('mmc-linked-' . $this->stamp . '.txt')->delete();

		// Revocation: deleting the original must produce an unavailable card
		// without leaking the old name/mime/size snapshot.
		$file2->delete();
		$gone = $this->svc->getFileLink(self::UID, $pageUuid, (string)$object['uuid']);
		self::assertTrue($gone['success']);
		self::assertFalse($gone['available']);
		self::assertSame('unavailable', $gone['reason']);
		self::assertArrayNotHasKey('displayName', $gone);
		self::assertArrayNotHasKey('mime', $gone);
		self::assertArrayNotHasKey('sizeBytes', $gone);
	}

	/** @return array{pageUuid:string,text:array<string,mixed>} */
	private function newProofPage(string $title): array {
		$nb = $this->svc->createNotebook(self::UID, $title . ' ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$sections = $this->svc->listSections(self::UID, $nb['notebook']['uuid']);
		$sectionUuid = $sections[0]['uuid'] ?? '';
		if ($sectionUuid === '') {
			$createdSection = $this->svc->createSection(self::UID, $nb['notebook']['uuid'], '', 'Pages');
			self::assertTrue($createdSection['success'], json_encode($createdSection));
			$sectionUuid = $createdSection['section']['uuid'];
		}
		$page = $this->svc->createPageInSection(self::UID, $sectionUuid, $title);
		self::assertTrue($page['success'], json_encode($page));
		$opened = $this->svc->getPage(self::UID, $page['page']['uuid']);
		self::assertTrue($opened['success'], json_encode($opened));
		$text = null;
		foreach (($opened['page']['document']['page']['objects'] ?? []) as $obj) {
			if (($obj['type'] ?? '') === 'text' && empty($obj['deleted'])) {
				$text = $obj;
				break;
			}
		}
		self::assertNotNull($text);
		return ['pageUuid' => $page['page']['uuid'], 'text' => $text];
	}

	public function testStaleDisjointMergeSameBlockConflictAndOperationPull(): void {
		$proof = $this->newProofPage('FM07 merge');
		$pageUuid = $proof['pageUuid'];
		$text = $proof['text'];
		$blockA = (string)$text['data']['blocks'][0]['blockId'];
		$blockB = (string)$text['data']['blocks'][1]['blockId'];
		$objectUuid = (string)$text['uuid'];
		$block = static fn(string $blockId, string $value): array => [
			'blockId' => $blockId,
			'kind' => 'paragraph',
			'indent' => 0,
			'runs' => [['text' => $value, 'marks' => []]],
		];

		$first = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 0,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'text_blocks_upsert', 'objectUuid' => $objectUuid, 'blocks' => [$block($blockA, 'device A')]]],
		]);
		self::assertTrue($first['success'], json_encode($first));
		self::assertSame(1, $first['revision']);

		$staleDisjoint = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 0,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'text_blocks_upsert', 'objectUuid' => $objectUuid, 'blocks' => [$block($blockB, 'device B')]]],
		]);
		self::assertTrue($staleDisjoint['success'], json_encode($staleDisjoint));
		self::assertTrue($staleDisjoint['merged'] ?? false);
		self::assertSame(2, $staleDisjoint['revision']);
		self::assertSame([], $staleDisjoint['conflicts']);
		$doc = json_decode($staleDisjoint['canonical'], true);
		$blocks = $doc['page']['objects'][0]['data']['blocks'];
		self::assertSame('device A', $blocks[0]['runs'][0]['text']);
		self::assertSame('device B', $blocks[1]['runs'][0]['text']);

		$staleOverlap = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 0,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'text_blocks_upsert', 'objectUuid' => $objectUuid, 'blocks' => [$block($blockA, 'device C')]]],
		]);
		self::assertTrue($staleOverlap['success'], json_encode($staleOverlap));
		self::assertTrue($staleOverlap['merged'] ?? false);
		self::assertSame(3, $staleOverlap['revision']);
		self::assertCount(1, $staleOverlap['conflicts']);
		self::assertSame('overlapping_edit', $staleOverlap['conflicts'][0]['reason']);
		$doc = json_decode($staleOverlap['canonical'], true);
		self::assertSame('device A', $doc['page']['objects'][0]['data']['blocks'][0]['runs'][0]['text']);
		$copy = null;
		foreach ($doc['page']['objects'] as $obj) {
			if (($obj['conflictOf'] ?? null) === $objectUuid) {
				$copy = $obj;
				break;
			}
		}
		self::assertNotNull($copy);
		self::assertSame('device C', $copy['data']['blocks'][0]['runs'][0]['text']);

		$ops = $this->svc->listOperations(self::UID, $pageUuid, 0, 100);
		self::assertTrue($ops['success']);
		self::assertCount(3, $ops['ops']);
		self::assertSame([1, 2, 3], array_map(static fn(array $op): int => (int)$op['resultRevision'], $ops['ops']));
		self::assertGreaterThan(0, (int)$ops['cursor']);
		$tail = $this->svc->listOperations(self::UID, $pageUuid, (int)$ops['cursor'], 100);
		self::assertSame([], $tail['ops']);
		$wrongGeneration = $this->svc->listOperations(self::UID, $pageUuid, 0, 100, 'not-the-generation');
		self::assertTrue($wrongGeneration['generationChanged']);
		self::assertSame([], $wrongGeneration['ops']);
	}

	public function testDeleteWinsOverStaleEditAndSnapshotRestore(): void {
		$proof = $this->newProofPage('FM07 restore');
		$pageUuid = $proof['pageUuid'];
		$text = $proof['text'];
		$objectUuid = (string)$text['uuid'];

		$first = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 0,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'page_meta_update', 'tags' => ['restore-proof']]],
		]);
		self::assertTrue($first['success'], json_encode($first));
		self::assertSame(1, $first['revision']);

		// Snapshot the current state directly so version history has a retained
		// rollback point distinct from the genesis snapshot.
		$snapshots = Server::get(SnapshotService::class);
		$opened = $this->svc->getPage(self::UID, $pageUuid);
		$currentCanonical = \OCA\MemoCheck\Document\Mmd1::canonicalizeDocument($opened['page']['document']);
		$snapshotId = $snapshots->writeSnapshot($pageUuid, 1, $currentCanonical, self::UID);
		self::assertNotNull($snapshotId);

		$second = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 1,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'page_meta_update', 'tags' => ['after-snapshot']]],
		]);
		self::assertTrue($second['success'], json_encode($second));
		self::assertSame(2, $second['revision']);

		$noConfirm = $this->svc->restoreSnapshot(self::UID, $pageUuid, (int)$snapshotId, false);
		self::assertFalse($noConfirm['success']);
		self::assertSame('confirmation_required', $noConfirm['error']);
		self::assertSame(422, $noConfirm['_status']);

		$restored = $this->svc->restoreSnapshot(self::UID, $pageUuid, (int)$snapshotId, true);
		self::assertTrue($restored['success'], json_encode($restored));
		self::assertSame(3, $restored['revision']);
		self::assertSame($currentCanonical, $restored['canonical']);
		self::assertNotNull($restored['preRestoreSnapshotId']);
		$versions = $this->svc->listVersions(self::UID, $pageUuid, 0, 50);
		self::assertTrue($versions['success']);
		$revisions = array_map(static fn(array $v): int => (int)$v['revision'], $versions['versions']);
		self::assertContains(1, $revisions);
		self::assertContains(2, $revisions, 'pre-restore state becomes a snapshot');
		self::assertContains(3, $revisions, 'restored state is snapshotted');

		$opened = $this->svc->getPage(self::UID, $pageUuid);
		self::assertSame($currentCanonical, \OCA\MemoCheck\Document\Mmd1::canonicalizeDocument($opened['page']['document']));

		// Delete vs stale edit: delete wins, edited content survives as a copy.
		$deleted = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 3,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'object_delete', 'objectUuid' => $objectUuid]],
		]);
		self::assertTrue($deleted['success'], json_encode($deleted));
		$staleEdit = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 3,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'object_payload_update', 'objectUuid' => $objectUuid, 'data' => ['blocks' => [['blockId' => 'stale-block', 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => 'stale edit', 'marks' => []]]]]]]],
		]);
		self::assertTrue($staleEdit['success'], json_encode($staleEdit));
		self::assertTrue($staleEdit['merged'] ?? false);
		self::assertSame('delete_wins', $staleEdit['conflicts'][0]['reason']);
		$doc = json_decode($staleEdit['canonical'], true);
		$original = null;
		$copy = null;
		foreach ($doc['page']['objects'] as $obj) {
			if (($obj['uuid'] ?? '') === $objectUuid) {
				$original = $obj;
			}
			if (($obj['conflictOf'] ?? null) === $objectUuid) {
				$copy = $obj;
			}
		}
		self::assertNotNull($original);
		self::assertTrue($original['deleted']);
		self::assertNotNull($copy);
		self::assertSame('stale edit', $copy['data']['blocks'][0]['runs'][0]['text']);
	}

	public function testUnreconstructableBasePreservesIncomingContentAsConflictCopy(): void {
		$proof = $this->newProofPage('FM07 quarantine');
		$pageUuid = $proof['pageUuid'];
		$text = $proof['text'];
		$objectUuid = (string)$text['uuid'];

		$first = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 0,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'page_meta_update', 'tags' => ['quarantine-proof']]],
		]);
		self::assertTrue($first['success'], json_encode($first));

		// Simulate retention pruning: drop all snapshot metadata so revision 0 is
		// no longer reconstructable, then send a stale overlapping edit.
		$opLog = Server::get(OpLogService::class);
		foreach ($opLog->allSnapshots($pageUuid) as $row) {
			$opLog->deleteSnapshot((int)$row['id']);
		}
		self::assertNull($opLog->nearestSnapshot($pageUuid, 0));

		$stale = $this->svc->applyOperations(self::UID, $pageUuid, [
			'batchUuid' => $this->uuid(),
			'baseRevision' => 0,
			'ops' => [['opUuid' => $this->uuid(), 'type' => 'object_payload_update', 'objectUuid' => $objectUuid, 'data' => ['blocks' => [['blockId' => 'quarantine-block', 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => 'quarantined edit', 'marks' => []]]]]]]],
		]);
		self::assertTrue($stale['success'], json_encode($stale));
		self::assertTrue($stale['unreconstructableBase'] ?? false);
		self::assertSame('unreconstructable_base', $stale['conflicts'][0]['reason']);
		$doc = json_decode($stale['canonical'], true);
		$copy = null;
		foreach ($doc['page']['objects'] as $obj) {
			if (($obj['conflictOf'] ?? null) === $objectUuid) {
				$copy = $obj;
				break;
			}
		}
		self::assertNotNull($copy);
		self::assertSame('quarantined edit', $copy['data']['blocks'][0]['runs'][0]['text']);
	}

	public function testAttachmentUploadIsIdempotentForClientAttachmentUuid(): void {
		$nb = $this->svc->createNotebook(self::UID, 'AttachIdem ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$page = $this->svc->createPage(self::UID, $nb['notebook']['uuid'], '', 'Attach page');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$this->attachmentTmp = (string)tempnam(sys_get_temp_dir(), 'mmcatt');
		file_put_contents($this->attachmentTmp, 'idempotent attachment ' . $this->stamp);
		$clientAttachmentUuid = $this->uuid();
		$upload = [
			'name' => 'proof.txt',
			'type' => 'text/plain',
			'tmp_name' => $this->attachmentTmp,
			'error' => UPLOAD_ERR_OK,
			'size' => 999, // wrong on purpose; server must use real size
		];
		$first = $this->svc->uploadAttachment(self::UID, $pageUuid, $upload, $clientAttachmentUuid);
		self::assertTrue($first['success'], json_encode($first));
		self::assertSame($clientAttachmentUuid, $first['attachment']['attachmentId']);
		self::assertSame(strlen('idempotent attachment ' . $this->stamp), $first['attachment']['sizeBytes']);

		$second = $this->svc->uploadAttachment(self::UID, $pageUuid, $upload, $clientAttachmentUuid);
		self::assertTrue($second['success'], json_encode($second));
		self::assertSame($clientAttachmentUuid, $second['attachment']['attachmentId']);
		self::assertTrue((bool)($second['idempotentReplay'] ?? false), 'same clientAttachmentUuid must replay idempotently');

		$read = $this->svc->getAttachment(self::UID, $pageUuid, $clientAttachmentUuid);
		self::assertNotNull($read);
		self::assertStringContainsString('idempotent attachment ' . $this->stamp, $read['file']->getContent());
	}

	public function testRenameNotebookAndDeletePage(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Rename ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$notebookUuid = $nb['notebook']['uuid'];

		$renamed = $this->svc->renameNotebook(self::UID, $notebookUuid, 'Renamed ' . $this->stamp);
		self::assertTrue($renamed['success'], json_encode($renamed));
		self::assertSame('Renamed ' . $this->stamp, $renamed['notebook']['title']);

		$listed = $this->svc->listNotebooks(self::UID);
		$found = null;
		foreach ($listed as $n) {
			if (($n['uuid'] ?? '') === $notebookUuid) { $found = $n; break; }
		}
		self::assertNotNull($found, 'renamed notebook must still be listed');
		self::assertSame('Renamed ' . $this->stamp, $found['title']);

		$page = $this->svc->createPage(self::UID, $notebookUuid, '', 'Delete me');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$del = $this->svc->deletePage(self::UID, $pageUuid);
		self::assertTrue($del['success'], json_encode($del));
		self::assertTrue($del['deleted']);

		$after = $this->svc->getPage(self::UID, $pageUuid);
		self::assertFalse($after['success']);
		self::assertSame('not_found', $after['error']);
	}

	/** WB-05: colour/icon persist on the marker, validate, and restyle
	 *  without a title change; legacy notebooks read as none/empty. */
	public function testNotebookColorAndIcon(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Style ' . $this->stamp, 'blank', 'purple', 'trophy');
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$notebookUuid = $nb['notebook']['uuid'];
		self::assertSame('purple', $nb['notebook']['color']);
		self::assertSame('trophy', $nb['notebook']['icon']);

		$badColor = $this->svc->createNotebook(self::UID, 'StyleBad ' . $this->stamp, 'blank', 'chartreuse');
		self::assertFalse($badColor['success']);
		self::assertSame('invalid_color', $badColor['error']);

		$badIcon = $this->svc->createNotebook(self::UID, 'StyleBad ' . $this->stamp, 'blank', 'none', 'no-such-icon');
		self::assertFalse($badIcon['success']);
		self::assertSame('invalid_icon', $badIcon['error']);

		// Restyle only (no title) — the WB-05 picker path.
		$styled = $this->svc->renameNotebook(self::UID, $notebookUuid, '', 'green', 'library');
		self::assertTrue($styled['success'], json_encode($styled));
		self::assertSame('green', $styled['notebook']['color']);
		self::assertSame('library', $styled['notebook']['icon']);
		self::assertSame('Style ' . $this->stamp, $styled['notebook']['title']);

		$listed = $this->svc->listNotebooks(self::UID);
		$found = null;
		foreach ($listed as $n) {
			if (($n['uuid'] ?? '') === $notebookUuid) { $found = $n; break; }
		}
		self::assertNotNull($found);
		self::assertSame('green', $found['color']);
		self::assertSame('library', $found['icon']);

		// Clearing returns to the omitted-default (legacy) form.
		$cleared = $this->svc->renameNotebook(self::UID, $notebookUuid, '', 'none', '');
		self::assertTrue($cleared['success'], json_encode($cleared));
		self::assertSame('none', $cleared['notebook']['color']);
		self::assertSame('', $cleared['notebook']['icon']);

		// Legacy absent-key marker must list as 'none' (not '') — regression:
		// the row cast a missing key to '' before the ?? 'none' guard (found
		// by the 2026-12-11 companion-parity audit via bootstrap rows).
		$listedAfterClear = $this->svc->listNotebooks(self::UID);
		$foundAfterClear = null;
		foreach ($listedAfterClear as $n) {
			if (($n['uuid'] ?? '') === $notebookUuid) { $foundAfterClear = $n; break; }
		}
		self::assertNotNull($foundAfterClear);
		self::assertSame('none', $foundAfterClear['color']);
		self::assertSame('', $foundAfterClear['icon']);

		// No-field update keeps the pre-WB-05 contract: title required.
		$empty = $this->svc->renameNotebook(self::UID, $notebookUuid, '');
		self::assertFalse($empty['success']);
		self::assertSame('invalid_title', $empty['error']);
	}

	public function testRenamePageUpdatesTitle(): void {
		$nb = $this->svc->createNotebook(self::UID, 'PageRename ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$page = $this->svc->createPage(self::UID, $nb['notebook']['uuid'], '', 'Old title');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$renamed = $this->svc->renamePage(self::UID, $pageUuid, 'New title');
		self::assertTrue($renamed['success'], json_encode($renamed));
		self::assertSame('New title', $renamed['title']);

		$opened = $this->svc->getPage(self::UID, $pageUuid);
		self::assertTrue($opened['success']);
		self::assertSame('New title', $opened['page']['document']['page']['title']);
	}

	public function testMovePageAcrossNotebooksMovesAttachments(): void {
		$nb1 = $this->svc->createNotebook(self::UID, 'MoveA ' . $this->stamp);
		self::assertTrue($nb1['success'], json_encode($nb1));
		$nb2 = $this->svc->createNotebook(self::UID, 'MoveB ' . $this->stamp);
		self::assertTrue($nb2['success'], json_encode($nb2));
		$this->notebookPath = $nb1['notebook']['path']; // cleaned by tearDown; nb2 cleaned manually

		$sec1 = $this->svc->createSection(self::UID, $nb1['notebook']['uuid'], '', 'S1');
		$sec2 = $this->svc->createSection(self::UID, $nb2['notebook']['uuid'], '', 'S2');
		self::assertTrue($sec1['success'], json_encode($sec1));
		self::assertTrue($sec2['success'], json_encode($sec2));

		$page = $this->svc->createPageInSection(self::UID, $sec1['section']['uuid'], 'Movable');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$this->attachmentTmp = (string)tempnam(sys_get_temp_dir(), 'mmcatt');
		file_put_contents($this->attachmentTmp, 'attachment moves ' . $this->stamp);
		$up = $this->svc->uploadAttachment(self::UID, $pageUuid, [
			'name' => 'proof.txt', 'type' => 'text/plain', 'tmp_name' => $this->attachmentTmp, 'error' => UPLOAD_ERR_OK, 'size' => 1,
		], $this->uuid());
		self::assertTrue($up['success'], json_encode($up));

		$moved = $this->svc->movePage(self::UID, $pageUuid, $sec2['section']['uuid']);
		self::assertTrue($moved['success'], json_encode($moved));
		self::assertSame($nb2['notebook']['uuid'], $moved['targetNotebookUuid']);

		$read = $this->svc->getAttachment(self::UID, $pageUuid, $up['attachment']['attachmentId']);
		self::assertNotNull($read);
		self::assertStringContainsString('attachment moves ' . $this->stamp, $read['file']->getContent());

		// cleanup second notebook
		try {
			$userFolder = Server::get(IRootFolder::class)->getUserFolder(self::UID);
			$userFolder->get('MemoCheck/' . $nb2['notebook']['path'])->delete();
		} catch (\Throwable $e) { /* best effort */ }
	}

	public function testRenameDeleteAndMoveSection(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Sec ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$notebookUuid = $nb['notebook']['uuid'];

		$a = $this->svc->createSection(self::UID, $notebookUuid, '', 'A');
		$b = $this->svc->createSection(self::UID, $notebookUuid, '', 'B');
		self::assertTrue($a['success']); self::assertTrue($b['success']);

		$renamed = $this->svc->renameSection(self::UID, $a['section']['uuid'], 'A renamed');
		self::assertTrue($renamed['success'], json_encode($renamed));
		self::assertSame('A renamed', $renamed['section']['title']);

		$moved = $this->svc->moveSection(self::UID, $b['section']['uuid'], $a['section']['uuid'], 0);
		self::assertTrue($moved['success'], json_encode($moved));

		$sections = $this->svc->listSections(self::UID, $notebookUuid);
		$byUuid = [];
		foreach ($sections as $s) { $byUuid[(string)$s['uuid']] = $s; }
		self::assertSame(1, $byUuid[$a['section']['uuid']]['depth'] ?? null);
		self::assertSame(2, $byUuid[$b['section']['uuid']]['depth'] ?? null, 'moved section should be nested under A');

		$deleted = $this->svc->deleteSection(self::UID, $b['section']['uuid']);
		self::assertTrue($deleted['success'], json_encode($deleted));
		$sectionsAfter = $this->svc->listSections(self::UID, $notebookUuid);
		foreach ($sectionsAfter as $s) {
			self::assertNotSame($b['section']['uuid'], $s['uuid']);
		}
	}

	public function testImportMarkdownCreatesPage(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Import ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$sec = $this->svc->createSection(self::UID, $nb['notebook']['uuid'], '', 'Inbox');
		self::assertTrue($sec['success'], json_encode($sec));

		$md = "# Hello\n\n- [ ] task\n- item\n\n<script>alert(1)</script>\n";
		$r = $this->svc->importMarkdown(self::UID, $nb['notebook']['uuid'], $sec['section']['uuid'], '', $md);
		self::assertTrue($r['success'], json_encode($r));
		$pageUuid = $r['page']['uuid'];

		$opened = $this->svc->getPage(self::UID, $pageUuid);
		self::assertTrue($opened['success']);
		$doc = $opened['page']['document'];
		$text = '';
		foreach ($doc['page']['objects'] as $obj) {
			foreach (($obj['data']['blocks'] ?? []) as $b) {
				foreach (($b['runs'] ?? []) as $run) { $text .= ($run['text'] ?? '') . "\n"; }
			}
		}
		self::assertStringContainsString('Hello', $text);
		self::assertStringContainsString('task', $text);
		self::assertStringNotContainsString('<script>', $text);
	}

	public function testOtherUserCannotAccessNotebookPage(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Private ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$page = $this->svc->createPage(self::UID, $nb['notebook']['uuid'], '', 'Secret');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$uid = 'mmc_test_' . strtolower(substr(bin2hex(random_bytes(4)), 0, 8));
		$um = Server::get(\OCP\IUserManager::class);
		$user = $um->get($uid);
		if ($user === null) {
			$user = $um->createUser($uid, 'Mmc-Test-' . bin2hex(random_bytes(8)) . '!');
		}
		try {
			$r = $this->svc->getPage($uid, $pageUuid);
			self::assertFalse($r['success']);
			self::assertSame('not_found', $r['error']);
			self::assertSame(404, $r['_status']);

			$list = $this->svc->listNotebooks($uid);
			foreach ($list as $n) {
				self::assertNotSame($nb['notebook']['uuid'], $n['uuid']);
			}
		} finally {
			try { $user->delete(); } catch (\Throwable $e) { /* best-effort; other app listeners may fail in dev env */ }
		}
	}

	public function testOtherUserCannotMutateNotebookOrPage(): void {
		$nb = $this->svc->createNotebook(self::UID, 'NoMut ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$page = $this->svc->createPage(self::UID, $nb['notebook']['uuid'], '', 'Secret2');
		self::assertTrue($page['success'], json_encode($page));
		$pageUuid = $page['page']['uuid'];

		$uid = 'mmc_test_' . strtolower(substr(bin2hex(random_bytes(4)), 0, 8));
		$um = Server::get(\OCP\IUserManager::class);
		$user = $um->get($uid);
		if ($user === null) {
			$user = $um->createUser($uid, 'Mmc-Test-' . bin2hex(random_bytes(8)) . '!');
		}
		try {
			$r1 = $this->svc->renameNotebook($uid, $nb['notebook']['uuid'], 'hacked');
			self::assertFalse($r1['success']);
			self::assertSame(404, $r1['_status']);

			$r2 = $this->svc->deletePage($uid, $pageUuid);
			self::assertFalse($r2['success']);
			self::assertSame(404, $r2['_status']);

			$r3 = $this->svc->renamePage($uid, $pageUuid, 'hacked');
			self::assertFalse($r3['success']);
			self::assertSame(404, $r3['_status']);

			$still = $this->svc->getPage(self::UID, $pageUuid);
			self::assertTrue($still['success']);
			self::assertSame('Secret2', $still['page']['document']['page']['title']);
		} finally {
			try { $user->delete(); } catch (\Throwable $e) { /* best-effort */ }
		}
	}

	public function testOtherUserCannotMovePage(): void {
		$nb = $this->svc->createNotebook(self::UID, 'MoveSec ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$sec1 = $this->svc->createSection(self::UID, $nb['notebook']['uuid'], '', 'S1');
		$sec2 = $this->svc->createSection(self::UID, $nb['notebook']['uuid'], '', 'S2');
		$page = $this->svc->createPageInSection(self::UID, $sec1['section']['uuid'], 'P');
		self::assertTrue($page['success'], json_encode($page));

		$uid = 'mmc_test_' . strtolower(substr(bin2hex(random_bytes(4)), 0, 8));
		$um = Server::get(\OCP\IUserManager::class);
		$user = $um->get($uid);
		if ($user === null) {
			$user = $um->createUser($uid, 'Mmc-Test-' . bin2hex(random_bytes(8)) . '!');
		}
		try {
			$r = $this->svc->movePage($uid, $page['page']['uuid'], $sec2['section']['uuid']);
			self::assertFalse($r['success']);
			self::assertSame(404, $r['_status']);
		} finally {
			try { $user->delete(); } catch (\Throwable $e) { /* best-effort */ }
		}
	}

	public function testAdoptUnfiledPageMovesItIntoSection(): void {
		$nb = $this->svc->createNotebook(self::UID, 'Adopt ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$sec = $this->svc->createSection(self::UID, $nb['notebook']['uuid'], '', 'Inbox');
		self::assertTrue($sec['success'], json_encode($sec));

		$userFolder = Server::get(IRootFolder::class)->getUserFolder(self::UID);
		$root = $userFolder->get('MemoCheck');
		$pageUuid = $this->uuid();
		$doc = [
			'format' => 'mmpage',
			'version' => 1,
			'page' => [
				'uuid' => $pageUuid,
				'title' => 'Orphan',
				'createdAt' => '2026-12-07T00:00:00Z',
				'updatedAt' => '2026-12-07T00:00:00Z',
				'tags' => [],
				'properties' => (object)[],
				'canvas' => ['background' => 'blank'],
				'objects' => [],
			],
		];
		$root->newFile('Orphan.mmpage', json_encode($doc));
		$this->svc->reindex(self::UID);

		$unfiled = $this->svc->unfiledPages(self::UID);
		$found = false;
		foreach ($unfiled as $p) { if (($p['uuid'] ?? '') === $pageUuid) { $found = true; break; } }
		self::assertTrue($found, 'orphaned page should be listed as unfiled');

		$adopted = $this->svc->adoptUnfiledPage(self::UID, $pageUuid, $nb['notebook']['uuid'], $sec['section']['uuid']);
		self::assertTrue($adopted['success'], json_encode($adopted));

		$opened = $this->svc->getPage(self::UID, $pageUuid);
		self::assertTrue($opened['success']);
		self::assertSame('Orphan', $opened['page']['document']['page']['title']);
	}

	/** PU-01: an indexed page whose file no longer parses degrades to a
	 *  `skipped` count (never a whole-list failure) while healthy due
	 *  pages still surface. */
	public function testUpcomingWithSkippedCountsCorruptPageAndKeepsHealthy(): void {
		$nb = $this->svc->createNotebook(self::UID, 'PU01skip ' . $this->stamp);
		self::assertTrue($nb['success'], json_encode($nb));
		$this->notebookPath = $nb['notebook']['path'];
		$sec = $this->svc->createSection(self::UID, $nb['notebook']['uuid'], '', 'Inbox');
		self::assertTrue($sec['success'], json_encode($sec));

		// Mirror the server-side reader-tz 'today' (user pref, else system).
		$tz = trim((string)Server::get(\OCP\IConfig::class)->getUserValue(self::UID, 'core', 'timezone', ''));
		if ($tz === '') {
			$tz = 'UTC';
		}
		$today = (new \DateTimeImmutable('now', new \DateTimeZone($tz)))->format('Y-m-d');

		$mkDuePage = function (string $title) use ($nb, $sec, $today): string {
			$page = $this->svc->createPageInSection(self::UID, $sec['section']['uuid'], $title);
			self::assertTrue($page['success'], json_encode($page));
			$uuid = $page['page']['uuid'];
			$applied = $this->svc->applyOperations(self::UID, $uuid, [
				'batchUuid' => $this->uuid(),
				'baseRevision' => 0,
				'ops' => [['opUuid' => $this->uuid(), 'type' => 'page_meta_update', 'properties' => ['due' => $today]]],
			]);
			self::assertTrue($applied['success'], json_encode($applied));
			return $uuid;
		};
		$victimUuid = $mkDuePage('Corrupt due ' . $this->stamp);
		$healthyUuid = $mkDuePage('Healthy due ' . $this->stamp);

		$this->svc->reindex(self::UID);
		$before = $this->svc->upcomingWithSkipped(self::UID);
		$beforeUuids = array_column($before['items'], 'uuid');
		self::assertContains($victimUuid, $beforeUuids, 'victim due page listed before corruption');
		self::assertContains($healthyUuid, $beforeUuids, 'healthy due page listed before corruption');
		$skippedBefore = (int)$before['skipped'];

		// Corrupt the victim's .mmpage bytes in place (same file id/index row).
		$opened = $this->svc->getPage(self::UID, $victimUuid);
		self::assertTrue($opened['success'], json_encode($opened));
		$path = (string)($opened['page']['path'] ?? '');
		self::assertNotSame('', $path);
		$userFolder = Server::get(IRootFolder::class)->getUserFolder(self::UID);
		$userFolder->get($path)->putContent('this is not a mmpage document');

		$after = $this->svc->upcomingWithSkipped(self::UID);
		self::assertGreaterThanOrEqual($skippedBefore + 1, (int)$after['skipped'], 'corrupt page must count as skipped');
		$afterUuids = array_column($after['items'], 'uuid');
		self::assertNotContains($victimUuid, $afterUuids, 'corrupt page must not surface as an item');
		self::assertContains($healthyUuid, $afterUuids, 'healthy due page must survive a sibling failure (failure isolation)');
	}
}
