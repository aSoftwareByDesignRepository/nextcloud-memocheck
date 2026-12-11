<?php

declare(strict_types=1);

/**
 * Check family — canonical license page (canonical source in _shared/license-page).
 *
 * SYNCED FILE — never edit the in-app copy; edit the source and re-run
 * sync_license_page.py. mmc is substituted with the app prefix at sync time.
 *
 * Renders the ONE license UX for every Check app with purchasable companions:
 * status tiles → organisation license key card → mobile seats (combobox +
 * batch assign + table) → optional device card (link or register mode).
 * Design reference: ArbeitszeitCheck admin-license page.
 *
 * Host supplies via $_ (see _shared/license-page/README.md for the contract):
 *   license, productCode, companionText, seatAppName,
 *   mobileSeatsUsed/Limit, mobileSeats[], showMobileSeats,
 *   terminalDevicesUsed/Limit, terminals[], showTerminal, terminalMode,
 *   deviceStrings, instanceId, instanceBound,
 *   licenseRenewMailto, productsUrl, deviceManageUrl, deviceManageLabel,
 *   api*Url endpoints, deviceFields, requesttoken, i18n (overrides)
 *
 * @var array $_
 * @var \OCP\IL10N $l
 * @license AGPL-3.0-or-later
 */

$l = $_['l'] ?? ($l ?? null);
if (!is_object($l) || !method_exists($l, 't')) {
	try {
		$l = \OCP\Util::getL10N((string)($_['appId'] ?? ''));
	} catch (\Throwable) {
		// Kernel-free template render (unit tests): identity l10n stub.
		$l = new class {
			/** @param array<int|string, mixed> $parameters */
			public function t(string $text, array $parameters = []): string
			{
				return $parameters === [] ? $text : vsprintf($text, $parameters);
			}
		};
	}
}

$license = is_array($_['license'] ?? null) ? $_['license'] : null;
$productCode = (string)($_['productCode'] ?? '');
$companionText = (string)($_['companionText'] ?? $l->t('the companion apps'));
$seatAppName = (string)($_['seatAppName'] ?? $l->t('the mobile companion app'));

$mobileUsed = (int)($_['mobileSeatsUsed'] ?? 0);
$mobileLimit = (int)($_['mobileSeatsLimit'] ?? 0);
$mobileSeats = is_array($_['mobileSeats'] ?? null) ? $_['mobileSeats'] : [];
$showMobile = !empty($_['showMobileSeats']);
$mobileSeatsReadonly = !empty($_['mobileSeatsReadonly']);
$mobileSeatsUnlimited = !empty($_['mobileSeatsUnlimited']);
$showMobileManager = $showMobile && !$mobileSeatsReadonly;

$terminalUsed = (int)($_['terminalDevicesUsed'] ?? 0);
$terminalLimit = (int)($_['terminalDevicesLimit'] ?? 0);
$terminals = is_array($_['terminals'] ?? null) ? $_['terminals'] : [];
$showTerminal = !empty($_['showTerminal']);
$terminalMode = (string)($_['terminalMode'] ?? 'link'); // 'link' | 'register'
$deviceFields = is_array($_['deviceFields'] ?? null) ? $_['deviceFields'] : [];
$deviceStrings = is_array($_['deviceStrings'] ?? null) ? $_['deviceStrings'] : [];

$instanceId = (string)($_['instanceId'] ?? '');
$instanceBound = !isset($_['instanceBound']) || !empty($_['instanceBound']);
$licenseRenewMailto = (string)($_['licenseRenewMailto'] ?? 'mailto:info@software-by-design.de');
$productsUrl = (string)($_['productsUrl'] ?? 'https://nextcloud.software-by-design.de/');
$deviceManageUrl = (string)($_['deviceManageUrl'] ?? '');
$deviceManageLabel = (string)($_['deviceManageLabel'] ?? $l->t('Manage devices'));

$apiLicenseUrl = (string)($_['apiLicenseUrl'] ?? '');
$apiClearLicenseUrl = (string)($_['apiClearLicenseUrl'] ?? '');
$apiSeatsUrl = (string)($_['apiSeatsUrl'] ?? '');
$apiSeatsBatchUrl = (string)($_['apiSeatsBatchUrl'] ?? '');
$apiRemoveSeatUrl = (string)($_['apiRemoveSeatUrl'] ?? '');
$apiSearchUsersUrl = (string)($_['apiSearchUsersUrl'] ?? '');
$apiRegisterDeviceUrl = (string)($_['apiRegisterDeviceUrl'] ?? '');
$apiRevokeDeviceUrl = (string)($_['apiRevokeDeviceUrl'] ?? '');
$requesttoken = (string)($_['requesttoken'] ?? '');

