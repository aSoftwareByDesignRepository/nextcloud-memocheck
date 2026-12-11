<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Config;

/**
 * Embedded vendor Ed25519 public key (32 bytes) for MMC2 verification.
 *
 * Same vendor key family as SbdLicenseOps — licenses minted by the vendor
 * verify offline; the key is never fetched remotely. Env override
 * `MMC_VENDOR_PUBLIC_KEY_B64` is allowed ONLY under PHPUnit (or when
 * `MMC_ALLOW_VENDOR_KEY_OVERRIDE=1` is set for harnesses). Production
 * processes always use the embedded default — a compromised env must not
 * swap the trust anchor.
 */
final class VendorPublicKey {
	public const DEFAULT_PUBLIC_KEY_B64 = 'naLgi4THUgwJCRoUehq20QU4uJsLVHzuKV04NhkITn8';

	/**
	 * Deterministic PHPUnit fixture key (shared Check-family test seed).
	 * Product payloads still must be `memocheck` / MMC2 (wrong product is
	 * rejected).
	 */
	public const TEST_PUBLIC_KEY_B64 = 'QLPCkorywY7kyNFmR961Euz2vwLMndfllF-3hmG6hnM';

	public static function publicKeyB64(): string {
		if (self::envOverrideAllowed()) {
			$fromEnv = getenv('MMC_VENDOR_PUBLIC_KEY_B64');
			if (is_string($fromEnv) && trim($fromEnv) !== '') {
				return trim($fromEnv);
			}
		}
		return self::DEFAULT_PUBLIC_KEY_B64;
	}

	/** True only in test harnesses — never for a normal request. */
	public static function envOverrideAllowed(): bool {
		if (defined('PHPUNIT_COMPOSER_INSTALL') || defined('PHPUNIT_RUNNING')) {
			return true;
		}
		return getenv('MMC_ALLOW_VENDOR_KEY_OVERRIDE') === '1';
	}

	public static function bytes(): string {
		$raw = self::base64urlDecode(self::publicKeyB64());
		if ($raw === false || strlen($raw) !== SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES) {
			throw new \RuntimeException('MMC vendor public key is not a 32-byte Ed25519 key.');
		}
		return $raw;
	}

	public static function base64urlDecode(string $v): string|false {
		$v = strtr($v, '-_', '+/');
		$pad = strlen($v) % 4;
		if ($pad !== 0) {
			$v .= str_repeat('=', 4 - $pad);
		}
		return base64_decode($v, true);
	}

	public static function base64urlEncode(string $v): string {
		return rtrim(strtr(base64_encode($v), '+/', '-_'), '=');
	}
}
