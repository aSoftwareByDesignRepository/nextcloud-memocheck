<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Service;

/** Etag CAS mismatch on a structural or content write. */
class ConflictException extends \RuntimeException {
	public function __construct(string $message = 'Conflict') {
		parent::__construct($message);
	}
}
