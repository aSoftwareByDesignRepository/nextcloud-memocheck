<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * DD-03 dates & nudges: `mmc_remind_idx` tracks who wrote a `remind`
 * property (setter-only attribution — content can never spoof it) and
 * `mmc_remind_sent` dedupes reminder notifications per user/page/date and
 * doubles as the weekly resurface-digest marker store.
 */
class Version000104Date20261210120000 extends SimpleMigrationStep {
	/** @param Closure(): ISchemaWrapper $schemaClosure */
	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();

		if (!$schema->hasTable('mmc_remind_idx')) {
			$t = $schema->createTable('mmc_remind_idx');
			$t->addColumn('id', Types::INTEGER, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('page_uuid', Types::STRING, ['length' => 64, 'notnull' => true]);
			$t->addColumn('set_by', Types::STRING, ['length' => 64, 'notnull' => true]);
			$t->addColumn('remind', Types::STRING, ['length' => 64, 'notnull' => true]);
			$t->addColumn('updated_at', Types::DATETIME, ['notnull' => true]);
			$t->setPrimaryKey(['id'], 'mmc_rmidx_pk');
			$t->addUniqueIndex(['page_uuid'], 'mmc_ridx_page_uq');
		}

		if (!$schema->hasTable('mmc_remind_sent')) {
			$t = $schema->createTable('mmc_remind_sent');
			$t->addColumn('id', Types::INTEGER, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('uid', Types::STRING, ['length' => 64, 'notnull' => true]);
			$t->addColumn('page_uuid', Types::STRING, ['length' => 64, 'notnull' => true]);
			$t->addColumn('send_date', Types::STRING, ['length' => 10, 'notnull' => true]);
			$t->addColumn('sent_at', Types::DATETIME, ['notnull' => true]);
			$t->setPrimaryKey(['id'], 'mmc_rsent_pk');
			$t->addUniqueIndex(['uid', 'page_uuid', 'send_date'], 'mmc_rsent_uq');
			$t->addIndex(['uid', 'send_date'], 'mmc_rsent_day_idx');
		}

		return $schema;
	}
}
