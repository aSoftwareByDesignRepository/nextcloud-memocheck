<?php

declare(strict_types=1);

namespace OCA\MemoCheck\BackgroundJob;

use OCA\MemoCheck\Document\Mmd1;
use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\SnapshotService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\TimedJob;
use OCP\IUserManager;
use Psr\Log\LoggerInterface;

/**
 * Daily snapshot writer for pages whose operation interval or age boundary is
 * due (SPEC.md FM-07). Incremental and failure-tolerant.
 */
class SnapshotJob extends TimedJob {
	public function __construct(
		private NotebookService $notebooks,
		private SnapshotService $snapshots,
		private IUserManager $userManager,
		private LoggerInterface $logger,
		ITimeFactory $time,
	) {
		parent::__construct($time);
		$this->setInterval(86400);
	}

	protected function run($argument): void {
		$this->userManager->callForSeenUsers(function ($user) {
			$uid = $user->getUID();
			try {
				foreach ($this->notebooks->listPages($uid) as $row) {
					$pageUuid = (string)($row['uuid'] ?? '');
					if ($pageUuid === '') {
						continue;
					}
					$page = $this->notebooks->getPage($uid, $pageUuid);
					if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
						continue;
					}
					$doc = $page['page']['document'];
					$this->snapshots->maybeWriteSnapshot(
						$pageUuid,
						(int)($page['page']['revision'] ?? 0),
						Mmd1::canonicalizeDocument($doc),
						$uid
					);
				}
			} catch (\Throwable $e) {
				$this->logger->warning('MemoCheck snapshot job failed for user ' . $uid, ['exception' => $e]);
			}
		});
	}
}
