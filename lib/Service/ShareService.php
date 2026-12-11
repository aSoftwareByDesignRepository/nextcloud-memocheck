<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCP\App\IAppManager;
use OCP\Constants;
use OCP\Files\Folder;
use OCP\IGroupManager;
use OCP\IUserManager;
use OCP\Share\IManager;
use OCP\Share\IShare;
use Psr\Log\LoggerInterface;

/**
 * Notebook sharing through platform folder shares (SPEC.md FM-11).
 *
 * Sharing is platform semantics on the notebook root folder — MemoCheck
 * never maintains a parallel ACL. Effective permissions inside a shared
 * notebook derive from the share's permission bits and are re-evaluated
 * live on every read/mutation by {@see NotebookService}'s node checks.
 *
 * Public anonymous links are rejected with `unsupported` (v1 scope fence).
 * All unreadable/unknown targets collapse to the canonical `not_found`.
 */
class ShareService {
	private const ROLE_PERMISSIONS = [
		'viewer' => Constants::PERMISSION_READ,
		'editor' => Constants::PERMISSION_READ | Constants::PERMISSION_UPDATE | Constants::PERMISSION_CREATE | Constants::PERMISSION_DELETE,
	];

	public function __construct(
		private NotebookService $notebooks,
		private IManager $shareManager,
		private IUserManager $userManager,
		private IGroupManager $groupManager,
		private IAppManager $appManager,
		private ActivityEventService $activity,
		private LoggerInterface $logger,
	) {
	}

	private function fail(string $error, string $message, int $status = 422, array $fields = []): array {
		return ['success' => false, 'error' => $error, 'message' => $message, 'fields' => (object)$fields, '_status' => $status];
	}

	/** @return list<array<string,mixed>> */
	public function listShares(string $userId, string $notebookUuid): array {
		$folder = $this->notebooks->notebookFolderForUser($userId, $notebookUuid);
		if (!($folder instanceof Folder)) {
			return [];
		}
		$out = [];
		foreach ([IShare::TYPE_USER, IShare::TYPE_GROUP, IShare::TYPE_CIRCLE] as $type) {
			foreach ($this->safeSharesBy($userId, $type, $folder) as $share) {
				if ((int)$share->getNodeId() !== (int)$folder->getId()) {
					continue;
				}
				$out[] = $this->shareRow($share);
			}
		}
		return $out;
	}

	/** @return array<string,mixed> */
	public function createShare(string $userId, string $notebookUuid, string $shareType, string $target, int $permissions, ?string $role = null): array {
		$folder = $this->notebooks->notebookFolderForUser($userId, $notebookUuid);
		if (!($folder instanceof Folder)) {
			return $this->fail('not_found', 'Notebook not found.', 404);
		}
		if (($folder->getPermissions() & Constants::PERMISSION_SHARE) === 0) {
			return $this->fail('read_only', 'You do not have permission to share this notebook.', 403);
		}
		[$type, $targetId] = $this->resolveTarget($shareType, $target);
		if ($type === null || $targetId === '') {
			return $this->fail('validation_failed', 'Share target is invalid.', 422, ['target' => 'invalid']);
		}
		if ($role !== null && $role !== '') {
			if (!isset(self::ROLE_PERMISSIONS[$role])) {
				return $this->fail('validation_failed', 'Role must be viewer or editor.', 422, ['role' => 'invalid']);
			}
			$permissions = self::ROLE_PERMISSIONS[$role] | ($permissions & Constants::PERMISSION_SHARE);
		}
		if ($permissions <= 0 || ($permissions & Constants::PERMISSION_READ) === 0) {
			return $this->fail('validation_failed', 'Share permissions must at least allow reading.', 422, ['permissions' => 'invalid']);
		}
		$permissions &= Constants::PERMISSION_ALL;
		try {
			$share = $this->shareManager->newShare();
			$share->setNode($folder);
			$share->setShareType($type);
			$share->setSharedWith($targetId);
			$share->setSharedBy($userId);
			$share->setPermissions($permissions);
			$created = $this->shareManager->createShare($share);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: share creation failed', ['exception' => $e]);
			return $this->fail('validation_failed', 'The notebook could not be shared with that target.', 422, ['target' => 'invalid']);
		}
		$this->activity->notebookEvent($userId, $notebookUuid, 'notebook_shared', [
			'share_type' => $shareType,
			'share_target' => $targetId,
		], $folder);
		if ($type === IShare::TYPE_USER) {
			$this->activity->shareInvitation($userId, $targetId, $notebookUuid, $folder->getName());
		}
		return ['success' => true, 'share' => $this->shareRow($created), '_status' => 201];
	}

