<?php
declare(strict_types=1);
/**
 * AI settings: master switch + acknowledgement + per-feature switches + caps.
 *
 * @var array $_
 * @var \OCP\IL10N $l
 */
?>
<section class="mmc-card" id="mmc-ai-section" aria-labelledby="mmc-ai-h">
	<div class="mmc-card__header">
		<div class="mmc-card__header-text">
			<h2 class="mmc-card__title" id="mmc-ai-h"><?php p($l->t('AI assistance')); ?></h2>
			<p class="mmc-card__lead"><?php p($l->t('AI jobs run through Nextcloud TaskProcessing providers installed on this server.')); ?></p>
		</div>
	</div>
	<div class="mmc-card__body">
		<div class="mmc-form">
			<div class="mmc-switch-field">
				<input type="checkbox" id="mmc-ai-master" class="mmc-switch-field__input" name="masterEnabled" value="1" />
				<label class="mmc-switch-field__label" for="mmc-ai-master">
					<span class="mmc-switch-field__track" aria-hidden="true"></span>
					<span class="mmc-switch-field__text"><?php p($l->t('Enable AI assistance')); ?></span>
				</label>
			</div>
			<div class="mmc-switch-field">
				<input type="checkbox" id="mmc-ai-ack" class="mmc-switch-field__input" name="acknowledge" value="1" />
				<label class="mmc-switch-field__label" for="mmc-ai-ack">
					<span class="mmc-switch-field__track" aria-hidden="true"></span>
					<span class="mmc-switch-field__text"><?php p($l->t('I understand page content is sent to the installed AI provider')); ?></span>
				</label>
			</div>

			<fieldset class="mmc-fieldset">
				<legend><?php p($l->t('Features')); ?></legend>
				<div class="mmc-switch-field">
					<input type="checkbox" id="mmc-ai-feat-summary" class="mmc-switch-field__input" name="feat_summary" value="1" />
					<label class="mmc-switch-field__label" for="mmc-ai-feat-summary">
						<span class="mmc-switch-field__track" aria-hidden="true"></span>
						<span class="mmc-switch-field__text"><?php p($l->t('Page summaries')); ?></span>
					</label>
				</div>
				<div class="mmc-switch-field">
					<input type="checkbox" id="mmc-ai-feat-transcribe" class="mmc-switch-field__input" name="feat_transcribe" value="1" />
					<label class="mmc-switch-field__label" for="mmc-ai-feat-transcribe">
						<span class="mmc-switch-field__track" aria-hidden="true"></span>
						<span class="mmc-switch-field__text"><?php p($l->t('Audio transcription')); ?></span>
					</label>
				</div>
				<div class="mmc-switch-field">
					<input type="checkbox" id="mmc-ai-feat-ask" class="mmc-switch-field__input" name="feat_ask" value="1" />
					<label class="mmc-switch-field__label" for="mmc-ai-feat-ask">
						<span class="mmc-switch-field__track" aria-hidden="true"></span>
						<span class="mmc-switch-field__text"><?php p($l->t('Ask your notes')); ?></span>
					</label>
				</div>
				<ul id="mmc-ai-providers" class="mmc-picker__chips" aria-label="<?php p($l->t('Provider status')); ?>"></ul>
				<p id="mmc-ai-provider-hint" class="mmc-field-hint"></p>
			</fieldset>

			<div class="mmc-field-row">
				<div class="mmc-field">
					<label class="mmc-label" for="mmc-ai-user-cap"><?php p($l->t('Daily limit per person')); ?></label>
					<input id="mmc-ai-user-cap" name="userDailyCap" class="mmc-input" type="number" min="0" max="10000" step="1" />
				</div>
				<div class="mmc-field">
					<label class="mmc-label" for="mmc-ai-instance-cap"><?php p($l->t('Daily limit for the whole server')); ?></label>
					<input id="mmc-ai-instance-cap" name="instanceDailyBudget" class="mmc-input" type="number" min="0" max="1000000" step="1" />
				</div>
			</div>

			<div class="mmc-btn-row">
				<button type="button" id="mmc-ai-save" class="mmc-btn mmc-btn--primary"><?php p($l->t('Save AI settings')); ?></button>
				<span id="mmc-ai-status" class="mmc-muted" role="status"></span>
			</div>
		</div>
	</div>
</section>
