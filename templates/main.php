<?php
declare(strict_types=1);
/** @var array $_ @var \OCP\IL10N $l */

require __DIR__ . '/common/page-start.php';

$template = (string)($_['pageTemplate'] ?? 'workspace');
$templatePath = __DIR__ . '/' . preg_replace('/[^a-z0-9-]/', '', $template) . '.php';
if (is_file($templatePath)) {
	require $templatePath;
}

require __DIR__ . '/parts/launcher.php';
require __DIR__ . '/common/page-end.php';