	/** @return array<string,mixed> */
	public function deleteShare(string $userId, string $notebookUuid, string $shareId): array {
		$folder = $this->notebooks->notebookFolderForUser($userId, $notebookUuid);
		if (!($folder instanceof Folder)) {
			return $this->fail('not_found', 'Notebook not found.', 404);
		}
		try {
			$share = $this->shareManager->getShareById('ocinternal:' . $shareId);
		} catch (\Throwable $e) {
			try {
				$share = $this->shareManager->getShareById($shareId);
			} catch (\Throwable) {
				return $this->fail('not_found', 'Share not found.', 404);
			}
		}
		if ((int)$share->getNodeId() !== (int)$folder->getId()) {
			// Never confirm a share exists on a different object.
			return $this->fail('not_found', 'Share not found.', 404);
		}
		$owner = '';
		try {
			$owner = (string)($folder->getOwner()?->getUID() ?? '');
		} catch (\Throwable) {
		}
		$canManage = $owner === $userId
			|| $share->getSharedBy() === $userId
			|| ($folder->getPermissions() & Constants::PERMISSION_SHARE) !== 0;
		if (!$canManage) {
			return $this->fail('read_only', 'You do not have permission to remove this share.', 403);
		}
		try {
			$this->shareManager->deleteShare($share);
		} catch (\Throwable $e) {
			$this->logger->warning('MemoCheck: share delete failed', ['exception' => $e]);
			return $this->fail('conflict', 'The share could not be removed.', 409);
		}
		$this->activity->notebookEvent($userId, $notebookUuid, 'notebook_unshared', [
			'share_target' => $share->getSharedWith(),
		], $folder);
		return ['success' => true];
	}

	/**
	 * Public/anonymous links are out of v1 (SPEC.md FM-11 + scope fence):
	 * callers map this to the stable `unsupported` error.
	 */
	public function isUnsupportedShareType(string $shareType): bool {
		return in_array($shareType, ['link', 'public', 'email', 'remote', 'federated'], true);
	}

	/**
	 * Uids the notebook is currently shared with (bounded; used for activity
	 * fan-out on structural events — FM-11).
	 *
	 * @return list<string>
	 */
	public function shareRecipients(Folder $folder, int $limit = 50): array {
		$uids = [];
		foreach ([IShare::TYPE_USER, IShare::TYPE_GROUP] as $type) {
			$owner = '';
			try {
				$owner = (string)($folder->getOwner()?->getUID() ?? '');
			} catch (\Throwable) {
			}
			foreach ($this->safeSharesBy($owner, $type, $folder) as $share) {
				if ((int)$share->getNodeId() !== (int)$folder->getId()) {
					continue;
				}
				if ($type === IShare::TYPE_USER) {
					$uids[] = $share->getSharedWith();
				} else {
					foreach ($this->groupManager->get($share->getSharedWith())?->getUsers() ?? [] as $member) {
						$uids[] = $member->getUID();
					}
				}
				if (count($uids) >= $limit) {
					break 2;
				}
			}
		}
		return array_values(array_unique(array_filter($uids)));
	}

	/** @return list<IShare> */
	private function safeSharesBy(string $userId, int $type, Folder $folder): array {
		try {
			$owner = (string)($folder->getOwner()?->getUID() ?? '');
			$actor = $owner !== '' ? $owner : $userId;
			return $this->shareManager->getSharesBy($actor, $type, $folder, true, 100, 0);
		} catch (\Throwable $e) {
			$this->logger->debug('MemoCheck: share listing failed', ['exception' => $e]);
			return [];
		}
	}

	/** @return array{0:?int,1:string} */
	private function resolveTarget(string $shareType, string $target): array {
		$target = trim($target);
		return match ($shareType) {
			'user' => $this->userManager->userExists($target) ? [IShare::TYPE_USER, $target] : [null, ''],
			'group' => $this->groupManager->groupExists($target) ? [IShare::TYPE_GROUP, $target] : [null, ''],
			'circle' => $this->appManager->isEnabledForUser('circles') ? [IShare::TYPE_CIRCLE, $target] : [null, ''],
			default => [null, ''],
		};
	}

	/** @return array<string,mixed> */
	private function shareRow(IShare $share): array {
		$perms = $share->getPermissions();
		$role = ($perms & (Constants::PERMISSION_UPDATE | Constants::PERMISSION_CREATE | Constants::PERMISSION_DELETE)) !== 0
			? 'editor'
			: 'viewer';
		$type = match ($share->getShareType()) {
			IShare::TYPE_USER => 'user',
			IShare::TYPE_GROUP => 'group',
			IShare::TYPE_CIRCLE => 'circle',
			default => 'other',
		};
		$id = '';
		try {
			$id = (string)$share->getId();
		} catch (\Throwable) {
			try {
				$id = (string)$share->getFullId();
			} catch (\Throwable) {
			}
		}
		return [
			'id' => $id,
			'type' => $type,
			'target' => (string)$share->getSharedWith(),
			'permissions' => $perms,
			'role' => $role,
			'canReshare' => ($perms & Constants::PERMISSION_SHARE) !== 0,
			'sharedBy' => (string)$share->getSharedBy(),
			'sharedAt' => ($share->getShareTime() instanceof \DateTimeInterface) ? $share->getShareTime()->format(\DateTimeInterface::ATOM) : null,
		];
	}
}
