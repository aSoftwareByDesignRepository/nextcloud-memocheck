<?php
/**
 * MemoCheck workspace — single-shell mount point.
 * The client router (js/pages/workspace.js) renders home/notebook/page
 * states into #mmc-content and the notebook tree into the nav body —
 * in-app navigation never reloads the document.
 *
 * @var array $_ @var \OCP\IL10N $l
 */
?>
<div id="mmc-workspace" class="mmc-workspace" data-route="">
	<div id="mmc-content" class="mmc-workspace__content">
		<div class="mmc-loading" role="status">
			<span class="mmc-spinner" aria-hidden="true"></span>
			<span><?php p($l->t('Loading your workspace…')); ?></span>
		</div>
	</div>
</div>
