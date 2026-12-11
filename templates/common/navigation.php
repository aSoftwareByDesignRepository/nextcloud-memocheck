<?php
/**
 * MemoCheck sidebar — Check-family chrome (family parity).
 * Shared component: apps/_shared/check-shell (synced — do not edit in-app).
 *
 * @var array $_
 * @var \OCP\IL10N $l
 *
 * Params:
 *   navGroups  list of {label: string, items: list<{id,label,hint?,href,icon,active}>}
 *   settingsNav list of {id,label,hint,href,icon,active} — rendered as its own
 *               group at the end when non-empty
 *   roleLabel, brandIcon (IconCatalog name), brandTitle, brandSubtitle,
 *   footerPartial (optional absolute template path, e.g. app-feedback nav footer)
 */

use OCA\MemoCheck\Service\IconCatalog;

$navGroups = $_['navGroups'] ?? [];
$settingsItems = $_['settingsNav'] ?? [];
$roleLabel = (string)($_['roleLabel'] ?? $l->t('Viewer'));
$brandIcon = (string)($_['brandIcon'] ?? 'shield');
$appTitle = (string)($_['brandTitle'] ?? $l->t('MemoCheck'));
$appSubtitle = (string)($_['brandSubtitle'] ?? '');

$renderItems = static function (array $items) use ($l): void {
	?>
	<ul class="mmc-nav__list">
		<?php foreach ($items as $item): ?>
			<li class="mmc-nav__item<?php if (!empty($item['active'])): ?> is-active<?php endif; ?>">
				<a class="mmc-nav__link<?php if (!empty($item['active'])): ?> is-active<?php endif; ?>"
					href="<?php p($item['href']); ?>"
					<?php if (!empty($item['active'])): ?>aria-current="page"<?php endif; ?>>
					<span class="mmc-nav__icon" aria-hidden="true"><?php print_unescaped(IconCatalog::render((string)($item['icon'] ?? 'list'))); ?></span>
					<span class="mmc-nav__label">
						<span class="mmc-nav__name"><?php p($item['label']); ?></span>
						<?php if (!empty($item['hint'])): ?>
							<span class="mmc-nav__hint"><?php p((string)$item['hint']); ?></span>
						<?php endif; ?>
					</span>
				</a>
			</li>
		<?php endforeach; ?>
	</ul>
	<?php
};
?>
<a class="skip-link mmc-skip-link--nav" href="#app-navigation"><?php p($l->t('Skip to navigation')); ?></a>
<nav id="app-navigation" class="mmc-nav" role="navigation" aria-label="<?php p($appTitle); ?>">
	<div class="mmc-brand">
		<span class="mmc-brand__icon" aria-hidden="true">
			<?php print_unescaped(IconCatalog::render($brandIcon, 'mmc-brand__icon-svg')); ?>
		</span>
		<div class="mmc-brand__text">
			<h2 class="mmc-brand__title"><?php p($appTitle); ?></h2>
			<?php if ($appSubtitle !== ''): ?>
				<p class="mmc-brand__subtitle"><?php p($appSubtitle); ?></p>
			<?php endif; ?>
			<span class="mmc-badge mmc-badge--neutral"><?php p($roleLabel); ?></span>
		</div>
	</div>
	<style nonce="<?php p($_['cspNonce'] ?? ''); ?>">
	html.mmc-nav-scroll-pending #app-navigation .mmc-nav__body { visibility: hidden; }
	</style>
	<script nonce="<?php p($_['cspNonce'] ?? ''); ?>">
	(function () {
		try {
			var saved = Number(sessionStorage.getItem('mmc-nav-menu-scroll'));
			if (Number.isFinite(saved) && saved > 0) {
				document.documentElement.classList.add('mmc-nav-scroll-pending');
			}
		} catch (e) {}
	})();
	</script>
	<div class="mmc-nav__body">
		<?php foreach ($navGroups as $i => $group): ?>
			<?php if ($i > 0): ?><hr class="mmc-nav__divider" role="separator" /><?php endif; ?>
			<section class="mmc-nav__group" aria-labelledby="mmc-nav-group-<?php p((string)$i); ?>">
				<h3 class="mmc-nav__group-label" id="mmc-nav-group-<?php p((string)$i); ?>"><?php p((string)($group['label'] ?? '')); ?></h3>
				<?php $renderItems($group['items'] ?? []); ?>
			</section>
		<?php endforeach; ?>
		<?php if ($settingsItems !== []): ?>
			<hr class="mmc-nav__divider" role="separator" />
			<section class="mmc-nav__group" aria-labelledby="mmc-nav-settings">
				<h3 class="mmc-nav__group-label" id="mmc-nav-settings"><?php p($l->t('Settings')); ?></h3>
				<?php $renderItems($settingsItems); ?>
			</section>
		<?php endif; ?>
	</div>
	<script nonce="<?php p($_['cspNonce'] ?? ''); ?>">
	(function () {
		var KEY = 'mmc-nav-menu-scroll';
		var root = document.getElementById('app-navigation');
		var menu = root && root.querySelector('.mmc-nav__body');
		if (root && menu) {
			root.addEventListener('click', function (e) {
				var link = e.target && e.target.closest ? e.target.closest('a') : null;
				if (!link || !link.closest('.mmc-nav__body')) {
					return;
				}
				try {
					sessionStorage.setItem(KEY, String(menu.scrollTop || 0));
				} catch (err) {}
			}, true);
		}
		if (!menu) {
			document.documentElement.classList.remove('mmc-nav-scroll-pending');
			return;
		}
		var saved = 0;
		try {
			saved = Number(sessionStorage.getItem(KEY));
		} catch (e) {
			saved = 0;
		}
		if (Number.isFinite(saved) && saved > 0) {
			menu.scrollTop = saved;
		}
		// The list has no real height until the shell has finished layout.
		// Measuring here scrolls the highlighted entry the wrong way.
		function reveal() {
			if (menu.dataset.mmcNavScrollReady === '1') {
				document.documentElement.classList.remove('mmc-nav-scroll-pending');
				return;
			}
			var current = menu.querySelector('a[aria-current="page"]');
			if (current && typeof current.getBoundingClientRect === 'function') {
				var view = menu.getBoundingClientRect();
				var item = current.getBoundingClientRect();
				if (view && item && view.height > 0 && menu.clientHeight > 0) {
					if (item.top < view.top) {
						menu.scrollTop -= (view.top - item.top);
					} else if (item.bottom > view.bottom) {
						menu.scrollTop += (item.bottom - view.bottom);
					}
				}
			}
			menu.dataset.mmcNavScrollReady = '1';
			document.documentElement.classList.remove('mmc-nav-scroll-pending');
		}
		if (document.readyState === 'loading') {
			document.addEventListener('DOMContentLoaded', reveal);
		} else {
			reveal();
		}
	})();
	</script>
	<?php if (!empty($_['footerPartial'])): ?>
		<?php include $_['footerPartial']; ?>
	<?php endif; ?>
</nav>
