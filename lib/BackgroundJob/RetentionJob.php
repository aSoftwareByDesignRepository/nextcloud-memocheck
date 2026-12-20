<?php

declare(strict_types=1);

namespace OCA\MemoCheck\BackgroundJob;

use OCA\MemoCheck\Service\IndexService;
use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\OpLogService;
use OCA\MemoCheck\Service\ReminderService;
use OCA\MemoCheck\Service\SettingsService;
use OCA\MemoCheck\Service\SnapshotService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\TimedJob;
use OCP\IUserManager;
use Psr\Log\LoggerInterface;

/**
 * Daily retention pass (SPEC.md FM-13): snapshot-covered ops beyond the
 * configured count/age boundary, stale idempotency claims, per-page snapshot
 * compaction, and orphan attachment removal past its grace window.
 * Incremental per page/user and failure-tolerant — a failure in one phase
 * never blocks the rest, and counts are logged without content.
 */
class RetentionJob extends TimedJob {
	public function __construct(
		private OpLogService $opLog,
		private SnapshotService $snapshots,
		private NotebookService $notebooks,
		private SettingsService $settings,
		private IndexService $index,
		private IUserManager $userManager,
		private LoggerInterface $logger,
		ITimeFactory $time,
	) {
		parent::__construct($time);
		$this->setInterval(86400);
	}

	protected function run($argument): void {
		// Phase 1: op retention + claim purge (index tables only).
		foreach ($this->opLog->pagesWithOps() as $pageUuid) {
			try {
				$this->opLog->purgeOpsForPage(
					$pageUuid,
					$this->settings->getOpsMaxPerPage(),
					$this->settings->getOpsRetentionDays(),
				);
				$this->snapshots->prune($pageUuid);
			} catch (\Throwable $e) {
				$this->logger->warning('MemoCheck retention failed for a page', ['exception' => $e]);
			}
		}
		try {
			$this->opLog->purgeClaimsOlderThan($this->settings->getClaimRetentionDays());
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck claim purge failed', ['exception' => $e]);
		}
		try {
			// DD-03: send history has no recovery value — bound the table.
			$this->index->purgeRemindSentBefore(
				(new \DateTimeImmutable('now', new \DateTimeZone('UTC')))
					->modify('-' . ReminderService::SENT_RETENTION_DAYS . ' days')
			);
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck remind-sent purge failed', ['exception' => $e]);
		}
		try {
			// FM-16: agent audit is a forensic trail with a bounded horizon.
			$this->index->purgeAgentAuditBefore(
				(new \DateTimeImmutable('now', new \DateTimeZone('UTC')))->modify('-180 days')
			);
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck agent-audit purge failed', ['exception' => $e]);
		}

		// Phase 2: orphan attachment scan per seen user (bounded by notebook count).
		$this->userManager->callForSeenUsers(function ($user) {
			try {
				$this->notebooks->scanOrphanAttachments(
					$user->getUID(),
					$this->settings->getOrphanGraceDays(),
				);
			} catch (\Throwable $e) {
				$this->logger->warning('MemoCheck orphan attachment scan failed for a user', ['exception' => $e]);
			}
		});
	}
}
