<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Exception;

/**
 * Thrown when the access door denies a user the app surface. Mapped to the
 * uniform not_found response — the door never confirms the app exists to a
 * user who may not use it.
 */
class AccessDeniedException extends \Exception {
}
