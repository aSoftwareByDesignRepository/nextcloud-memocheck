<?php
declare(strict_types=1);
/**
 * Settings dispatcher — one section per page (design-system settings rule).
 *
 * @var array $_
 * @var \OCP\IL10N $l
 */
$section = (string)($_['settingsSection'] ?? 'diagnostics');
$partials = __DIR__ . '/settings/';
?>
<div class="mmc-settings">
<?php if ($section === 'agent'): ?>
	<?php require __DIR__ . '/parts/settings/agent.php'; ?>
<?php elseif ($section === 'nudges'): ?>
	<?php require $partials . 'nudges.php'; ?>
<?php elseif ($section === 'diagnostics'): ?>
	<?php require $partials . 'diagnostics.php'; ?>
<?php elseif (empty($_['isAppAdmin'])): ?>
	<div class="mmc-callout mmc-callout--info">
		<p><?php p($l->t('Only MemoCheck administrators can change these settings.')); ?></p>
	</div>
<?php elseif ($section === 'access'): ?>
	<?php require $partials . 'access.php'; ?>
<?php elseif ($section === 'ai'): ?>
	<?php require $partials . 'ai.php'; ?>
<?php elseif ($section === 'license'): ?>
	<?php require __DIR__ . '/common/license-page.php'; ?>
<?php endif; ?>
</div>
