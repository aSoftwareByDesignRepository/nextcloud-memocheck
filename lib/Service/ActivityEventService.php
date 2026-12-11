<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\AppInfo\Application;
use OCP\Activity\IManager as IActivityManager;
use OCP\App\IAppManager;
use OCP\Files\Folder;
use OCP\IGroupManager;
use OCP\IURLGenerator;
use OCP\IUserManager;
use OCP\Notification\IManager as INotificationManager;
use OCP\Share\IManager as IShareManager;
use OCP\Share\IShare;
use Psr\Log\LoggerInterface;

/**
 * Activity + notification fan-out (SPEC.md FM-11).
 *
 * Emits platform activity rows for structural/share/conflict events and
 * Nextcloud notifications for share invitations and conflict notices.
 * Events never carry note body content — titles and UUIDs only. All paths
 * are best-effort: a missing activity/notification app or a fan-out
 * failure never breaks the underlying mutation.
 */
class ActivityEventService {
	private const MAX_RECIPIENTS = 50;

	public function __construct(
		private IActivityManager $activityManager,
		private INotificationManager $notificationManager,
		private IShareManager $shareManager,
		private IGroupManager $groupManager,
		private IUserManager $userManager,
		private IAppManager $appManager,
		private IURLGenerator $urlGenerator,
		private LoggerInterface $logger,
	) {
	}

	/**
	 * Emit an event whose audience is the actor plus everyone the notebook
	 * folder is shared with (bounded). Pass $folder when already resolved to
	 * avoid a second lookup.
	 *
	 * @param array<string,string> $params
	 */
	public function notebookEvent(string $actor, string $notebookUuid, string $subject, array $params = [], ?Folder $folder = null): void {
		$this->emit($actor, 'notebook', $notebookUuid, $subject, $params, $this->recipients($folder));
	}

	/** @param array<string,string> $params */
	public function pageEvent(string $actor, string $pageUuid, string $subject, array $params = [], ?Folder $notebookFolder = null): void {
		$this->emit($actor, 'page', $pageUuid, $subject, $params, $this->recipients($notebookFolder));
	}

	/**
	 * Notification for a direct share invitation (recipient gets an explicit
	 * "X shared a notebook with you" notice — FM-11).
	 */
	public function shareInvitation(string $actor, string $recipientUid, string $notebookUuid, string $notebookTitle): void {
		if ($recipientUid === '' || $recipientUid === $actor || !$this->appManager->isEnabledForUser('notifications')) {
			return;
		}
		try {
			$note = $this->notificationManager->createNotification();
			$note->setApp(Application::APP_ID)
				->setUser($recipientUid)
				->setDateTime(new \DateTime())
				->setObject('notebook', $notebookUuid)
				->setSubject('share_invitation', [
					'actor' => $actor,
					'notebook' => $notebookTitle,
					'uuid' => $notebookUuid,
				])
				->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.notebook', ['notebookUuid' => $notebookUuid]));
			$this->notificationManager->notify($note);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: share notification failed', ['exception' => $e]);
		}
	}

	/** Notification for a conflict-copy created by a merge (FM-11). */
	public function conflictNotice(string $recipientUid, string $pageUuid): void {
		if ($recipientUid === '' || !$this->appManager->isEnabledForUser('notifications')) {
			return;
		}
		try {
			$note = $this->notificationManager->createNotification();
			$note->setApp(Application::APP_ID)
				->setUser($recipientUid)
				->setDateTime(new \DateTime())
				->setObject('page', $pageUuid)
				->setSubject('conflict_created', ['uuid' => $pageUuid])
				->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', ['pageUuid' => $pageUuid]));
			$this->notificationManager->notify($note);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: conflict notification failed', ['exception' => $e]);
		}
	}

