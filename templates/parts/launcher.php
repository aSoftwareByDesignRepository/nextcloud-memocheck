<?php
declare(strict_types=1);
/**
 * Ctrl+K jump launcher — one shared combobox dialog for every app page.
 * Driven by js/launcher.js (MMC kernel combobox contract).
 *
 * @var \OCP\IL10N $l
 */
?>
<dialog id="mmc-launcher" class="mmc-dialog" aria-labelledby="mmc-launcher-title">
	<div class="mmc-dialog__form">
		<div class="mmc-dialog__head">
			<h2 id="mmc-launcher-title" class="mmc-dialog__title"><?php p($l->t('Jump to…')); ?></h2>
			<button type="button" class="mmc-dialog__close" id="mmc-launcher-close" aria-label="<?php p($l->t('Close')); ?>">×</button>
		</div>
		<div class="mmc-dialog__body">
			<div class="mmc-combobox">
				<input id="mmc-launcher-input" class="mmc-input" type="text" role="combobox"
					aria-expanded="true" aria-haspopup="listbox" aria-controls="mmc-launcher-list"
					aria-autocomplete="list"
					placeholder="<?php p($l->t('Search pages, or type a new page name')); ?>" autocomplete="off" />
			</div>
			<ul id="mmc-launcher-list" class="mmc-picker-suggestions mmc-launcher__list" role="listbox" aria-label="<?php p($l->t('Jump results')); ?>"></ul>
		</div>
		<div class="mmc-dialog__actions">
			<button type="button" class="mmc-btn mmc-btn--secondary" id="mmc-launcher-today"><?php p($l->t('Today')); ?></button>
		</div>
	</div>
</dialog>
