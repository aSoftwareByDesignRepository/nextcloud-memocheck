<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\Document\Mmd1;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\Files\File;
use OCP\Files\Folder;
use OCP\Files\IRootFolder;
use OCP\Files\Node;
use OCP\IDBConnection;

/**
 * Derived file index (mmc_file_index). Canonical content never lives here.
 */
class IndexService {
	public function __construct(
		private IDBConnection $db,
		private IRootFolder $rootFolder,
	) {
	}

	/** @param array<string,mixed> $marker */
	public function indexNotebook(Folder $folder, array $marker, string $now): void {
		$uuid = (string)($marker['notebookUuid'] ?? '');
		if ($uuid === '') {
			return;
		}
		$this->upsert(
			(int)$folder->getId(),
			'notebook',
			$uuid,
			null,
			$this->pathHash($folder),
			(string)$folder->getEtag(),
			hash('sha256', json_encode($marker, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)),
			'current',
			$now
		);
	}

	/** @param array<string,mixed> $marker */
	public function indexSection(Folder $folder, array $marker, string $notebookUuid, string $now): void {
		$uuid = (string)($marker['sectionUuid'] ?? '');
		if ($uuid === '') {
			return;
		}
		$this->upsert(
			(int)$folder->getId(),
			'section',
			$uuid,
			$notebookUuid !== '' ? $notebookUuid : null,
			$this->pathHash($folder),
			(string)$folder->getEtag(),
			hash('sha256', json_encode($marker, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)),
			'current',
			$now
		);
	}

	/** @param array<string,mixed> $doc */
	public function indexPage(string $userId, File $file, string $pageUuid, string $notebookUuid, string $sectionUuid, array $doc): void {
		$this->upsert(
			(int)$file->getId(),
			'page',
			$pageUuid,
			$notebookUuid !== '' ? $notebookUuid : null,
			$this->pathHash($file),
			(string)$file->getEtag(),
			hash('sha256', Mmd1::canonicalizeDocument($doc)),
			'current',
			gmdate('Y-m-d H:i:s')
		);
		$this->syncPageDerived($userId, $pageUuid, $doc);
	}

	/**
	 * Rebuild the per-page sidecar rows (refs + remind) from a canonical
	 * document. Orphaned/template pages keep their own file_index state
	 * but still need their sidecars rebuilt on reindex.
	 *
	 * @param array<string,mixed> $doc
	 */
	public function syncPageDerived(string $userId, string $pageUuid, array $doc): void {
		$this->replaceRefs($pageUuid, Mmd1::extractReferences($doc));
		$remind = $doc['page']['properties']['remind'] ?? null;
		$this->syncRemindRow($pageUuid, $userId, is_string($remind) ? $remind : null);
	}

	/**
	 * DD-03: `mmc_remind_idx` tracks who last wrote a page's `remind`
	 * property. Setter-only notification attribution lives here, never in
	 * document content — an editor can change `remind` but cannot spoof who
	 * gets notified. When the remind value changes the new writer becomes
	 * the attribution target; unchanged values keep the recorded setter.
	 * Called from indexPage on every write and reindex, so rows appear for
	 * reminds written through any path (ops, create, import, restore).
	 */
	public function syncRemindRow(string $pageUuid, string $actor, ?string $remind): void {
		if ($remind === null || $remind === '' || mb_strlen($remind) > 64) {
			$del = $this->db->getQueryBuilder();
			$del->delete('mmc_remind_idx')
				->where($del->expr()->eq('page_uuid', $del->createNamedParameter($pageUuid)));
			$del->executeStatement();
			return;
		}
		$sel = $this->db->getQueryBuilder();
		$sel->select('set_by', 'remind')->from('mmc_remind_idx')
			->where($sel->expr()->eq('page_uuid', $sel->createNamedParameter($pageUuid)));
		$r = $sel->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		$now = new \DateTimeImmutable('now', new \DateTimeZone('UTC'));
		if ($row === false) {
			$ins = $this->db->getQueryBuilder();
			$ins->insert('mmc_remind_idx')->values([
				'page_uuid' => $ins->createNamedParameter($pageUuid),
				'set_by' => $ins->createNamedParameter($actor),
				'remind' => $ins->createNamedParameter($remind),
				'updated_at' => $ins->createNamedParameter($now, IQueryBuilder::PARAM_DATETIME_IMMUTABLE),
			]);
			$ins->executeStatement();
			return;
		}
		if ((string)$row['remind'] !== $remind) {
			$upd = $this->db->getQueryBuilder();
			$upd->update('mmc_remind_idx')
				->set('remind', $upd->createNamedParameter($remind))
				->set('set_by', $upd->createNamedParameter($actor))
				->set('updated_at', $upd->createNamedParameter($now, IQueryBuilder::PARAM_DATETIME_IMMUTABLE))
				->where($upd->expr()->eq('page_uuid', $upd->createNamedParameter($pageUuid)));
			$upd->executeStatement();
		}
	}

