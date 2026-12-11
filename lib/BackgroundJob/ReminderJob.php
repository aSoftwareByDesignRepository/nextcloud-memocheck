<?php

declare(strict_types=1);

namespace OCA\MemoCheck\BackgroundJob;

use OCA\MemoCheck\Service\ReminderService;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\BackgroundJob\TimedJob;
use OCP\IUserManager;
use Psr\Log\LoggerInterface;

/**
 * DD-03: hourly reminder scan + weekly opt-in resurface digest.
 *
 * Reminder dedupe rides `mmc_remind_sent(uid,page_uuid,send_date)` so job
 * reruns after downtime can never double-notify; worst-case latency is one
 * interval (a remind set one minute after a run fires on the next) —
 * documented and accepted in the spec. Remind values are calendar dates in
 * the setter's timezone; `due` never reaches this job (read-model only).
 */
class ReminderJob extends TimedJob {
	public function __construct(
		private ReminderService $reminders,
		private IUserManager $userManager,
		private LoggerInterface $logger,
		ITimeFactory $time,
	) {
		parent::__construct($time);
		$this->setInterval(3600);
	}

	protected function run($argument): void {
		try {
			$this->reminders->runReminders();
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck reminder scan failed', ['exception' => $e]);
		}
		$this->userManager->callForSeenUsers(function ($user) {
			try {
				$this->reminders->runDigestFor($user->getUID());
			} catch (\Throwable $e) {
				$this->logger->warning('MemoCheck resurface digest failed for a user', ['exception' => $e]);
			}
		});
	}
}
