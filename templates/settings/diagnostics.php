<?php
declare(strict_types=1);
/**
 * Diagnostics: index rebuild + unfiled pages (pages whose file vanished).
 *
 * @var array $_
 * @var \OCP\IL10N $l
 */
?>
<section class="mmc-card" aria-labelledby="mmc-diag-h">
	<div class="mmc-card__header">
		<div class="mmc-card__header-text">
			<h2 class="mmc-card__title" id="mmc-diag-h"><?php p($l->t('Diagnostics')); ?></h2>
			<p class="mmc-card__lead"><?php p($l->t('Rebuild the search index and inspect pages whose file is missing.')); ?></p>
		</div>
	</div>
	<div class="mmc-card__body">
		<div class="mmc-form">
			<div class="mmc-btn-row">
				<button type="button" id="mmc-reindex" class="mmc-btn mmc-btn--secondary"><?php p($l->t('Rebuild search index')); ?></button>
			</div>
			<pre id="mmc-reindex-output" class="mmc-code" role="status" aria-live="polite"></pre>
			<div class="mmc-list-head">
				<h3 class="mmc-list-head__title" id="mmc-unfiled-h"><?php p($l->t('Unfiled pages')); ?></h3>
			</div>
			<div id="mmc-unfiled" aria-labelledby="mmc-unfiled-h"></div>
		</div>
	</div>
</section>
