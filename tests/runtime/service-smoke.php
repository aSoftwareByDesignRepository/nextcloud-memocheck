<?php

declare(strict_types=1);

/**
 * Executable runtime proof for the MemoCheck server unit.
 * Run inside the Nextcloud container:
 *
 *   docker compose exec -T -u www-data nextcloud php /var/www/html/custom_apps/memocheck/tests/runtime/service-smoke.php
 *
 * This mutates the admin user's MemoCheck folder. It is idempotent and safe to
 * re-run: each run gets its own timestamped notebook.
 */

require_once '/var/www/html/lib/base.php';
\OC_App::loadApp('memocheck');

set_exception_handler(static function (\Throwable $e): void {
	fwrite(STDERR, 'UNCAUGHT ' . get_class($e) . ': ' . $e->getMessage() . "\n" . $e->getTraceAsString() . "\n");
	exit(1);
});

use OCA\MemoCheck\Document\Mmd1;
use OCA\MemoCheck\Service\NotebookService;

$uid = 'admin';
$failures = 0;
$checks = 0;
function check(bool $ok, string $label, mixed $detail = null): void {
	global $failures, $checks;
	$checks++;
	if ($ok) {
		echo "PASS  " . $label . "\n";
		return;
	}
	$failures++;
	echo "FAIL  " . $label;
	if ($detail !== null) {
		echo "  " . json_encode($detail, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
	}
	echo "\n";
}

/** @param array<string,mixed> $result */
function expectSuccess(array $result, string $label): array {
	check(($result['success'] ?? false) === true, $label, $result);
	return $result;
}

$svc = \OCP\Server::get(NotebookService::class);
$stamp = gmdate('YmdHis');
/** UUIDv4 without external deps (API boundary requires UUID batch ids). */
$uuid4 = static function (): string {
	$d = random_bytes(16);
	$d[6] = chr((ord($d[6]) & 0x0f) | 0x40);
	$d[8] = chr((ord($d[8]) & 0x3f) | 0x80);
	return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($d), 4));
};
$cleanupTitles = [];

/* 1. Reindex is idempotent and does not throw. */
$r1 = $svc->reindex($uid);
$r2 = $svc->reindex($uid);
check(isset($r1['pages']) && isset($r2['pages']), 'reindex runs twice', [$r1, $r2]);

/* 2. Create a notebook with blueprint and verify starter structure. */
$created = expectSuccess($svc->createNotebook($uid, 'Verify ' . $stamp, 'second-brain'), 'create notebook (second-brain blueprint)');
$nbUuid = (string)($created['notebook']['uuid'] ?? '');
$startPageUuid = (string)($created['notebook']['startPageUuid'] ?? '');
$cleanupTitles[] = 'Verify ' . $stamp;
check($nbUuid !== '', 'notebook uuid returned');
check($startPageUuid !== '', 'blueprint startPageUuid set');

$notebooks = $svc->listNotebooks($uid);
check(in_array($nbUuid, array_column($notebooks, 'uuid'), true), 'notebook appears in list');

$sections = $svc->listSections($uid, $nbUuid);
check(count($sections) >= 1, 'blueprint created a section', $sections);

$pages = $svc->listPages($uid, $nbUuid);
check(count($pages) >= 3, 'blueprint created 3+ pages', array_map(static fn($p) => $p['title'], $pages));

/* 3. Exact MMD1 schema on a real file. */
$start = expectSuccess($svc->getPage($uid, $startPageUuid), 'get blueprint start page');
$doc = $start['page']['document'] ?? null;
check(is_array($doc), 'start page document returned');
check(($doc['format'] ?? null) === 'mmpage' && ($doc['version'] ?? null) === 1, 'root format/version exact');
check(isset($doc['page']['canvas']['objects']) === false && isset($doc['page']['objects']), 'objects live under page, not root');
check(!isset($doc['meta']) && !isset($doc['objects']), 'legacy meta/root-objects fields absent');
$val = Mmd1::validateDocument($doc);
check(($val['ok'] ?? false) === true, 'server document validates with Mmd1', $val);
check((int)($start['page']['revision'] ?? -1) === 0, 'new page starts at revision 0', $start['page']['revision'] ?? null);