$ds = static function (string $key, string $fallback) use ($deviceStrings): string {
	$v = $deviceStrings[$key] ?? null;
	return is_string($v) && $v !== '' ? $v : $fallback;
};
$devicesTitle = $ds('title', $l->t('Devices'));
$devicesLead = $ds('lead', $l->t('Pair devices from the linked administration area. Each paired device uses one license slot.'));
$devicesLabel = $ds('label', $l->t('Devices'));
$deviceRegisterLabel = $ds('registerLabel', $l->t('Register device'));
$deviceNameLabel = $ds('nameLabel', $l->t('Display name'));
$deviceNamePlaceholder = $ds('namePlaceholder', '');
$deviceEmptyTitle = $ds('emptyTitle', $l->t('No devices registered yet.'));
$deviceEmptyText = $ds('emptyText', $l->t('Register a device above to give it access.'));
$deviceColLabel = $ds('colLabel', $l->t('Label'));
$deviceColDetail = $ds('colDetail', $l->t('Detail'));
$deviceColRegistered = $ds('colRegistered', $l->t('Registered'));
$deviceRevokeLabel = $ds('revokeLabel', $l->t('Revoke'));

$hasLicense = $license !== null;
$dateValid = $hasLicense && !empty($license['dateValid']);
$cryptoValid = $hasLicense && !empty($license['cryptographicallyValid']);
$isActive = $hasLicense && !empty($license['active']);
$cryptoInvalid = $dateValid && !$cryptoValid;
$validUntil = $hasLicense ? (string)($license['validUntil'] ?? '') : '';
$customerId = $hasLicense ? (string)($license['customerId'] ?? '') : '';
$expiresSoon = false;
if ($validUntil !== '') {
	$untilDt = \DateTimeImmutable::createFromFormat('Y-m-d', $validUntil);
	$today = new \DateTimeImmutable('today');
	if ($untilDt !== false) {
		$daysLeft = (int)$today->diff($untilDt)->format('%r%a');
		$expiresSoon = $daysLeft >= 0 && $daysLeft <= 30;
	}
}

$formatAssignedAt = static function (string $iso) use ($l): string {
	if ($iso === '') {
		return '—';
	}
	try {
		$dt = new \DateTimeImmutable($iso);
		return $dt->format('d.m.Y H:i');
	} catch (\Exception) {
		return $iso;
	}
};

$mobilePct = $mobileLimit > 0 ? min(100, (int)round(($mobileUsed / $mobileLimit) * 100)) : 0;
$terminalPct = $terminalLimit > 0 ? min(100, (int)round(($terminalUsed / $terminalLimit) * 100)) : 0;
$mobileFull = $mobileLimit > 0 && $mobileUsed >= $mobileLimit;
$terminalFull = $terminalLimit > 0 && $terminalUsed >= $terminalLimit;

/** @return list<array{href: string, label: string, class: string, target?: string, rel?: string}> */
$licenseContactActions = static function ($l) use ($licenseRenewMailto, $productsUrl): array {
	return [
		[
			'href' => $licenseRenewMailto,
			'label' => $l->t('Purchase or renew license'),
			'class' => 'mmc-license-btn mmc-license-btn--secondary mmc-license-btn--sm',
		],
		[
			'href' => $productsUrl,
			'label' => $l->t('Software by Design — Nextcloud Apps'),
			'class' => 'mmc-license-btn mmc-license-btn--secondary mmc-license-btn--sm',
			'target' => '_blank',
			'rel' => 'noopener noreferrer',
		],
	];
};

$renderContactActions = static function ($l) use ($licenseContactActions): void {
	foreach ($licenseContactActions($l) as $action) {
		$target = !empty($action['target']) ? ' target="' . \htmlspecialchars((string)$action['target'], ENT_QUOTES, 'UTF-8') . '"' : '';
		$rel = !empty($action['rel']) ? ' rel="' . \htmlspecialchars((string)$action['rel'], ENT_QUOTES, 'UTF-8') . '"' : '';
		echo '<a href="' . \htmlspecialchars($action['href'], ENT_QUOTES, 'UTF-8') . '" class="' . \htmlspecialchars($action['class'], ENT_QUOTES, 'UTF-8') . '"' . $target . $rel . '>' . \htmlspecialchars($action['label'], ENT_QUOTES, 'UTF-8') . '</a>';
	}
};

$trashIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="mmc-license-icon" aria-hidden="true" focusable="false"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';

