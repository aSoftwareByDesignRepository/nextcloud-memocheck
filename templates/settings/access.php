<?php
declare(strict_types=1);
/**
 * Access door: open/restricted + directory pickers (users, groups, admins).
 * Pickers are kernel MMC.initPicker comboboxes — never raw UID typing.
 *
 * @var array $_
 * @var \OCP\IL10N $l
 */
?>
<section class="mmc-card" aria-labelledby="mmc-access-h">
	<div class="mmc-card__header">
		<div class="mmc-card__header-text">
			<h2 class="mmc-card__title" id="mmc-access-h"><?php p($l->t('Access')); ?></h2>
			<p class="mmc-card__lead"><?php p($l->t('Decide who may open MemoCheck. Changes apply immediately.')); ?></p>
		</div>
	</div>
	<div class="mmc-card__body">
		<div class="mmc-form">
			<div class="mmc-field">
				<label class="mmc-label" for="mmc-access-mode"><?php p($l->t('Access mode')); ?></label>
				<select id="mmc-access-mode" name="mode" class="mmc-select">
					<option value="open"><?php p($l->t('Open — everyone can use MemoCheck')); ?></option>
					<option value="restricted"><?php p($l->t('Restricted — only the people and groups below')); ?></option>
				</select>
			</div>

			<div class="mmc-field">
				<label class="mmc-label" for="mmc-access-users-q"><?php p($l->t('Allowed people')); ?></label>
				<div class="mmc-picker">
					<div id="mmc-access-users" class="mmc-picker__chips"></div>
					<input id="mmc-access-users-q" class="mmc-input" type="text" role="combobox"
						aria-expanded="false" aria-controls="mmc-access-users-list" autocomplete="off"
						placeholder="<?php p($l->t('Find a person…')); ?>" />
					<ul id="mmc-access-users-list" class="mmc-picker__results" role="listbox" hidden></ul>
				</div>
			</div>

			<div class="mmc-field">
				<label class="mmc-label" for="mmc-access-groups-q"><?php p($l->t('Allowed groups')); ?></label>
				<div class="mmc-picker">
					<div id="mmc-access-groups" class="mmc-picker__chips"></div>
					<input id="mmc-access-groups-q" class="mmc-input" type="text" role="combobox"
						aria-expanded="false" aria-controls="mmc-access-groups-list" autocomplete="off"
						placeholder="<?php p($l->t('Find a group…')); ?>" />
					<ul id="mmc-access-groups-list" class="mmc-picker__results" role="listbox" hidden></ul>
				</div>
			</div>

			<div class="mmc-field">
				<label class="mmc-label" for="mmc-access-admins-q"><?php p($l->t('MemoCheck administrators')); ?></label>
				<div class="mmc-picker">
					<div id="mmc-access-admins" class="mmc-picker__chips"></div>
					<input id="mmc-access-admins-q" class="mmc-input" type="text" role="combobox"
						aria-expanded="false" aria-controls="mmc-access-admins-list" autocomplete="off"
						placeholder="<?php p($l->t('Find a person…')); ?>" />
					<ul id="mmc-access-admins-list" class="mmc-picker__results" role="listbox" hidden></ul>
				</div>
				<p class="mmc-field-hint"><?php p($l->t('Administrators change these settings. They are always allowed in.')); ?></p>
			</div>

			<div class="mmc-btn-row">
				<button type="button" id="mmc-access-save" class="mmc-btn mmc-btn--primary"><?php p($l->t('Save access settings')); ?></button>
				<span id="mmc-access-status" class="mmc-muted" role="status"></span>
			</div>
		</div>
	</div>
</section>
