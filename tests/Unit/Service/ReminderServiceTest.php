<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Tests\Unit\Service;

use OCA\MemoCheck\Service\ActivityEventService;
use OCA\MemoCheck\Service\IndexService;
use OCA\MemoCheck\Service\NotebookService;
use OCA\MemoCheck\Service\ReminderService;
use OCP\App\IAppManager;
use OCP\Calendar\ICreateFromString;
use OCP\Calendar\IManager as ICalendarManager;
use OCP\IConfig;
use OCP\IURLGenerator;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;
use Psr\Log\LoggerInterface;

/**
 * DD-03: reserved-prop format contract, Upcoming lane math (incl. the
 * 23:59/00:01 boundary), remind due-parsing, setter timezone handling.
 */
final class ReminderServiceTest extends TestCase
{
	private function service(?IConfig $config = null): ReminderService
	{
		$config = $config ?? $this->createMock(IConfig::class);
		return new ReminderService(
			$this->createMock(IndexService::class),
			$this->createMock(NotebookService::class),
			$this->createMock(ActivityEventService::class),
			$config,
			$this->createMock(LoggerInterface::class),
		);
	}

	public function testReservedPropErrorAcceptsValidFormats(): void
	{
		self::assertNull(ReminderService::reservedPropError('due', '2026-12-10'));
		self::assertNull(ReminderService::reservedPropError('remind', '2026-12-10'));
		self::assertNull(ReminderService::reservedPropError('remind', '2026-12-10T09:30:00Z'));
		self::assertNull(ReminderService::reservedPropError('remind', '2026-12-10T09:30+01:00'));
		self::assertNull(ReminderService::reservedPropError('remind', '2024-02-29T23:59:59Z'));
		self::assertNull(ReminderService::reservedPropError('other', 'anything at all'));
	}

	public function testReservedPropErrorRejectsInvalid(): void
	{
		self::assertSame('date.format', ReminderService::reservedPropError('due', 'tomorrow'));
		self::assertSame('date.format', ReminderService::reservedPropError('due', '2026-13-40'));
		self::assertSame('date.format', ReminderService::reservedPropError('due', '2026-12-10T09:00Z'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', 'soon'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '10.12.2026'));
		// Calendar-invalid datetimes must not pass via strtotime() rollover.
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '2026-02-30T10:00:00Z'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '2026-12-10T24:00:00Z'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '2026-12-10T23:60:00Z'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '2026-12-10T23:59:60Z'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '2026-02-29T10:00:00Z'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '2026-12-10T10:00:00+01:60'));
		self::assertSame('datetime.format', ReminderService::reservedPropError('remind', '2026-12-10T10:00:00+24:00'));
	}

	public function testLaneForBoundaries(): void
	{
		$today = '2026-12-10';
		self::assertSame('overdue', ReminderService::laneFor('2026-12-09', $today));
		self::assertSame('today', ReminderService::laneFor('2026-12-10', $today));
		self::assertSame('week', ReminderService::laneFor('2026-12-16', $today));
		self::assertSame('later', ReminderService::laneFor('2026-12-17', $today));
		// Month/year rollover boundaries group correctly.
		self::assertSame('week', ReminderService::laneFor('2027-01-01', '2026-12-31'));
		self::assertSame('overdue', ReminderService::laneFor('2026-12-31', '2027-01-01'));
	}

	public function testRemindSendDateHonorsSetterTimezone(): void
	{
		$config = $this->createMock(IConfig::class);
		$config->method('getUserValue')->willReturn('Europe/Berlin');
		$config->method('getSystemValue')->willReturn('UTC');
		$svc = $this->service($config);

		// Date-only remind is due on its calendar day, date compare in user tz.
		$now = new \DateTimeImmutable('2026-12-10 12:00:00', new \DateTimeZone('Europe/Berlin'));
		self::assertSame('2026-12-10', $svc->remindSendDate('2026-12-10', 'u1', $now));
		self::assertSame('2026-12-10', $svc->remindSendDate('2026-12-01', 'u1', $now));
		self::assertNull($svc->remindSendDate('2026-12-11', 'u1', $now));

		// Datetime remind fires at its instant — same instant lands on
		// different send-dates in different zones.
		$edge = new \DateTimeImmutable('2026-12-10 00:30:00', new \DateTimeZone('Europe/Berlin'));
		self::assertSame('2026-12-10', $svc->remindSendDate('2026-12-09T23:00:00Z', 'u1', $edge));
		self::assertNull($svc->remindSendDate('2026-12-10T00:00:00Z', 'u1', $edge));
	}

