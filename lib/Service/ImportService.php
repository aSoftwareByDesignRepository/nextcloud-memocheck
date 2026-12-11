<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\Document\HtmlToBlocks;
use OCA\MemoCheck\Document\Mmd1;
use OCA\MemoCheck\Import\DocBundle;
use OCA\MemoCheck\Import\NotionExport;
use OCP\IDBConnection;
use OCP\DB\QueryBuilder\IQueryBuilder;

/**
 * Import batches (FM-10). Every import is a visible batch:
 * dry-run validates + stages, commit creates, undo removes only
 * batch-created entities. Validation happens entirely on the staged
 * temp tree — a hostile archive is rejected before any user-Files write.
 *
 * Validations: zip traversal, entry/size bombs, manifest schema,
 * per-page MMD1 schema, sha256 checksums, duplicate UUIDs, quota.
 */
class ImportService {
	private const TABLE = 'mmc_import_batch';
	private const MAX_ZIP_ENTRIES = 5000;
	private const MAX_TOTAL_BYTES = 268435456; // 256 MiB staged cap
	private const MAX_FILE_BYTES = 52428800;   // 50 MiB per entry
	private const MAX_MARKDOWN_FILES = 200;

	public function __construct(
		private readonly NotebookService $notebooks,
		private readonly IDBConnection $db,
	) {
	}

	private function fail(string $code, string $msg, int $status = 422): array {
		return ['success' => false, 'error' => $code, 'message' => $msg, 'status' => $status];
	}

	/**
	 * OT-04 honesty contract: OneNote's `.onepkg`/`.one` is a proprietary
	 * package no other tool reads; parsing it is permanently out of scope.
	 * Any import naming such a file is refused with the honest explanation
	 * and both documented paths — never a parser crash or a silent drop.
	 * Path A: Obsidian Importer (OneNote→Markdown) then this Markdown import.
	 * Path B: OneNote desktop PDF/DOCX page exports as a zip of files.
	 */
	private function isOneNotePackage(string $name): bool {
		$lower = strtolower(basename($name));
		return str_ends_with($lower, '.onepkg') || str_ends_with($lower, '.one');
	}

	/** @return array<string,mixed> */
	private function oneNoteRefusal(string $name): array {
		return $this->fail(
			'unsupported_format',
			'OneNote package detected (' . basename($name) . '): Microsoft offers no complete open-format export, '
			. 'and its .onepkg format cannot be read by any other tool, so it cannot be imported directly. '
			. 'Two honest paths: (A) convert OneNote to Markdown first with the open-source Obsidian Importer '
			. '(authenticates via Microsoft Graph), then use the Markdown import — text, images, attachments and '
			. 'page tree survive; canvas positioning and ink do not. '
			. '(B) export pages as PDF/DOCX from OneNote for Windows and import the files — keeps a searchable '
			. 'archive, but the freeform canvas and handwriting do not survive as editable content.',
			422,
		);
	}

	private function stageDir(string $batchUuid): string {
		return sys_get_temp_dir() . '/mmc_import_' . $batchUuid;
	}

	private function newBatch(string $uid, string $kind, string $staging, array $summary): string {
		$uuid = $this->uuid();
		$qb = $this->db->getQueryBuilder();
		$qb->insert(self::TABLE)->values([
			'uid' => $qb->createNamedParameter($uid),
			'batch_uuid' => $qb->createNamedParameter($uuid),
			'kind' => $qb->createNamedParameter($kind),
			'status' => $qb->createNamedParameter('staged'),
			'staging_path' => $qb->createNamedParameter($staging),
			'summary' => $qb->createNamedParameter(json_encode($summary)),
			'created_at' => $qb->createNamedParameter(new \DateTime(), IQueryBuilder::PARAM_DATE),
		])->executeStatement();
		return $uuid;
	}

