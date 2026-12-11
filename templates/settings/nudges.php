<?php
declare(strict_types=1);
/**
 * Nudges: personal reminder preferences (DD-03). Opt-in only — the
 * resurface digest defaults off and enabling it is a quiet toggle,
 * never an upsell.
 *
 * @var array $_
 * @var \OCP\IL10N $l
 */
?>
<section class="mmc-card" aria-labelledby="mmc-nudges-h">
	<div class="mmc-card__header">
		<div class="mmc-card__header-text">
			<h2 class="mmc-card__title" id="mmc-nudges-h"><?php p($l->t('Nudges')); ?></h2>
			<p class="mmc-card__lead"><?php p($l->t('Choose when MemoCheck may surface things back to you.')); ?></p>
		</div>
	</div>
	<div class="mmc-card__body">
		<div class="mmc-form">
			<div class="mmc-switch-field">
				<input type="checkbox" id="mmc-resurface-digest" class="mmc-switch-field__input" name="resurfaceDigest" value="1" />
				<label class="mmc-switch-field__label" for="mmc-resurface-digest">
					<span class="mmc-switch-field__track" aria-hidden="true"></span>
					<span class="mmc-switch-field__text"><?php p($l->t('Weekly resurface digest')); ?></span>
				</label>
			</div>
			<p class="mmc-field-hint"><?php p($l->t('One notification per week listing pages you have not touched in 90+ days. Off by default.')); ?></p>
			<p id="mmc-nudges-status" class="mmc-field-hint" role="status" aria-live="polite"></p>
		</div>
	</div>
</section>