	public function testRemindSendDateFallsBackToUtc(): void
	{
		$config = $this->createMock(IConfig::class);
		$config->method('getUserValue')->willReturn('');
		$config->method('getSystemValue')->willReturn('UTC');
		$svc = $this->service($config);
		$now = new \DateTimeImmutable('2026-06-01 10:00:00', new \DateTimeZone('UTC'));
		self::assertSame('2026-06-01', $svc->remindSendDate('2026-06-01', 'u1', $now));
	}

	private function reminderService(IndexService $index, NotebookService $notebooks, ActivityEventService $activity): ReminderService
	{
		$config = $this->createMock(IConfig::class);
		$config->method('getUserValue')->willReturn('UTC');
		$config->method('getSystemValue')->willReturn('UTC');
		return new ReminderService($index, $notebooks, $activity, $config, $this->createMock(LoggerInterface::class));
	}

	private function pageDoc(string $title, array $props): array
	{
		return ['success' => true, 'page' => ['document' => ['page' => ['title' => $title, 'properties' => $props]]]];
	}

	public function testReminderNotifiesOnlySetter(): void
	{
		$calls = [];
		$index = $this->createMock(IndexService::class);
		$index->method('remindRows')->willReturn([['page_uuid' => 'p1', 'set_by' => 'alice', 'remind' => '2026-12-10']]);
		$index->method('remindSentExists')->willReturn(false);
		$index->method('remindSentCountFor')->willReturn(0);
		$notebooks = $this->createMock(NotebookService::class);
		$notebooks->method('getPage')->willReturn($this->pageDoc('Alice page', ['remind' => '2026-12-10']));
		$activity = $this->createMock(ActivityEventService::class);
		$activity->method('reminderDue')->willReturnCallback(static function (...$a) use (&$calls): void { $calls[] = $a; });

		$svc = $this->reminderService($index, $notebooks, $activity);
		$stats = $svc->runReminders(new \DateTimeImmutable('2026-12-10 12:00:00', new \DateTimeZone('UTC')));

		self::assertSame(1, $stats['sent']);
		// Only the setter (alice) is notified — never owner/reader bystanders.
		self::assertSame([['alice', 'p1', 'Alice page', 0]], $calls);
	}

	public function testReminderDailyCeiling(): void
	{
		$calls = [];
		$rows = [];
		for ($i = 1; $i <= 50; $i++) {
			$rows[] = ['page_uuid' => 'p' . $i, 'set_by' => 'alice', 'remind' => '2026-12-10'];
		}
		$index = $this->createMock(IndexService::class);
		$index->method('remindRows')->willReturn($rows);
		$index->method('remindSentExists')->willReturn(false);
		$index->method('remindSentCountFor')->willReturn(0);
		$notebooks = $this->createMock(NotebookService::class);
		$notebooks->method('getPage')->willReturnCallback(fn($uid, $uuid) => $this->pageDoc('Page ' . $uuid, ['remind' => '2026-12-10']));
		$activity = $this->createMock(ActivityEventService::class);
		$activity->method('reminderDue')->willReturnCallback(static function (...$a) use (&$calls): void { $calls[] = $a; });

		$svc = $this->reminderService($index, $notebooks, $activity);
		$stats = $svc->runReminders(new \DateTimeImmutable('2026-12-10 12:00:00', new \DateTimeZone('UTC')));

		self::assertSame(20, $stats['sent']);
		self::assertSame(30, $stats['deferred']);
		self::assertCount(20, $calls);
		// The day's last notification reports the deferred overflow.
		self::assertSame(30, $calls[19][3]);
	}

	public function testResurfaceDigestDefaultsOff(): void
	{
		$svc = $this->reminderService(
			$this->createMock(IndexService::class),
			$this->createMock(NotebookService::class),
			$this->createMock(ActivityEventService::class),
		);
		// reminderService() builds its own config mock returning 'UTC' for
		// getUserValue — anything but '1' must read as off (NN-07).
		self::assertFalse($svc->resurfaceDigestEnabled('u1'));
	}