$i18nMsgids = [
	'saveSuccess' => 'License saved successfully.',
	'saveFailed' => 'Could not save license.',
	'saveInvalidSignature' => 'License signature could not be verified. Please check that you copied the complete, unchanged key.',
	'saveInvalidFormat' => 'The license key format is invalid. Please paste the complete key as a single line.',
	'saveInvalid' => 'The license key is invalid. Please check the key and try again.',
	'saveExpired' => 'License saved, but it has expired. Please renew your license.',
	'emptyKey' => 'Please paste a license key.',
	'networkError' => 'Network error. Please try again.',
	'seatAssigned' => 'Seat assigned.',
	'seatsAssigned' => 'Assigned %1$d, skipped %2$d, failed %3$d.',
	'assignSelected' => 'Assign selected',
	'assignSelectedN' => 'Assign selected (%n)',
	'confirmAssignSeats' => 'Assign mobile seats to %1$d people? %2$d seats remaining.',
	'assignSeatsTitle' => 'Assign mobile seats?',
	'assignSeatsConfirm' => 'Assign seats',
	'confirmAssignSeatsOver' => 'You selected %1$d people but only %2$d seats remain. Only free seats will be assigned.',
	'selectPeopleFirst' => 'Select at least one person.',
	'searching' => 'Searching…',
	'searchFailed' => 'Search failed. Please try again.',
	'seatRemoved' => 'Seat removed.',
	'assignFailed' => 'Could not assign seat.',
	'removeFailed' => 'Could not remove seat.',
	'removeSeat' => 'Remove',
	'removeSeatTitle' => 'Remove mobile seat',
	'removeSeatConfirm' => 'Remove mobile seat for this person?',
	'clearSuccess' => 'License removed.',
	'clearFailed' => 'Could not remove license.',
	'cancel' => 'Cancel',
	'confirm' => 'Confirm',
	'activeLabel' => 'Active',
	'inactiveLabel' => 'Expired or invalid',
	'signatureInvalidLabel' => 'Signature mismatch',
	'searchNoResults' => 'No matching people found.',
	'saving' => 'Saving…',
	'colPerson' => 'Person',
	'colUserId' => 'User ID',
	'colAssigned' => 'Assigned',
	'colActions' => 'Actions',
	'seatCountFmt' => '%1$d of %2$d seats assigned',
	'deviceRegistered' => 'Device registered.',
	'deviceRegisterFailed' => 'Could not register device.',
	'deviceRevoked' => 'Device revoked.',
	'deviceRevokeFailed' => 'Could not revoke device.',
	'deviceRevokeTitle' => 'Revoke device',
	'deviceRevokeConfirm' => 'Revoke this device? The device loses access immediately.',
	'deviceCountFmt' => '%1$d of %2$d device slots in use.',
	'deviceTokenHint' => 'This token is shown only once. Paste it into the companion app on the device.',
	'copyToken' => 'Copy token',
	'copied' => 'Copied.',
	'done' => 'Done',
	'requiredField' => 'Please fill in all required fields.',
	'regenTitle' => 'New pairing code',
	'regenConfirm' => 'Generate a new pairing code for this device? The old code stops working immediately.',
	'regenOk' => 'Generate code',
	'regenDone' => 'New pairing code generated.',
	'regenFailed' => 'Could not generate a pairing code.',
];
// printf-style placeholders must survive server-side translation — the
// client substitutes values at runtime. NC's L10NString always runs
// vsprintf(), so a bare t() call on a %1$d msgid fatals (ValueError:
// arguments array must contain N items) and (%n) is consumed as count=1.
// Numeric sentinels round-trip %d and %n through the formatter; %s is a
// vsprintf fixed point (vsprintf('%1$s', ['%1$s']) === '%1$s').
$lpTranslate = static function (string $msgid) use ($l): string {
	$hasPlural = str_contains($msgid, '%n');
	preg_match_all('/%(?:(\d+)\$)?[sd]/', $msgid, $matches, PREG_SET_ORDER);
	if (!$hasPlural && $matches === []) {
		return (string)$l->t($msgid);
	}
	$byPosition = [];
	$restore = [];
	$sequential = 0;
	foreach ($matches as $match) {
		$spec = $match[0];
		$position = ($match[1] ?? '') !== '' ? (int)$match[1] - 1 : $sequential++;
		if (str_ends_with($spec, 'd')) {
			$sentinel = 1908074000 + $position;
			$byPosition[$position] = $sentinel;
			$restore[(string)$sentinel] = $spec;
		} else {
			$byPosition[$position] = $spec;
		}
	}
	$arguments = [];
	for ($i = 0, $max = $byPosition === [] ? -1 : max(array_keys($byPosition)); $i <= $max; $i++) {
		$arguments[] = $byPosition[$i] ?? '';
	}
	if ($hasPlural) {
		$countSentinel = '1908074099';
		$translated = method_exists($l, 'n')
			? (string)$l->n($msgid, $msgid, (int)$countSentinel, $arguments)
			: $msgid;
		$restore[$countSentinel] = '%n';
	} else {
		$translated = (string)$l->t($msgid, $arguments);
	}
	return $restore === [] ? $translated : strtr($translated, $restore);
};
$i18n = [];
foreach ($i18nMsgids as $k => $msgid) {
	$i18n[$k] = $lpTranslate($msgid);
	$i18n[$msgid] = $i18n[$k];
}
if (is_array($_['i18n'] ?? null)) {
	foreach ($_['i18n'] as $k => $v) {
		$i18n[$k] = $v;
	}
}
$i18nJson = json_encode($i18n, JSON_HEX_TAG | JSON_HEX_APOS | JSON_HEX_QUOT | JSON_HEX_AMP | JSON_UNESCAPED_UNICODE);
if (!is_string($i18nJson)) {
	$i18nJson = '{}';
}
?>