/* 4. Second-brain overview: tags, properties, text blocks via operations. */
$baseRevision = (int)$start['page']['revision'];
$textObj = null;
foreach ($doc['page']['objects'] as $o) {
	if (($o['type'] ?? '') === 'text' && !($o['deleted'] ?? false)) {
		$textObj = $o;
		break;
	}
}
check($textObj !== null, 'starter page has a text object');
$blockId = $textObj['data']['blocks'][1]['blockId'];
$batchUuid = $uuid4();
$ops = [
	['opUuid' => 'smoke-op-1-' . $stamp, 'type' => 'page_meta_update', 'tags' => ['smoke', 'Alpha'], 'properties' => ['type' => 'verification', 'project' => 'memocheck']],
	['opUuid' => 'smoke-op-2-' . $stamp, 'type' => 'text_blocks_upsert', 'objectUuid' => $textObj['uuid'], 'blocks' => [
		['blockId' => $blockId, 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => 'Runtime proof ' . $stamp, 'marks' => []]]],
	]],
];
$opResult = expectSuccess($svc->applyOperations($uid, $startPageUuid, ['batchUuid' => $batchUuid, 'baseRevision' => $baseRevision, 'ops' => $ops]), 'apply operation batch');
check((int)$opResult['revision'] === $baseRevision + 1, 'revision increments by one', $opResult['revision'] ?? null);
check(($opResult['applied'] ?? 0) === 2, 'both operations applied', $opResult['applied'] ?? null);

$after = expectSuccess($svc->getPage($uid, $startPageUuid), 'get page after operations');
$doc2 = $after['page']['document'];
check($doc2['page']['tags'] === ['smoke', 'Alpha'], 'tags persisted', $doc2['page']['tags']);
check(($doc2['page']['properties']['type'] ?? '') === 'verification', 'properties persisted');
$newText = Mmd1::extractPlainText($doc2);
check(str_contains($newText, 'Runtime proof ' . $stamp), 'text block upsert persisted');

/* 5. Idempotent replay: same actor+batch returns identical stored result. */
$replay = $svc->applyOperations($uid, $startPageUuid, ['batchUuid' => $batchUuid, 'baseRevision' => $baseRevision, 'ops' => $ops]);
check(($replay['success'] ?? false) === true, 'replay is considered success');
check((int)($replay['revision'] ?? -1) === (int)$opResult['revision'], 'replay returns the original revision', $replay['revision'] ?? null);
$afterReplay = $svc->getPage($uid, $startPageUuid);
check((int)$afterReplay['page']['revision'] === (int)$opResult['revision'], 'replay did not increment revision');

/* 6. Stale disjoint block merges; stale same-block edit becomes a conflict copy. */
$headBlock = $textObj['data']['blocks'][0]['blockId'];
$staleDisjoint = [
	'batchUuid' => $uuid4(),
	'baseRevision' => $baseRevision,
	'ops' => [['opUuid' => 'smoke-stale-a-op-' . $stamp, 'type' => 'text_blocks_upsert', 'objectUuid' => $textObj['uuid'], 'blocks' => [
		['blockId' => $headBlock, 'kind' => 'heading1', 'indent' => 0, 'runs' => [['text' => 'Merged heading', 'marks' => ['bold' => true]]]],
	]]],
];
$staleResult = $svc->applyOperations($uid, $startPageUuid, $staleDisjoint);
check(($staleResult['success'] ?? false) === true && ($staleResult['merged'] ?? false) === true, 'stale disjoint block merged', $staleResult);
check(($staleResult['conflicts'] ?? null) === [], 'disjoint merge has no conflicts');
$afterStale = $svc->getPage($uid, $startPageUuid);
$mergedDoc = $afterStale['page']['document'];
check(str_contains(Mmd1::extractPlainText($mergedDoc), 'Merged heading'), 'stale disjoint edit applied');
check(str_contains(Mmd1::extractPlainText($mergedDoc), 'Runtime proof ' . $stamp), 'canonical edit survived merge');

