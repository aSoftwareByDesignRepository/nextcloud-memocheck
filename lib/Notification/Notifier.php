<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Notification;

use OCA\MemoCheck\AppInfo\Application;
use OCP\IURLGenerator;
use OCP\L10N\IFactory;
use OCP\Notification\INotification;
use OCP\Notification\INotifier;
use OCP\Notification\UnknownNotificationException;

/**
 * Notification rendering (SPEC.md FM-11): share invitations and
 * conflict-created notices only — never note body content.
 */
class Notifier implements INotifier {
	public function __construct(
		private readonly IFactory $l10nFactory,
		private readonly IURLGenerator $urlGenerator,
	) {
	}

	public function getID(): string {
		return Application::APP_ID;
	}

	public function getName(): string {
		return $this->l10nFactory->get(Application::APP_ID)->t('MemoCheck');
	}

	public function prepare(INotification $notification, string $languageCode): INotification {
		if ($notification->getApp() !== Application::APP_ID) {
			throw new UnknownNotificationException();
		}
		$l = $this->l10nFactory->get(Application::APP_ID, $languageCode);
		$params = $notification->getSubjectParameters();
		switch ($notification->getSubject()) {
			case 'share_invitation':
				$notification->setParsedSubject($l->t('%1$s shared the notebook "%2$s" with you', [
					(string)($params['actor'] ?? ''),
					(string)($params['notebook'] ?? ''),
				]));
				$notification->setParsedMessage($l->t('Open MemoCheck to work on it together.'));
				$notification->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.notebook', [
					'notebookUuid' => $notification->getObjectId(),
				]));
				return $notification;
			case 'reminder_due':
				$deferred = (int)($params['deferred'] ?? 0);
				$subject = $l->t('Reminder: %s', [(string)($params['title'] ?? '')]);
				if ($deferred > 0) {
					$subject = $l->t('Reminder: %1$s (+%2$d more tomorrow)', [
						(string)($params['title'] ?? ''), $deferred,
					]);
				}
				$notification->setParsedSubject($subject);
				$notification->setParsedMessage($l->t('You asked to be reminded about this page.'));
				$notification->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', [
					'pageUuid' => $notification->getObjectId(),
				]));
				return $notification;
			case 'resurface_digest':
				$count = max(1, (int)($params['count'] ?? 1));
				$notification->setParsedSubject($l->n('%n page is ready to resurface', '%n pages are ready to resurface', $count));
				$notification->setParsedMessage($l->t('Pages you have not touched in a while — worth a fresh look.'));
				$notification->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.upcoming'));
				return $notification;
			case 'conflict_created':
				$notification->setParsedSubject($l->t('A sync conflict needs your attention'));
				$notification->setParsedMessage($l->t('Two versions of a page object were kept — open the page to choose which one stays.'));
				$notification->setLink($this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', [
					'pageUuid' => $notification->getObjectId(),
				]));
				return $notification;
			default:
				throw new UnknownNotificationException();
		}
	}
}
