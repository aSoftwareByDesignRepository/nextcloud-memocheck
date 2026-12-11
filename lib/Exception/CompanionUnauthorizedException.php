<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Exception;

/**
 * Companion auth failure — mapped to a JSON 401 by CompanionAuthMiddleware
 * (SPEC.md §5.15: app-password auth for /api/mobile/v1/*).
 */
class CompanionUnauthorizedException extends \RuntimeException {
	public function __construct(
		private readonly string $errorCode = 'NOT_AUTHENTICATED',
	) {
		parent::__construct($errorCode, 401);
	}

	public function getErrorCode(): string {
		return $this->errorCode;
	}
}