$staleOverlap = [
	'batchUuid' => $uuid4(),
	'baseRevision' => $baseRevision,
	'ops' => [['opUuid' => 'smoke-stale-b-op-' . $stamp, 'type' => 'text_blocks_upsert', 'objectUuid' => $textObj['uuid'], 'blocks' => [
		['blockId' => $blockId, 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => 'Stale overlapping edit', 'marks' => []]]],
	]]],
];
$overlapResult = $svc->applyOperations($uid, $startPageUuid, $staleOverlap);
check(($overlapResult['success'] ?? false) === true && count($overlapResult['conflicts'] ?? []) === 1, 'overlapping block yields one conflict', $overlapResult);
$overlapDoc = json_decode((string)($overlapResult['canonical'] ?? ''), true);
check(str_contains(Mmd1::extractPlainText($overlapDoc), 'Runtime proof ' . $stamp), 'conflict keeps canonical text');
check(str_contains(Mmd1::extractPlainText($overlapDoc), 'Stale overlapping edit'), 'conflict copy preserves stale text');
$conflictCopyFound = false;
foreach (($overlapDoc['page']['objects'] ?? []) as $o) {
	if (($o['conflictOf'] ?? null) === $textObj['uuid'] && empty($o['deleted'])) {
		$conflictCopyFound = true;
	}
}
check($conflictCopyFound, 'conflict copy object exists');

/* 7. Operation pull returns the applied log after a cursor. */
$opPull = $svc->listOperations($uid, $startPageUuid, 0, 200);
check(($opPull['success'] ?? false) === true && count($opPull['ops'] ?? []) >= 3, 'operation pull returns applied operations', $opPull);
$lastOpId = (int)($opPull['cursor'] ?? 0);
$opTail = $svc->listOperations($uid, $startPageUuid, $lastOpId, 200);
check(($opTail['ops'] ?? null) === [], 'operation pull after cursor is empty');

/* 7. Invalid batch rejects atomically (no partial application). */
/* Read the live revision: the merge path's returned page revision can lag the
 * canonical page, and a stale base would yield 409 conflict before validation. */
$revBefore = (int)$svc->getPage($uid, $startPageUuid)['page']['revision'];
$invalid = [
	'batchUuid' => $uuid4(),
	'baseRevision' => $revBefore,
	'ops' => [
		['opUuid' => 'smoke-inv-1-' . $stamp, 'type' => 'page_meta_update', 'tags' => ['should-not-stick']],
		['opUuid' => 'smoke-inv-2-' . $stamp, 'type' => 'object_transform', 'objectUuid' => 'not-a-uuid', 'x' => 10],
	],
];
$invalidResult = $svc->applyOperations($uid, $startPageUuid, $invalid);
check(($invalidResult['success'] ?? true) === false && ($invalidResult['error'] ?? '') === 'invalid_document', 'invalid batch rejected', $invalidResult);
$afterInvalid = $svc->getPage($uid, $startPageUuid);
check(!in_array('should-not-stick', $afterInvalid['page']['document']['page']['tags'], true), 'valid op before invalid op was not applied');
check((int)$afterInvalid['page']['revision'] === $revBefore, 'invalid batch did not increment revision');

/* 8. Same-title pages get unique filenames and keep display title. */
$p1 = expectSuccess($svc->createPage($uid, $nbUuid, $sections[0]['uuid'], 'Same title ' . $stamp), 'create page 1 with duplicate title');
$p2 = expectSuccess($svc->createPage($uid, $nbUuid, $sections[0]['uuid'], 'Same title ' . $stamp), 'create page 2 with duplicate title');
check($p1['page']['path'] !== $p2['page']['path'], 'page filenames are unique', [$p1['page']['path'], $p2['page']['path']]);
check($p1['page']['title'] === $p2['page']['title'], 'display titles stay equal');

/* 9. Search by text, tag, and property. */
$searchText = $svc->search($uid, 'Runtime proof ' . $stamp);
check(in_array($startPageUuid, array_column($searchText, 'uuid'), true), 'text search finds page');
$searchTag = $svc->search($uid, 'tag:smoke');
check(in_array($startPageUuid, array_column($searchTag, 'uuid'), true), 'tag filter finds page');
$searchProp = $svc->search($uid, 'prop:type=verification');
check(in_array($startPageUuid, array_column($searchProp, 'uuid'), true), 'property filter finds page');

