<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCP\IAppConfig;

/**
 * Revision bookkeeping and idempotency claims (SPEC.md FM-07).
 */
class OpLogService {
	private const APP_ID = 'memocheck';
	private const SYNC_GENERATION_KEY = 'sync_generation';

	public function __construct(
		private \OCP\IDBConnection $db,
		private IAppConfig $appConfig,
	) {
	}

	/**
	 * @return array{revision:int,syncGeneration:string}
	 */
	public function ensureRevision(string $pageUuid): array {
		$syncGeneration = $this->syncGeneration();
		$this->db->beginTransaction();
		try {
			$qb = $this->db->getQueryBuilder();
			$qb->select('*')->from('mmc_page_rev')
				->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)));
			$r = $qb->executeQuery();
			$row = $r->fetch();
			$r->closeCursor();
			if (!is_array($row)) {
				$i = $this->db->getQueryBuilder();
				$i->insert('mmc_page_rev')->values([
					'page_uuid' => $i->createNamedParameter($pageUuid),
					'revision' => $i->createNamedParameter(0, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
					'sync_generation' => $i->createNamedParameter($syncGeneration),
					'updated_at' => $i->createNamedParameter(gmdate('Y-m-d H:i:s')),
				]);
				$i->executeStatement();
				$this->db->commit();
				return ['revision' => 0, 'syncGeneration' => $syncGeneration];
			}
			$rowGeneration = (string)($row['sync_generation'] ?? '');
			if ($rowGeneration === '') {
				$u = $this->db->getQueryBuilder();
				$u->update('mmc_page_rev')
					->set('sync_generation', $u->createNamedParameter($syncGeneration))
					->where($u->expr()->eq('page_uuid', $u->createNamedParameter($pageUuid)));
				$u->executeStatement();
				$rowGeneration = $syncGeneration;
			}
			$this->db->commit();
			return ['revision' => (int)($row['revision'] ?? 0), 'syncGeneration' => $rowGeneration];
		} catch (\Throwable $e) {
			$this->db->rollBack();
			throw $e;
		}
	}

	public function syncGeneration(): string {
		$value = $this->appConfig->getValueString(self::APP_ID, self::SYNC_GENERATION_KEY, '');
		if ($value === '') {
			$value = $this->uuid();
			$this->appConfig->setValueString(self::APP_ID, self::SYNC_GENERATION_KEY, $value);
		}
		return $value;
	}

	public function nextRevision(string $pageUuid, ?string $lastWriterUid = null, ?string $etag = null, ?string $stateHash = null): int {
		$this->ensureRevision($pageUuid);
		$this->db->beginTransaction();
		try {
			$qb = $this->db->getQueryBuilder();
			$qb->select('revision', 'sync_generation')->from('mmc_page_rev')
				->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)));
			$r = $qb->executeQuery();
			$row = $r->fetch();
			$r->closeCursor();
			$rev = (is_array($row) ? (int)($row['revision'] ?? 0) : 0) + 1;
			$u = $this->db->getQueryBuilder();
			$u->update('mmc_page_rev')
				->set('revision', $u->createNamedParameter($rev, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT))
				->set('updated_at', $u->createNamedParameter(gmdate('Y-m-d H:i:s')))
				->where($u->expr()->eq('page_uuid', $u->createNamedParameter($pageUuid)));
			if ($lastWriterUid !== null) {
				$u->set('last_writer_uid', $u->createNamedParameter($lastWriterUid));
			}
			if ($etag !== null) {
				$u->set('etag', $u->createNamedParameter($etag));
			}
			if ($stateHash !== null) {
				$u->set('state_hash', $u->createNamedParameter($stateHash));
			}
			$u->executeStatement();
			$this->db->commit();
			return $rev;
		} catch (\Throwable $e) {
			$this->db->rollBack();
			throw $e;
		}
	}

	/** @return array<string,mixed>|null */
	public function getClaim(string $actorUid, string $batchUuid): ?array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_op_claim')
			->where($qb->expr()->eq('actor_uid', $qb->createNamedParameter($actorUid)))
			->andWhere($qb->expr()->eq('batch_uuid', $qb->createNamedParameter($batchUuid)));
		$r = $qb->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		if (!is_array($row)) {
			return null;
		}
		$response = json_decode((string)($row['response_json'] ?? ''), true);
		return is_array($response) ? $response : null;
	}

	/** @param array<string,mixed> $response */
	public function storeClaim(string $actorUid, string $batchUuid, string $pageUuid, ?int $resultRevision, array $response): bool {
		try {
			$qb = $this->db->getQueryBuilder();
			$qb->insert('mmc_op_claim')->values([
				'actor_uid' => $qb->createNamedParameter($actorUid),
				'batch_uuid' => $qb->createNamedParameter($batchUuid),
				'page_uuid' => $qb->createNamedParameter($pageUuid),
				'result_revision' => $qb->createNamedParameter($resultRevision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
				'response_json' => $qb->createNamedParameter(json_encode($response, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)),
				'created_at' => $qb->createNamedParameter(gmdate('Y-m-d H:i:s')),
			]);
			$qb->executeStatement();
			return true;
		} catch (\OCP\DB\Exception $e) {
			// A concurrent retry may have won the unique (actor,batch) race.
			if ($e->getReason() !== \OCP\DB\Exception::REASON_UNIQUE_CONSTRAINT_VIOLATION) {
				throw $e;
			}
			$this->updateClaim($actorUid, $batchUuid, $resultRevision, $response);
			return false;
		}
	}

	public function updateClaim(string $actorUid, string $batchUuid, ?int $resultRevision, array $response): void {
		$qb = $this->db->getQueryBuilder();
		$qb->update('mmc_op_claim')
			->set('result_revision', $qb->createNamedParameter($resultRevision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT))
			->set('response_json', $qb->createNamedParameter(json_encode($response, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)))
			->where($qb->expr()->eq('actor_uid', $qb->createNamedParameter($actorUid)))
			->andWhere($qb->expr()->eq('batch_uuid', $qb->createNamedParameter($batchUuid)));
		$qb->executeStatement();
	}

	/**
	 * @param list<array<string,mixed>> $ops
	 */
	public function appendBatch(string $pageUuid, string $actorUid, string $batchUuid, int $baseRevision, int $resultRevision, array $ops): void {
		foreach ($ops as $op) {
			if (!is_array($op)) {
				continue;
			}
			$op['batchUuid'] = $batchUuid;
			$op['actorUid'] = $actorUid;
			$op['baseRevision'] = $baseRevision;
			$this->appendOp($pageUuid, $op, $resultRevision);
		}
	}

	/**
	 * Snapshot metadata for the version history list (no note body).
	 *
	 * @return list<array{snapshotId:int,revision:int,createdAt:string,byteSize:int,stateHash:string,actorUid:?string,externalEdit:bool}>
	 */
	public function listSnapshots(string $pageUuid, int $limit = 50, int $cursor = 0): array {
		$limit = max(1, min(50, $limit));
		$qb = $this->db->getQueryBuilder();
		$qb->select('id', 'revision', 'byte_count', 'state_hash', 'created_at', 'actor_uid', 'external_edit')
			->from('mmc_snapshots')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->orderBy('revision', 'DESC')
			->addOrderBy('id', 'DESC')
			->setMaxResults($limit);
		if ($cursor > 0) {
			$qb->andWhere($qb->expr()->lt('id', $qb->createNamedParameter($cursor, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)));
		}
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		$out = [];
		foreach ((is_array($rows) ? $rows : []) as $row) {
			$out[] = $this->snapshotMetadata($row);
		}
		return $out;
	}

	/** @return array{snapshotId:int,revision:int,createdAt:string,byteSize:int,stateHash:string,actorUid:?string,externalEdit:bool} */
	private function snapshotMetadata(array $row): array {
		return [
			'snapshotId' => (int)($row['id'] ?? 0),
			'revision' => (int)($row['revision'] ?? 0),
			'createdAt' => (string)($row['created_at'] ?? ''),
			'byteSize' => (int)($row['byte_count'] ?? 0),
			'stateHash' => (string)($row['state_hash'] ?? ''),
			'actorUid' => isset($row['actor_uid']) && $row['actor_uid'] !== '' ? (string)$row['actor_uid'] : null,
			'externalEdit' => (bool)($row['external_edit'] ?? false),
		];
	}

	/** @return array<string,mixed>|null */
	public function snapshotAtRevision(string $pageUuid, int $revision): ?array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_snapshots')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->eq('revision', $qb->createNamedParameter($revision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))
			->setMaxResults(1);
		$r = $qb->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		return is_array($row) ? $row : null;
	}

	/** @return array<string,mixed>|null */
	public function getSnapshot(string $pageUuid, int $snapshotId): ?array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_snapshots')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->eq('id', $qb->createNamedParameter($snapshotId, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))
			->setMaxResults(1);
		$r = $qb->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		return is_array($row) ? $row : null;
	}

	/** @return array<string,mixed>|null */
	public function nearestSnapshot(string $pageUuid, int $revision): ?array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_snapshots')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->lte('revision', $qb->createNamedParameter($revision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))
			->orderBy('revision', 'DESC')
			->setMaxResults(1);
		$r = $qb->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		return is_array($row) ? $row : null;
	}

	/** @return list<array<string,mixed>> */
	public function allSnapshots(string $pageUuid): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_snapshots')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->orderBy('revision', 'DESC');
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return is_array($rows) ? $rows : [];
	}

	public function insertSnapshot(string $pageUuid, int $revision, string $appDataPath, string $stateHash, int $byteCount, ?string $actorUid, bool $externalEdit): int {
		$qb = $this->db->getQueryBuilder();
		$qb->insert('mmc_snapshots')->values([
			'page_uuid' => $qb->createNamedParameter($pageUuid),
			'revision' => $qb->createNamedParameter($revision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
			'appdata_path' => $qb->createNamedParameter($appDataPath),
			'state_hash' => $qb->createNamedParameter($stateHash),
			'byte_count' => $qb->createNamedParameter($byteCount, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
			'created_at' => $qb->createNamedParameter(gmdate('Y-m-d H:i:s')),
			'actor_uid' => $qb->createNamedParameter($actorUid),
			'external_edit' => $qb->createNamedParameter($externalEdit, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_BOOL),
		]);
		$qb->executeStatement();
		return (int)$qb->getLastInsertId();
	}

	public function deleteSnapshot(int $snapshotId): void {
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_snapshots')
			->where($qb->expr()->eq('id', $qb->createNamedParameter($snapshotId, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)));
		$qb->executeStatement();
	}

	/**
	 * Operations after a server op cursor, oldest first.
	 *
	 * @return list<array<string,mixed>>
	 */
	public function listOps(string $pageUuid, int $sinceId = 0, int $limit = 100): array {
		$limit = max(1, min(200, $limit));
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_ops')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->gt('id', $qb->createNamedParameter($sinceId, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))
			->orderBy('id', 'ASC')
			->setMaxResults($limit);
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return $this->decodeOps(is_array($rows) ? $rows : []);
	}

	/**
	 * Global change feed (SPEC.md §5.15 `GET /api/mobile/v1/changes`):
	 * operations across a set of pages (the caller passes only uuids the
	 * user can read), ordered by server sequence, newest-cursor semantics.
	 *
	 * @param list<string> $pageUuids
	 * @return list<array<string,mixed>>
	 */
	public function opsForPages(array $pageUuids, int $sinceId = 0, int $limit = 50): array {
		$limit = max(1, min(200, $limit));
		if ($pageUuids === []) {
			return [];
		}
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_ops')
			->where($qb->expr()->gt('id', $qb->createNamedParameter($sinceId, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->in('page_uuid', $qb->createNamedParameter($pageUuids, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_STR_ARRAY)))
			->orderBy('id', 'ASC')
			->setMaxResults($limit);
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return $this->decodeOps(is_array($rows) ? $rows : []);
	}

	/**
	 * Highest op id globally — cursor seed for a fresh bootstrap.
	 */
	public function maxOpId(): int {
		$qb = $this->db->getQueryBuilder();
		$qb->select($qb->func()->max('id'))->from('mmc_ops');
		$r = $qb->executeQuery();
		$v = $r->fetchOne();
		$r->closeCursor();
		return (int)$v;
	}

	/**
	 * Operations needed to replay from a snapshot/revision up to a target
	 * revision, oldest first.
	 *
	 * @return list<array<string,mixed>>
	 */
	public function opsAfterRevision(string $pageUuid, int $afterRevision): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_ops')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->gt('result_revision', $qb->createNamedParameter($afterRevision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)))
			->orderBy('id', 'ASC');
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return $this->decodeOps(is_array($rows) ? $rows : []);
	}

	public function countOpsAfterRevision(string $pageUuid, int $afterRevision): int {
		$qb = $this->db->getQueryBuilder();
		$qb->select($qb->func()->count('id'))->from('mmc_ops')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->gt('result_revision', $qb->createNamedParameter($afterRevision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)));
		$r = $qb->executeQuery();
		$count = (int)$r->fetchOne();
		$r->closeCursor();
		return $count;
	}

	/** @param list<array<string,mixed>> $rows @return list<array<string,mixed>> */
	private function decodeOps(array $rows): array {
		$out = [];
		foreach ($rows as $row) {
			$op = json_decode((string)($row['payload_json'] ?? ''), true);
			if (!is_array($op)) {
				continue;
			}
			$op['id'] = (int)($row['id'] ?? 0);
			$op['resultRevision'] = (int)($row['result_revision'] ?? 0);
			$op['createdAt'] = (string)($row['created_at'] ?? '');
			$out[] = $op;
		}
		return $out;
	}


	/** @param array<string,mixed> $op */
	public function appendOp(string $pageUuid, array $op, ?int $resultRevision): void {
		try {
			$qb = $this->db->getQueryBuilder();
			$qb->insert('mmc_ops')->values([
				'page_uuid' => $qb->createNamedParameter($pageUuid),
				'op_uuid' => $qb->createNamedParameter((string)($op['opUuid'] ?? $this->uuid())),
				'batch_uuid' => $qb->createNamedParameter(isset($op['batchUuid']) && $op['batchUuid'] !== '' ? (string)$op['batchUuid'] : null),
				'actor_uid' => $qb->createNamedParameter(isset($op['actorUid']) && $op['actorUid'] !== '' ? (string)$op['actorUid'] : null),
				'device_id' => $qb->createNamedParameter(isset($op['deviceId']) ? (string)$op['deviceId'] : null),
				'base_revision' => $qb->createNamedParameter((int)($op['baseRevision'] ?? 0), \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
				'result_revision' => $qb->createNamedParameter($resultRevision, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT),
				'op_type' => $qb->createNamedParameter((string)($op['type'] ?? 'unknown')),
				'payload_json' => $qb->createNamedParameter(json_encode($op, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)),
				'created_at' => $qb->createNamedParameter(gmdate('Y-m-d H:i:s')),
			]);
			$qb->executeStatement();
		} catch (\OCP\DB\Exception $e) {
			if ($e->getReason() !== \OCP\DB\Exception::REASON_UNIQUE_CONSTRAINT_VIOLATION) {
				throw $e;
			}
		}
	}

	/**
	 * Pages that have retained merge input (for retention iteration).
	 *
	 * @return list<string>
	 */
	public function pagesWithOps(): array {
		$qb = $this->db->getQueryBuilder();
		$qb->selectDistinct('page_uuid')->from('mmc_ops');
		$r = $qb->executeQuery();
		$out = [];
		while (($row = $r->fetch()) !== false) {
			$out[] = (string)$row['page_uuid'];
		}
		$r->closeCursor();
		return $out;
	}

	/**
	 * Retention (SPEC.md FM-07): an op may be purged once it is covered by a
	 * snapshot AND falls outside the newest $keepLatest ops of the page OR is
	 * older than $maxAgeDays — whichever boundary is reached first.
	 */
	public function purgeOpsForPage(string $pageUuid, int $keepLatest, int $maxAgeDays): int {
		$keepLatest = max(1, $keepLatest);
		$maxAgeDays = max(1, $maxAgeDays);
		$latestSnapshotRev = 0;
		$qb = $this->db->getQueryBuilder();
		$qb->select('revision')->from('mmc_snapshots')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->orderBy('revision', 'DESC')
			->setMaxResults(1);
		$r = $qb->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		if (is_array($row)) {
			$latestSnapshotRev = (int)$row['revision'];
		}
		if ($latestSnapshotRev <= 0) {
			return 0; // nothing snapshot-covered — keep merge input intact
		}
		// Ops outside the newest N of this page.
		$qb = $this->db->getQueryBuilder();
		$qb->select('id')->from('mmc_ops')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->orderBy('id', 'DESC')
			->setMaxResults($keepLatest);
		$r = $qb->executeQuery();
		$keep = [];
		while (($row = $r->fetch()) !== false) {
			$keep[] = (int)$row['id'];
		}
		$r->closeCursor();

		$ageCutoff = gmdate('Y-m-d H:i:s', time() - $maxAgeDays * 86400);
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_ops')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->lte('result_revision', $qb->createNamedParameter($latestSnapshotRev, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT)));
		if ($keep !== []) {
			// Keep the newest N; purge older-than-window rows regardless.
			$qb->andWhere($qb->expr()->orX(
				$qb->expr()->notIn('id', $qb->createNamedParameter($keep, \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_INT_ARRAY)),
				$qb->expr()->lt('created_at', $qb->createNamedParameter($ageCutoff)),
			));
		} else {
			$qb->andWhere($qb->expr()->lt('created_at', $qb->createNamedParameter($ageCutoff)));
		}
		return $qb->executeStatement();
	}

	/** Idempotency claims older than retention are safe to drop. */
	public function purgeClaimsOlderThan(int $days): int {
		$cutoff = gmdate('Y-m-d H:i:s', time() - max(1, $days) * 86400);
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_op_claim')
			->where($qb->expr()->lt('created_at', $qb->createNamedParameter($cutoff)));
		return $qb->executeStatement();
	}

	/* ── Conflict tray index (mmc_conflicts, SPEC.md FM-07) ───────── */

	/** @param list<array<string,mixed>> $conflicts */
	public function recordConflicts(string $pageUuid, array $conflicts, string $batchUuid): void {
		foreach ($conflicts as $c) {
			$objectUuid = (string)($c['objectUuid'] ?? '');
			$conflictUuid = (string)($c['conflictUuid'] ?? '');
			if ($conflictUuid === '') {
				continue;
			}
			try {
				$qb = $this->db->getQueryBuilder();
				$qb->insert('mmc_conflicts')->values([
					'page_uuid' => $qb->createNamedParameter($pageUuid),
					'object_uuid' => $qb->createNamedParameter($objectUuid),
					'conflict_object_uuid' => $qb->createNamedParameter($conflictUuid),
					'batch_uuid' => $qb->createNamedParameter($batchUuid !== '' ? $batchUuid : null),
					'state' => $qb->createNamedParameter('open'),
					'created_at' => $qb->createNamedParameter(gmdate('Y-m-d H:i:s')),
				]);
				$qb->executeStatement();
			} catch (\Throwable) {
				// Index is rebuildable — the document conflict copy is canonical.
			}
		}
	}

	/** Mark conflict rows resolved when a conflict_resolve op applied. */
	public function resolveConflict(string $pageUuid, string $conflictObjectUuid, string $resolution): void {
		$qb = $this->db->getQueryBuilder();
		$qb->update('mmc_conflicts')
			->set('state', $qb->createNamedParameter('resolved'))
			->set('resolution', $qb->createNamedParameter($resolution))
			->set('resolved_at', $qb->createNamedParameter(gmdate('Y-m-d H:i:s')))
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->eq('conflict_object_uuid', $qb->createNamedParameter($conflictObjectUuid)));
		$qb->executeStatement();
	}

	/** @return list<array<string,mixed>> */
	public function openConflicts(string $pageUuid): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_conflicts')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->eq('state', $qb->createNamedParameter('open')))
			->orderBy('id', 'ASC');
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return is_array($rows) ? $rows : [];
	}

	private function uuid(): string {
		$data = random_bytes(16);
		$data[6] = chr((ord($data[6]) & 0x0f) | 0x40);
		$data[8] = chr((ord($data[8]) & 0x3f) | 0x80);
		return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($data), 4));
	}
}