	/**
	 * DD-03: `reminder_due` to the remind-setter only — title + deep-link,
	 * never page content. `$deferred` reports the day's overflow on the
	 * last notification when the ≤20/user/day ceiling deferred items.
	 */
	public function reminderDue(string $recipientUid, string $pageUuid, string $title, int $deferred = 0): void {
		if ($recipientUid === '' || !$this->appManager->isEnabledForUser('notifications')) {
			return;
		}
		try {
			$note = $this->notificationManager->createNotification();
			$note->setApp(Application::APP_ID)
				->setUser($recipientUid)
				->setDateTime(new \DateTime())
				->setObject('page', $pageUuid)
				->setSubject('reminder_due', [
					'uuid' => $pageUuid,
					'title' => $title,
					'deferred' => $deferred,
				])
				->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', ['pageUuid' => $pageUuid]));
			$this->notificationManager->notify($note);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: reminder notification failed', ['exception' => $e]);
		}
	}

	/** DD-03: opt-in weekly resurface digest — one notification, count + link only. */
	public function resurfaceDigest(string $recipientUid, string $firstPageUuid, int $count): void {
		if ($recipientUid === '' || !$this->appManager->isEnabledForUser('notifications')) {
			return;
		}
		try {
			$note = $this->notificationManager->createNotification();
			$note->setApp(Application::APP_ID)
				->setUser($recipientUid)
				->setDateTime(new \DateTime())
				->setObject('digest', 'resurface')
				->setSubject('resurface_digest', ['count' => $count])
				->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', ['pageUuid' => $firstPageUuid]));
			$this->notificationManager->notify($note);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: resurface digest notification failed', ['exception' => $e]);
		}
	}

	/** @param list<string> $recipients */
	private function emit(string $actor, string $objectType, string $objectUuid, string $subject, array $params, array $recipients): void {
		if (!$this->appManager->isEnabledForUser('activity')) {
			return;
		}
		$users = array_values(array_unique(array_filter(array_merge([$actor], $recipients))));
		$users = array_slice($users, 0, self::MAX_RECIPIENTS);
		$link = $objectType === 'page'
			? $this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', ['pageUuid' => $objectUuid])
			: $this->urlGenerator->linkToRouteAbsolute('memocheck.page.notebook', ['notebookUuid' => $objectUuid]);
		foreach ($users as $affected) {
			try {
				$event = $this->activityManager->generateEvent();
				$event->setApp(Application::APP_ID)
					->setType(Application::APP_ID)
					->setAuthor($actor)
					->setAffectedUser($affected)
					->setObject($objectType, 0, (string)($params['title'] ?? $objectUuid))
					->setLink($link)
					->setSubject($subject, array_merge($params, ['uuid' => $objectUuid]))
					->setGenerateNotification(false);
				$this->activityManager->publish($event);
			} catch (\Throwable $e) {
				$this->logger->debug('MemoCheck: activity publish failed', ['exception' => $e]);
			}
		}
	}

	/**
	 * Users a folder is shared with (direct user shares + group members),
	 * resolved from the folder owner's share list. Bounded to
	 * MAX_RECIPIENTS; failures degrade to the actor-only audience.
	 *
	 * @return list<string>
	 */
	private function recipients(?Folder $folder): array {
		if (!($folder instanceof Folder)) {
			return [];
		}
		try {
			$owner = (string)($folder->getOwner()?->getUID() ?? '');
		} catch (\Throwable) {
			return [];
		}
		if ($owner === '') {
			return [];
		}
		$uids = [];
		foreach ([IShare::TYPE_USER, IShare::TYPE_GROUP] as $type) {
			try {
				$shares = $this->shareManager->getSharesBy($owner, $type, $folder, true, self::MAX_RECIPIENTS, 0);
			} catch (\Throwable) {
				continue;
			}
			foreach ($shares as $share) {
				if ((int)$share->getNodeId() !== (int)$folder->getId()) {
					continue;
				}
				if ($type === IShare::TYPE_USER) {
					$uids[] = $share->getSharedWith();
				} else {
					$group = $this->groupManager->get($share->getSharedWith());
					foreach ($group?->getUsers() ?? [] as $member) {
						$uids[] = $member->getUID();
					}
				}
				if (count($uids) >= self::MAX_RECIPIENTS) {
					break 2;
				}
			}
		}
		return array_values(array_unique(array_filter($uids)));
	}
}
