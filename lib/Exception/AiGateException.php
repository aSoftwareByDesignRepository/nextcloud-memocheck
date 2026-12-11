<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Exception;

/** Stable error code carrier for the FM-15 AI gauntlet. */
class AiGateException extends \RuntimeException {
	public function __construct(
		public readonly string $errorCode,
		int $httpStatus = 403,
	) {
		parent::__construct($errorCode, $httpStatus);
	}

	public function getHttpStatus(): int {
		return $this->getCode();
	}
}
