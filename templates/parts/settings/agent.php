<?php
/** Synced from _shared/agent-auth — do not edit app-side. */

declare(strict_types=1);

/**
 * "AI access (MCP)" settings section — pack partial.
 *
 * Expects $agentAccess from AgentSettingsPayload::payload(). Renders
 * nothing when the user may neither mint nor see tokens (nav-gate, not a
 * disabled state). All IDs/classes use the app prefix (mmc).
 *
 * @var \OCP\IL10N $l
 * @var array $agentAccess
 */

$agentAccess = is_array($agentAccess ?? null) ? $agentAccess : [];
if (($agentAccess['visible'] ?? false) !== true) {
	return;
}

$mmc_state = [
	'appId' => (string)($agentAccess['appId'] ?? ''),
	'agentHeader' => (string)($agentAccess['agentHeader'] ?? ''),
	'ncUrl' => (string)($agentAccess['ncUrl'] ?? ''),
	'isAdmin' => (bool)($agentAccess['isAdmin'] ?? false),
	'canMint' => (bool)($agentAccess['canMint'] ?? false),
	'selfMintEnabled' => (bool)($agentAccess['selfMintEnabled'] ?? false),
	'tokens' => $agentAccess['tokens'] ?? [],
	'presets' => $agentAccess['presets'] ?? ['read' => [], 'act' => []],
	'allScopes' => $agentAccess['allScopes'] ?? [],
	'scopeLabels' => $agentAccess['scopeLabels'] ?? [],
];
$mmc_tokens = is_array($mmc_state['tokens']) ? $mmc_state['tokens'] : [];
?>
<section class="mmc-section mmc-agent" id="mmc-agent-access" aria-labelledby="mmc-agent-h">
	<h2 class="mmc-section-title" id="mmc-agent-h"><?php p($l->t('AI access (MCP)')); ?></h2>
	<p class="mmc-section-intro">
		<?php p($l->t('Connect an AI assistant to this app with a scoped token. The token works only for this app — never for your files, mail, or other apps.')); ?>
	</p>
	<div id="mmc-agent-live" class="mmc-visually-hidden" aria-live="polite"></div>

	<?php if ($mmc_tokens === []): ?>
	<div class="mmc-agent-empty" id="mmc-agent-empty">
		<p class="mmc-agent-empty__text"><?php p($l->t('No AI access yet.')); ?></p>
		<?php if ($mmc_state['canMint']): ?>
		<button type="button" class="mmc-btn mmc-btn--primary" id="mmc-agent-connect"><?php p($l->t('Connect your AI')); ?></button>
		<?php endif; ?>
	</div>
	<?php else: ?>
	<div class="mmc-table-wrap mmc-agent-tablewrap" tabindex="0" role="region" aria-labelledby="mmc-agent-h">
		<table class="mmc-agent-table mmc-table--cards" id="mmc-agent-table">
			<thead>
				<tr>
					<th scope="col"><?php p($l->t('Label')); ?></th>
					<th scope="col"><?php p($l->t('Scopes')); ?></th>
					<th scope="col"><?php p($l->t('Created')); ?></th>
					<th scope="col"><?php p($l->t('Expires')); ?></th>
					<th scope="col"><?php p($l->t('Last used')); ?></th>
					<th scope="col"><span class="mmc-visually-hidden"><?php p($l->t('Actions')); ?></span></th>
				</tr>
			</thead>
			<tbody id="mmc-agent-tbody">
				<?php foreach ($mmc_tokens as $mmc_tok): ?>
				<tr data-token-id="<?php p((string)($mmc_tok['id'] ?? '')); ?>" data-token-label="<?php p((string)($mmc_tok['label'] ?? '')); ?>"<?php if (($mmc_tok['state'] ?? '') !== 'active'): ?> class="mmc-agent-row--inactive"<?php endif; ?>>
					<td data-cell="<?php p($l->t('Label')); ?>" class="mmc-agent-label-cell"><span class="mmc-agent-labelcell"><span class="mmc-agent-label" title="<?php p((string)($mmc_tok['label'] ?? '')); ?>"><?php p((string)($mmc_tok['label'] ?? '')); ?></span>
						<?php if (($mmc_tok['state'] ?? '') === 'revoked'): ?>
							<span class="mmc-badge mmc-badge--neutral"><?php p($l->t('Revoked')); ?></span>
						<?php elseif (($mmc_tok['state'] ?? '') === 'expired'): ?>
							<span class="mmc-badge mmc-badge--neutral"><?php p($l->t('Expired')); ?></span>
						<?php else: ?>
							<span class="mmc-badge mmc-badge--info"><?php p($l->t('Active')); ?></span>
						<?php endif; ?>
						<?php if ($mmc_state['isAdmin'] && ($mmc_tok['userId'] ?? '') !== ''): ?>
							<span class="mmc-agent-owner"><?php p((string)$mmc_tok['userId']); ?></span>
						<?php endif; ?></span></td>
					<td data-cell="<?php p($l->t('Scopes')); ?>" class="mmc-agent-scopes-cell">
						<span class="mmc-agent-scopes">
						<?php foreach (($mmc_tok['scopes'] ?? []) as $mmc_scope): ?>
							<span class="mmc-badge mmc-badge--neutral mmc-agent-scope" title="<?php p((string)$mmc_scope); ?>"><?php p((string)($mmc_state['scopeLabels'][$mmc_scope] ?? $mmc_scope)); ?></span>
						<?php endforeach; ?>
						</span>
					</td>
					<td data-cell="<?php p($l->t('Created')); ?>" data-ts="<?php p((string)($mmc_tok['createdAt'] ?? '')); ?>"></td>
					<td data-cell="<?php p($l->t('Expires')); ?>" data-ts="<?php p((string)($mmc_tok['expiresAt'] ?? '')); ?>"></td>
					<td data-cell="<?php p($l->t('Last used')); ?>"<?php if (($mmc_tok['lastUsedAt'] ?? null) === null): ?> class="mmc-agent-never"<?php endif; ?> data-ts="<?php p((string)($mmc_tok['lastUsedAt'] ?? '')); ?>"><?php if (($mmc_tok['lastUsedAt'] ?? null) === null): ?><?php p($l->t('never')); ?><?php endif; ?></td>
					<td class="mmc-row-actions">
						<?php if (($mmc_tok['state'] ?? '') === 'active'): ?>
						<button type="button" class="mmc-btn mmc-btn--ghost mmc-agent-rotate" data-token-id="<?php p((string)$mmc_tok['id']); ?>"><?php p($l->t('Rotate')); ?></button>
						<button type="button" class="mmc-btn mmc-btn--danger mmc-agent-revoke" data-token-id="<?php p((string)$mmc_tok['id']); ?>" data-token-label="<?php p((string)($mmc_tok['label'] ?? '')); ?>"><?php p($l->t('Revoke')); ?></button>
						<?php endif; ?>
					</td>
				</tr>
				<?php endforeach; ?>
			</tbody>
		</table>
		<?php if ($mmc_state['canMint']): ?>
		<div class="mmc-agent-actions">
			<button type="button" class="mmc-btn mmc-btn--primary" id="mmc-agent-connect"><?php p($l->t('Connect your AI')); ?></button>
		</div>
		<?php endif; ?>
	</div>
	<?php endif; ?>

	<div class="mmc-agent-webhooks" id="mmc-agent-webhooks">
		<h3 class="mmc-agent-sub-h" id="mmc-agent-webhooks-h"><?php p($l->t('Webhook endpoints')); ?></h3>
		<p class="mmc-form-row__hint"><?php p($l->t('Your AI assistant can register endpoints that receive a signed notification whenever it changes something here. They belong to you — test or revoke them any time.')); ?></p>
		<div class="mmc-table-wrap mmc-agent-tablewrap" tabindex="0" role="region" aria-labelledby="mmc-agent-webhooks-h">
			<table class="mmc-agent-table mmc-table--cards" id="mmc-agent-webhook-table"><!-- tablecards:ok — tbody rows are JS-rendered by agent-access.js cell(), which stamps data-cell on every td -->
				<thead>
					<tr>
						<th scope="col"><?php p($l->t('Endpoint')); ?></th>
						<th scope="col"><?php p($l->t('Events')); ?></th>
						<th scope="col"><?php p($l->t('State')); ?></th>
						<th scope="col"><?php p($l->t('Last delivery')); ?></th>
						<th scope="col"><span class="mmc-visually-hidden"><?php p($l->t('Actions')); ?></span></th>
					</tr>
				</thead>
				<tbody id="mmc-agent-webhook-tbody"></tbody>
			</table>
		</div>
	</div>

	<?php if ($mmc_state['isAdmin']): ?>
	<div class="mmc-form-row mmc-agent-selfmint">
		<input type="hidden" name="agent_self_mint" value="0">
		<label class="mmc-checkbox-label" for="mmc-agent-selfmint-cb">
			<input type="checkbox" id="mmc-agent-selfmint-cb" <?php if ($mmc_state['selfMintEnabled']): ?>checked<?php endif; ?>>
			<?php p($l->t('Let app users create their own AI tokens')); ?>
		</label>
		<p class="mmc-form-row__hint" id="mmc-agent-selfmint-hint"><?php p($l->t('When off, only app administrators can connect AI assistants.')); ?></p>
	</div>
	<?php endif; ?>

	<dialog id="mmc-agent-mint-dialog" class="mmc-dialog mmc-agent-mint-dialog" aria-labelledby="mmc-agent-mint-h">
		<div class="mmc-dialog__body">
			<h3 id="mmc-agent-mint-h"><?php p($l->t('Connect your AI')); ?></h3>
			<form id="mmc-agent-mint-form" class="mmc-form-stack" novalidate>
				<div class="mmc-form-row">
					<label for="mmc-agent-label"><?php p($l->t('Label')); ?></label>
					<input type="text" id="mmc-agent-label" name="label" maxlength="190" required autocomplete="off" placeholder="<?php p($l->t('Claude on my laptop')); ?>">
					<p class="mmc-field-error" id="mmc-agent-label-error" hidden></p>
				</div>
				<fieldset class="mmc-form-row mmc-fieldset">
					<legend><?php p($l->t('What may the AI do?')); ?></legend>
					<div class="mmc-choice-cards">
						<label class="mmc-choice-card">
							<input type="radio" name="preset" value="read" checked>
							<span class="mmc-choice-card__copy">
								<span class="mmc-choice-card__title"><?php p($l->t('Read only')); ?></span>
								<span class="mmc-choice-card__hint"><?php p($l->t('see your data, never change it')); ?></span>
							</span>
						</label>
						<label class="mmc-choice-card">
							<input type="radio" name="preset" value="act">
							<span class="mmc-choice-card__copy">
								<span class="mmc-choice-card__title"><?php p($l->t('Read + act on my behalf')); ?></span>
								<span class="mmc-choice-card__hint"><?php p($l->t('read and make changes — payments and legal stays with you')); ?></span>
							</span>
						</label>
						<label class="mmc-choice-card">
							<input type="radio" name="preset" value="custom">
							<span class="mmc-choice-card__copy">
								<span class="mmc-choice-card__title"><?php p($l->t('Choose exactly')); ?></span>
								<span class="mmc-choice-card__hint"><?php p($l->t('pick each permission yourself')); ?></span>
							</span>
						</label>
					</div>
				</fieldset>
				<fieldset class="mmc-form-row mmc-fieldset" id="mmc-agent-custom-wrap" hidden>
					<legend><?php p($l->t('Permissions')); ?></legend>
					<div class="mmc-agent-chips" id="mmc-agent-chips"></div>
					<p class="mmc-field-error" id="mmc-agent-scopes-error" hidden></p>
				</fieldset>
				<p class="mmc-form-row__hint"><?php p($l->t('Valid for 1 year. The token only reaches this app.')); ?></p>
			</form>
		</div>
		<footer class="mmc-dialog__footer">
			<div class="mmc-actions">
				<button type="button" class="mmc-btn mmc-btn--secondary" id="mmc-agent-mint-cancel"><?php p($l->t('Cancel')); ?></button>
				<button type="submit" form="mmc-agent-mint-form" class="mmc-btn mmc-btn--primary" id="mmc-agent-mint-submit"><?php p($l->t('Create token')); ?></button>
			</div>
		</footer>
	</dialog>

	<dialog id="mmc-agent-secret-dialog" class="mmc-dialog mmc-agent-secret-dialog" aria-labelledby="mmc-agent-secret-h">
		<div class="mmc-dialog__body">
			<h3 id="mmc-agent-secret-h"><?php p($l->t('Your AI is connected')); ?></h3>
			<p class="mmc-form-row__hint"><?php p($l->t('Copy this config into your AI client now — the token is shown only once.')); ?></p>
			<div class="mmc-form-row">
				<label for="mmc-agent-secret"><?php p($l->t('Token')); ?></label>
				<div class="mmc-input-group">
					<input type="password" id="mmc-agent-secret" readonly autocomplete="off" spellcheck="false">
					<button type="button" class="mmc-btn mmc-btn--ghost" id="mmc-agent-secret-reveal" aria-pressed="false"><?php p($l->t('Show')); ?></button>
					<button type="button" class="mmc-btn mmc-btn--ghost" id="mmc-agent-secret-copy"><?php p($l->t('Copy')); ?></button>
				</div>
			</div>
			<div class="mmc-form-row">
				<label for="mmc-agent-config"><?php p($l->t('Client config')); ?></label>
				<textarea id="mmc-agent-config" class="mmc-agent-config" readonly rows="10" spellcheck="false"></textarea>
			</div>
		</div>
		<footer class="mmc-dialog__footer">
			<div class="mmc-actions">
				<button type="button" class="mmc-btn mmc-btn--secondary" id="mmc-agent-secret-close"><?php p($l->t('Done')); ?></button>
				<button type="button" class="mmc-btn mmc-btn--primary" id="mmc-agent-config-copy"><?php p($l->t('Copy config')); ?></button>
			</div>
		</footer>
	</dialog>

	<dialog id="mmc-agent-revoke-dialog" class="mmc-dialog" aria-labelledby="mmc-agent-revoke-h">
		<div class="mmc-dialog__body">
			<h3 id="mmc-agent-revoke-h"><?php p($l->t('Revoke token?')); ?></h3>
			<p id="mmc-agent-revoke-text"></p>
		</div>
		<footer class="mmc-dialog__footer">
			<div class="mmc-actions">
				<button type="button" class="mmc-btn mmc-btn--secondary" id="mmc-agent-revoke-cancel"><?php p($l->t('Cancel')); ?></button>
				<button type="button" class="mmc-btn mmc-btn--danger" id="mmc-agent-revoke-confirm"><?php p($l->t('Revoke')); ?></button>
			</div>
		</footer>
	</dialog>

	<script type="application/json" id="mmc-agent-state"><?php
		print_unescaped(json_encode($mmc_state, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT));
	?></script>
</section>
