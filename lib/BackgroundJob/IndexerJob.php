<?php

declare(strict_types=1);

namespace OCA\MemoCheck\BackgroundJob;

use OCA\MemoCheck\Service\NotebookService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\TimedJob;
use OCP\IUserManager;
use Psr\Log\LoggerInterface;

/**
 * Index reconciliation (SPEC.md FM-13): re-derives the rebuildable index
 * tables from canonical files for every seen user. The reindex is
 * incremental in effect — it dedupes by UUID, marks drift via
 * etag/state comparison, and never touches file content.
 */
class IndexerJob extends TimedJob {
	public function __construct(
		private NotebookService $notebooks,
		private IUserManager $userManager,
		private LoggerInterface $logger,
		ITimeFactory $time,
	) {
		parent::__construct($time);
		$this->setInterval(21600); // 6h — reconciliation cadence, not realtime
	}

	protected function run($argument): void {
		$this->userManager->callForSeenUsers(function ($user) {
			$uid = $user->getUID();
			try {
				$this->notebooks->reindex($uid);
			} catch (\Throwable $e) {
				$this->logger->warning('MemoCheck index reconciliation failed for a user', ['exception' => $e]);
			}
		});
	}
}