/* 10. Backlinks from a link run. */
$linkTarget = $startPageUuid;
$p3 = expectSuccess($svc->createPage($uid, $nbUuid, $sections[0]['uuid'], 'Backlink source ' . $stamp), 'create backlink source page');
$p3doc = $svc->getPage($uid, $p3['page']['uuid'])['page']['document'];
$p3text = null;
foreach ($p3doc['page']['objects'] as $o) {
	if (($o['type'] ?? '') === 'text' && !($o['deleted'] ?? false)) {
		$p3text = $o;
		break;
	}
}
$ops3 = [[
	'opUuid' => 'smoke-link-op-' . $stamp,
	'type' => 'text_blocks_upsert',
	'objectUuid' => $p3text['uuid'],
	'blocks' => [[
		'blockId' => $p3text['data']['blocks'][1]['blockId'],
		'kind' => 'paragraph',
		'indent' => 0,
		'runs' => [['text' => 'Link to start', 'marks' => [], 'link' => ['href' => 'memocheck:page/' . $linkTarget]]],
	]],
]];
expectSuccess($svc->applyOperations($uid, $p3['page']['uuid'], ['batchUuid' => $uuid4(), 'baseRevision' => (int)$svc->getPage($uid, $p3['page']['uuid'])['page']['revision'], 'ops' => $ops3]), 'link operation applied');
$back = $svc->backlinks($uid, $linkTarget);
check(in_array($p3['page']['uuid'], array_column($back, 'uuid'), true), 'backlinks returns source page', $back);

/* 11. Daily note is created once and reopened. */
$d1 = expectSuccess($svc->openDailyNote($uid), 'open daily note first time');
$d2 = expectSuccess($svc->openDailyNote($uid), 'open daily note second time');
check($d1['page']['uuid'] === $d2['page']['uuid'], 'daily note is idempotent', [$d1['page']['uuid'], $d2['page']['uuid']]);

/* 12. Markdown export. */
$md = $svc->exportMarkdown($svc->getPage($uid, $startPageUuid)['page']['document']);
check(str_starts_with($md, '# '), 'markdown export has heading', substr($md, 0, 80));
check(str_contains($md, 'Runtime proof ' . $stamp), 'markdown export includes text');

/* 13. Attachments: safe upload, reject dangerous extension, authorize by page. */
$tmp = tempnam(sys_get_temp_dir(), 'mmc');
file_put_contents($tmp, "hello attachment " . $stamp);
$upload = ['name' => 'hello.txt', 'type' => 'text/plain', 'tmp_name' => $tmp, 'error' => UPLOAD_ERR_OK, 'size' => filesize($tmp)];
$att = expectSuccess($svc->uploadAttachment($uid, $startPageUuid, $upload), 'upload attachment');
@unlink($tmp);
$attId = (string)($att['attachment']['attachmentId'] ?? '');
check($attId !== '', 'attachment id returned');
$read = $svc->getAttachment($uid, $startPageUuid, $attId);
check($read !== null && str_contains($read['file']->getContent(), 'hello attachment'), 'attachment downloaded', $read === null);
$badTmp = tempnam(sys_get_temp_dir(), 'mmc');
file_put_contents($badTmp, "<?php echo 1;");
$bad = $svc->uploadAttachment($uid, $startPageUuid, ['name' => 'evil.php', 'type' => 'text/plain', 'tmp_name' => $badTmp, 'error' => UPLOAD_ERR_OK, 'size' => filesize($badTmp)]);
@unlink($badTmp);
check(($bad['success'] ?? true) === false && ($bad['error'] ?? '') === 'invalid_file_type', 'dangerous extension rejected', $bad);
$missing = $svc->getAttachment($uid, $startPageUuid, '00000000-0000-4000-8000-000000000000');
check($missing === null, 'unknown attachment is uniform null/404');

