<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

use OCA\MemoCheck\AppInfo\Application;
use OCA\MemoCheck\Config\InstanceId;
use OCA\MemoCheck\Db\MobileSeat;
use OCA\MemoCheck\Db\MobileSeatMapper;
use OCA\MemoCheck\License\LicenseFingerprint;
use OCA\MemoCheck\License\Mmc2Codec;
use OCP\AppFramework\Utility\ITimeFactory;
use OCP\IConfig;
use OCP\IL10N;
use OCP\Lock\ILockingProvider;
use OCP\Lock\LockedException;
use Psr\Log\LoggerInterface;

/**
 * MMC2 license + seat gate (SPEC.md FM-13). The wire key is verified offline
 * (Ed25519, embedded vendor pubkey); validity is evaluated at gate time —
 * `validUntil` inclusive. Expired → companion gate closed; the web app is
 * never license-gated (spec: crippleware in the free product is forbidden).
 *
 * Seats: `mmc_mobile_seats` assignments; `mobileSeats` in the payload is the
 * purchased cap. The full key never leaves the settings surface — state is
 * exposed as a boolean/quota summary only.
 */
class LicenseService {
	public const KEY_LICENSE_KEY = 'license_key';

	public function __construct(
		private readonly IConfig $config,
		private readonly MobileSeatMapper $seats,
		private readonly InstanceId $instanceId,
		private readonly ITimeFactory $timeFactory,
		private readonly ILockingProvider $locking,
		private readonly LoggerInterface $logger,
		private readonly IL10N $l10n,
	) {
	}

	private function storedKey(): string {
		return trim($this->config->getAppValue(Application::APP_ID, self::KEY_LICENSE_KEY, ''));
	}

	/**
	 * Verified license state, or null when no/invalid key is stored.
	 * @return array{payload:array<string,mixed>,valid:bool,validUntil:string,mobileSeats:int,customerId:string,fingerprint:string}|null
	 */
	public function state(): ?array {
		$key = $this->storedKey();
		if ($key === '') {
			return null;
		}
		$verified = Mmc2Codec::parseAndVerify($key);
		if ($verified === null) {
			return null;
		}
		$p = $verified['payload'];
		$today = $this->timeFactory->getDateTime()->format('Y-m-d');
		return [
			'payload' => $p,
			'valid' => Mmc2Codec::isValidOn((string)$p['validUntil'], $today),
			'validUntil' => (string)$p['validUntil'],
			'mobileSeats' => (int)$p['mobileSeats'],
			'customerId' => (string)$p['customerId'],
			'fingerprint' => LicenseFingerprint::fromWireParts($verified['payloadB64'], $verified['signatureB64']),
		];
	}

	public function getInstanceIdForBinding(): string {
		return $this->instanceId->get();
	}

	public function isMobilePlanActive(): bool {
		$state = $this->state();
		return $state !== null && $state['valid'];
	}

	/**
	 * True when a key string is stored even if it fails verification —
	 * the license page surfaces the "stored but invalid" signature warning.
	 */
	public function hasStoredKey(): bool {
		return $this->storedKey() !== '';
	}

	/**
	 * Apply a new wire key. Verifies BEFORE persisting — a bad key never
	 * reaches storage. Instance-bound keys must match this instance.
	 *
	 * @return array{ok:true,state:array}|array{ok:false,error:string,message:string}
	 */
	public function apply(string $wireKey): array {
		$error = Mmc2Codec::classifyError($wireKey);
		if ($error !== '') {
			return ['ok' => false, 'error' => 'license_invalid', 'message' => match ($error) {
				Mmc2Codec::ERROR_INVALID_FORMAT => $this->l10n->t('The key does not have the expected MMC2.<payload>.<signature> shape.'),
				Mmc2Codec::ERROR_INVALID_SIGNATURE => $this->l10n->t('The signature does not match — the key was altered or not issued for MemoCheck.'),
				default => $this->l10n->t('The license payload is invalid.'),
			}];
		}
		$parsed = Mmc2Codec::parseAndVerify($wireKey);
		if ($parsed === null) {
			return ['ok' => false, 'error' => 'license_invalid', 'message' => $this->l10n->t('The license payload is invalid.')];
		}
		$payload = $parsed['payload'];
		$payloadInstance = isset($payload['instanceId']) && is_string($payload['instanceId']) ? trim($payload['instanceId']) : '';
		$currentInstance = $this->instanceId->get();
		if ($payloadInstance !== '' && $payloadInstance !== $currentInstance) {
			return ['ok' => false, 'error' => 'license_instance_mismatch', 'message' => $this->l10n->t('This license is bound to a different Nextcloud instance.')];
		}
		$this->config->setAppValue(Application::APP_ID, self::KEY_LICENSE_KEY, Mmc2Codec::normalizeWireKey($wireKey));
		$this->logger->info('MMC2 license applied', [
			'app' => Application::APP_ID,
			'fingerprint' => LicenseFingerprint::fromWireParts($parsed['payloadB64'], $parsed['signatureB64']),
			'customerId' => $payload['customerId'] ?? null,
		]);
		return ['ok' => true, 'state' => $this->state()];
	}

