<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCP\Files\AppData\IAppDataFactory;
use OCP\Files\NotFoundException;
use OCP\IAppConfig;
use Psr\Log\LoggerInterface;

/**
 * Compressed canonical snapshots in private appdata plus retention metadata
 * (SPEC.md FM-07). Snapshot loss never touches canonical Files content.
 */
class SnapshotService {
	private const APP_ID = 'memocheck';
	public const MAX_SNAPSHOTS_PER_PAGE = 50;
	public const MAX_AGE_DAYS = 180;
	public const OP_SNAPSHOT_INTERVAL = 200;

	public function __construct(
		private IAppDataFactory $appDataFactory,
		private OpLogService $opLog,
		private IAppConfig $appConfig,
		private LoggerInterface $logger,
	) {
	}

	/**
	 * Write a canonical snapshot for a revision unless one already exists.
	 * Returns the snapshot id, or null when the snapshot could not be stored.
	 */
	private static function isUniqueConstraintViolation(\Throwable $e): bool {
		if ($e instanceof \OCP\DB\Exception && $e->getReason() === \OCP\DB\Exception::REASON_UNIQUE_CONSTRAINT_VIOLATION) {
			return true;
		}
		$previous = $e->getPrevious();
		return $previous instanceof \Throwable && self::isUniqueConstraintViolation($previous);
	}

	public function writeSnapshot(string $pageUuid, int $revision, string $canonical, ?string $actorUid = null, bool $externalEdit = false): ?int {
		$existing = $this->opLog->snapshotAtRevision($pageUuid, $revision);
		if ($existing !== null) {
			return (int)($existing['id'] ?? 0);
		}
		$hash = hash('sha256', $canonical);
		$compressed = function_exists('gzencode') ? gzencode($canonical, 6) : false;
		$payload = $compressed !== false ? $compressed : $canonical;
		$extension = $compressed !== false ? '.json.gz' : '.json';
		$filename = sprintf('%012d-%s%s', $revision, substr($hash, 0, 12), $extension);
		$relative = 'snapshots/' . $pageUuid;
		$appDataPath = $relative . '/' . $filename;
		try {
			$folder = $this->appDataFactory->get(self::APP_ID);
			try {
				$snapshotsFolder = $folder->getFolder('snapshots');
			} catch (NotFoundException $e) {
				$snapshotsFolder = $folder->newFolder('snapshots');
			}
			$pageFolder = $snapshotsFolder->getOrCreateFolder($pageUuid);
			$folder = $pageFolder;
			if ($folder->fileExists($filename)) {
				$folder->getFile($filename)->delete();
			}
			$file = $folder->newFile($filename);
			$file->putContent($payload);
			try {
				$id = $this->opLog->insertSnapshot(
					$pageUuid,
					$revision,
					$appDataPath,
					$hash,
					strlen($canonical),
					$actorUid,
					$externalEdit
				);
			} catch (\Throwable $e) {
				if (!self::isUniqueConstraintViolation($e)) {
					throw $e;
				}
				// Concurrent writer recorded this revision first — its row is
				// the authority. Remove the orphaned file and reuse that row.
				try { $file->delete(); } catch (\Throwable) {}
				$winner = $this->opLog->snapshotAtRevision($pageUuid, $revision);
				return $winner !== null ? (int)($winner['id'] ?? 0) : null;
			}
			$this->prune($pageUuid);
			return $id;
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck snapshot write failed for ' . $pageUuid, ['exception' => $e]);
			return null;
		}
	}

	/**
	 * Snapshot when the configured operation interval or age boundary is due.
	 */
	public function maybeWriteSnapshot(string $pageUuid, int $revision, string $canonical, ?string $actorUid = null): ?int {
		$latest = $this->opLog->nearestSnapshot($pageUuid, $revision);
		if (!is_array($latest)) {
			return $this->writeSnapshot($pageUuid, $revision, $canonical, $actorUid);
		}
		$latestRevision = (int)($latest['revision'] ?? 0);
		$ops = $this->opLog->countOpsAfterRevision($pageUuid, $latestRevision);
		$createdAt = strtotime((string)($latest['created_at'] ?? ''));
		$stale = $createdAt !== false && (time() - $createdAt) >= 86400;
		if ($ops >= self::OP_SNAPSHOT_INTERVAL || $stale) {
			return $this->writeSnapshot($pageUuid, $revision, $canonical, $actorUid);
		}
		return (int)($latest['id'] ?? 0);
	}

	/** @param array<string,mixed> $row */
	public function readSnapshot(array $row): ?string {
		$path = (string)($row['appdata_path'] ?? '');
		if ($path === '') {
			return null;
		}
		$parts = explode('/', $path);
		$filename = array_pop($parts);
		if (!is_string($filename) || $filename === '') {
			return null;
		}
		$folder = $this->appDataFactory->get(self::APP_ID);
		foreach ($parts as $part) {
			if ($part === '') {
				continue;
			}
			$folder = $folder->getFolder($part);
		}
		try {
			$content = $folder->getFile($filename)->getContent();
		} catch (\Throwable $e) {
			return null;
		}
		if (str_ends_with($filename, '.json.gz')) {
			$decoded = function_exists('gzdecode') ? gzdecode($content) : false;
			if ($decoded === false) {
				return null;
			}
			$content = $decoded;
		}
		$expected = (string)($row['state_hash'] ?? '');
		if ($expected !== '' && !hash_equals($expected, hash('sha256', $content))) {
			return null;
		}
		return $content;
	}

	/**
	 * Delete snapshots beyond the newest N and any older than the age horizon.
	 */
	public function prune(string $pageUuid): void {
		$rows = $this->opLog->allSnapshots($pageUuid);
		$cutoff = time() - ($this->retentionDays() * 86400);
		$seen = 0;
		foreach ($rows as $row) {
			$seen++;
			$created = strtotime((string)($row['created_at'] ?? ''));
			$tooOld = $created !== false && $created < $cutoff;
			if ($seen <= self::MAX_SNAPSHOTS_PER_PAGE && !$tooOld) {
				continue;
			}
			$this->deleteSnapshotRow($row);
		}
	}

	/** @param array<string,mixed> $row */
	private function deleteSnapshotRow(array $row): void {
		$path = (string)($row['appdata_path'] ?? '');
		if ($path !== '') {
			$parts = explode('/', $path);
			$filename = array_pop($parts);
			try {
				$folder = $this->appDataFactory->get(self::APP_ID);
				foreach ($parts as $part) {
					if ($part !== '') {
						$folder = $folder->getFolder($part);
					}
				}
				if (is_string($filename) && $filename !== '') {
					$folder->getFile($filename)->delete();
				}
			} catch (\Throwable $e) {
				// Metadata cleanup continues even when the blob is already gone.
			}
		}
		$this->opLog->deleteSnapshot((int)($row['id'] ?? 0));
	}

	public function retentionDays(): int {
		$configured = $this->appConfig->getValueInt(self::APP_ID, 'snapshot_retention_days', self::MAX_AGE_DAYS);
		return max(1, min(self::MAX_AGE_DAYS, $configured));
	}
}
