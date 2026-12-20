<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Integration;

use OCA\MemoCheck\Service\IndexService;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\IDBConnection;
use OCP\Server;
use PHPUnit\Framework\TestCase;

/**
 * FM-16 retention: the agent-audit forensic trail is bounded by a fixed
 * horizon (180 days) so it cannot grow without limit; recent rows stay.
 *
 * Run inside the container:
 *   docker compose exec -T -u www-data nextcloud \
 *     php /var/www/html/custom_apps/memocheck/vendor/bin/phpunit --testsuite integration
 */
final class AgentAuditPurgeIntegrationTest extends TestCase {
	private IndexService $index;
	private IDBConnection $db;
	private string $uid;

	protected function setUp(): void {
		$this->index = Server::get(IndexService::class);
		$this->db = Server::get(IDBConnection::class);
		$this->uid = 'audit-purge-' . bin2hex(random_bytes(4));
	}

	protected function tearDown(): void {
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_agent_audit')
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($this->uid)));
		$qb->executeStatement();
	}

	private function insertAudit(int $createdAt): void {
		$qb = $this->db->getQueryBuilder();
		$qb->insert('mmc_agent_audit')->values([
			'token_id' => $qb->createNamedParameter(1, IQueryBuilder::PARAM_INT),
			'user_id' => $qb->createNamedParameter($this->uid),
			'actor_type' => $qb->createNamedParameter('agent'),
			'tool' => $qb->createNamedParameter('mmc_read_page'),
			'route' => $qb->createNamedParameter('/agent/v1/tools/read_page'),
			'result' => $qb->createNamedParameter('ok'),
			'created_at' => $qb->createNamedParameter($createdAt, IQueryBuilder::PARAM_INT),
		]);
		$qb->executeStatement();
	}

	private function countRows(): int {
		$qb = $this->db->getQueryBuilder();
		$qb->select($qb->func()->count('id'))
			->from('mmc_agent_audit')
			->where($qb->expr()->eq('user_id', $qb->createNamedParameter($this->uid)));
		$r = $qb->executeQuery();
		$n = (int)$r->fetchOne();
		$r->closeCursor();
		return $n;
	}

	public function testAgentAuditRetentionPurge(): void {
		$now = new \DateTimeImmutable('now', new \DateTimeZone('UTC'));
		$this->insertAudit($now->modify('-181 days')->getTimestamp());
		$this->insertAudit($now->modify('-179 days')->getTimestamp());
		self::assertSame(2, $this->countRows());

		$this->index->purgeAgentAuditBefore($now->modify('-180 days'));

		self::assertSame(1, $this->countRows(), 'only the 181-day row was pruned');
	}
}
