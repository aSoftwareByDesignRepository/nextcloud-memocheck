<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Exception;

/**
 * Companion seat/license gate failure — mapped to a JSON 402 by
 * CompanionAuthMiddleware. Stable codes per SPEC.md FM-08:
 * LICENSE_REQUIRED | EXPIRED | NO_MOBILE_SEAT.
 */
class CompanionLicenseException extends \RuntimeException {
	public function __construct(
		private readonly string $errorCode = 'LICENSE_REQUIRED',
	) {
		parent::__construct($errorCode, 402);
	}

	public function getErrorCode(): string {
		return $this->errorCode;
	}
}
