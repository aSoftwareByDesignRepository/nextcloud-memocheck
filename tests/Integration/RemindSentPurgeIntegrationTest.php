<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Integration;

use OCA\MemoCheck\Service\IndexService;
use OCA\MemoCheck\Service\ReminderService;
use OCP\IDBConnection;
use OCP\DB\QueryBuilder\IQueryBuilder;
use OCP\Server;
use PHPUnit\Framework\TestCase;

/**
 * DD-03 / NN-10: `mmc_remind_sent` retention — rows older than 90 days are
 * purged by the retention sweep, recent rows retained, dedupe unaffected.
 *
 * Run inside the container:
 *   docker compose exec -T -u www-data nextcloud \
 *     php /var/www/html/custom_apps/memocheck/vendor/bin/phpunit --testsuite integration
 */
final class RemindSentPurgeIntegrationTest extends TestCase
{
	private IndexService $index;
	private IDBConnection $db;
	private string $uid;

	protected function setUp(): void
	{
		$this->index = Server::get(IndexService::class);
		$this->db = Server::get(IDBConnection::class);
		$this->uid = 'purge-test-' . bin2hex(random_bytes(4));
	}

	protected function tearDown(): void
	{
		$qb = $this->db->getQueryBuilder();
		$qb->delete('mmc_remind_sent')
			->where($qb->expr()->eq('uid', $qb->createNamedParameter($this->uid)));
		$qb->executeStatement();
	}

	private function insertSent(string $page, string $sendDate, \DateTimeImmutable $sentAt): void
	{
		$qb = $this->db->getQueryBuilder();
		$qb->insert('mmc_remind_sent')->values([
			'uid' => $qb->createNamedParameter($this->uid),
			'page_uuid' => $qb->createNamedParameter($page),
			'send_date' => $qb->createNamedParameter($sendDate),
			'sent_at' => $qb->createNamedParameter($sentAt, IQueryBuilder::PARAM_DATETIME_IMMUTABLE),
		]);
		$qb->executeStatement();
	}

	public function testRemindSentRetentionPurge(): void
	{
		$now = new \DateTimeImmutable('now', new \DateTimeZone('UTC'));
		$this->insertSent('p-old', '2026-09-01', $now->modify('-91 days'));
		$this->insertSent('p-new', '2026-10-01', $now->modify('-89 days'));
		self::assertTrue($this->index->remindSentExists($this->uid, 'p-old', '2026-09-01'));
		self::assertTrue($this->index->remindSentExists($this->uid, 'p-new', '2026-10-01'));

		$cutoff = $now->modify('-' . ReminderService::SENT_RETENTION_DAYS . ' days');
		$this->index->purgeRemindSentBefore($cutoff);

		self::assertFalse($this->index->remindSentExists($this->uid, 'p-old', '2026-09-01'), '91-day row pruned');
		self::assertTrue($this->index->remindSentExists($this->uid, 'p-new', '2026-10-01'), '89-day row retained');
	}
}
