<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Db;

use OCP\AppFramework\Db\QBMapper;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;

/** @extends QBMapper<AiJob> */
class AiJobMapper extends QBMapper {
	public const TABLE = 'mmc_ai_jobs';

	public function __construct(IDBConnection $db) {
		parent::__construct($db, self::TABLE, AiJob::class);
	}

	public function findByIdemKey(string $uid, string $idemKey): ?AiJob {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from(self::TABLE)
			->where($qb->expr()->eq('uid', $qb->createNamedParameter($uid)))
			->andWhere($qb->expr()->eq('idem_key', $qb->createNamedParameter($idemKey)))
			->setMaxResults(1);
		try {
			return $this->findEntity($qb);
		} catch (\Throwable) {
			return null;
		}
	}

	public function findById(int $id): ?AiJob {
		$qb = $this->db->getQueryBuilder();
		$qb->select('*')->from(self::TABLE)
			->where($qb->expr()->eq('id', $qb->createNamedParameter($id, IQueryBuilder::PARAM_INT)))
			->setMaxResults(1);
		try {
			return $this->findEntity($qb);
		} catch (\Throwable) {
			return null;
		}
	}

	/**
	 * Usage = count of jobs created today. Derived from the job rows
	 * themselves (atomic, no separate counter to race). Scope 'user'
	 * filters by uid; 'instance' counts all.
	 */
	public function usedToday(string $scope, string $owner, string $dayStart): int {
		$qb = $this->db->getQueryBuilder();
		$qb->select($qb->func()->count('id'))->from(self::TABLE)
			->where($qb->expr()->gte('created_at', $qb->createNamedParameter($dayStart, IQueryBuilder::PARAM_DATE)));
		if ($scope === 'user') {
			$qb->andWhere($qb->expr()->eq('uid', $qb->createNamedParameter($owner)));
		}
		return (int)$qb->executeQuery()->fetchOne();
	}
}
