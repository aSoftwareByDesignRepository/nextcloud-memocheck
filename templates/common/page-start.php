<?php
/**
 * MemoCheck page chrome — design-system Check-family shell.
 * Shared component: apps/_shared/check-shell (synced — do not edit in-app).
 *
 * @var array $_
 * @var \OCP\IL10N $l
 *
 * Expected params:
 *   pageId, pageTitle, pageHelp, pageIcon (IconCatalog name),
 *   roleLabel (scope-strip badge), urls.home (breadcrumb root),
 *   navGroups (list of {label, items}), settingsNav (optional),
 *   clientHints {locale, htmlLang, timezone}, hideScopeStrip (optional)
 */

use OCA\MemoCheck\Service\IconCatalog;

$pageId = (string)($_['pageId'] ?? 'home');
$pageTitle = (string)($_['pageTitle'] ?? $l->t('MemoCheck'));
$pageHelp = (string)($_['pageHelp'] ?? '');
$pageIcon = (string)($_['pageIcon'] ?? 'home');
$roleLabel = (string)($_['roleLabel'] ?? $l->t('Member'));
$appTitle = (string)($_['brandTitle'] ?? $l->t('MemoCheck'));
$urls = $_['urls'] ?? [];
$clientHints = $_['clientHints'] ?? ['locale' => 'en-US', 'htmlLang' => 'en-US', 'timezone' => 'UTC'];
$htmlLang = (string)($clientHints['htmlLang'] ?? 'en-US');
$locale = (string)($clientHints['locale'] ?? $htmlLang);
$timezone = (string)($clientHints['timezone'] ?? 'UTC');
$settingsSection = (string)($_['settingsSection'] ?? '');
$urlsJson = htmlspecialchars(json_encode($urls, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE), ENT_QUOTES, 'UTF-8');
$glossary = (array)($_['glossary'] ?? []);
$glossaryJson = htmlspecialchars(json_encode($glossary, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE), ENT_QUOTES, 'UTF-8');
$homeUrl = (string)($urls['home'] ?? '#');

include __DIR__ . '/navigation.php';
?>
<div id="app-content" class="mmc-app mmc-app--<?php p($pageId); ?>"
	lang="<?php p($htmlLang); ?>"
	data-locale="<?php p($locale); ?>"
	data-mmc-page="<?php p($pageId); ?>"
	data-mmc-timezone="<?php p($timezone); ?>"
	data-mmc-settings-section="<?php p($settingsSection); ?>"
	data-mmc-urls="<?php print_unescaped($urlsJson); ?>"
	data-mmc-glossary="<?php print_unescaped($glossaryJson); ?>">
	<a class="mmc-skip-link" href="#mmc-main-content"><?php p($l->t('Skip to main content')); ?></a>
	<div id="mmc-live-region" class="mmc-sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
	<div id="mmc-alert-region" class="mmc-sr-only" role="alert" aria-live="assertive" aria-atomic="true"></div>
	<div id="app-content-wrapper" class="mmc-shell">
		<!-- div, not header: an unscoped <header> outside sectioning content
		     registers a second banner landmark (duplicate banner with NC
		     #header). -->
		<div class="mmc-page-header" aria-labelledby="mmc-page-title">
			<div class="mmc-page-header__top">
				<?php require __DIR__ . '/nav-toggle.php'; ?>
				<nav class="mmc-breadcrumb" aria-label="<?php p($l->t('Breadcrumb')); ?>">
					<ol class="mmc-breadcrumb__list">
						<li class="mmc-breadcrumb__item">
							<a class="mmc-breadcrumb__link" href="<?php p($homeUrl); ?>"><?php p($appTitle); ?></a>
						</li>
						<li class="mmc-breadcrumb__item mmc-breadcrumb__item--current" aria-current="page">
							<span class="mmc-breadcrumb__current"><?php p($pageTitle); ?></span>
						</li>
					</ol>
				</nav>
			</div>
			<div class="mmc-page-header__main">
				<div class="mmc-page-header__icon" aria-hidden="true">
					<?php print_unescaped(IconCatalog::render($pageIcon, 'mmc-page-header__icon-svg')); ?>
				</div>
				<div class="mmc-page-header__text">
					<h1 id="mmc-page-title" class="mmc-page-title"><?php p($pageTitle); ?></h1>
					<?php if ($pageHelp !== ''): ?>
						<p class="mmc-page-header__lead"><?php p($pageHelp); ?></p>
					<?php endif; ?>
				</div>
				<div id="mmc-page-actions" class="mmc-page-header__actions">
					<?php foreach (($_['pageActions'] ?? []) as $action): ?>
						<?php
						$aClass = 'mmc-btn ' . (!empty($action['danger']) ? 'mmc-btn--danger' : (!empty($action['primary']) ? 'mmc-btn--primary' : 'mmc-btn--secondary'));
						?>
						<?php if (!empty($action['href'])): ?>
							<a class="<?php p($aClass); ?>" href="<?php p($action['href']); ?>"
								<?php if (!empty($action['id'])): ?>id="<?php p($action['id']); ?>"<?php endif; ?>>
								<?php if (!empty($action['icon'])): ?><?php print_unescaped(IconCatalog::render((string)$action['icon'])); ?><?php endif; ?>
								<?php p($action['label']); ?>
							</a>
						<?php else: ?>
							<button type="button" class="<?php p($aClass); ?>"
								<?php if (!empty($action['id'])): ?>id="<?php p($action['id']); ?>"<?php endif; ?>>
								<?php if (!empty($action['icon'])): ?><?php print_unescaped(IconCatalog::render((string)$action['icon'])); ?><?php endif; ?>
								<?php p($action['label']); ?>
							</button>
						<?php endif; ?>
					<?php endforeach; ?>
				</div>
			</div>
			<?php if (empty($_['hideScopeStrip'])): ?>
			<div class="mmc-scope-strip" aria-label="<?php p($l->t('Active session context')); ?>">
				<span class="mmc-scope-strip__label"><?php p($l->t('Role')); ?></span>
				<span class="mmc-badge mmc-badge--neutral mmc-scope-strip__badge"><?php p($roleLabel); ?></span>
				<span class="mmc-scope-strip__sep" aria-hidden="true">·</span>
				<span class="mmc-scope-strip__label"><?php p($l->t('Timezone')); ?></span>
				<span class="mmc-scope-strip__value"><?php p($timezone); ?></span>
			</div>
			<?php endif; ?>
		</div>
		<main id="mmc-main-content" class="mmc-main" tabindex="-1" aria-labelledby="mmc-page-title">