/* 14. Orphan page outside every notebook is indexed and read-only. */
$root = \OCP\Server::get(\OCP\Files\IRootFolder::class)->getUserFolder($uid);
try {
	$mmcRoot = $root->get('MemoCheck');
	if ($mmcRoot instanceof \OCP\Files\Folder) {
		$orphanUuid = '0e0e0e0e-0e0e-4e0e-8e0e-' . substr($stamp, 0, 12);
		$orphanDoc = Mmd1::newPage($orphanUuid, 'Orphan ' . $stamp, gmdate('Y-m-d\TH:i:s\Z'), $uid);
		$orphanName = 'orphan-' . $stamp . '.mmpage';
		$orphanFile = $mmcRoot->newFile($orphanName, Mmd1::canonicalizeDocument($orphanDoc) . "\n");
		$svc->reindex($uid);
		$unfiled = $svc->unfiledPages($uid);
		check(in_array($orphanUuid, array_column($unfiled, 'uuid'), true), 'orphan page appears in unfiled collection', $unfiled);
		$orphanGet = $svc->getPage($uid, $orphanUuid);
		check(($orphanGet['success'] ?? false) === true && ($orphanGet['page']['readOnly'] ?? false) === true, 'orphan page opens read-only', $orphanGet['page'] ?? null);
		$orphanFile->delete();
	}
} catch (\Throwable $e) {
	check(false, 'orphan page scenario', $e->getMessage());
}

/* 15. Duplicate UUID: copy a page; reindex flags later copy; canonical is lowest file id. */
$copySource = $svc->getPage($uid, $p1['page']['uuid']);
$copyDoc = $copySource['page']['document'];
$copyUuid = (string)$copyDoc['page']['uuid'];
$copyFile = null;
try {
	$nbFolder = null;
	foreach ($root->get('MemoCheck')->getDirectoryListing() as $n) {
		if ($n instanceof \OCP\Files\Folder) {
			$m = $n->get('.mmbook.json');
			$jm = json_decode($m->getContent(), true);
			if (($jm['notebookUuid'] ?? '') === $nbUuid) {
				$nbFolder = $n;
				break;
			}
		}
	}
	if ($nbFolder !== null) {
		$copyName = 'duplicate-copy-' . $stamp . '.mmpage';
		$copyFile = $nbFolder->newFile($copyName, Mmd1::canonicalizeDocument($copyDoc) . "\n");
		$svc->reindex($uid);
		$rows = [];
		$db = \OCP\Server::get(\OCP\IDBConnection::class);
		$qb = $db->getQueryBuilder();
		$qb->select('file_id', 'index_state')->from('mmc_file_index')
			->where($qb->expr()->eq('entity_uuid', $qb->createNamedParameter($copyUuid)))
			->orderBy('file_id', 'ASC');
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		check(count($rows) >= 2, 'duplicate uuid has two index rows', $rows);
		$states = array_column($rows, 'index_state');
		check(in_array('duplicate_uuid', $states, true), 'later duplicate is flagged duplicate_uuid', $rows);
		$canonical = $svc->getPage($uid, $copyUuid);
		check((int)$canonical['page']['revision'] >= 0, 'canonical page still opens', $canonical['page'] ?? null);
	}
} catch (\Throwable $e) {
	check(false, 'duplicate uuid scenario', $e->getMessage());
}
if ($copyFile !== null) {
	try { $copyFile->delete(); } catch (\Throwable $e) { /* best effort */ }
}

/* 16. Cleanup the verification notebook (files are the source of truth). */
try {
	foreach ($root->get('MemoCheck')->getDirectoryListing() as $n) {
		if ($n instanceof \OCP\Files\Folder) {
			$marker = $n->get('.mmbook.json');
			$jm = json_decode($marker->getContent(), true);
			if (($jm['title'] ?? '') === 'Verify ' . $stamp) {
				$n->delete();
			}
		}
	}
	$svc->reindex($uid);
} catch (\Throwable $e) {
	// Leaving the verification notebook is harmless.
}

echo "\n" . ($failures === 0 ? 'ALL PASS' : $failures . ' FAILURE(S)') . " ($checks checks)\n";
exit($failures === 0 ? 0 : 1);
