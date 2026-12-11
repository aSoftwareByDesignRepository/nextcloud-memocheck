<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\AppInfo\Application;
use OCP\App\IAppManager;
use OCP\Calendar\ICreateFromString;
use OCP\Calendar\IManager as ICalendarManager;
use OCP\IConfig;
use OCP\IURLGenerator;
use Psr\Log\LoggerInterface;

/**
 * DD-03 dates & nudges — reminder scanning, setter-only notification
 * semantics, the daily send ceiling, and the opt-in resurface digest.
 *
 * Load-bearing rule (adversarial review R-01): `remind` notifies only the
 * user who last wrote the property. The setter is tracked in
 * `mmc_remind_idx` at index time — never in document content, so an editor
 * on a shared notebook can change `remind` but cannot aim the notification
 * at someone else. `due` is read-model only and never notifies.
 */
class ReminderService {
	public const DAILY_NOTIFY_CAP = 20;
	public const SENT_RETENTION_DAYS = 90;
	public const DIGEST_STALE_DAYS = 90;
	public const DIGEST_INTERVAL_DAYS = 7;
	public const SCAN_LIMIT = 500;

	private const DATE_RE = '/^\d{4}-\d{2}-\d{2}$/';
	private const DATETIME_RE = '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(?:Z|[+-]\d{2}:?\d{2})?$/';

	public function __construct(
		private IndexService $index,
		private NotebookService $notebooks,
		private ActivityEventService $activity,
		private IConfig $config,
		private LoggerInterface $logger,
		private ?ICalendarManager $calendarManager = null,
		private ?IAppManager $appManager = null,
		private ?IURLGenerator $urlGenerator = null,
	) {
	}

	/* ------------------------------------------------------------ */
	/*  Reserved property validation (content stays untyped strings  */
	/*  per FM-02 — only the reserved keys get a format contract).   */
	/* ------------------------------------------------------------ */

	/** Human-facing reason a reserved property value is invalid, or null. */
	public static function reservedPropError(string $key, string $value): ?string {
		if ($key === 'due') {
			return self::isDate($value) ? null : 'date.format';
		}
		if ($key === 'remind') {
			return (self::isDate($value) || self::isDateTime($value)) ? null : 'datetime.format';
		}
		return null;
	}

	public static function isDate(string $v): bool {
		if (!preg_match(self::DATE_RE, $v)) {
			return false;
		}
		[$y, $m, $d] = array_map('intval', explode('-', $v));
		return checkdate($m, $d, $y);
	}

	public static function isDateTime(string $v): bool {
		if (preg_match(self::DATETIME_RE, $v, $m) !== 1) {
			return false;
		}
		// strtotime() rolls calendar-invalid values over (2026-02-30 -> Mar 2);
		// a reserved `remind` value must be a real date/time, not a rollover.
		[$y, $mo, $d, $h, $mi, $s] = [
			(int)substr($v, 0, 4), (int)substr($v, 5, 2), (int)substr($v, 8, 2),
			(int)substr($v, 11, 2), (int)substr($v, 14, 2),
			isset($v[18]) && $v[16] === ':' ? (int)substr($v, 17, 2) : 0,
		];
		if (!checkdate($mo, $d, $y) || $h >= 24 || $mi >= 60 || $s >= 60) {
			return false;
		}
		// Offset components are not range-checked by strtotime (+24:00
		// rolls over) — bound them like the time-of-day components.
		if (preg_match('/[+-](\d{2}):?(\d{2})$/', $v, $om) === 1 && ((int)$om[1] >= 24 || (int)$om[2] >= 60)) {
			return false;
		}
		return strtotime($v) !== false;
	}