	public function testDueNeverNotifies(): void
	{
		$calls = [];
		$index = $this->createMock(IndexService::class);
		// A due-only page: the remind index row's value no longer matches a
		// `remind` property in the document (only `due` remains).
		$index->method('remindRows')->willReturn([['page_uuid' => 'p1', 'set_by' => 'alice', 'remind' => '2026-12-10']]);
		$notebooks = $this->createMock(NotebookService::class);
		$notebooks->method('getPage')->willReturn($this->pageDoc('Due only', ['due' => '2026-12-10']));
		$activity = $this->createMock(ActivityEventService::class);
		$activity->method('reminderDue')->willReturnCallback(static function (...$a) use (&$calls): void { $calls[] = $a; });

		$svc = $this->reminderService($index, $notebooks, $activity);
		$stats = $svc->runReminders(new \DateTimeImmutable('2026-12-10 12:00:00', new \DateTimeZone('UTC')));

		self::assertSame(0, $stats['sent']);
		self::assertSame([], $calls);
	}

	public function testSendToCalendarEscapesTitleIntoSingleSummary(): void
	{
		$svc = $this->calendarService("x\r\nATTENDEE:mailto:evil@example.com", ['due' => '2026-12-20'], $created);
		$res = $svc->sendToCalendar('alice', '11111111-1111-4111-8111-111111111111');
		self::assertTrue($res['success'] ?? false, json_encode($res));
		self::assertNotNull($created);
		[$filename, $ics] = $created;
		self::assertSame('mmc-cal-11111111-1111-4111-8111-111111111111-20261220.ics', $filename);
		self::assertStringContainsString('UID:mmc-cal-11111111-1111-4111-8111-111111111111-20261220', $ics);
		self::assertStringContainsString('DTSTART;VALUE=DATE:20261220', $ics);
		self::assertStringContainsString('DTEND;VALUE=DATE:20261221', $ics);
		// Exactly one SUMMARY property; the injected ATTENDEE is not a property.
		self::assertSame(1, preg_match_all('/(^|\r\n)SUMMARY:/', $ics));
		self::assertSame(0, preg_match('/(^|\r\n)ATTENDEE:/', $ics));
	}

	public function testSendToCalendarAlreadyLinkedAndDueRequired(): void
	{
		$uidStr = 'mmc-cal-22222222-2222-4222-8222-222222222222-20261220';
		$svc = $this->calendarService('Plain', ['due' => '2026-12-20'], $created, $uidStr);
		$res = $svc->sendToCalendar('alice', '22222222-2222-4222-8222-222222222222');
		self::assertTrue($res['alreadyLinked'] ?? false, json_encode($res));
		self::assertNull($created);

		$svc2 = $this->calendarService('NoDue', [], $created2);
		$res2 = $svc2->sendToCalendar('alice', '33333333-3333-4333-8333-333333333333');
		self::assertSame('due_required', $res2['error'] ?? null);
	}

	public function testSendToCalendarRejectsForeignCalendarId(): void
	{
		$svc = $this->calendarService('Plain', ['due' => '2026-12-20'], $created);
		$res = $svc->sendToCalendar('alice', '44444444-4444-4444-8444-444444444444', 'someone-elses-calendar');
		self::assertFalse($res['success'] ?? true);
		self::assertSame('calendar_unavailable', $res['error'] ?? null);
		self::assertNull($created);
	}

	private function calendarService(string $title, array $props, mixed &$created, ?string $existingUid = null): ReminderService
	{
		$created = null;
		$index = $this->createMock(IndexService::class);
		$notebooks = $this->createMock(NotebookService::class);
		$notebooks->method('getPage')->willReturn($this->pageDoc($title, $props));
		$activity = $this->createMock(ActivityEventService::class);
		$config = $this->createMock(IConfig::class);
		$config->method('getUserValue')->willReturn('UTC');
		$config->method('getSystemValue')->willReturn('UTC');
		$appManager = $this->createMock(IAppManager::class);
		$appManager->method('isEnabledForUser')->willReturn(true);
		$url = $this->createMock(IURLGenerator::class);
		$url->method('linkToRouteAbsolute')->willReturn('https://example.test/apps/memocheck/page/x');
		$cal = $this->createMock(ICreateFromString::class);
		$cal->method('getUri')->willReturn('personal');
		$cal->method('getKey')->willReturn('personal-key');
		$cal->method('getDisplayName')->willReturn('Personal');
		if ($existingUid !== null) {
			$cal->method('search')->willReturn([['objects' => [['UID' => [$existingUid]]]]]);
		} else {
			$cal->method('search')->willReturn([]);
		}
		$cal->method('createFromString')->willReturnCallback(static function (string $fn, string $ics) use (&$created): void {
			$created = [$fn, $ics];
		});
		$manager = $this->createMock(ICalendarManager::class);
		$manager->method('getCalendarsForPrincipal')->willReturn([$cal]);
		return new ReminderService($index, $notebooks, $activity, $config, $this->createMock(LoggerInterface::class), $manager, $appManager, $url);
	}
}
