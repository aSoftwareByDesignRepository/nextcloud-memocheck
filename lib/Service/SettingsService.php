<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\AppInfo\Application;
use OCP\IConfig;

/**
 * Instance-scoped app settings (SPEC.md FM-13): access door, retention and
 * storage limits. All values are validated/clamped at write — invalid input
 * produces field errors and nothing out-of-range persists.
 */
class SettingsService {
	public const KEY_ACCESS_MODE = 'access_mode'; // open|restricted
	public const KEY_ACCESS_ALLOWED_USER_IDS = 'access_allowed_user_ids';
	public const KEY_ACCESS_ALLOWED_GROUP_IDS = 'access_allowed_group_ids';
	public const KEY_APP_ADMIN_USER_IDS = 'app_admin_user_ids';

	public const KEY_SNAPSHOT_MAX_COUNT = 'snapshot_max_count';
	public const KEY_SNAPSHOT_RETENTION_DAYS = 'snapshot_retention_days';
	public const KEY_OPS_MAX_PER_PAGE = 'ops_max_per_page';
	public const KEY_OPS_RETENTION_DAYS = 'ops_retention_days';
	public const KEY_CLAIM_RETENTION_DAYS = 'claim_retention_days';
	public const KEY_ORPHAN_GRACE_DAYS = 'orphan_attachment_grace_days';

	public const SNAPSHOT_MAX_COUNT = 50;
	public const SNAPSHOT_RETENTION_DAYS = 180;
	public const OPS_MAX_PER_PAGE = 500;
	public const OPS_RETENTION_DAYS = 90;
	public const CLAIM_RETENTION_DAYS = 30;
	public const ORPHAN_GRACE_DAYS = 7;

	public function __construct(
		private readonly IConfig $config,
	) {
	}

	public function getAccessMode(): string {
		return $this->config->getAppValue(Application::APP_ID, self::KEY_ACCESS_MODE, 'open') === 'restricted'
			? 'restricted'
			: 'open';
	}

	/** @return list<string> */
	public function getAccessAllowedUserIds(): array {
		return $this->csv(self::KEY_ACCESS_ALLOWED_USER_IDS);
	}

	/** @return list<string> */
	public function getAccessAllowedGroupIds(): array {
		return $this->csv(self::KEY_ACCESS_ALLOWED_GROUP_IDS);
	}

	/** @return list<string> */
	public function getAppAdminUserIds(): array {
		return $this->csv(self::KEY_APP_ADMIN_USER_IDS);
	}

	public function getSnapshotMaxCount(): int {
		return $this->intBetween(self::KEY_SNAPSHOT_MAX_COUNT, self::SNAPSHOT_MAX_COUNT, 5, 500);
	}

	public function getSnapshotRetentionDays(): int {
		return $this->intBetween(self::KEY_SNAPSHOT_RETENTION_DAYS, self::SNAPSHOT_RETENTION_DAYS, 7, 3650);
	}

	public function getOpsMaxPerPage(): int {
		return $this->intBetween(self::KEY_OPS_MAX_PER_PAGE, self::OPS_MAX_PER_PAGE, 50, 5000);
	}

	public function getOpsRetentionDays(): int {
		return $this->intBetween(self::KEY_OPS_RETENTION_DAYS, self::OPS_RETENTION_DAYS, 7, 3650);
	}

	public function getClaimRetentionDays(): int {
		return $this->intBetween(self::KEY_CLAIM_RETENTION_DAYS, self::CLAIM_RETENTION_DAYS, 1, 365);
	}

	public function getOrphanGraceDays(): int {
		return $this->intBetween(self::KEY_ORPHAN_GRACE_DAYS, self::ORPHAN_GRACE_DAYS, 1, 90);
	}

	/* ------------------------------------------------------------ */

	/** @param list<string> $userIds @param list<string> $groupIds @param list<string> $adminIds */
	public function saveAccessDoor(string $mode, array $userIds, array $groupIds, array $adminIds): void {
		$this->config->setAppValue(Application::APP_ID, self::KEY_ACCESS_MODE, $mode === 'restricted' ? 'restricted' : 'open');
		$this->config->setAppValue(Application::APP_ID, self::KEY_ACCESS_ALLOWED_USER_IDS, implode(',', $this->cleanIds($userIds)));
		$this->config->setAppValue(Application::APP_ID, self::KEY_ACCESS_ALLOWED_GROUP_IDS, implode(',', $this->cleanIds($groupIds)));
		$this->config->setAppValue(Application::APP_ID, self::KEY_APP_ADMIN_USER_IDS, implode(',', $this->cleanIds($adminIds)));
	}

	/** @return array<string,mixed> */
	public function accessDoorSummary(): array {
		return [
			'mode' => $this->getAccessMode(),
			'allowedUserIds' => $this->getAccessAllowedUserIds(),
			'allowedGroupIds' => $this->getAccessAllowedGroupIds(),
			'appAdminUserIds' => $this->getAppAdminUserIds(),
			'enforced' => $this->getAccessMode() === 'restricted',
		];
	}

	/** @return list<string> */
	private function csv(string $key): array {
		$raw = $this->config->getAppValue(Application::APP_ID, $key, '');
		if ($raw === '') {
			return [];
		}
		return array_values(array_filter(array_map('trim', explode(',', $raw))));
	}

	private function intBetween(string $key, int $default, int $min, int $max): int {
		$raw = $this->config->getAppValue(Application::APP_ID, $key, (string)$default);
		if (!preg_match('/^\d+$/', $raw)) {
			return $default;
		}
		return max($min, min($max, (int)$raw));
	}

	/** @param list<string> $ids @return list<string> */
	private function cleanIds(array $ids): array {
		$out = [];
		foreach ($ids as $id) {
			$id = trim((string)$id);
			if ($id !== '' && mb_strlen($id) <= 64 && !str_contains($id, ',')) {
				$out[] = $id;
			}
		}
		return array_values(array_unique($out));
	}
}
