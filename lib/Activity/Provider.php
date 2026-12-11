<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Activity;

use OCA\MemoCheck\AppInfo\Application;
use OCP\Activity\Exceptions\UnknownActivityException;
use OCP\Activity\IEvent;
use OCP\Activity\IProvider;
use OCP\IL10N;
use OCP\IURLGenerator;
use OCP\IUserManager;

/**
 * Activity rendering for MemoCheck structural/share/conflict events
 * (SPEC.md FM-11). Subjects never contain note body content — titles,
 * entity names and UUIDs only.
 */
class Provider implements IProvider {
	public function __construct(
		private IL10N $l10n,
		private IURLGenerator $urlGenerator,
		private IUserManager $userManager,
	) {
	}

	public function parse($language, IEvent $event, ?IEvent $previousEvent = null): IEvent {
		if ($event->getApp() !== Application::APP_ID) {
			throw new UnknownActivityException();
		}
		$params = $event->getSubjectParameters();
		$title = (string)($params['title'] ?? $params['uuid'] ?? '');
		$target = $this->userDisplay((string)($params['share_target'] ?? ''));
		$actor = $this->userDisplay($event->getAuthor() ?? '');

		$subject = match ($event->getSubject()) {
			'notebook_created' => $this->l10n->t('Created notebook %s', [$title]),
			'notebook_renamed' => $this->l10n->t('Renamed notebook %s', [$title]),
			'notebook_deleted' => $this->l10n->t('Deleted notebook %s', [$title]),
			'notebook_shared' => $this->l10n->t('Shared notebook %1$s with %2$s', [$title, $target]),
			'notebook_unshared' => $this->l10n->t('Stopped sharing notebook %1$s with %2$s', [$title, $target]),
			'section_created' => $this->l10n->t('Created section %s', [$title]),
			'section_renamed' => $this->l10n->t('Renamed section %s', [$title]),
			'section_deleted' => $this->l10n->t('Deleted section %s', [$title]),
			'section_moved' => $this->l10n->t('Moved section %s', [$title]),
			'page_created' => $this->l10n->t('Created page %s', [$title]),
			'page_renamed' => $this->l10n->t('Renamed page %s', [$title]),
			'page_moved' => $this->l10n->t('Moved page %s', [$title]),
			'page_deleted' => $this->l10n->t('Deleted page %s', [$title]),
			'page_restored' => $this->l10n->t('Restored an earlier version of %s', [$title]),
			'conflict_created' => $this->l10n->t('Sync conflict kept both versions on %s', [$title]),
			default => $event->getSubject(),
		};

		$event->setParsedSubject($actor !== '' && str_starts_with($event->getSubject(), 'notebook_shared')
			? $this->l10n->t('%1$s shared notebook %2$s with %3$s', [$actor, $title, $target])
			: $subject);
		$event->setIcon($this->urlGenerator->getAbsoluteURL(
			$this->urlGenerator->imagePath(Application::APP_ID, 'app-dark.svg')
		));
		return $event;
	}

	private function userDisplay(string $uid): string {
		if ($uid === '') {
			return $uid;
		}
		$user = $this->userManager->get($uid);
		return $user !== null ? $user->getDisplayName() : $uid;
	}
}
