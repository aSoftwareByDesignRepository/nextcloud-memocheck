<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCP\IGroupManager;

/**
 * Access door (SPEC.md FM-13): Open/Restricted + allowed groups/users +
 * dedicated app admins. App admins administer settings but gain no
 * notebook membership — the door only gates app surfaces, never Files.
 */
class AccessControlService {
	public function __construct(
		private readonly SettingsService $settings,
		private readonly IGroupManager $groupManager,
	) {
	}

	public function canUseApp(string $uid): bool {
		if ($uid === '') {
			return false;
		}
		if ($this->isAppAdmin($uid)) {
			return true;
		}
		if ($this->settings->getAccessMode() === 'open') {
			return true;
		}
		if (in_array($uid, $this->settings->getAccessAllowedUserIds(), true)) {
			return true;
		}
		foreach ($this->settings->getAccessAllowedGroupIds() as $gid) {
			if ($gid !== '' && $this->groupManager->isInGroup($uid, $gid)) {
				return true;
			}
		}
		return false;
	}

	public function isAppAdmin(string $uid): bool {
		if ($uid === '') {
			return false;
		}
		if ($this->groupManager->isAdmin($uid)) {
			return true;
		}
		return in_array($uid, $this->settings->getAppAdminUserIds(), true);
	}
}
