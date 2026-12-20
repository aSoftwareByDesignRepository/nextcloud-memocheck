<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Service;

use OCA\MemoCheck\Service\ActivityEventService;
use OCP\Activity\IManager as IActivityManager;
use OCP\App\IAppManager;
use OCP\IGroupManager;
use OCP\IURLGenerator;
use OCP\IUserManager;
use OCP\Notification\IManager as INotificationManager;
use OCP\Notification\INotification;
use OCP\Share\IManager as IShareManager;
use PHPUnit\Framework\TestCase;
use Psr\Log\LoggerInterface;

/**
 * FM-11 conflict notice: the stale submitter is the only recipient (their
 * edit is the one kept as a copy), the payload carries no note content,
 * and a missing notifications app is a silent no-op.
 */
final class ActivityEventServiceTest extends TestCase {
	private function service(INotificationManager $notifications, bool $notificationsApp): ActivityEventService {
		$appManager = $this->createMock(IAppManager::class);
		$appManager->method('isEnabledForUser')->willReturnCallback(
			static fn (string $app): bool => $app === 'notifications' ? $notificationsApp : false
		);
		$url = $this->createMock(IURLGenerator::class);
		$url->method('linkToRouteAbsolute')->willReturnCallback(
			static fn (string $route, array $params = []): string => 'http://nc.test/apps/memocheck/page/' . (string)($params['pageUuid'] ?? '')
		);
		return new ActivityEventService(
			$this->createMock(IActivityManager::class),
			$notifications,
			$this->createMock(IShareManager::class),
			$this->createMock(IGroupManager::class),
			$this->createMock(IUserManager::class),
			$appManager,
			$url,
			$this->createMock(LoggerInterface::class),
		);
	}

	public function testConflictNoticeNotifiesOnlyTheActorWithoutContent(): void {
		$note = new \OC\Notification\Notification(
			$this->createMock(\OCP\RichObjectStrings\IValidator::class),
			$this->createMock(\OCP\RichObjectStrings\IRichTextFormatter::class),
		);
		$nm = $this->createMock(INotificationManager::class);
		$nm->method('createNotification')->willReturn($note);
		$nm->expects(self::once())->method('notify')->with(self::isInstanceOf(INotification::class));

		$this->service($nm, true)->conflictNotice('mmc_e2e', 'page-uuid-1');

		self::assertSame('memocheck', $note->getApp());
		self::assertSame('mmc_e2e', $note->getUser());
		self::assertSame('page', $note->getObjectType());
		self::assertSame('page-uuid-1', $note->getObjectId());
		self::assertSame('conflict_created', $note->getSubject());
		self::assertStringContainsString('page-uuid-1', (string)$note->getLink());
		// No note content crosses the notification boundary.
		self::assertSame('', (string)$note->getMessage());
	}

	public function testConflictNoticeIsSilentWithoutNotificationsApp(): void {
		$nm = $this->createMock(INotificationManager::class);
		$nm->expects(self::never())->method('notify');
		$this->service($nm, false)->conflictNotice('mmc_e2e', 'page-uuid-2');
	}
}