	/**
	 * Upcoming lane for a `YYYY-MM-DD` due value, relative to a `YYYY-MM-DD`
	 * today in the reader's timezone: overdue | today | week | later.
	 */
	public static function laneFor(string $due, string $today): string {
		if ($due < $today) {
			return 'overdue';
		}
		if ($due === $today) {
			return 'today';
		}
		$weekEnd = (new \DateTimeImmutable($today . ' 00:00:00', new \DateTimeZone('UTC')))->modify('+6 days')->format('Y-m-d');
		return $due <= $weekEnd ? 'week' : 'later';
	}

	/**
	 * Send-date (YYYY-MM-DD in the setter's timezone) when `remind` is due
	 * now, else null. Date-only values are due on their calendar day;
	 * datetimes are due at their instant. Horizon = today.
	 */
	public function remindSendDate(string $remind, string $uid, ?\DateTimeImmutable $now = null): ?string {
		$tz = $this->userTz($uid);
		$now = $now ?? new \DateTimeImmutable('now', $tz);
		$today = $now->setTimezone($tz)->format('Y-m-d');
		if (self::isDate($remind)) {
			return $remind <= $today ? $today : null;
		}
		$ts = strtotime($remind);
		if ($ts === false || $ts > $now->getTimestamp()) {
			return null;
		}
		return $today;
	}

	private function userTz(string $uid): \DateTimeZone {
		$tz = trim($uid !== '' ? (string)$this->config->getUserValue($uid, 'core', 'timezone', '') : '');
		if ($tz === '') {
			$tz = trim((string)$this->config->getSystemValue('default_timezone', 'UTC'));
		}
		try {
			return new \DateTimeZone($tz !== '' ? $tz : 'UTC');
		} catch (\Throwable) {
			return new \DateTimeZone('UTC');
		}
	}

	/* ------------------------------------------------------------ */
	/*  Reminder scan — dedupe-guaranteed, capped, permission-safe    */
	/* ------------------------------------------------------------ */

	/**
	 * One job pass over `mmc_remind_idx`. For each row: the setter must
	 * still reach the page (findPageFile on their tree — permission filter
	 * at query time, degradation is silence, never an error); the document
	 * is truth for the remind value (rows resync or drop on drift); dedupe
	 * is (uid, page, send-date); at most DAILY_NOTIFY_CAP per user per day,
	 * overflow deferred with the count reported in the day's last send.
	 *
	 * @return array{sent:int,deferred:int,dropped:int}
	 */
	public function runReminders(?\DateTimeImmutable $now = null): array {
		$stats = ['sent' => 0, 'deferred' => 0, 'dropped' => 0];
		// Group due items per setter first so the cap + deferred count are exact.
		$perUser = [];
		foreach ($this->index->remindRows(self::SCAN_LIMIT) as $row) {
			$setBy = (string)($row['set_by'] ?? '');
			$pageUuid = (string)($row['page_uuid'] ?? '');
			if ($setBy === '' || $pageUuid === '') {
				$stats['dropped']++;
				$this->index->deleteRemindRow($pageUuid);
				continue;
			}
			$page = $this->notebooks->getPage($setBy, $pageUuid);
			if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
				// Setter can no longer read the page (or it's gone): no notification, drop the row.
				$stats['dropped']++;
				$this->index->deleteRemindRow($pageUuid);
				continue;
			}
			$docRemind = $page['page']['document']['page']['properties']['remind'] ?? null;
			if (!is_string($docRemind) || $docRemind === '') {
				$stats['dropped']++;
				$this->index->deleteRemindRow($pageUuid);
				continue;
			}
			if ($docRemind !== (string)$row['remind']) {
				// A non-op writer changed the value — resync cache, keep attribution.
				$this->index->updateRemindRowValue($pageUuid, $docRemind);
			}
			$sendDate = $this->remindSendDate($docRemind, $setBy, $now);
			if ($sendDate === null || $this->index->remindSentExists($setBy, $pageUuid, $sendDate)) {
				continue;
			}
			$perUser[$setBy][$sendDate][] = [
				'page' => $pageUuid,
				'title' => (string)($page['page']['document']['page']['title'] ?? ''),
			];
		}

