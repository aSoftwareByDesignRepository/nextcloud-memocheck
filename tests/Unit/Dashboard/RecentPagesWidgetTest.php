<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Dashboard;

use OCA\MemoCheck\Dashboard\RecentPagesWidget;
use OCA\MemoCheck\Service\NotebookService;
use OCP\Dashboard\Model\WidgetItem;
use OCP\IURLGenerator;
use OCP\IL10N;
use PHPUnit\Framework\TestCase;

/**
 * PU-12b: dashboard widget v2 — due-first ordering, honest subheading
 * counts, and failure isolation when the upcoming read path throws.
 */
final class RecentPagesWidgetTest extends TestCase {
	private function l10n(): IL10N {
		$l10n = $this->createMock(IL10N::class);
		$l10n->method('t')->willReturnCallback(static function (string $text, array $params = []): string {
			if ($params === []) {
				return $text;
			}
			$idx = 0;
			return preg_replace_callback('/%(?:(\d+)\$)?[ds]/', static function (array $m) use ($params, &$idx): string {
				$pos = (($m[1] ?? '') !== '') ? ((int)$m[1] - 1) : $idx;
				$idx++;
				return (string)($params[$pos] ?? '');
			}, $text) ?? $text;
		});
		return $l10n;
	}

	private function urls(): IURLGenerator {
		$urls = $this->createMock(IURLGenerator::class);
		$urls->method('linkToRoute')->willReturnCallback(static fn(string $route, array $params = []): string => '/apps/memocheck/' . $route . ($params === [] ? '' : '?' . http_build_query($params)));
		$urls->method('getAbsoluteURL')->willReturnCallback(static fn(string $url): string => 'http://localhost' . $url);
		$urls->method('imagePath')->willReturn('/apps/memocheck/img/app-dark.svg');
		return $urls;
	}

	private function widget(?NotebookService $svc = null): RecentPagesWidget {
		return new RecentPagesWidget($this->l10n(), $this->urls(), $svc ?? $this->createMock(NotebookService::class));
	}

	private function pageRow(string $uuid, string $title, string $notebookUuid = 'nb-1'): array {
		return ['uuid' => $uuid, 'title' => $title, 'notebookUuid' => $notebookUuid, 'updatedAt' => '2026-12-10T10:00:00Z', 'properties' => []];
	}

	public function testDueFirstThenRecentWithHonestSubheading(): void {
		$svc = $this->createMock(NotebookService::class);
		$svc->method('upcomingWithSkipped')->willReturn(['items' => [
			['uuid' => 'u-over1', 'title' => 'Overdue One', 'due' => '2026-12-09', 'lane' => 'overdue'],
			['uuid' => 'u-today', 'title' => 'Today One', 'due' => '2026-12-10', 'lane' => 'today'],
			['uuid' => 'u-week', 'title' => 'Week One', 'due' => '2026-12-16', 'lane' => 'week'],
			['uuid' => 'u-over2', 'title' => 'Overdue Two', 'due' => '2026-12-08', 'lane' => 'overdue'],
			['uuid' => 'u-over3', 'title' => 'Overdue Three', 'due' => '2026-12-07', 'lane' => 'overdue'],
		], 'skipped' => 0]);
		$svc->method('listPages')->willReturn([
			$this->pageRow('u-today', 'Today One'),
			$this->pageRow('u-r1', 'Recent One'),
			$this->pageRow('u-r2', 'Recent Two'),
			$this->pageRow('u-r3', 'Recent Three'),
			$this->pageRow('u-r4', 'Recent Four'),
			$this->pageRow('u-r5', 'Recent Five'),
		]);
		$svc->method('listNotebooks')->willReturn([]);

		$items = $this->widget($svc)->getItemsV2('u1');
		$titles = array_map(static fn(WidgetItem $i): string => $i->getTitle(), $items->getItems());
		self::assertSame(['Overdue One', 'Today One', 'Overdue Two', 'Recent One', 'Recent Two', 'Recent Three', 'Recent Four'], $titles);
		self::assertStringContainsString('Overdue', $items->getItems()[0]->getSubtitle());
		self::assertStringContainsString('Due today', $items->getItems()[1]->getSubtitle());
		self::assertStringContainsString('upcoming', $items->getItems()[0]->getLink());
		self::assertStringContainsString('4 due today or overdue', $items->getHalfEmptyContentMessage());
		self::assertStringContainsString('7 recent pages', $items->getHalfEmptyContentMessage());
	}

	public function testUpcomingFailureDegradesToRecentOnly(): void {
		$svc = $this->createMock(NotebookService::class);
		$svc->method('upcomingWithSkipped')->willThrowException(new \RuntimeException('boom'));
		$svc->method('listPages')->willReturn([$this->pageRow('u-r1', 'Recent One')]);
		$svc->method('listNotebooks')->willReturn([]);

		$items = $this->widget($svc)->getItemsV2('u1');
		self::assertCount(1, $items->getItems());
		self::assertSame('Recent One', $items->getItems()[0]->getTitle());
		self::assertStringNotContainsString('due today or overdue', $items->getHalfEmptyContentMessage());
	}

	public function testEmptyReturnsEmptyMessage(): void {
		$svc = $this->createMock(NotebookService::class);
		$svc->method('upcomingWithSkipped')->willReturn(['items' => [], 'skipped' => 0]);
		$svc->method('listPages')->willReturn([]);
		$svc->method('listNotebooks')->willReturn([]);

		$items = $this->widget($svc)->getItemsV2('u1');
		self::assertSame([], $items->getItems());
		self::assertNotSame('', $items->getEmptyContentMessage());
	}
}
