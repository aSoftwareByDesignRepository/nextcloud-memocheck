<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Dashboard;

use OCA\MemoCheck\AppInfo\Application;
use OCA\MemoCheck\Service\NotebookService;
use OCP\Dashboard\IAPIWidgetV2;
use OCP\Dashboard\IButtonWidget;
use OCP\Dashboard\IIconWidget;
use OCP\Dashboard\IReloadableWidget;
use OCP\Dashboard\Model\WidgetButton;
use OCP\Dashboard\Model\WidgetItem;
use OCP\Dashboard\Model\WidgetItems;
use OCP\IL10N;
use OCP\IURLGenerator;

/**
 * Dashboard widget (SPEC.md FM-12): recent pages plus one New page
 * action. Items come from NotebookService::listPages, which is already
 * scoped to pages the user can read — the widget cannot leak titles of
 * inaccessible pages.
 */
class RecentPagesWidget implements IAPIWidgetV2, IButtonWidget, IIconWidget, IReloadableWidget
{
	private const RELOAD_SECONDS = 300;
	private const MAX_ITEMS = 7;

	public function __construct(
		private readonly IL10N $l10n,
		private readonly IURLGenerator $url,
		private readonly NotebookService $notebooks,
	) {
	}

	public function getId(): string
	{
		return 'memocheck-recent-pages';
	}

	public function getTitle(): string
	{
		return $this->l10n->t('MemoCheck');
	}

	public function getOrder(): int
	{
		return 35;
	}

	public function getIconClass(): string
	{
		return 'icon-dashboard';
	}

	public function getIconUrl(): string
	{
		return $this->url->getAbsoluteURL(
			$this->url->imagePath(Application::APP_ID, 'app-dark.svg'));
	}

	public function getUrl(): ?string
	{
		return $this->url->getAbsoluteURL($this->url->linkToRoute('memocheck.page.index'));
	}

	public function getReloadInterval(): int
	{
		return self::RELOAD_SECONDS;
	}

	public function load(): void
	{
	}

	public function getItemsV2(string $userId, ?string $since = null, int $limit = 7): WidgetItems
	{
		$budget = min(self::MAX_ITEMS, max(1, $limit));
		$icon = $this->getIconUrl();

		// Failure-isolated (PU-12b): any upcoming failure degrades to recent-only.
		$dueItems = [];
		$dueCount = 0;
		$dueUuids = [];
		try {
			$upcoming = $this->notebooks->upcomingWithSkipped($userId)['items'] ?? $this->notebooks->listUpcoming($userId);
		} catch (\Throwable) {
			$upcoming = [];
		}
		foreach ($upcoming as $row) {
			$lane = (string)($row['lane'] ?? '');
			if ($lane !== 'overdue' && $lane !== 'today') {
				continue;
			}
			$dueCount++;
			$uuid = (string)($row['uuid'] ?? '');
			if ($uuid !== '') {
				$dueUuids[$uuid] = true;
			}
			if (count($dueItems) < 3 && count($dueItems) < $budget) {
				$sub = ($lane === 'overdue' ? $this->l10n->t('Overdue') : $this->l10n->t('Due today'))
					. ' · ' . (string)($row['due'] ?? '');
				$dueItems[] = new WidgetItem(
					(string)($row['title'] ?? $uuid),
					$sub,
					$this->url->getAbsoluteURL($this->url->linkToRoute('memocheck.page.upcoming')),
					$icon,
					'mmc-due-' . $uuid,
				);
			}
		}

		try {
			$pages = $this->notebooks->listPages($userId);
		} catch (\Throwable) {
			$pages = [];
		}
		$items = $dueItems;
		$recentCount = 0;
		foreach ($pages as $i => $page) {
			if (count($items) >= $budget) {
				break;
			}
			$uuid = (string)($page['uuid'] ?? '');
			if ($uuid === '' || isset($dueUuids[$uuid])) {
				continue;
			}
			$recentCount++;
			$items[] = new WidgetItem(
				(string)($page['title'] ?? $uuid),
				(string)($page['updatedAt'] ?? ''),
				$this->url->getAbsoluteURL($this->url->linkToRoute('memocheck.page.pageView', ['pageUuid' => $uuid])),
				$icon,
				'mmc-page-' . $i,
			);
		}

		if ($items === []) {
			return new WidgetItems([], $this->l10n->t('No pages yet — create your first page.'), '');
		}

		$parts = [];
		if ($dueCount >= 1) {
			$parts[] = $this->l10n->t('%d due today or overdue', [$dueCount]);
		}
		try {
			$inboxCount = $this->inboxCount($userId, $pages);
			if ($inboxCount >= 1) {
				$parts[] = $this->l10n->t('%d in inbox', [$inboxCount]);
			}
		} catch (\Throwable) {
			// Omitted when unresolvable — never a guessed query.
		}
		$parts[] = $this->l10n->t('%d recent pages', [count($items)]);
		return new WidgetItems($items, '', implode(' · ', $parts));
	}

	private function inboxCount(string $userId, array $pages): int
	{
		$inboxUuid = null;
		foreach ($this->notebooks->listNotebooks($userId) as $nb) {
			if ((string)($nb['title'] ?? '') === 'Inbox') {
				$inboxUuid = (string)($nb['uuid'] ?? '');
				break;
			}
		}
		if ($inboxUuid === null || $inboxUuid === '') {
			return 0;
		}
		$count = 0;
		foreach ($pages as $page) {
			if ((string)($page['notebookUuid'] ?? '') !== $inboxUuid) {
				continue;
			}
			$props = is_array($page['properties'] ?? null) ? $page['properties'] : [];
			if ((string)($props['triaged'] ?? '') !== '1') {
				$count++;
			}
		}
		return $count;
	}

	public function getWidgetButtons(string $userId): array
	{
		return [
			new WidgetButton(
				WidgetButton::TYPE_NEW,
				$this->url->getAbsoluteURL($this->url->linkToRoute('memocheck.page.index') . '#new-page'),
				$this->l10n->t('New page')),
			new WidgetButton(
				WidgetButton::TYPE_MORE,
				$this->url->getAbsoluteURL($this->url->linkToRoute('memocheck.page.index')),
				$this->l10n->t('Open MemoCheck')),
		];
	}
}