<div class="mmc-license-page" id="mmc-license-page"
	data-license-root="1"
	data-prefix="mmc"
	data-api-license="<?php p($apiLicenseUrl); ?>"
	data-api-clear-license="<?php p($apiClearLicenseUrl); ?>"
	data-api-seats="<?php p($apiSeatsUrl); ?>"
	data-api-seats-batch="<?php p($apiSeatsBatchUrl); ?>"
	data-api-remove-seat="<?php p($apiRemoveSeatUrl); ?>"
	data-api-search-users="<?php p($apiSearchUsersUrl); ?>"
	data-api-register-device="<?php p($apiRegisterDeviceUrl); ?>"
	data-api-revoke-device="<?php p($apiRevokeDeviceUrl); ?>"
	data-api-regen-device="<?php p((string)($_['apiRegenDeviceUrl'] ?? '')); ?>"
	data-i18n="<?php p($i18nJson); ?>"
	data-requesttoken="<?php p($requesttoken); ?>">

	<span id="mmc-license-heading" class="mmc-license-anchor" aria-hidden="true"></span>
	<div id="mmc-license-live" class="mmc-license-sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
	<div id="mmc-license-alert" class="mmc-license-sr-only" role="alert" aria-live="assertive" aria-atomic="true"></div>

	<div id="mmc-license-feedback" class="mmc-license-feedback" role="alert" hidden></div>

	<?php if ($cryptoInvalid): ?>
	<aside class="mmc-license-callout mmc-license-callout--warning mmc-license-crypto-callout" role="alert" aria-labelledby="mmc-license-crypto-title">
		<div class="mmc-license-callout__body">
			<h2 id="mmc-license-crypto-title" class="mmc-license-callout__title"><?php p($l->t('License signature cannot be verified')); ?></h2>
			<p class="mmc-license-callout__text"><?php p($l->t('A license key is stored, but this server cannot verify its signature with the vendor public key. The companion apps will reject the license until the key was signed with the matching vendor signing key. Re-apply a correctly signed license, or contact support if this persists after an app update.')); ?></p>
		</div>
	</aside>
	<?php endif; ?>

	<?php if (!$hasLicense): ?>
	<aside class="mmc-license-callout mmc-license-callout--info mmc-license-no-key-callout" role="region" aria-labelledby="mmc-license-no-key-title">
		<div class="mmc-license-callout__body">
			<h2 id="mmc-license-no-key-title" class="mmc-license-callout__title"><?php p($l->t('No license yet')); ?></h2>
			<p class="mmc-license-callout__text"><?php p($l->t('Paste your %1$s license key below to unlock %2$s. The web app stays free.', [$productCode, $companionText])); ?></p>
			<div class="mmc-license-callout__actions">
				<?php $renderContactActions($l); ?>
			</div>
		</div>
	</aside>
	<?php endif; ?>

	<section class="mmc-license-overview" aria-label="<?php p($l->t('License overview')); ?>">
		<div class="mmc-license-stat-grid">
			<article class="mmc-license-stat-tile mmc-license-stat <?php echo $isActive ? 'mmc-license-stat-tile--success' : ($hasLicense ? 'mmc-license-stat-tile--warning' : 'mmc-license-stat-tile--neutral'); ?>" aria-labelledby="mmc-license-stat-status-label">
				<p id="mmc-license-stat-status-label" class="mmc-license-stat-tile__label"><?php p($l->t('Status')); ?></p>
				<p class="mmc-license-stat-tile__value">
					<span id="mmc-license-active-badge" class="mmc-license-badge <?php echo $isActive ? 'mmc-license-badge--success' : 'mmc-license-badge--warning'; ?>"
						data-active-label="<?php p($l->t('Active')); ?>"
						data-inactive-label="<?php p($l->t('Expired or invalid')); ?>"
						data-signature-invalid-label="<?php p($l->t('Signature mismatch')); ?>">
						<?php
						if ($isActive) {
							p($l->t('Active'));
						} elseif ($cryptoInvalid) {
							p($l->t('Signature mismatch'));
						} elseif ($hasLicense) {
							p($l->t('Expired or invalid'));
						} else {
							p($l->t('Not configured'));
						}
						?>
					</span>
				</p>
				<?php if ($hasLicense): ?>
				<p class="mmc-license-stat-tile__meta">
					<span class="mmc-license-stat__meta-label"><?php p($l->t('Valid until')); ?>:</span>
					<span id="mmc-license-valid-until"><?php p($validUntil !== '' ? $validUntil : '—'); ?></span>
				</p>
				<?php endif; ?>
			</article>

			<?php if ($showMobile || !$hasLicense): ?>
			<article class="mmc-license-stat-tile mmc-license-stat-tile--primary mmc-license-stat" aria-labelledby="mmc-license-stat-mobile-label">
				<p id="mmc-license-stat-mobile-label" class="mmc-license-stat-tile__label"><?php p($l->t('Mobile seats')); ?></p>
				<p class="mmc-license-stat-tile__value">
					<span id="mmc-license-mobile-used"><?php p((string)$mobileUsed); ?></span>
					<span class="mmc-license-stat-tile__sep" aria-hidden="true">/</span>
					<span id="mmc-license-mobile-limit"><?php p($mobileSeatsUnlimited ? '∞' : (string)$mobileLimit); ?></span>
				</p>
				<div class="mmc-license-meter" role="meter"
					aria-valuemin="0"
					aria-valuemax="<?php p((string)($mobileSeatsUnlimited ? max(1, $mobileUsed) : max(1, $mobileLimit))); ?>"
					aria-valuenow="<?php p((string)$mobileUsed); ?>"
					aria-label="<?php p($l->t('Mobile seats used')); ?>">
					<div class="mmc-license-meter__fill <?php echo $mobileFull ? 'mmc-license-meter__fill--full' : ''; ?>"
						id="mmc-license-mobile-meter"
						style="width: <?php p((string)$mobilePct); ?>%;"></div>
				</div>
			</article>
			<?php endif; ?>

			<?php if ($showTerminal || !$hasLicense): ?>
			<article class="mmc-license-stat-tile mmc-license-stat-tile--primary mmc-license-stat" aria-labelledby="mmc-license-stat-terminal-label">
				<p id="mmc-license-stat-terminal-label" class="mmc-license-stat-tile__label"><?php p($devicesLabel); ?></p>
				<p class="mmc-license-stat-tile__value">
					<span id="mmc-license-terminal-used"><?php p((string)$terminalUsed); ?></span>
					<span class="mmc-license-stat-tile__sep" aria-hidden="true">/</span>
					<span id="mmc-license-terminal-limit"><?php p((string)$terminalLimit); ?></span>
				</p>
				<div class="mmc-license-meter" role="meter"
					aria-valuemin="0"
					aria-valuemax="<?php p((string)max(1, $terminalLimit)); ?>"
					aria-valuenow="<?php p((string)$terminalUsed); ?>"
					aria-label="<?php p($l->t('Devices in use')); ?>">
					<div class="mmc-license-meter__fill <?php echo $terminalFull ? 'mmc-license-meter__fill--full' : ''; ?>"
						id="mmc-license-terminal-meter"
						style="width: <?php p((string)$terminalPct); ?>%;"></div>
				</div>
			</article>
			<?php endif; ?>
		</div>
	</section>

	<section class="mmc-license-card mmc-license-section" aria-labelledby="mmc-license-key-heading">
		<header class="mmc-license-card__header">
			<div class="mmc-license-card__header-text">
				<h2 id="mmc-license-key-heading" class="mmc-license-card__title"><?php p($l->t('Organisation license')); ?></h2>
				<p class="mmc-license-card__lead"><?php p($l->t('Paste the license key you received after purchase. The web app stays free — this key unlocks %1$s for your organisation.', [$companionText])); ?></p>
			</div>
		</header>
		<div class="mmc-license-card__body">
		<div class="mmc-license-form">
			<label for="mmc-license-key-input" class="mmc-license-field__label"><?php p($l->t('License key')); ?></label>
			<textarea id="mmc-license-key-input"
				class="mmc-license-key-input mmc-license-input"
				name="licenseKey"
				rows="4"
				spellcheck="false"
				autocomplete="off"
				aria-describedby="mmc-license-key-hint"
				placeholder="<?php p($productCode . '.…'); ?>"></textarea>
			<p id="mmc-license-key-hint" class="mmc-license-field__hint"><?php p($l->t('Format: %1$s followed by a signed payload. One key per organisation.', [$productCode])); ?></p>
			<?php if ($instanceId !== ''): ?>
			<div class="mmc-license-instance-box" role="note" aria-labelledby="mmc-license-instance-label">
				<p id="mmc-license-instance-label" class="mmc-license-field__label"><?php p($l->t('Nextcloud instance ID')); ?></p>
				<p class="mmc-license-field__hint"><?php p($instanceBound
					? $l->t('Provide this ID when ordering a license so the key can be bound to this server.')
					: $l->t('This server’s Nextcloud instance ID (for support / sales reference). Licenses are not instance-bound.')); ?></p>
				<code class="mmc-license-instance-id" id="mmc-license-instance-id"><?php p($instanceId); ?></code>
			</div>
			<?php endif; ?>
			<div class="mmc-license-form__actions">
				<button type="button" id="mmc-license-save" class="mmc-license-btn mmc-license-btn--primary">
					<?php p($l->t('Save license')); ?>
				</button>
				<?php if ($hasLicense): ?>
				<button type="button" id="mmc-license-clear" class="mmc-license-btn mmc-license-btn--danger">
					<?php p($l->t('Remove license')); ?>
				</button>
				<?php endif; ?>
			</div>
		</div>

		<div id="mmc-license-status" class="mmc-license-status" <?php echo $hasLicense ? '' : 'hidden'; ?>>
			<h3 class="mmc-license-status__title"><?php p($l->t('Current license')); ?></h3>
			<dl class="mmc-license-status__grid">
				<div class="mmc-license-status__item">
					<dt><?php p($l->t('Customer ID')); ?></dt>
					<dd id="mmc-license-customer"><?php p($customerId); ?></dd>
				</div>
			</dl>
			<?php if ($expiresSoon && $isActive): ?>
			<aside class="mmc-license-callout mmc-license-callout--warning mmc-license-expiry-callout" role="note">
				<div class="mmc-license-callout__body">
					<p class="mmc-license-callout__title"><?php p($l->t('License expires soon')); ?></p>
					<p class="mmc-license-callout__text"><?php p($l->t('Your license expires within 30 days. Contact your vendor to renew.')); ?></p>
					<div class="mmc-license-callout__actions">
						<?php $renderContactActions($l); ?>
					</div>
				</div>
			</aside>
			<?php else: ?>
			<div class="mmc-license-status__purchase">
				<?php $renderContactActions($l); ?>
			</div>
			<?php endif; ?>
		</div>
		</div><!-- /.mmc-license-card__body -->
	</section>

	<?php if ($showMobileManager): ?>
	<section class="mmc-license-card mmc-license-section" id="mmc-mobile-seats-section" aria-labelledby="mmc-mobile-seats-heading">
		<header class="mmc-license-card__header">
			<div class="mmc-license-card__header-text">
				<span id="mmc-license-seats-heading" class="mmc-license-anchor" aria-hidden="true"></span>
				<h2 id="mmc-mobile-seats-heading" class="mmc-license-card__title"><?php p($l->t('Mobile seats')); ?></h2>
				<p class="mmc-license-card__lead"><?php p($l->t('Choose which people may use %1$s. Only assigned users can sign in from their companion device.', [$seatAppName])); ?></p>
			</div>
		</header>
		<div class="mmc-license-card__body">
		<div class="mmc-license-seat-picker">
			<label for="mmc-seat-user-search" class="mmc-license-field__label"><?php p($l->t('Add person')); ?></label>
			<div class="mmc-license-search-wrap">
				<input type="search"
					id="mmc-seat-user-search"
					class="mmc-license-input mmc-license-search-input"
					autocomplete="off"
					placeholder="<?php p($l->t('Search by name or login…')); ?>"
					aria-describedby="mmc-seat-picker-hint mmc-seat-count"
					aria-controls="mmc-seat-search-results"
					aria-expanded="false"
					aria-autocomplete="list"
					role="combobox"
					<?php echo $mobileFull ? 'disabled aria-disabled="true"' : ''; ?>>
				<ul id="mmc-seat-search-results" class="mmc-seat-search-results" role="listbox" aria-multiselectable="true" hidden></ul>
			</div>
			<p id="mmc-seat-picker-hint" class="mmc-license-field__hint"><?php p($l->t('Type at least two characters, tick several people, then assign them together.')); ?></p>
			<p id="mmc-seat-count" class="mmc-license-seat-count" aria-live="polite">
				<?php p($l->t('%1$d of %2$d seats assigned', [$mobileUsed, $mobileLimit])); ?>
			</p>
			<button type="button" id="mmc-seat-assign-selected" class="mmc-license-btn mmc-license-btn--primary mmc-license-assign-btn" hidden disabled
				aria-live="polite">
				<?php p($l->t('Assign selected')); ?>
			</button>
			<p id="mmc-seats-full-hint" class="mmc-license-field__hint mmc-license-seats-full-hint" role="status" <?php echo $mobileFull ? '' : 'hidden'; ?>>
				<?php p($l->t('All mobile seats are assigned. Remove a user or upgrade your license.')); ?>
			</p>
			<div id="mmc-seat-batch-result" class="mmc-license-callout mmc-license-callout--info mmc-license-batch-result" role="status" aria-live="polite" hidden></div>
		</div>

		<div class="mmc-license-seats-table-wrap">
			<table class="mmc-license-seats-table" aria-labelledby="mmc-mobile-seats-heading">
				<thead>
					<tr>
						<th scope="col"><?php p($l->t('Person')); ?></th>
						<th scope="col"><?php p($l->t('User ID')); ?></th>
						<th scope="col"><?php p($l->t('Assigned')); ?></th>
						<th scope="col"><span class="mmc-license-sr-only"><?php p($l->t('Actions')); ?></span></th>
					</tr>
				</thead>
				<tbody id="mmc-seat-list-body">
					<?php foreach ($mobileSeats as $seat): ?>
						<tr data-user-id="<?php p((string)($seat['userId'] ?? $seat['uid'] ?? $seat['id'] ?? '')); ?>">
							<td data-label="<?php p($l->t('Person')); ?>"><?php p((string)($seat['displayName'] ?? '')); ?></td>
							<td data-label="<?php p($l->t('User ID')); ?>"><code class="mmc-license-user-id"><?php p((string)($seat['userId'] ?? $seat['uid'] ?? $seat['id'] ?? '')); ?></code></td>
							<td data-label="<?php p($l->t('Assigned')); ?>"><?php p($formatAssignedAt((string)($seat['assignedAt'] ?? ''))); ?></td>
							<td data-label="<?php p($l->t('Actions')); ?>" class="actions-cell">
								<div class="mmc-table-actions mmc-license-table-actions" role="group" aria-label="<?php p($l->t('Actions')); ?>">
									<?php $seatRemoveLabel = $l->t('Remove') . ': ' . (string)($seat['displayName'] ?? $seat['userId'] ?? $seat['uid'] ?? ''); ?>
									<button type="button" class="mmc-license-btn mmc-license-btn--danger mmc-license-btn--icon mmc-seat-remove" data-user-id="<?php p((string)($seat['userId'] ?? $seat['uid'] ?? $seat['id'] ?? '')); ?>" aria-label="<?php p($seatRemoveLabel); ?>" title="<?php p($l->t('Remove')); ?>">
										<?php print_unescaped($trashIcon); ?>
									</button>
								</div>
							</td>
						</tr>
					<?php endforeach; ?>
				</tbody>
			</table>
			<div id="mmc-seat-empty" class="mmc-license-empty-state" <?php echo count($mobileSeats) > 0 ? 'hidden' : ''; ?>>
				<p class="mmc-license-empty-state__title"><?php p($l->t('No mobile seats assigned yet.')); ?></p>
				<p class="mmc-license-empty-state__text"><?php p($l->t('Search for a person above to grant companion app access.')); ?></p>
			</div>
		</div>
		</div><!-- /.mmc-license-card__body -->
	</section>
	<?php endif; ?>

	<?php if ($showTerminal): ?>
	<section class="mmc-license-card mmc-license-section" aria-labelledby="mmc-terminal-heading">
		<header class="mmc-license-card__header">
			<div class="mmc-license-card__header-text">
				<h2 id="mmc-terminal-heading" class="mmc-license-card__title"><?php p($devicesTitle); ?></h2>
				<p class="mmc-license-card__lead"><?php p($devicesLead); ?></p>
			</div>
			<?php if ($terminalMode === 'link' && $deviceManageUrl !== ''): ?>
			<div class="mmc-license-card__header-actions">
				<a href="<?php p($deviceManageUrl); ?>" class="mmc-license-btn mmc-license-btn--primary">
					<?php p($deviceManageLabel); ?>
				</a>
			</div>
			<?php endif; ?>
		</header>
		<div class="mmc-license-card__body">
			<?php if ($terminalMode === 'link'): ?>
			<p class="mmc-license-terminal-summary">
				<?php p($l->t('%1$d of %2$d device slots in use.', [$terminalUsed, $terminalLimit])); ?>
			</p>
			<?php else: ?>
			<div class="mmc-license-terminal-form">
				<div class="mmc-license-terminal-fields">
					<div class="mmc-license-terminal-field">
						<label for="mmc-terminal-label" class="mmc-license-field__label"><?php p($deviceNameLabel); ?></label>
						<input type="text"
							id="mmc-terminal-label"
							class="mmc-license-input"
							maxlength="128"
							autocomplete="off"
							placeholder="<?php p($deviceNamePlaceholder); ?>"
							aria-describedby="mmc-terminal-count mmc-terminals-full-hint"
							<?php echo $terminalFull ? 'disabled aria-disabled="true"' : ''; ?>>
					</div>
					<?php foreach ($deviceFields as $field): ?>
					<?php
						$fName = (string)($field['name'] ?? '');
						if ($fName === '') {
							continue;
						}
						$fType = (string)($field['type'] ?? 'text');
						$fLabel = (string)($field['label'] ?? $fName);
						$fHint = (string)($field['hint'] ?? '');
						$fPlaceholder = (string)($field['placeholder'] ?? '');
						$fRequired = !empty($field['required']);
						$fId = 'mmc-terminal-field-' . preg_replace('/[^a-z0-9_-]/i', '-', $fName);
						$fOptions = is_array($field['options'] ?? null) ? $field['options'] : [];
					?>
					<div class="mmc-license-terminal-field">
						<label for="<?php p($fId); ?>" class="mmc-license-field__label"><?php p($fLabel); ?><?php if ($fRequired) { ?> <span aria-hidden="true">*</span><?php } ?></label>
						<?php if ($fType === 'select' && $fOptions !== []): ?>
						<select id="<?php p($fId); ?>"
							class="mmc-license-input"
							data-device-field="<?php p($fName); ?>"
							<?php echo $fRequired ? 'required aria-required="true"' : ''; ?>
							<?php echo $fHint !== '' ? 'aria-describedby="' . \htmlspecialchars($fId . '-hint', ENT_QUOTES, 'UTF-8') . '"' : ''; ?>
							<?php echo $terminalFull ? 'disabled aria-disabled="true"' : ''; ?>>
							<?php foreach ($fOptions as $opt): ?>
							<option value="<?php p((string)($opt['value'] ?? '')); ?>"><?php p((string)($opt['label'] ?? ($opt['value'] ?? ''))); ?></option>
							<?php endforeach; ?>
						</select>
						<?php else: ?>
						<input type="<?php p($fType === 'number' ? 'number' : 'text'); ?>"
							id="<?php p($fId); ?>"
							class="mmc-license-input"
							data-device-field="<?php p($fName); ?>"
							<?php echo $fType === 'number' ? 'inputmode="numeric"' : ''; ?>
							maxlength="256"
							autocomplete="off"
							placeholder="<?php p($fPlaceholder); ?>"
							<?php echo $fRequired ? 'required aria-required="true"' : ''; ?>
							<?php echo $fHint !== '' ? 'aria-describedby="' . \htmlspecialchars($fId . '-hint', ENT_QUOTES, 'UTF-8') . '"' : ''; ?>
							<?php echo $terminalFull ? 'disabled aria-disabled="true"' : ''; ?>>
						<?php endif; ?>
						<?php if ($fHint !== ''): ?>
						<p id="<?php p($fId . '-hint'); ?>" class="mmc-license-field__hint"><?php p($fHint); ?></p>
						<?php endif; ?>
					</div>
					<?php endforeach; ?>
				</div>
				<div class="mmc-license-form__actions">
					<button type="button" id="mmc-terminal-register" class="mmc-license-btn mmc-license-btn--primary"
						<?php echo $terminalFull ? 'disabled aria-disabled="true"' : ''; ?>>
						<?php p($deviceRegisterLabel); ?>
					</button>
				</div>
				<p id="mmc-terminal-count" class="mmc-license-seat-count" aria-live="polite">
					<?php p($l->t('%1$d of %2$d device slots in use.', [$terminalUsed, $terminalLimit])); ?>
				</p>
				<p id="mmc-terminals-full-hint" class="mmc-license-field__hint mmc-license-seats-full-hint" role="status" <?php echo $terminalFull ? '' : 'hidden'; ?>>
					<?php p($l->t('All device slots are in use. Revoke a device or upgrade your license.')); ?>
				</p>
			</div>

			<div class="mmc-license-seats-table-wrap">
				<table class="mmc-license-seats-table mmc-license-terminals-table" aria-labelledby="mmc-terminal-heading">
					<thead>
						<tr>
							<th scope="col"><?php p($deviceColLabel); ?></th>
							<th scope="col"><?php p($deviceColDetail); ?></th>
							<th scope="col"><?php p($deviceColRegistered); ?></th>
							<th scope="col"><span class="mmc-license-sr-only"><?php p($l->t('Actions')); ?></span></th>
						</tr>
					</thead>
					<tbody id="mmc-terminal-list-body">
						<?php foreach ($terminals as $term): ?>
							<tr data-device-id="<?php p((string)($term['id'] ?? '')); ?>">
								<td data-label="<?php p($deviceColLabel); ?>"><?php p((string)($term['label'] ?? '')); ?></td>
								<td data-label="<?php p($deviceColDetail); ?>"><?php p((string)($term['meta'] ?? '') !== '' ? (string)$term['meta'] : '—'); ?></td>
								<td data-label="<?php p($deviceColRegistered); ?>"><?php p($formatAssignedAt((string)($term['registeredAt'] ?? $term['assignedAt'] ?? ''))); ?></td>
								<td data-label="<?php p($l->t('Actions')); ?>" class="actions-cell">
									<div class="mmc-table-actions mmc-license-table-actions" role="group" aria-label="<?php p($l->t('Actions')); ?>">
									<?php if ((string)($_['apiRegenDeviceUrl'] ?? '') !== ''): ?>
									<button type="button" class="mmc-license-btn mmc-license-btn--secondary mmc-license-btn--sm mmc-terminal-regen" data-device-id="<?php p((string)($term['id'] ?? '')); ?>">
										<?php p($ds('regenLabel', $l->t('New pairing code'))); ?>
									</button>
									<?php endif; ?>
									<button type="button" class="mmc-license-btn mmc-license-btn--secondary mmc-license-btn--sm mmc-terminal-revoke" data-device-id="<?php p((string)($term['id'] ?? '')); ?>">
										<?php p($deviceRevokeLabel); ?>
									</button>
									</div>
								</td>
							</tr>
						<?php endforeach; ?>
					</tbody>
				</table>
				<div id="mmc-terminal-empty" class="mmc-license-empty-state" <?php echo count($terminals) > 0 ? 'hidden' : ''; ?>>
					<p class="mmc-license-empty-state__title"><?php p($deviceEmptyTitle); ?></p>
					<p class="mmc-license-empty-state__text"><?php p($deviceEmptyText); ?></p>
				</div>
			</div>
			<?php endif; ?>
		</div>
	</section>
	<?php endif; ?>

	<dialog id="mmc-license-clear-modal" class="mmc-license-modal" aria-labelledby="mmc-license-clear-title">
		<h3 id="mmc-license-clear-title"><?php p($l->t('Remove license')); ?></h3>
		<p class="mmc-license-modal__hint"><?php p($l->t('Remove the organisation license and revoke all seats and devices? This cannot be undone.')); ?></p>
		<div class="mmc-license-modal__actions">
			<button type="button" id="mmc-license-clear-cancel" class="mmc-license-btn mmc-license-btn--secondary"><?php p($l->t('Cancel')); ?></button>
			<button type="button" id="mmc-license-clear-confirm" class="mmc-license-btn mmc-license-btn--danger"><?php p($l->t('Remove license')); ?></button>
		</div>
	</dialog>

	<dialog id="mmc-license-confirm-modal" class="mmc-license-modal" aria-labelledby="mmc-license-confirm-title" aria-describedby="mmc-license-confirm-body">
		<h3 id="mmc-license-confirm-title"><?php p($l->t('Confirm')); ?></h3>
		<p class="mmc-license-modal__hint" id="mmc-license-confirm-body"></p>
		<div class="mmc-license-modal__actions">
			<button type="button" id="mmc-license-confirm-cancel" class="mmc-license-btn mmc-license-btn--secondary"><?php p($l->t('Cancel')); ?></button>
			<button type="button" id="mmc-license-confirm-ok" class="mmc-license-btn mmc-license-btn--danger"><?php p($l->t('Confirm')); ?></button>
		</div>
	</dialog>

	<dialog id="mmc-license-token-modal" class="mmc-license-modal" aria-labelledby="mmc-license-token-title">
		<h3 id="mmc-license-token-title"><?php p($l->t('New pairing code')); ?></h3>
		<p class="mmc-license-modal__hint" id="mmc-license-token-hint"><?php p($l->t('This token is shown only once. Paste it into the companion app on the device.')); ?></p>
		<code class="mmc-license-token-value" id="mmc-license-token-value" tabindex="0"></code>
		<div class="mmc-license-modal__actions">
			<button type="button" id="mmc-license-token-copy" class="mmc-license-btn mmc-license-btn--primary"><?php p($l->t('Copy token')); ?></button>
			<button type="button" id="mmc-license-token-close" class="mmc-license-btn mmc-license-btn--secondary"><?php p($l->t('Done')); ?></button>
		</div>
	</dialog>
</div>