	public function remove(): void {
		$this->config->deleteAppValue(Application::APP_ID, self::KEY_LICENSE_KEY);
		$this->logger->info('MMC2 license removed', ['app' => Application::APP_ID]);
	}

	/**
	 * The companion/agent seat gate: active license + assigned seat.
	 * @return string '' when access is granted, else stable error code
	 *               ('license_required'|'license_expired'|'seat_required').
	 */
	public function seatGateError(string $uid): string {
		$state = $this->state();
		if ($state === null) {
			return 'license_required';
		}
		if (!$state['valid']) {
			return 'license_expired';
		}
		if ($this->seats->findByUid($uid) === null) {
			return 'seat_required';
		}
		return '';
	}

	public function hasSeat(string $uid): bool {
		return $this->seats->findByUid($uid) !== null;
	}

	/**
	 * Seat inventory: purchased cap, assigned count, per-user rows.
	 * @return array{total:int,used:int,seats:list<array{uid:string,assigned_at:string}>}
	 */
	public function seatInventory(): array {
		$total = ($this->state() ?? [])['mobileSeats'] ?? 0;
		$list = array_map(
			static fn (MobileSeat $s) => ['uid' => $s->getUserId(), 'assigned_at' => $s->getAssignedAt()?->format('Y-m-d H:i:s') ?? ''],
			$this->seats->findAll(),
		);
		usort($list, static fn ($a, $b) => strcmp($a['uid'], $b['uid']));
		return ['total' => $total, 'used' => count($list), 'seats' => $list];
	}

	/**
	 * @return array{ok:true}|array{ok:false,error:string,message:string}
	 */
	public function assignSeat(string $uid, string $actor): array {
		if ($uid === '') {
			return ['ok' => false, 'error' => 'validation_failed', 'message' => $this->l10n->t('A user is required.')];
		}
		// Check-then-act MUST be serialized: two admins assigning when
		// used == total-1 would both pass the limit check and over-allocate.
		try {
			$this->locking->acquireLock('mmc_seat_assign', ILockingProvider::LOCK_EXCLUSIVE);
		} catch (LockedException) {
			usleep(50000);
			$this->locking->acquireLock('mmc_seat_assign', ILockingProvider::LOCK_EXCLUSIVE);
		}
		try {
			if ($this->hasSeat($uid)) {
				return ['ok' => true]; // idempotent
			}
			$inv = $this->seatInventory();
			if ($inv['used'] >= $inv['total']) {
				return ['ok' => false, 'error' => 'seat_limit_exceeded', 'message' => $this->l10n->t('All licensed mobile seats are assigned.')];
			}
			$seat = new MobileSeat();
			$seat->setUserId($uid);
			$seat->setAssignedBy($actor);
			$seat->setAssignedAt($this->timeFactory->getDateTime());
			try {
				$this->seats->insert($seat);
			} catch (\OCP\DB\Exception) {
				return ['ok' => false, 'error' => 'seat_limit_exceeded', 'message' => $this->l10n->t('Seat assignment raced — retry.')];
			}
			return ['ok' => true];
		} finally {
			$this->locking->releaseLock('mmc_seat_assign', ILockingProvider::LOCK_EXCLUSIVE);
		}
	}

	public function removeSeat(string $uid): void {
		$this->seats->deleteByUid($uid);
	}

	/**
	 * Capability summary for the companion/agent surface: boolean/quota
	 * only — the full key never leaves the settings surface.
	 *
	 * @return array{licenseActive:bool,validUntil:?string,seatAssigned:bool,mobileSeatsUsed:int,mobileSeatsLimit:int}
	 */
	public function capabilitiesSummary(string $uid): array {
		$inv = $this->seatInventory();
		$state = $this->state();
		return [
			'licenseActive' => $state !== null && $state['valid'],
			'validUntil' => $state['validUntil'] ?? null,
			'seatAssigned' => $this->hasSeat($uid),
			'mobileSeatsUsed' => $inv['used'],
			'mobileSeatsLimit' => $inv['total'],
		];
	}
}