	/** @return list<array<string,mixed>> */
	public function remindRows(int $limit = 500): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('page_uuid', 'set_by', 'remind')->from('mmc_remind_idx')
			->orderBy('id', 'ASC')->setMaxResults($limit);
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return is_array($rows) ? $rows : [];
	}

	public function deleteRemindRow(string $pageUuid): void {
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_remind_idx')
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)));
		$qb->executeStatement();
	}

	/** Content is truth: resync the cached remind value, keeping attribution. */
	public function updateRemindRowValue(string $pageUuid, string $remind): void {
		$qb = $this->db->getQueryBuilder();
		$qb->update('mmc_remind_idx')
			->set('remind', $qb->createNamedParameter($remind))
			->set('updated_at', $qb->createNamedParameter(new \DateTimeImmutable('now', new \DateTimeZone('UTC')), IQueryBuilder::PARAM_DATETIME_IMMUTABLE))
			->where($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)));
		$qb->executeStatement();
	}

	public function remindSentExists(string $uid, string $pageUuid, string $sendDate): bool {
		$qb = $this->db->getQueryBuilder();
		$qb->select('id')->from('mmc_remind_sent')
			->where($qb->expr()->eq('uid', $qb->createNamedParameter($uid)))
			->andWhere($qb->expr()->eq('page_uuid', $qb->createNamedParameter($pageUuid)))
			->andWhere($qb->expr()->eq('send_date', $qb->createNamedParameter($sendDate)));
		$r = $qb->executeQuery();
		$row = $r->fetch();
		$r->closeCursor();
		return $row !== false;
	}

	/** Reminder notifications already emitted to a user on a date — the ≤20/day ceiling input. The 'digest' marker has its own weekly budget and is excluded. */
	public function remindSentCountFor(string $uid, string $sendDate): int {
		$qb = $this->db->getQueryBuilder();
		$qb->select($qb->func()->count('id'))->from('mmc_remind_sent')
			->where($qb->expr()->eq('uid', $qb->createNamedParameter($uid)))
			->andWhere($qb->expr()->eq('send_date', $qb->createNamedParameter($sendDate)))
			->andWhere($qb->expr()->neq('page_uuid', $qb->createNamedParameter('digest')));
		$r = $qb->executeQuery();
		$count = (int)$r->fetchOne();
		$r->closeCursor();
		return $count;
	}

	/** Insert-or-ignore: the unique (uid,page_uuid,send_date) key makes reruns safe. */
	public function recordRemindSent(string $uid, string $pageUuid, string $sendDate): void {
		try {
			$ins = $this->db->getQueryBuilder();
			$ins->insert('mmc_remind_sent')->values([
				'uid' => $ins->createNamedParameter($uid),
				'page_uuid' => $ins->createNamedParameter($pageUuid),
				'send_date' => $ins->createNamedParameter($sendDate),
				'sent_at' => $ins->createNamedParameter(new \DateTimeImmutable('now', new \DateTimeZone('UTC')), IQueryBuilder::PARAM_DATETIME_IMMUTABLE),
			]);
			$ins->executeStatement();
		} catch (\OCP\DB\Exception $e) {
			if ($e->getReason() !== \OCP\DB\Exception::REASON_UNIQUE_CONSTRAINT_VIOLATION) {
				throw $e;
			}
		}
	}

	public function purgeRemindSentBefore(\DateTimeImmutable $cutoff): int {
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_remind_sent')
			->where($qb->expr()->lt('sent_at', $qb->createNamedParameter($cutoff, IQueryBuilder::PARAM_DATETIME_IMMUTABLE)));
		return $qb->executeStatement();
	}

	/**
	 * Bound agent-audit growth: the forensic trail keeps a fixed horizon.
	 * The table belongs to the synced agent-auth pack; this is app-owned
	 * operational retention, not a pack edit.
	 */
	public function purgeAgentAuditBefore(\DateTimeImmutable $cutoff): int {
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_agent_audit')
			->where($qb->expr()->lt('created_at', $qb->createNamedParameter($cutoff->getTimestamp(), IQueryBuilder::PARAM_INT)));
		return $qb->executeStatement();
	}

	/** Most recent resurface-digest send for the weekly gate, or null. */
	public function lastDigestSentAt(string $uid): ?\DateTimeImmutable {
		$qb = $this->db->getQueryBuilder();
		$qb->select('sent_at')->from('mmc_remind_sent')
			->where($qb->expr()->eq('uid', $qb->createNamedParameter($uid)))
			->andWhere($qb->expr()->eq('page_uuid', $qb->createNamedParameter('digest')))
			->orderBy('sent_at', 'DESC')->setMaxResults(1);
		$r = $qb->executeQuery();
		$raw = $r->fetchOne();
		$r->closeCursor();
		if (!is_string($raw) || $raw === '') {
			return null;
		}
		$dt = \DateTimeImmutable::createFromFormat('Y-m-d H:i:s', $raw, new \DateTimeZone('UTC'));
		return $dt === false ? null : $dt;
	}

	/**
	 * Reference extraction into mmc_ref_idx (FM-10/FM-14): rows carry
	 * source page, target type/uuid, containing block context and a snippet
	 * seed so backlinks never re-parse documents at query time.
	 *
	 * @param list<array<string,mixed>> $refs
	 */
	private function replaceRefs(string $pageUuid, array $refs): void {
		$del = $this->db->getQueryBuilder();
		$del->delete('mmc_ref_idx')
			->where($del->expr()->eq('source_page_uuid', $del->createNamedParameter($pageUuid)));
		$del->executeStatement();
		foreach ($refs as $ref) {
			$ins = $this->db->getQueryBuilder();
			$ins->insert('mmc_ref_idx')
				->values([
					'source_page_uuid' => $ins->createNamedParameter($pageUuid),
					'target_type' => $ins->createNamedParameter((string)($ref['type'] ?? '')),
					'target_uuid' => $ins->createNamedParameter((string)($ref['target'] ?? '')),
					'block_id' => $ins->createNamedParameter(
						isset($ref['sourceBlockId']) && is_string($ref['sourceBlockId']) ? $ref['sourceBlockId'] : null),
					'snippet' => $ins->createNamedParameter(
						isset($ref['snippet']) && is_string($ref['snippet']) ? mb_substr($ref['snippet'], 0, 512) : null),
					'indexed_at' => $ins->createNamedParameter(new \DateTimeImmutable('now', new \DateTimeZone('UTC')), \OCP\DB\QueryBuilder\IQueryBuilder::PARAM_DATETIME_IMMUTABLE),
				]);
			$ins->executeStatement();
		}
	}

	/**
	 * Backlink rows for a target page (FM-14): source uuid + snippet +
	 * block context from the derived index. Callers permission-filter at
	 * query time — a row names a page uuid, never its content.
	 *
	 * @return list<array{source_page_uuid:string,target_type:string,target_uuid:string,block_id:?string,snippet:?string}>
	 */
	public function backlinksForTarget(string $targetPageUuid): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('source_page_uuid', 'target_type', 'target_uuid', 'block_id', 'snippet')
			->from('mmc_ref_idx')
			->where($qb->expr()->eq('target_type', $qb->createNamedParameter('page')))
			->andWhere($qb->expr()->eq('target_uuid', $qb->createNamedParameter($targetPageUuid)))
			->orderBy('id', 'ASC');
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return is_array($rows) ? $rows : [];
	}

	/**
	 * Forward refs of one page (DD-05): which page uuids it already links.
	 * @return list<string>
	 */
	public function forwardRefTargets(string $sourcePageUuid): array {
		$qb = $this->db->getQueryBuilder();
		$qb->selectDistinct('target_uuid')
			->from('mmc_ref_idx')
			->where($qb->expr()->eq('source_page_uuid', $qb->createNamedParameter($sourcePageUuid)))
			->andWhere($qb->expr()->eq('target_type', $qb->createNamedParameter('page')));
		$r = $qb->executeQuery();
		$rows = array_map(static fn($row) => (string)$row['target_uuid'], $r->fetchAll());
		$r->closeCursor();
		return $rows;
	}

	/**
	 * All page→page ref rows (DD-06 graph map). Callers permission-filter
	 * both endpoints — the index carries no ACL.
	 * @return list<array{source_page_uuid:string,target_uuid:string}>
	 */
	public function allPageRefs(): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('source_page_uuid', 'target_uuid')
			->from('mmc_ref_idx')
			->where($qb->expr()->eq('target_type', $qb->createNamedParameter('page')));
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return is_array($rows) ? $rows : [];
	}

	public function indexAttachment(string $userId, File $file, string $attachmentId, string $pageUuid, int $size): void {
		$this->upsert(
			(int)$file->getId(),
			'attachment',
			$attachmentId,
			$pageUuid !== '' ? $pageUuid : null,
			$this->pathHash($file),
			(string)$file->getEtag(),
			hash('sha256', $attachmentId . ':' . $size),
			'current',
			gmdate('Y-m-d H:i:s')
		);
	}

	public function markInvalid(string $userId, Node $node, string $entityType): void {
		$this->upsert(
			(int)$node->getId(),
			$entityType === 'section' ? 'section' : ($entityType === 'notebook' ? 'notebook' : 'page'),
			'',
			null,
			$this->pathHash($node),
			$node instanceof File ? (string)$node->getEtag() : '',
			'',
			'invalid',
			gmdate('Y-m-d H:i:s')
		);
	}

	public function indexOrphan(string $userId, File $file, string $pageUuid, string $state): void {
		$this->upsert(
			(int)$file->getId(),
			'page',
			$pageUuid,
			null,
			$this->pathHash($file),
			(string)$file->getEtag(),
			'',
			$state === 'template' ? 'template' : 'orphaned',
			gmdate('Y-m-d H:i:s')
		);
	}

	public function setDuplicateState(string $userId, string $pageUuid, int $fileId, bool $canonical): void {
		$qb = $this->db->getQueryBuilder();
		$qb->update('mmc_file_index')
			->set('index_state', $qb->createNamedParameter($canonical ? 'current' : 'duplicate_uuid'))
			->set('indexed_at', $qb->createNamedParameter(gmdate('Y-m-d H:i:s')))
			->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)))
			->andWhere($qb->expr()->eq('entity_type', $qb->createNamedParameter('page')))
			->andWhere($qb->expr()->eq('entity_uuid', $qb->createNamedParameter($pageUuid)));
		$qb->executeStatement();
	}

	/** @return list<array<string,mixed>> */
	public function pageRows(string $userId): array {
		return $this->rowsByState($userId, ['current', 'duplicate_uuid', 'stale']);
	}

	/** @return list<array<string,mixed>> */
	public function pageRowsByUuid(string $pageUuid): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_file_index')
			->where($qb->expr()->eq('entity_type', $qb->createNamedParameter('page')))
			->andWhere($qb->expr()->eq('entity_uuid', $qb->createNamedParameter($pageUuid)))
			->orderBy('file_id', 'ASC');
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return is_array($rows) ? $rows : [];
	}

	/**
	 * @param list<string> $states
	 * @return list<array<string,mixed>>
	 */
	public function rowsByState(string $userId, array $states): array {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from('mmc_file_index')
			->where($qb->expr()->in('index_state', $qb->createNamedParameter($states, IQueryBuilder::PARAM_STR_ARRAY)))
			->orderBy('file_id', 'ASC');
		$r = $qb->executeQuery();
		$rows = $r->fetchAll();
		$r->closeCursor();
		return is_array($rows) ? $rows : [];
	}

	private function upsert(
		int $fileId,
		string $entityType,
		string $entityUuid,
		?string $notebookUuid,
		string $pathHash,
		string $etag,
		string $contentHash,
		string $state,
		string $now
	): void {
		$now = $this->dbDate($now);
		try {
			$qb = $this->db->getQueryBuilder();
			$qb->select('id')->from('mmc_file_index')
				->where($qb->expr()->eq('file_id', $qb->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)));
			$r = $qb->executeQuery();
			$row = $r->fetch();
			$r->closeCursor();
			if (is_array($row)) {
				$u = $this->db->getQueryBuilder();
				$u->update('mmc_file_index')
					->set('entity_type', $u->createNamedParameter($entityType))
					->set('entity_uuid', $u->createNamedParameter($entityUuid))
					->set('notebook_uuid', $u->createNamedParameter($notebookUuid))
					->set('path_hash', $u->createNamedParameter($pathHash))
					->set('etag', $u->createNamedParameter($etag))
					->set('content_hash', $u->createNamedParameter($contentHash))
					->set('index_state', $u->createNamedParameter($state))
					->set('indexed_at', $u->createNamedParameter($now))
					->where($u->expr()->eq('file_id', $u->createNamedParameter($fileId, IQueryBuilder::PARAM_INT)));
				$u->executeStatement();
				return;
			}
			$i = $this->db->getQueryBuilder();
			$i->insert('mmc_file_index')->values([
				'file_id' => $i->createNamedParameter($fileId, IQueryBuilder::PARAM_INT),
				'entity_type' => $i->createNamedParameter($entityType),
				'entity_uuid' => $i->createNamedParameter($entityUuid),
				'notebook_uuid' => $i->createNamedParameter($notebookUuid),
				'path_hash' => $i->createNamedParameter($pathHash),
				'etag' => $i->createNamedParameter($etag),
				'content_hash' => $i->createNamedParameter($contentHash),
				'index_state' => $i->createNamedParameter($state),
				'indexed_at' => $i->createNamedParameter($now),
			]);
			$i->executeStatement();
		} catch (\OCP\DB\Exception $e) {
			if ($e->getReason() === \OCP\DB\Exception::REASON_UNIQUE_CONSTRAINT_VIOLATION) {
				return;
			}
			throw $e;
		}
	}

	private function pathHash(Node $node): string {
		$path = $node->getPath();
		$pos = strpos($path, '/files/');
		if ($pos !== false) {
			$path = substr($path, $pos + 7);
		}
		return hash('sha256', $path);
	}

	/**
	 * Derived tables store DATETIME columns; marker timestamps are ISO-8601.
	 */
	private function dbDate(string $value): string {
		$ts = strtotime($value);
		return $ts === false ? gmdate('Y-m-d H:i:s') : gmdate('Y-m-d H:i:s', $ts);
	}
}
