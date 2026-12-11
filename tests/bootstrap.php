<?php

declare(strict_types=1);

/**
 * PHPUnit bootstrap for MemoCheck.
 *
 * Loads the surrounding Nextcloud server when available (integration tests),
 * then registers the app's own composer autoloader. Unit tests that only touch
 * the pure document core still work without a booted server.
 */

$candidates = [];
$nextcloudRoot = getenv('NEXTCLOUD_ROOT') ?: '';
if ($nextcloudRoot !== '') {
	$candidates[] = rtrim($nextcloudRoot, '/\\') . '/lib/base.php';
}
$candidates[] = __DIR__ . '/../../../lib/base.php';
$candidates[] = __DIR__ . '/../../lib/base.php';

$base = null;
foreach ($candidates as $candidate) {
	if (is_file($candidate)) {
		$base = $candidate;
		break;
	}
}

if ($base !== null) {
	require_once $base;
	if (class_exists(\OC_App::class)) {
		\OC_App::loadApp('memocheck');
	}
}

$autoload = __DIR__ . '/../vendor/autoload.php';
if (is_file($autoload)) {
	require_once $autoload;
}

// The production container image ships no tests/ tree, so Nextcloud's own
// Test\TestCase harness class cannot autoload. The integration tests only
// need a plain PHPUnit base (setUp/tearDown + assertions) — alias one when
// the real harness is absent. A full dev checkout keeps the real class.
if (!class_exists(\Test\TestCase::class) && class_exists(\PHPUnit\Framework\TestCase::class)) {
	class_alias(\PHPUnit\Framework\TestCase::class, 'Test\\TestCase');
}

/* Fallback autoloader for the app namespace so unit tests run even when the
 * composer vendor directory has not been installed yet. */
spl_autoload_register(static function (string $class): void {
	$prefix = 'OCA\\MemoCheck\\';
	if (!str_starts_with($class, $prefix)) {
		return;
	}
	$relative = substr($class, strlen($prefix));
	$path = __DIR__ . '/../lib/' . str_replace('\\', '/', $relative) . '.php';
	if (is_file($path)) {
		require_once $path;
	}
});