		foreach ($perUser as $setBy => $byDate) {
			foreach ($byDate as $sendDate => $items) {
				$sendable = max(0, self::DAILY_NOTIFY_CAP - $this->index->remindSentCountFor($setBy, $sendDate));
				$send = array_slice($items, 0, $sendable);
				$deferred = count($items) - count($send);
				$stats['deferred'] += $deferred;
				foreach ($send as $i => $item) {
					// The day's last notification carries the deferred count (DD-03 OC-1).
					$report = ($i === count($send) - 1) ? $deferred : 0;
					$this->activity->reminderDue($setBy, $item['page'], $item['title'], $report);
					$this->index->recordRemindSent($setBy, $item['page'], $sendDate);
					$stats['sent']++;
				}
			}
		}
		return $stats;
	}

	/* ------------------------------------------------------------ */
	/*  Resurface digest — opt-in, weekly, one notification           */
	/* ------------------------------------------------------------ */

	public function runDigestFor(string $uid, ?\DateTimeImmutable $now = null): bool {
		if (!$this->resurfaceDigestEnabled($uid)) {
			return false;
		}
		$now = $now ?? new \DateTimeImmutable('now', new \DateTimeZone('UTC'));
		$last = $this->index->lastDigestSentAt($uid);
		if ($last !== null && $last->modify('+' . self::DIGEST_INTERVAL_DAYS . ' days') > $now) {
			return false;
		}
		$cutoff = $now->modify('-' . self::DIGEST_STALE_DAYS . ' days')->format('Y-m-d\TH:i:s');
		$stale = [];
		foreach ($this->notebooks->listPages($uid) as $row) {
			$updated = (string)($row['updatedAt'] ?? '');
			if ($updated !== '' && $updated < $cutoff) {
				$stale[] = $row;
			}
			if (count($stale) >= 5) {
				break;
			}
		}
		if ($stale === []) {
			return false;
		}
		$this->activity->resurfaceDigest($uid, (string)$stale[0]['uuid'], count($stale));
		$this->index->recordRemindSent($uid, 'digest', $now->format('Y-m-d'));
		return true;
	}

	public function resurfaceDigestEnabled(string $uid): bool {
		return $this->config->getUserValue($uid, Application::APP_ID, 'resurface_digest', '0') === '1';
	}

	public function setResurfaceDigest(string $uid, bool $on): void {
		$this->config->setUserValue($uid, Application::APP_ID, 'resurface_digest', $on ? '1' : '0');
	}

	/* ------------------------------------------------------------ */
	/*  Send to Tasks — a link, never a second master (suite doctrine) */
	/* ------------------------------------------------------------ */

	/** @return array<string,mixed> */
	public function sendToTasks(string $userId, string $pageUuid): array {
		if ($this->appManager === null || !$this->appManager->isEnabledForUser('tasks')) {
			return ['success' => false, 'error' => 'tasks_unavailable', 'message' => 'The Tasks app is not available.', 'ok' => false];
		}
		if ($this->calendarManager === null || $this->urlGenerator === null) {
			return ['success' => false, 'error' => 'tasks_unavailable', 'message' => 'The Tasks app is not available.', 'ok' => false];
		}
		$page = $this->notebooks->getPage($userId, $pageUuid);
		if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
			return ['success' => false, 'error' => 'not_found', 'message' => 'Page not found.', 'ok' => false];
		}
		$title = (string)($page['page']['document']['page']['title'] ?? '');
		$link = $this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', ['pageUuid' => $pageUuid]);
		$calendars = [];
		try {
			$calendars = $this->calendarManager->getCalendarsForPrincipal('principals/users/' . $userId);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: calendar lookup failed', ['exception' => $e]);
		}
		$target = null;
		foreach ($calendars as $cal) {
			if ($cal instanceof ICreateFromString) {
				$target = $cal;
				break;
			}
		}
		if ($target === null) {
			return ['success' => false, 'error' => 'tasks_unavailable', 'message' => 'No writable task list found.', 'ok' => false];
		}
		$now = gmdate('Ymd\THis\Z');
		$ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//MemoCheck//Tasks Link//EN\r\n"
			. "BEGIN:VTODO\r\n"
			. 'UID:mmc-' . $pageUuid . '-' . substr(hash('sha256', $pageUuid . $now), 0, 8) . "\r\n"
			. 'DTSTAMP:' . $now . "\r\n"
			. 'SUMMARY:' . $this->icsEscape($title !== '' ? $title : 'MemoCheck page') . "\r\n"
			. 'URL;VALUE=URI:' . $link . "\r\n"
			. 'DESCRIPTION:' . $this->icsEscape('MemoCheck page: ' . $link) . "\r\n"
			. "END:VTODO\r\nEND:VCALENDAR\r\n";
		try {
			$target->createFromString('mmc-' . $pageUuid . '-' . substr($now, -6) . '.ics', $ics);
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck: task creation failed', ['exception' => $e]);
			return ['success' => false, 'error' => 'tasks_unavailable', 'message' => 'Could not create the task.', 'ok' => false];
		}
		return ['success' => true, 'ok' => true];
	}

	/**
	 * PU-12c: one-way all-day calendar copy of a due page. Deterministic
	 * UID/filename make re-sends idempotent (alreadyLinked). Title/link
	 * text passes icsEscape — page titles are attacker-controlled.
	 *
	 * @return array<string,mixed>
	 */
	public function sendToCalendar(string $userId, string $pageUuid, ?string $calendarId = null): array {
		if ($this->appManager === null || !$this->appManager->isEnabledForUser('calendar')) {
			return ['success' => false, 'error' => 'calendar_unavailable', 'message' => 'The Calendar app is not available.', 'ok' => false];
		}
		if ($this->calendarManager === null || $this->urlGenerator === null) {
			return ['success' => false, 'error' => 'calendar_unavailable', 'message' => 'The Calendar app is not available.', 'ok' => false];
		}
		$page = $this->notebooks->getPage($userId, $pageUuid);
		if (!($page['success'] ?? false) || !is_array($page['page']['document'] ?? null)) {
			return ['success' => false, 'error' => 'not_found', 'message' => 'Page not found.', 'ok' => false];
		}
		$props = $page['page']['document']['page']['properties'] ?? [];
		$due = is_array($props) ? ($props['due'] ?? null) : null;
		if (!is_string($due) || !self::isDate($due)) {
			return ['success' => false, 'error' => 'due_required', 'message' => 'Add a due date first.', 'ok' => false];
		}
		$title = (string)($page['page']['document']['page']['title'] ?? '');
		$link = $this->urlGenerator->linkToRouteAbsolute('memocheck.page.pageView', ['pageUuid' => $pageUuid]);
		$calendars = $this->writableCalendars($userId);
		if ($calendars === []) {
			return ['success' => false, 'error' => 'calendar_unavailable', 'message' => 'No writable calendar found.', 'ok' => false];
		}
		$target = null;
		if ($calendarId !== null && $calendarId !== '') {
			foreach ($calendars as $cal) {
				if ($cal->getUri() === $calendarId || $cal->getKey() === $calendarId) {
					$target = $cal;
					break;
				}
			}
			if ($target === null) {
				return ['success' => false, 'error' => 'calendar_unavailable', 'message' => 'Calendar not found or not writable.', 'ok' => false];
			}
		} elseif (count($calendars) > 1) {
			$choices = [];
			foreach ($calendars as $cal) {
				$choices[] = ['id' => $cal->getUri(), 'key' => $cal->getKey(), 'label' => $cal->getDisplayName() ?: $cal->getUri()];
			}
			return ['success' => false, 'error' => 'calendar_required', 'message' => 'Choose a calendar.', 'ok' => false, 'needCalendarChoice' => true, 'calendars' => $choices];
		} else {
			$target = $calendars[0];
		}
		$yyyymmdd = str_replace('-', '', $due);
		$uid = 'mmc-cal-' . $pageUuid . '-' . $yyyymmdd;
		$filename = $uid . '.ics';
		if ($this->calendarHasUid($target, $uid)) {
			return ['success' => true, 'ok' => true, 'alreadyLinked' => true];
		}
		try {
			$start = new \DateTimeImmutable($due . ' 00:00:00', new \DateTimeZone('UTC'));
		} catch (\Throwable) {
			return ['success' => false, 'error' => 'due_required', 'message' => 'Add a due date first.', 'ok' => false];
		}
		$end = $start->modify('+1 day')->format('Ymd');
		$now = gmdate('Ymd\THis\Z');
		$ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//MemoCheck//Calendar Link//EN\r\n"
			. "BEGIN:VEVENT\r\n"
			. 'UID:' . $uid . "\r\n"
			. 'DTSTAMP:' . $now . "\r\n"
			. 'DTSTART;VALUE=DATE:' . $yyyymmdd . "\r\n"
			. 'DTEND;VALUE=DATE:' . $end . "\r\n"
			. 'SUMMARY:' . $this->icsEscape($title !== '' ? $title : 'MemoCheck page') . "\r\n"
			. 'URL;VALUE=URI:' . $link . "\r\n"
			. 'DESCRIPTION:' . $this->icsEscape('MemoCheck page: ' . $link) . "\r\n"
			. "END:VEVENT\r\nEND:VCALENDAR\r\n";
		try {
			$target->createFromString($filename, $ics);
		} catch (\Throwable $e) {
			if ($this->calendarHasUid($target, $uid)) {
				return ['success' => true, 'ok' => true, 'alreadyLinked' => true];
			}
			$this->logger->warning('MemoCheck: calendar creation failed', ['exception' => $e]);
			return ['success' => false, 'error' => 'calendar_unavailable', 'message' => 'Could not create the calendar event.', 'ok' => false];
		}
		return ['success' => true, 'ok' => true];
	}

	/** @return list<array{id:string,key:string,label:string}> actor's writable calendars for a picker. */
	public function writableCalendarChoices(string $userId): array {
		if ($this->appManager === null || !$this->appManager->isEnabledForUser('calendar') || $this->calendarManager === null) {
			return [];
		}
		$choices = [];
		foreach ($this->writableCalendars($userId) as $cal) {
			$choices[] = ['id' => $cal->getUri(), 'key' => $cal->getKey(), 'label' => $cal->getDisplayName() ?: $cal->getUri()];
		}
		return $choices;
	}

	/** @return list<ICreateFromString> */
	private function writableCalendars(string $userId): array {
		if ($this->calendarManager === null) {
			return [];
		}
		try {
			$cals = $this->calendarManager->getCalendarsForPrincipal('principals/users/' . $userId);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: calendar lookup failed', ['exception' => $e]);
			return [];
		}
		$out = [];
		foreach ($cals as $cal) {
			if ($cal instanceof ICreateFromString) {
				$out[] = $cal;
			}
		}
		return $out;
	}

	private function calendarHasUid(ICreateFromString $cal, string $uid): bool {
		try {
			$results = $cal->search($uid);
		} catch (\Throwable) {
			return false;
		}
		foreach ($results as $row) {
			$objects = is_array($row['objects'] ?? null) ? $row['objects'] : [];
			foreach ($objects as $obj) {
				$vals = $obj['UID'] ?? null;
				if (is_array($vals) && in_array($uid, array_map('strval', $vals), true)) {
					return true;
				}
				if (is_string($vals) && $vals === $uid) {
					return true;
				}
			}
			if ((string)($row['UID'] ?? '') === $uid) {
				return true;
			}
		}
		return false;
	}

	private function icsEscape(string $v): string {
		return strtr($v, ['\\' => '\\\\', ';' => '\;', ',' => '\,', "\n" => '\n', "\r" => '']);
	}
}