	private function batchRow(string $uid, string $batchUuid): ?array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from(self::TABLE)
			->where($qb->expr()->eq('batch_uuid', $qb->createNamedParameter($batchUuid)))
			->andWhere($qb->expr()->eq('uid', $qb->createNamedParameter($uid)));
		$row = $qb->executeQuery()->fetch();
		return is_array($row) ? $row : null;
	}

	private function setBatch(string $batchUuid, array $fields): void {
		$qb = $this->db->getQueryBuilder();
		$qb->update(self::TABLE);
		foreach ($fields as $col => $val) {
			$qb->set($col, is_array($val) ? $qb->createNamedParameter($val[0], $val[1]) : $qb->createNamedParameter($val));
		}
		$qb->where($qb->expr()->eq('batch_uuid', $qb->createNamedParameter($batchUuid)))->executeStatement();
	}

	private function rmrf(string $dir): void {
		if (!is_dir($dir)) {
			return;
		}
		$it = new \RecursiveIteratorIterator(
			new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
			\RecursiveIteratorIterator::CHILD_FIRST);
		foreach ($it as $f) {
			$f->isDir() ? @rmdir($f->getPathname()) : @unlink($f->getPathname());
		}
		@rmdir($dir);
	}

	/* ------------------------------------------------ .mmx ------------ */

	/**
	 * Validate + stage an .mmx archive. Returns dry-run summary. Writes
	 * nothing to user storage; the staged tree lives under sys temp.
	 */
	/**
	 * Shared zip pre-pass for staged imports: open the bytes, refuse unsafe
	 * paths / oversized archives / OneNote packages, then extract to a fresh
	 * staging dir under sys temp. Content validation happens afterwards on
	 * the staged tree — a hostile archive never touches user storage.
	 *
	 * @return array{ok:true,dir:string,total:int,errors:list<string>}|array{ok:false,fail:array<string,mixed>}
	 */
	private function stageZip(string $zipBytes, string $label): array {
		$tmp = tempnam(sys_get_temp_dir(), 'mmcin');
		file_put_contents($tmp, $zipBytes);
		$zip = new \ZipArchive();
		if ($zip->open($tmp) !== true) {
			@unlink($tmp);
			return ['ok' => false, 'fail' => $this->fail('invalid_document', 'The file is not a valid ' . $label . '.')];
		}
		$errors = [];
		if ($zip->numFiles > self::MAX_ZIP_ENTRIES) {
			$zip->close(); @unlink($tmp);
			return ['ok' => false, 'fail' => $this->fail('invalid_document', 'The archive has too many entries.')];
		}
		// Traversal + size-bomb pre-pass.
		$total = 0;
		for ($i = 0; $i < $zip->numFiles; $i++) {
			$st = $zip->statIndex($i);
			$name = (string)$st['name'];
			if (str_contains($name, '..') || str_starts_with($name, '/') || str_contains($name, '\\') || str_contains($name, "\0")) {
				$zip->close(); @unlink($tmp);
				return ['ok' => false, 'fail' => $this->fail('invalid_document', 'The import archive contains unsafe paths.')];
			}
			if ($this->isOneNotePackage($name)) {
				$zip->close(); @unlink($tmp);
				return ['ok' => false, 'fail' => $this->oneNoteRefusal($name)];
			}
			$size = (int)$st['size'];
			$total += $size;
			if ($size > self::MAX_FILE_BYTES) {
				$errors[] = 'Entry too large: ' . $name;
			}
		}
		if ($total > self::MAX_TOTAL_BYTES) {
			$zip->close(); @unlink($tmp);
			return ['ok' => false, 'fail' => $this->fail('invalid_document', 'The archive is too large to import — split the export into smaller parts and import them one at a time.')];
		}
		$batchDir = sys_get_temp_dir() . '/mmc_stage_' . bin2hex(random_bytes(8));
		mkdir($batchDir, 0700, true);
		for ($i = 0; $i < $zip->numFiles; $i++) {
			$st = $zip->statIndex($i);
			$name = (string)$st['name'];
			$stream = $zip->getStream($name);
			if ($stream === false) {
				continue;
			}
			$dest = $batchDir . '/' . $name;
			@mkdir(dirname($dest), 0700, true);
			$out = fopen($dest, 'wb');
			if ($out !== false) {
				stream_copy_to_stream($stream, $out, self::MAX_FILE_BYTES + 1);
				fclose($out);
			}
			fclose($stream);
		}
		$zip->close(); @unlink($tmp);
		return ['ok' => true, 'dir' => $batchDir, 'total' => $total, 'errors' => $errors];
	}

	public function dryRunMmx(string $uid, string $zipBytes): array {
		$st = $this->stageZip($zipBytes, 'MMX archive');
		if (!($st['ok'] ?? false)) {
			return $st['fail'];
		}
		$batchDir = $st['dir'];
		$errors = $st['errors'];
		$total = $st['total'];
		$warnings = [];

		$manifestRaw = @file_get_contents($batchDir . '/manifest.json');
		$manifest = is_string($manifestRaw) ? json_decode($manifestRaw, true) : null;
		$kind = is_array($manifest) ? (string)($manifest['kind'] ?? 'notebook') : null;
		if (!is_array($manifest) || ($manifest['format'] ?? '') !== 'mmx' || !in_array($kind, ['notebook', 'page'], true)) {
			$this->rmrf($batchDir);
			return $this->fail('invalid_document', 'The archive manifest is missing or invalid.');
		}

		// Checksum verification BEFORE any user-visible write.
		$checksums = is_array($manifest['checksums'] ?? null) ? $manifest['checksums'] : [];
		foreach ($checksums as $path => $expected) {
			$f = $batchDir . '/' . $path;
			if (!is_file($f) || !hash_equals((string)$expected, hash_file('sha256', $f) ?: '')) {
				$errors[] = 'Checksum mismatch: ' . $path;
			}
		}

		// Page schema + duplicate-uuid validation.
		$pages = [];
		$seen = [];
		$collect = function (string $rel) use (&$pages, &$seen, &$errors, &$warnings, $batchDir): void {
			$raw = @file_get_contents($batchDir . '/' . $rel);
			$doc = is_string($raw) ? json_decode($raw, true) : null;
			if (!is_array($doc)) {
				$errors[] = 'Unreadable page file: ' . $rel;
				return;
			}
			$doc = Mmd1::normalizeDocument($doc);
			$v = Mmd1::validateDocument($doc);
			if (!($v['ok'] ?? false)) {
				$errors[] = 'Invalid page document: ' . $rel;
				return;
			}
			$uuid = (string)($doc['page']['uuid'] ?? '');
			if ($uuid === '' || isset($seen[$uuid])) {
				$errors[] = 'Duplicate or missing page uuid in archive.';
				return;
			}
			$seen[$uuid] = true;
			$pages[] = ['uuid' => $uuid, 'title' => (string)($doc['page']['title'] ?? ''), 'file' => $rel];
		};
		if ($kind === 'page') {
			if (!is_file($batchDir . '/page.mmpage')) {
				$errors[] = 'Missing page.mmpage';
			} else {
				$collect('page.mmpage');
			}
		} else {
			foreach ((array)($manifest['pages'] ?? []) as $p) {
				$rel = (string)($p['file'] ?? '');
				if ($rel === '' || str_contains($rel, '..')) {
					$errors[] = 'Bad page entry in manifest.';
					continue;
				}
				if (!is_file($batchDir . '/' . $rel)) {
					$errors[] = 'Missing page file: ' . $rel;
					continue;
				}
				$collect($rel);
			}
		}
		// Cross-check manifest pages vs collected uuids.
		$manifestUuids = array_map(static fn($p) => (string)($p['uuid'] ?? ''), (array)($manifest['pages'] ?? []));
		sort($manifestUuids);
		$docUuids = array_map(static fn($p) => $p['uuid'], $pages);
		sort($docUuids);
		if ($kind === 'notebook' && $manifestUuids !== $docUuids) {
			$warnings[] = 'Manifest page list and document uuids differ; documents win.';
		}

		$attachments = is_array($manifest['attachments'] ?? null) ? $manifest['attachments'] : [];
		$title = $kind === 'page'
			? (string)($pages[0]['title'] ?? 'Imported page')
			: (string)($manifest['notebook']['title'] ?? 'Imported notebook');

		// Collision check → user decision (rename / merge).
		$existing = null;
		if ($kind === 'notebook') {
			foreach ($this->notebooks->listNotebooks($uid) as $nb) {
				if (($nb['title'] ?? '') === $title) {
					$existing = $nb['uuid'] ?? null;
					break;
				}
			}
		}

		if ($errors !== []) {
			$this->rmrf($batchDir);
			return $this->fail('invalid_document', 'The archive failed validation.', 422) + ['errors' => $errors];
		}

		$summary = [
			'kind' => $kind,
			'title' => $title,
			'pages' => count($pages),
			'attachments' => count($attachments),
			'totalBytes' => $total,
			'warnings' => $warnings,
		];
		$batchUuid = $this->newBatch($uid, 'mmx', $batchDir, $summary + ['entries' => array_keys($checksums), 'manifest' => $manifest]);
		return [
			'success' => true,
			'batchUuid' => $batchUuid,
			'summary' => $summary,
			'decisionRequired' => $existing !== null,
			'existingNotebookUuid' => $existing,
		];
	}

	/**
	 * Commit a staged .mmx batch. `decision`: 'new'|'rename'|'merge'.
	 * Idempotent: re-committing a committed batch replays its result.
	 */
	public function commitMmx(string $uid, string $batchUuid, string $decision = 'new', ?string $newTitle = null, ?string $targetNotebookUuid = null): array {
		$row = $this->batchRow($uid, $batchUuid);
		if ($row === null) {
			return $this->fail('not_found', 'Import batch not found.', 404);
		}
		if ($row['status'] === 'committed') {
			return ['success' => true, 'idempotentReplay' => true, 'result' => json_decode((string)$row['undo_manifest'], true)['result'] ?? []];
		}
		if ($row['status'] !== 'staged') {
			return $this->fail('invalid_state', 'This import batch can no longer be committed.', 409);
		}
		$dir = (string)$row['staging_path'];
		$manifest = json_decode((string)$row['summary'], true)['manifest'] ?? null;
		if (!is_dir($dir) || !is_array($manifest)) {
			return $this->fail('invalid_state', 'The staged import has expired. Please upload again.', 409);
		}
		$kind = (string)($manifest['kind'] ?? 'notebook');
		$title = $newTitle !== null && $newTitle !== '' ? $newTitle : (string)($manifest['notebook']['title'] ?? 'Imported notebook');

		// Collision decision enforced server-side.
		$existingNb = null;
		if ($kind === 'notebook') {
			foreach ($this->notebooks->listNotebooks($uid) as $nb) {
				if (($nb['title'] ?? '') === (string)($manifest['notebook']['title'] ?? '')) {
					$existingNb = $nb;
					break;
				}
			}
		}
		if ($existingNb !== null && $decision === 'new') {
			return $this->fail('conflict', 'A notebook with this title already exists — choose rename or merge.', 409);
		}
		if ($decision === 'merge' && $targetNotebookUuid === null && $existingNb !== null) {
			$targetNotebookUuid = (string)$existingNb['uuid'];
		}

		$created = ['notebooks' => [], 'pages' => [], 'errors' => []];
		$uuidMap = []; // imported page uuid -> new uuid
		foreach ((array)($manifest['pages'] ?? []) as $p) {
			$uuidMap[(string)$p['uuid']] = $this->uuid();
		}

		try {
			if ($kind === 'page' || $decision === 'merge') {
				// Merge target: single section "Imported <title>" inside
				// the target (or first section of it).
				$nbUuid = $targetNotebookUuid ?? '';
				if ($nbUuid === '') {
					return $this->fail('validation', 'A target notebook is required to merge into.', 422);
				}
				$secs = $this->notebooks->listSections($uid, $nbUuid)['sections'] ?? [];
				$sec = $secs[0]['uuid'] ?? null;
				if ($sec === null) {
					$c = $this->notebooks->createSection($uid, $nbUuid, '', 'Imported');
					$sec = (string)($c['section']['uuid'] ?? '');
				}
				$targets = [$sec];
			} else {
				$created['notebooks'][] = $title;
				$nb = $this->notebooks->createNotebook($uid, $title, 'blank');
				if (!($nb['success'] ?? false)) {
					return $this->fail('storage_full', 'Could not create the notebook for this import.');
				}
				$nbUuid = (string)$nb['notebook']['uuid'];
				$created['notebooks'][0] = $nbUuid;
				// One section per imported .mmsection marker (title from marker), else default.
				$targets = [];
				foreach (glob($dir . '/markers/*.mmsection.json') ?: [] as $mf) {
					$m = json_decode((string)@file_get_contents($mf), true);
					$c = $this->notebooks->createSection($uid, $nbUuid, '', (string)($m['title'] ?? 'Section'));
					if (!empty($c['section']['uuid'])) {
						$targets[] = (string)$c['section']['uuid'];
					}
				}
				if ($targets === []) {
					$secs = $this->notebooks->listSections($uid, $nbUuid)['sections'] ?? [];
					$targets = [ $secs[0]['uuid'] ?? null ];
					if ($targets[0] === null) {
						$c = $this->notebooks->createSection($uid, $nbUuid, '', 'Imported');
						$targets = [(string)($c['section']['uuid'] ?? '')];
					}
				}
			}

			$pageFiles = $kind === 'page' ? ['page.mmpage'] : array_map(static fn($p) => (string)$p['file'], (array)$manifest['pages']);
			$i = 0;
			foreach ($pageFiles as $rel) {
				$raw = @file_get_contents($dir . '/' . $rel);
				$doc = is_string($raw) ? json_decode($raw, true) : null;
				if (!is_array($doc)) {
					$created['errors'][] = $rel;
					continue;
				}
				$doc = Mmd1::normalizeDocument($doc);
				$oldUuid = (string)$doc['page']['uuid'];
				$newUuid = $uuidMap[$oldUuid] ?? $this->uuid();
				$doc['page']['uuid'] = $newUuid;
				// Remap intra-batch wikilinks; external targets keep their uuid
				// (they will render broken if absent — correct semantics).
				array_walk_recursive($doc, function (&$v) use ($uuidMap): void {
					if (is_string($v) && str_starts_with($v, 'memocheck:page/')) {
						$t = substr($v, strlen('memocheck:page/'));
						if (isset($uuidMap[$t])) {
							$v = 'memocheck:page/' . $uuidMap[$t];
						}
					}
				});
				$sec = $targets[min($i, count($targets) - 1)];
				$c = $this->notebooks->createPageInSection($uid, (string)$sec, (string)$doc['page']['title'], '', $newUuid);
				if (!($c['success'] ?? false)) {
					$created['errors'][] = (string)$doc['page']['title'];
					$i++;
					continue;
				}
				$saved = $this->notebooks->savePage($uid, $newUuid, $doc, null);
				if (!($saved['success'] ?? false)) {
					$created['errors'][] = (string)$doc['page']['title'];
				} else {
					$created['pages'][] = $newUuid;
				}
				// Attachments for this page.
				foreach ((array)($manifest['attachments'] ?? []) as $att) {
					if (($att['pageUuid'] ?? '') !== $oldUuid) {
						continue;
					}
					$attPath = $dir . '/' . (string)$att['file'];
					if (!is_file($attPath)) {
						continue;
					}
					$upload = ['error' => UPLOAD_ERR_OK, 'name' => basename((string)$att['file']), 'tmp_name' => $attPath];
					$attRes = $this->notebooks->uploadAttachment($uid, $newUuid, $upload, (string)($att['attachmentId'] ?? '') ?: null);
					if (!($attRes['success'] ?? false)) {
						$created['errors'][] = 'attachment ' . basename((string)$att['file']) . ': ' . ($attRes['error'] ?? 'failed');
					}
				}
				$i++;
			}
		} finally {
			$this->rmrf($dir);
		}

		$result = [
			'createdNotebooks' => array_values(array_filter($created['notebooks'])),
			'createdPages' => $created['pages'],
			'created' => count($created['pages']) + (count(array_filter($created['notebooks'])) ? 1 : 0),
			'skipped' => 0,
			'failed' => count($created['errors']),
			'errors' => $created['errors'],
		];
		$this->setBatch($batchUuid, [
			'status' => 'committed',
			'committed_at' => [new \DateTime(), IQueryBuilder::PARAM_DATE],
			'undo_manifest' => json_encode(['notebooks' => array_values(array_filter($created['notebooks'])), 'pages' => $created['pages'], 'result' => $result]),
			'staging_path' => null,
		]);
		return ['success' => true, 'batchUuid' => $batchUuid, 'result' => $result];
	}

	/* ------------------------------------------------ markdown -------- */

	/**
	 * Stage a markdown/plain-text batch. Unsupported embedded HTML is
	 * stripped server-side; the dropped-construct count is reported.
	 */
	public function dryRunMarkdown(string $uid, array $files): array {
		if ($files === [] || count($files) > self::MAX_MARKDOWN_FILES) {
			return $this->fail('invalid_document', 'Provide between 1 and ' . self::MAX_MARKDOWN_FILES . ' files.');
		}
		$batchDir = sys_get_temp_dir() . '/mmc_stage_' . bin2hex(random_bytes(8));
		mkdir($batchDir, 0700, true);
		$staged = [];
		$dropped = 0;
		$warnings = [];
		foreach ($files as $f) {
			$name = basename((string)($f['name'] ?? 'note.md'));
			if ($this->isOneNotePackage($name)) {
				$this->rmrf($batchDir);
				return $this->oneNoteRefusal($name);
			}
			$raw = base64_decode((string)($f['base64'] ?? ''), true);
			if (!is_string($raw) || $raw === '' || strlen($raw) > self::MAX_FILE_BYTES) {
				$warnings[] = 'Skipped empty or oversized file: ' . $name;
				continue;
			}
			$dropped += preg_match_all('/<(script|style|iframe|object|embed)\b|\son\w+\s*=/i', $raw);
			$clean = preg_replace('/<script\b[^>]*>.*?<\/script>/is', '', $raw);
			$clean = preg_replace('/<style\b[^>]*>.*?<\/style>/is', '', (string)$clean);
			$clean = preg_replace('/\son\w+\s*=\s*("[^"]*"|\'[^\']*\'|[^\s>]+)/i', '', (string)$clean);
			$clean = strip_tags((string)$clean);
			$title = '';
			if (preg_match('/^#\s+(.+)$/m', $clean, $m)) {
				$title = trim($m[1]);
			}
			if ($title === '') {
				$title = preg_replace('/\.(md|markdown|txt)$/i', '', $name);
			}
			$path = $batchDir . '/' . count($staged) . '.md';
			file_put_contents($path, $clean);
			$staged[] = ['file' => basename($path), 'title' => $title, 'bytes' => strlen($clean)];
		}
		if ($staged === []) {
			$this->rmrf($batchDir);
			return $this->fail('invalid_document', 'No importable files in this batch.');
		}
		$summary = ['kind' => 'markdown', 'files' => count($staged), 'droppedConstructs' => $dropped, 'warnings' => $warnings, 'items' => array_map(static fn($s) => ['title' => $s['title'], 'bytes' => $s['bytes']], $staged)];
		$batchUuid = $this->newBatch($uid, 'markdown', $batchDir, $summary + ['staged' => $staged]);
		return ['success' => true, 'batchUuid' => $batchUuid, 'summary' => $summary];
	}

	public function commitMarkdown(string $uid, string $batchUuid, string $notebookUuid, string $sectionUuid): array {
		$row = $this->batchRow($uid, $batchUuid);
		if ($row === null) {
			return $this->fail('not_found', 'Import batch not found.', 404);
		}
		if ($row['status'] === 'committed') {
			return ['success' => true, 'idempotentReplay' => true, 'result' => json_decode((string)$row['undo_manifest'], true)['result'] ?? []];
		}
		if ($row['status'] !== 'staged') {
			return $this->fail('invalid_state', 'This import batch can no longer be committed.', 409);
		}
		$meta = json_decode((string)$row['summary'], true);
		$staged = $meta['staged'] ?? [];
		$dir = (string)$row['staging_path'];
		if (!is_dir($dir) || $staged === []) {
			return $this->fail('invalid_state', 'The staged import has expired. Please upload again.', 409);
		}
		$createdPages = [];
		$failed = [];
		foreach ($staged as $s) {
			$raw = @file_get_contents($dir . '/' . (string)$s['file']);
			if (!is_string($raw)) {
				$failed[] = (string)$s['title'];
				continue;
			}
			$res = $this->notebooks->importMarkdown($uid, $notebookUuid, $sectionUuid, (string)$s['title'], $raw);
			if (($res['success'] ?? false) && !empty($res['page']['uuid'])) {
				$createdPages[] = (string)$res['page']['uuid'];
			} else {
				$failed[] = (string)$s['title'];
			}
		}
		$this->rmrf($dir);
		$result = ['created' => count($createdPages), 'skipped' => 0, 'failed' => count($failed), 'errors' => $failed, 'createdPages' => $createdPages];
		$this->setBatch($batchUuid, [
			'status' => 'committed',
			'committed_at' => [new \DateTime(), IQueryBuilder::PARAM_DATE],
			'undo_manifest' => json_encode(['notebooks' => [], 'pages' => $createdPages, 'result' => $result]),
			'staging_path' => null,
		]);
		return ['success' => true, 'batchUuid' => $batchUuid, 'result' => $result];
	}

	/**
	 * One-action undo: removes ONLY entities created by this batch —
	 * never touches pre-existing content. Idempotent.
	 */
	public function undo(string $uid, string $batchUuid): array {
		$row = $this->batchRow($uid, $batchUuid);
		if ($row === null) {
			return $this->fail('not_found', 'Import batch not found.', 404);
		}
		if ($row['status'] === 'undone') {
			return ['success' => true, 'idempotentReplay' => true];
		}
		if ($row['status'] !== 'committed') {
			return $this->fail('invalid_state', 'Only committed imports can be undone.', 409);
		}
		$undo = json_decode((string)$row['undo_manifest'], true) ?: [];
		$removed = 0;
		foreach ((array)($undo['notebooks'] ?? []) as $nbUuid) {
			// Whole imported notebook — everything inside was created by
			// this batch, so folder delete is the batch's scope.
			if (is_string($nbUuid) && $this->isUuid($nbUuid)) {
				$res = $this->notebooks->deleteNotebook($uid, $nbUuid);
				if (($res['success'] ?? false)) {
					$removed++;
				}
			}
		}
		foreach ((array)($undo['pages'] ?? []) as $pageUuid) {
			if (is_string($pageUuid) && $this->isUuid($pageUuid)) {
				$res = $this->notebooks->deletePage($uid, $pageUuid);
				if (($res['success'] ?? false)) {
					$removed++;
				}
			}
		}
		$this->setBatch($batchUuid, [
			'status' => 'undone',
			'undone_at' => [new \DateTime(), IQueryBuilder::PARAM_DATE],
		]);
		return ['success' => true, 'removed' => $removed];
	}

	/* ------------------------------------------------ notion (OT-03) --- */

	/**
	 * Detect + stage + plan a Notion workspace export (Markdown&CSV or HTML
	 * flavor). Conversion runs eagerly in dry-run so the returned loss
	 * report is the truth, not a promise — every dropped or degraded
	 * construct is named with its reason. Nothing is written to user
	 * storage; the plan lives as notion-plan.json in the staging dir.
	 */
	public function dryRunNotion(string $uid, string $zipBytes): array {
		$st = $this->stageZip($zipBytes, 'Notion export');
		if (!($st['ok'] ?? false)) {
			return $st['fail'];
		}
		$dir = $st['dir'];
		$root = NotionExport::exportRoot($dir);
		$flavor = NotionExport::detectFlavor($root);
		if ($flavor === null) {
			$this->rmrf($dir);
			return $this->fail('unsupported_format', 'This does not look like a Notion export — expected a zip of Markdown/CSV or HTML files.');
		}

		$report = $st['errors'];
		$plan = [
			'flavor' => $flavor,
			'title' => NotionExport::cleanName(basename($root)),
			'node' => $this->notionNode($root, $root, 0, $flavor, $report),
		];
		$stats = $this->notionPlanStats($plan['node']);
		if ($stats['pages'] === 0 && $stats['rows'] === 0) {
			$this->rmrf($dir);
			return $this->fail('invalid_document', 'No importable pages were found in this export.');
		}
		$plan['report'] = $report;
		file_put_contents($dir . '/notion-plan.json', json_encode($plan));

		$title = $plan['title'];
		$existing = null;
		foreach ($this->notebooks->listNotebooks($uid) as $nb) {
			if (($nb['title'] ?? '') === $title) {
				$existing = $nb['uuid'] ?? null;
				break;
			}
		}

		$summary = [
			'kind' => 'notion',
			'flavor' => $flavor,
			'title' => $title,
			'pages' => $stats['pages'],
			'databases' => $stats['databases'],
			'rows' => $stats['rows'],
			'attachments' => $stats['attachments'],
			'totalBytes' => $st['total'],
			'warnings' => $st['errors'],
			// Titles-only accounting, capped — the full staged report is
			// readable until commit via the batch-report endpoint.
			'report' => array_slice($report, 0, 500),
			'reportTruncated' => count($report) > 500,
		];
		$batchUuid = $this->newBatch($uid, 'notion', $dir, $summary);
		return [
			'success' => true,
			'batchUuid' => $batchUuid,
			'summary' => $summary,
			'decisionRequired' => $existing !== null,
			'existingNotebookUuid' => $existing,
		];
	}

	/**
	 * Recursively map one export dir into a plan node. Child dirs become
	 * sections up to depth 3 — deeper trees flatten into the deepest legal
	 * section with one report line per moved item. A `Name <id>.csv` with
	 * a sibling `Name <id>/` folder is a database: the folder is consumed
	 * as row pages, not walked as a section.
	 *
	 * @return array<string,mixed>
	 */
	private function notionNode(string $dir, string $root, int $depth, string $flavor, array &$report): array {
		$node = ['title' => NotionExport::cleanName(basename($dir)), 'pages' => [], 'databases' => [], 'sections' => []];
		$ext = $flavor === 'html' ? 'html' : 'md';

		// First pass: databases. Group CSVs by cleaned stem — a `*_all.csv`
		// (the unfiltered variant) shadows its plain sibling.
		$csvs = [];
		foreach (scandir($dir) ?: [] as $name) {
			if (!is_file($dir . '/' . $name) || !str_ends_with(strtolower($name), '.csv')) {
				continue;
			}
			$stem = (string)preg_replace('/\.csv$/i', '', $name);
			$base = NotionExport::cleanName((string)preg_replace('/_all$/i', '', $stem) . '.csv');
			if (!isset($csvs[$base]) || str_ends_with(strtolower($stem), '_all')) {
				$csvs[$base] = $name;
			}
		}
		$dbDirs = [];
		foreach ($csvs as $base => $csvName) {
			$rowsDir = null;
			foreach (scandir($dir) ?: [] as $d) {
				if ($d === '.' || $d === '..') {
					continue;
				}
				if (is_dir($dir . '/' . $d) && NotionExport::cleanName($d) === $base) {
					$rowsDir = $dir . '/' . $d;
					break;
				}
			}
			$csv = NotionExport::csvRows($dir . '/' . $csvName);
			if ($csv['headers'] === []) {
				$report[] = 'database "' . $csvName . '" has no readable header row — skipped';
				continue;
			}
			$node['databases'][] = $this->notionDatabase($dir, $root, $csvName, $rowsDir, $csv, $ext, $flavor, $report);
			if ($rowsDir !== null) {
				$dbDirs[$rowsDir] = true;
			}
		}

		foreach (scandir($dir) ?: [] as $name) {
			if ($name === '.' || $name === '..') {
				continue;
			}
			$path = $dir . '/' . $name;
			if (is_dir($path)) {
				if (isset($dbDirs[$path])) {
					continue; // consumed as a database rows-folder
				}
				if ($depth + 1 > NotionExport::MAX_DEPTH) {
					$this->flattenDeepDir($path, $root, $flavor, $node, $report);
					continue;
				}
				$node['sections'][] = $this->notionNode($path, $root, $depth + 1, $flavor, $report);
				continue;
			}
			if (!is_file($path)) {
				continue;
			}
			$l = strtolower($name);
			if (str_ends_with($l, '.' . $ext) || ($flavor === 'markdown_csv' && str_ends_with($l, '.markdown'))) {
				$node['pages'][] = $this->notionPage($path, $root, $flavor, $report);
			} elseif (str_ends_with($l, '.csv')) {
				// Already handled in the first pass (or a lone CSV).
				continue;
			}
		}
		return $node;
	}

	/**
	 * Contents of a directory deeper than the section limit fold into the
	 * deepest legal section — every moved item gets a report line.
	 */
	private function flattenDeepDir(string $dir, string $root, string $flavor, array &$node, array &$report): void {
		$ext = $flavor === 'html' ? 'html' : 'md';
		foreach (scandir($dir) ?: [] as $name) {
			if ($name === '.' || $name === '..') {
				continue;
			}
			$path = $dir . '/' . $name;
			if (is_dir($path)) {
				$this->flattenDeepDir($path, $root, $flavor, $node, $report);
				continue;
			}
			$l = strtolower($name);
			if (str_ends_with($l, '.' . $ext) || ($flavor === 'markdown_csv' && str_ends_with($l, '.markdown'))) {
				$report[] = '"' . NotionExport::cleanName($name) . '" sat deeper than 3 levels — moved into "' . $node['title'] . '"';
				$node['pages'][] = $this->notionPage($path, $root, $flavor, $report);
			}
		}
	}

	/** @return array<string,mixed> */
	private function notionPage(string $path, string $root, string $flavor, array &$report): array {
		$raw = @file_get_contents($path);
		$blocks = [['blockId' => 'b' . bin2hex(random_bytes(8)), 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => '', 'marks' => []]]]];
		$imageRefs = [];
		if (is_string($raw) && $raw !== '') {
			if ($flavor === 'html') {
				$conv = NotionExport::htmlToBlocks($raw);
				if (($conv['ok'] ?? false) && ($conv['blocks'] ?? []) !== []) {
					$blocks = $conv['blocks'];
				}
				if (($conv['droppedImages'] ?? 0) > 0) {
					$report[] = '"' . NotionExport::cleanName(basename($path)) . '": ' . (int)$conv['droppedImages'] . ' image(s) not embedded — HTML exports carry no attachment binding';
				}
				if (count($blocks) >= 500) {
					$report[] = '"' . NotionExport::cleanName(basename($path)) . '": page reached the 500-block conversion cap — further content may not have been imported';
				}
				if (preg_match_all('/<img\b[^>]*\bsrc=["\']([^"\']+)["\']/i', $raw, $mm)) {
					foreach ($mm[1] as $src) {
						$imageRefs[] = ['src' => (string)$src, 'alt' => ''];
					}
				}
			} else {
				$sub = [];
				$conv = NotionExport::markdownToBlocks($raw, $sub);
				$blocks = $conv['blocks'];
				$imageRefs = $conv['imageRefs'];
				foreach ($sub as $r) {
					$report[] = '"' . NotionExport::cleanName(basename($path)) . '": ' . $r;
				}
			}
		}
		// Remote/unsafe image sources are not part of the export payload:
		// name each one in the loss report and keep it out of the plan
		// (and out of the attachment count) instead of skipping silently.
		$localRefs = [];
		foreach ($imageRefs as $ref) {
			$src = (string)($ref['src'] ?? '');
			if ($src === '' || str_starts_with($src, 'http') || str_contains($src, '..')) {
				$report[] = '"' . NotionExport::cleanName(basename($path)) . '": image "' . basename($src) . '" skipped — remote or unsafe source is not part of the export';
				continue;
			}
			$localRefs[] = $ref;
		}
		return [
			'title' => NotionExport::cleanName(basename($path)),
			'source' => $this->relTo($path, $root),
			'blocks' => $blocks,
			'imageRefs' => $localRefs,
		];
	}

	/**
	 * One Notion DB: CSV columns → properties per row; the sibling folder
	 * supplies row-page markdown by title. Rows without a file still import
	 * (properties only); files without a row import as plain section pages.
	 *
	 * @param array{headers:list<string>,rows:list<list<string>>} $csv
	 * @return array<string,mixed>
	 */
	private function notionDatabase(string $dir, string $root, string $csvName, ?string $rowsDir, array $csv, string $ext, string $flavor, array &$report): array {
		$title = NotionExport::cleanName($csvName);
		$files = [];
		if ($rowsDir !== null) {
			foreach (scandir($rowsDir) ?: [] as $f) {
				if (is_file($rowsDir . '/' . $f) && (str_ends_with(strtolower($f), '.' . $ext) || str_ends_with(strtolower($f), '.markdown'))) {
					$files[NotionExport::cleanName($f)] = $rowsDir . '/' . $f;
				}
			}
		}
		$rows = [];
		foreach ($csv['rows'] as $i => $cells) {
			$name = trim((string)($cells[0] ?? ''));
			$rowTitle = $name !== '' ? $name : 'Row ' . ($i + 1);
			$mapped = NotionExport::rowToProperties($csv['headers'], $cells, ['imported-from', 'source']);
			foreach ($mapped['report'] as $r) {
				$report[] = '"' . $rowTitle . '" (' . $title . '): ' . $r;
			}
			$rows[] = [
				'title' => $rowTitle,
				'props' => $mapped['props'],
				'file' => $files[$rowTitle] ?? null,
				'source' => $this->relTo($dir . '/' . $csvName, $root),
			];
			unset($files[$rowTitle]);
		}
		foreach (array_keys($files) as $leftover) {
			$report[] = '"' . $leftover . '" (' . $title . '): page not listed in the CSV — imported as a normal page';
		}
		$report[] = '"' . $title . '": formula and rollup columns import as static text — they no longer compute';
		return [
			'title' => $title,
			'flavor' => $flavor,
			'rows' => $rows,
			'leftoverFiles' => array_values($files),
		];
	}

	/** @return array{pages:int,databases:int,rows:int,attachments:int} */
	private function notionPlanStats(array $node): array {
		$s = ['pages' => count($node['pages']), 'databases' => count($node['databases']), 'rows' => 0, 'attachments' => 0];
		foreach ($node['pages'] as $p) {
			$s['attachments'] += count($p['imageRefs']);
		}
		foreach ($node['databases'] as $db) {
			$s['rows'] += count($db['rows']);
		}
		foreach ($node['sections'] as $sec) {
			$sub = $this->notionPlanStats($sec);
			foreach ($sub as $k => $v) {
				$s[$k] += $v;
			}
		}
		return $s;
	}

	private function relTo(string $path, string $root): string {
		$root = rtrim($root, '/') . '/';
		return str_starts_with($path, $root) ? substr($path, strlen($root)) : basename($path);
	}

	/**
	 * Commit a staged Notion import. Idempotent: re-committing a committed
	 * batch replays its recorded result. `decision`: 'new' | 'rename' |
	 * 'merge' (merge → one "Imported <title>" section in the target).
	 */
	public function commitNotion(string $uid, string $batchUuid, string $decision = 'new', ?string $newTitle = null, ?string $targetNotebookUuid = null): array {
		$row = $this->batchRow($uid, $batchUuid);
		if ($row === null) {
			return $this->fail('not_found', 'Import batch not found.', 404);
		}
		if ($row['status'] === 'committed') {
			return ['success' => true, 'idempotentReplay' => true, 'result' => json_decode((string)$row['undo_manifest'], true)['result'] ?? []];
		}
		if ($row['status'] !== 'staged') {
			return $this->fail('invalid_state', 'This import batch can no longer be committed.', 409);
		}
		$dir = (string)$row['staging_path'];
		$plan = is_file($dir . '/notion-plan.json') ? json_decode((string)@file_get_contents($dir . '/notion-plan.json'), true) : null;
		if (!is_dir($dir) || !is_array($plan) || !is_array($plan['node'] ?? null)) {
			return $this->fail('invalid_state', 'The staged import has expired. Please upload again.', 409);
		}
		$root = NotionExport::exportRoot($dir);
		$title = $newTitle !== null && $newTitle !== '' ? $newTitle : (string)($plan['title'] ?? 'Notion import');

		// Collision decision enforced server-side.
		$existingNb = null;
		foreach ($this->notebooks->listNotebooks($uid) as $nb) {
			if (($nb['title'] ?? '') === (string)($plan['title'] ?? '')) {
				$existingNb = $nb;
				break;
			}
		}
		if ($existingNb !== null && $decision === 'new') {
			return $this->fail('conflict', 'A notebook with this title already exists — choose rename or merge.', 409);
		}
		if ($decision === 'merge' && $targetNotebookUuid === null && $existingNb !== null) {
			$targetNotebookUuid = (string)$existingNb['uuid'];
		}

		$created = ['notebooks' => [], 'pages' => [], 'errors' => []];
		try {
			if ($decision === 'merge') {
				$nbUuid = $targetNotebookUuid ?? '';
				if ($nbUuid === '') {
					return $this->fail('validation', 'A target notebook is required to merge into.', 422);
				}
				$secs = $this->notebooks->listSections($uid, $nbUuid)['sections'] ?? [];
				$sec = $secs[0]['uuid'] ?? null;
				if ($sec === null) {
					$c = $this->notebooks->createSection($uid, $nbUuid, '', 'Imported');
					$sec = (string)($c['section']['uuid'] ?? '');
				}
				$topSection = $sec;
			} else {
				$nb = $this->notebooks->createNotebook($uid, $title, 'blank');
				if (!($nb['success'] ?? false)) {
					return $this->fail('storage_full', 'Could not create the notebook for this import.');
				}
				$nbUuid = (string)$nb['notebook']['uuid'];
				$created['notebooks'][] = $nbUuid;
				$topSection = '';
			}
			$this->notionCommitNode($uid, $nbUuid, $topSection, $plan['node'], $root, $created);
		} finally {
			$this->rmrf($dir);
		}

		$result = [
			'createdNotebooks' => array_values(array_filter($created['notebooks'])),
			'createdPages' => $created['pages'],
			'created' => count($created['pages']) + (count(array_filter($created['notebooks'])) ? 1 : 0),
			'skipped' => 0,
			'failed' => count($created['errors']),
			'errors' => $created['errors'],
		];
		$this->setBatch($batchUuid, [
			'status' => 'committed',
			'committed_at' => [new \DateTime(), IQueryBuilder::PARAM_DATE],
			'undo_manifest' => json_encode(['notebooks' => array_values(array_filter($created['notebooks'])), 'pages' => $created['pages'], 'result' => $result]),
			'staging_path' => null,
		]);
		return ['success' => true, 'batchUuid' => $batchUuid, 'result' => $result];
	}

	/**
	 * Recreate one plan node inside a section (or the notebook root when
	 * $sectionUuid === ''). Child sections recurse; databases get their
	 * own section containing the index page + row pages.
	 */
	private function notionCommitNode(string $uid, string $nbUuid, string $sectionUuid, array $node, string $root, array &$created): void {
		foreach ((array)($node['pages'] ?? []) as $p) {
			$this->notionCommitPage($uid, $sectionUuid, $nbUuid, $p, $root, [], $created);
		}
		foreach ((array)($node['databases'] ?? []) as $db) {
			$this->notionCommitDatabase($uid, $nbUuid, $sectionUuid, $db, $root, $created);
		}
		foreach ((array)($node['sections'] ?? []) as $sec) {
			$c = $this->notebooks->createSection($uid, $nbUuid, $sectionUuid, (string)($sec['title'] ?? 'Section'));
			$secUuid = (string)($c['section']['uuid'] ?? '');
			if ($secUuid === '') {
				$created['errors'][] = 'section ' . ($sec['title'] ?? '?');
				continue;
			}
			$this->notionCommitNode($uid, $nbUuid, $secUuid, $sec, $root, $created);
		}
	}

	/**
	 * One database → its own section: row pages first (so their uuids
	 * exist), then the generated index page linking every row.
	 */
	private function notionCommitDatabase(string $uid, string $nbUuid, string $parentSectionUuid, array $db, string $root, array &$created): void {
		$dbTitle = (string)($db['title'] ?? 'Database');
		$c = $this->notebooks->createSection($uid, $nbUuid, $parentSectionUuid, $dbTitle);
		$secUuid = (string)($c['section']['uuid'] ?? '');
		if ($secUuid === '') {
			$created['errors'][] = 'database ' . $dbTitle;
			return;
		}
		$links = [];
		foreach ((array)($db['rows'] ?? []) as $r) {
			$blocks = [['blockId' => 'b' . bin2hex(random_bytes(8)), 'kind' => 'paragraph', 'indent' => 0, 'runs' => [['text' => '', 'marks' => []]]]];
			$imageRefs = [];
			$file = $r['file'] ?? null;
			if (is_string($file) && is_file($file)) {
				$ext = strtolower(pathinfo($file, PATHINFO_EXTENSION));
				$raw = @file_get_contents($file);
				if (is_string($raw) && $raw !== '') {
					if ($ext === 'html' || $ext === 'htm') {
						$conv = NotionExport::htmlToBlocks($raw);
						if (($conv['ok'] ?? false) && ($conv['blocks'] ?? []) !== []) {
							$blocks = $conv['blocks'];
						}
						if (preg_match_all('/<img\b[^>]*\bsrc=["\']([^"\']+)["\']/i', $raw, $mm)) {
							foreach ($mm[1] as $src) {
								$imageRefs[] = ['src' => (string)$src, 'alt' => ''];
							}
						}
					} else {
						$sub = [];
						$conv = NotionExport::markdownToBlocks($raw, $sub);
						$blocks = $conv['blocks'];
						$imageRefs = $conv['imageRefs'];
					}
				}
			}
			$pageUuid = $this->notionCommitPage($uid, $secUuid, $nbUuid, [
				'title' => (string)($r['title'] ?? 'Row'),
				'source' => (string)($r['source'] ?? ''),
				'blocks' => $blocks,
				'imageRefs' => $imageRefs,
				'pageDir' => is_string($file) ? dirname($file) : dirname($root),
			], $root, is_array($r['props'] ?? null) ? $r['props'] : [], $created);
			if ($pageUuid !== null) {
				$links[] = ['uuid' => $pageUuid, 'title' => (string)($r['title'] ?? 'Row')];
			}
		}
		foreach ((array)($db['leftoverFiles'] ?? []) as $leftover) {
			$rep = [];
			$this->notionCommitPage($uid, $secUuid, $nbUuid, $this->notionPage((string)$leftover, $root, (string)($db['flavor'] ?? 'markdown_csv'), $rep), $root, [], $created);
		}
		// Index page last — every row link exists by now.
		$blocks = [['blockId' => 'b' . bin2hex(random_bytes(8)), 'kind' => 'paragraph', 'indent' => 0,
			'runs' => [['text' => 'Every row of this imported database. The board view groups them by their status property.', 'marks' => []]]]];
		foreach ($links as $l) {
			$blocks[] = ['blockId' => 'b' . bin2hex(random_bytes(8)), 'kind' => 'bulletItem', 'indent' => 0,
				'runs' => [['text' => $l['title'], 'marks' => [], 'link' => ['href' => 'memocheck:page/' . $l['uuid']]]]];
		}
		$this->notionCommitPage($uid, $secUuid, $nbUuid, [
			'title' => $dbTitle . ' index',
			'source' => '',
			'blocks' => $blocks,
			'imageRefs' => [],
		], $root, [], $created);
	}

	/**
	 * Create one imported page: provenance + caller properties, text
	 * object from converted blocks, image objects bound to uploaded
	 * attachments through the FM-06 path.
	 *
	 * @return ?string the new page uuid, or null on failure
	 */
	private function notionCommitPage(string $uid, string $sectionUuid, string $nbUuid, array $p, string $root, array $props, array &$created): ?string {
		$title = trim((string)($p['title'] ?? '')) !== '' ? trim((string)$p['title']) : 'Untitled';
		$c = $sectionUuid !== ''
			? $this->notebooks->createPageInSection($uid, $sectionUuid, $title)
			: $this->notebooks->createPage($uid, $nbUuid, '', $title);
		$pageUuid = (string)($c['page']['uuid'] ?? '');
		if (!($c['success'] ?? false) || $pageUuid === '') {
			$created['errors'][] = $title;
			return null;
		}

		$doc = Mmd1::newPage($pageUuid, $title, $this->now(), $uid);
		$doc['page']['properties'] = ['imported-from' => 'notion']
			+ ((string)($p['source'] ?? '') !== '' ? ['source' => mb_substr((string)$p['source'], 0, 256)] : [])
			+ $props;

		$objects = [];
		$blocks = is_array($p['blocks'] ?? null) ? $p['blocks'] : [];
		if ($blocks !== []) {
			if (count($blocks) > 500) {
				$created['errors'][] = 'page "' . $title . '" exceeded the 500-block import cap — ' . (count($blocks) - 500) . ' block(s) were not imported';
			}
			$obj = Mmd1::createObject('text', $this->uuid(), $this->now(), $uid, ['x' => 40, 'y' => 40, 'w' => 560, 'h' => 200, 'z' => 1]);
			$obj['data'] = ['blocks' => array_slice($blocks, 0, 500)];
			$objects[] = $obj;
		}
		// Images: upload through the FM-06 path, then bind an image object
		// to each — the object uuid doubles as the attachment id, matching
		// the app's own convention.
		$z = 2;
		$pageDir = (string)($p['pageDir'] ?? dirname($root . '/' . (string)($p['source'] ?? 'x')));
		foreach ((array)($p['imageRefs'] ?? []) as $ref) {
			$src = (string)($ref['src'] ?? '');
			if ($src === '' || str_starts_with($src, 'http') || str_contains($src, '..')) {
				// Remote or unsafe — not part of the export payload. Named
				// in the commit result, never skipped silently (OT-03).
				$created['errors'][] = 'attachment ' . basename($src) . ' of "' . $title . '": remote or unsafe source skipped';
				continue;
			}
			$attPath = $pageDir . '/' . str_replace('%20', ' ', $src);
			if (!is_file($attPath)) {
				$created['errors'][] = 'attachment ' . basename($src) . ' of "' . $title . '"';
				continue;
			}
			$objUuid = $this->uuid();
			$upload = ['error' => UPLOAD_ERR_OK, 'name' => basename($src), 'tmp_name' => $attPath];
			$attRes = $this->notebooks->uploadAttachment($uid, $pageUuid, $upload, $objUuid);
			if (!($attRes['success'] ?? false)) {
				$created['errors'][] = 'attachment ' . basename($src) . ' of "' . $title . '": ' . ($attRes['error'] ?? 'failed');
				continue;
			}
			$obj = Mmd1::createObject('image', $objUuid, $this->now(), $uid, ['x' => 40, 'y' => 40, 'w' => 320, 'h' => 240, 'z' => $z++]);
			$obj['data']['embeddedAttachmentId'] = $objUuid;
			$obj['data']['altText'] = mb_substr((string)($ref['alt'] ?? ''), 0, 256);
			$objects[] = $obj;
		}
		$doc['page']['objects'] = $objects;

		$saved = $this->notebooks->savePage($uid, $pageUuid, $doc, null);
		if (!($saved['success'] ?? false)) {
			$created['errors'][] = $title;
			return null;
		}
		$created['pages'][] = $pageUuid;
		return $pageUuid;
	}

	/**
	 * Downloadable loss report for any import batch — titles and reasons
	 * only, never page content.
	 */
	public function batchReport(string $uid, string $batchUuid): array {
		$row = $this->batchRow($uid, $batchUuid);
		if ($row === null) {
			return $this->fail('not_found', 'Import batch not found.', 404);
		}
		$summary = json_decode((string)$row['summary'], true) ?: [];
		return [
			'success' => true,
			'batchUuid' => $batchUuid,
			'kind' => (string)($row['kind'] ?? ''),
			'status' => (string)($row['status'] ?? ''),
			'title' => (string)($summary['title'] ?? ''),
			'counts' => array_intersect_key($summary, array_flip(['pages', 'databases', 'rows', 'attachments', 'files', 'droppedConstructs'])),
			'report' => (array)($summary['report'] ?? []),
			'reportTruncated' => (bool)($summary['reportTruncated'] ?? false),
			'warnings' => (array)($summary['warnings'] ?? []),
		];
	}

	private function now(): string {
		return gmdate('Y-m-d\TH:i:s\Z');
	}

	/* ------------------- document bundle (OT-04 Path B) ---------------- */

	/**
	 * Stage a document bundle (OneNote desktop-exported PDF/DOCX zips, or
	 * any mixed document zip). Text extraction runs in dry-run so the
	 * report is the truth — per-file outcome named, nothing written to
	 * user storage.
	 */
	public function dryRunBundle(string $uid, string $zipBytes): array {
		$st = $this->stageZip($zipBytes, 'document bundle');
		if (!($st['ok'] ?? false)) {
			return $st['fail'];
		}
		$dir = $st['dir'];
		$report = $st['errors'];
		$files = [];
		foreach (NotionExport::walkFiles($dir) as $rel) {
			if ($rel === 'bundle-plan.json') {
				continue;
			}
			$c = DocBundle::classify($rel);
			$abs = $dir . '/' . $rel;
			if (!$c['supported']) {
				$report[] = '"' . basename($rel) . '": skipped — ' . $c['label'];
				continue;
			}
			$ex = DocBundle::extractText($abs, $c['type']);
			if ($ex['reason'] !== '') {
				$report[] = '"' . basename($rel) . '": ' . $ex['reason'] . ' — the file still imports as a readable attachment';
			} elseif ($ex['truncated']) {
				$report[] = '"' . basename($rel) . '": extracted text capped at 16000 characters';
			}
			$files[] = [
				'title' => DocBundle::fileTitle($rel),
				'source' => $rel,
				'type' => $c['type'],
				'sizeBytes' => (int)@filesize($abs),
				'text' => $ex['text'],
			];
		}
		if ($files === []) {
			$this->rmrf($dir);
			return $this->fail('invalid_document', 'No importable documents were found in this bundle — PDF, DOCX, TXT, MD or RTF files are supported.');
		}
		// Notebook title: the wrapper folder's cleaned name when the zip
		// carries one, otherwise a neutral label.
		$title = 'Document import';
		$topDirs = [];
		foreach (NotionExport::walkFiles($dir) as $rel) {
			$top = explode('/', $rel)[0];
			if ($top !== $rel) {
				$topDirs[$top] = true;
			}
		}
		if (count($topDirs) === 1) {
			$title = NotionExport::cleanName((string)array_key_first($topDirs));
		}
		$plan = ['title' => $title, 'files' => $files];
		file_put_contents($dir . '/bundle-plan.json', json_encode($plan));
		$existing = null;
		foreach ($this->notebooks->listNotebooks($uid) as $nb) {
			if (($nb['title'] ?? '') === $title) {
				$existing = $nb['uuid'] ?? null;
				break;
			}
		}
		$summary = [
			'kind' => 'bundle',
			'title' => $title,
			'files' => count($files),
			'pages' => count($files),
			'totalBytes' => $st['total'],
			'warnings' => $st['errors'],
			'report' => array_slice($report, 0, 500),
			'reportTruncated' => count($report) > 500,
		];
		$batchUuid = $this->newBatch($uid, 'bundle', $dir, $summary);
		return [
			'success' => true,
			'batchUuid' => $batchUuid,
			'summary' => $summary,
			'decisionRequired' => $existing !== null,
			'existingNotebookUuid' => $existing,
		];
	}

	/**
	 * Commit a staged bundle: one page per file, original as an embedded
	 * `file` object plus extracted plaintext for search. Same decision
	 * gate + idempotency + undo boundary as the other import profiles.
	 */
	public function commitBundle(string $uid, string $batchUuid, string $decision = 'new', ?string $newTitle = null, ?string $targetNotebookUuid = null): array {
		$row = $this->batchRow($uid, $batchUuid);
		if ($row === null) {
			return $this->fail('not_found', 'Import batch not found.', 404);
		}
		if ($row['status'] === 'committed') {
			return ['success' => true, 'idempotentReplay' => true, 'result' => json_decode((string)$row['undo_manifest'], true)['result'] ?? []];
		}
		if ($row['status'] !== 'staged') {
			return $this->fail('invalid_state', 'This import batch can no longer be committed.', 409);
		}
		$dir = (string)$row['staging_path'];
		$plan = is_file($dir . '/bundle-plan.json') ? json_decode((string)@file_get_contents($dir . '/bundle-plan.json'), true) : null;
		if (!is_dir($dir) || !is_array($plan) || !is_array($plan['files'] ?? null)) {
			return $this->fail('invalid_state', 'The staged import has expired. Please upload again.', 409);
		}
		$title = $newTitle !== null && $newTitle !== '' ? $newTitle : (string)($plan['title'] ?? 'Document import');
		$existingNb = null;
		foreach ($this->notebooks->listNotebooks($uid) as $nb) {
			if (($nb['title'] ?? '') === (string)($plan['title'] ?? '')) {
				$existingNb = $nb;
				break;
			}
		}
		if ($existingNb !== null && $decision === 'new') {
			return $this->fail('conflict', 'A notebook with this title already exists — choose rename or merge.', 409);
		}
		if ($decision === 'merge' && $targetNotebookUuid === null && $existingNb !== null) {
			$targetNotebookUuid = (string)$existingNb['uuid'];
		}

		$created = ['notebooks' => [], 'pages' => [], 'errors' => []];
		try {
			if ($decision === 'merge') {
				$nbUuid = $targetNotebookUuid ?? '';
				if ($nbUuid === '') {
					return $this->fail('validation', 'A target notebook is required to merge into.', 422);
				}
				$secs = $this->notebooks->listSections($uid, $nbUuid)['sections'] ?? [];
				$topSection = $secs[0]['uuid'] ?? null;
				if ($topSection === null) {
					$c = $this->notebooks->createSection($uid, $nbUuid, '', 'Imported');
					$topSection = (string)($c['section']['uuid'] ?? '');
				}
			} else {
				$nb = $this->notebooks->createNotebook($uid, $title, 'blank');
				if (!($nb['success'] ?? false)) {
					return $this->fail('storage_full', 'Could not create the notebook for this import.');
				}
				$nbUuid = (string)$nb['notebook']['uuid'];
				$created['notebooks'][] = $nbUuid;
				$topSection = '';
			}
			foreach ((array)$plan['files'] as $f) {
				$this->bundleCommitFile($uid, $topSection, $nbUuid, $f, $dir, $created);
			}
		} finally {
			$this->rmrf($dir);
		}

		$result = [
			'createdNotebooks' => array_values(array_filter($created['notebooks'])),
			'createdPages' => $created['pages'],
			'created' => count($created['pages']) + (count(array_filter($created['notebooks'])) ? 1 : 0),
			'skipped' => 0,
			'failed' => count($created['errors']),
			'errors' => $created['errors'],
		];
		$this->setBatch($batchUuid, [
			'status' => 'committed',
			'committed_at' => [new \DateTime(), IQueryBuilder::PARAM_DATE],
			'undo_manifest' => json_encode(['notebooks' => array_values(array_filter($created['notebooks'])), 'pages' => $created['pages'], 'result' => $result]),
			'staging_path' => null,
		]);
		return ['success' => true, 'batchUuid' => $batchUuid, 'result' => $result];
	}

	/** One bundle file → one page: file object + extracted-text object. */
	private function bundleCommitFile(string $uid, string $sectionUuid, string $nbUuid, array $f, string $dir, array &$created): ?string {
		$title = trim((string)($f['title'] ?? '')) !== '' ? trim((string)$f['title']) : 'Untitled';
		$c = $sectionUuid !== ''
			? $this->notebooks->createPageInSection($uid, $sectionUuid, $title)
			: $this->notebooks->createPage($uid, $nbUuid, '', $title);
		$pageUuid = (string)($c['page']['uuid'] ?? '');
		if (!($c['success'] ?? false) || $pageUuid === '') {
			$created['errors'][] = $title;
			return null;
		}
		$doc = Mmd1::newPage($pageUuid, $title, $this->now(), $uid);
		$doc['page']['properties'] = ['imported-from' => 'onenote-bundle']
			+ ((string)($f['source'] ?? '') !== '' ? ['source' => mb_substr((string)$f['source'], 0, 256)] : []);

		$objects = [];
		$abs = $dir . '/' . (string)($f['source'] ?? '');
		if (!is_file($abs)) {
			$created['errors'][] = 'file missing for "' . $title . '"';
			$this->notebooks->deletePage($uid, $pageUuid);
			return null;
		}
		$objUuid = $this->uuid();
		$upload = ['error' => UPLOAD_ERR_OK, 'name' => basename((string)$f['source']), 'tmp_name' => $abs];
		$attRes = $this->notebooks->uploadAttachment($uid, $pageUuid, $upload, $objUuid);
		if (!($attRes['success'] ?? false)) {
			$created['errors'][] = 'attachment of "' . $title . '": ' . ($attRes['error'] ?? 'failed');
		} else {
			$preview = match ((string)($f['type'] ?? '')) {
				'pdf' => 'pdf', 'txt', 'md', 'rtf' => 'text', default => 'none',
			};
			$obj = Mmd1::createObject('file', $objUuid, $this->now(), $uid, ['x' => 40, 'y' => 40, 'w' => 320, 'h' => 64, 'z' => 1]);
			$obj['data'] = [
				'embeddedAttachmentId' => $objUuid,
				'displayName' => basename((string)$f['source']),
				'mime' => (string)($attRes['attachment']['mime'] ?? 'application/octet-stream'),
				'sizeBytes' => (int)($f['sizeBytes'] ?? 0),
				'previewKind' => $preview,
			];
			$objects[] = $obj;
		}
		$text = trim((string)($f['text'] ?? ''));
		$blocks = [];
		if ($text !== '') {
			foreach (array_slice(preg_split('/\n{2,}/', $text) ?: [], 0, 200) as $para) {
				$para = mb_substr(trim((string)$para), 0, 4000);
				if ($para === '') {
					continue;
				}
				$blocks[] = ['blockId' => 'b' . bin2hex(random_bytes(8)), 'kind' => 'paragraph', 'indent' => 0,
					'runs' => [['text' => $para, 'marks' => []]]];
			}
		}
		if ($blocks !== []) {
			$obj = Mmd1::createObject('text', $this->uuid(), $this->now(), $uid, ['x' => 40, 'y' => 120, 'w' => 560, 'h' => 200, 'z' => 2]);
			$obj['data'] = ['blocks' => $blocks];
			$objects[] = $obj;
		}
		$doc['page']['objects'] = $objects;

		$saved = $this->notebooks->savePage($uid, $pageUuid, $doc, null);
		if (!($saved['success'] ?? false)) {
			$created['errors'][] = $title;
			return null;
		}
		$created['pages'][] = $pageUuid;
		return $pageUuid;
	}

	private function uuid(): string {
		$d = random_bytes(16);
		$d[6] = chr((ord($d[6]) & 0x0f) | 0x40);
		$d[8] = chr((ord($d[8]) & 0x3f) | 0x80);
		$hex = bin2hex($d);
		return sprintf('%s-%s-%s-%s-%s', substr($hex, 0, 8), substr($hex, 8, 4), substr($hex, 12, 4), substr($hex, 16, 4), substr($hex, 20));
	}

	private function isUuid(string $s): bool {
		return (bool)preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $s);
	}
}
