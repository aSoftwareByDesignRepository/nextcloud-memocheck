<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Migration;

use OCP\DB\ISchemaWrapper;

/** FM-15 AI job ledger — digest-only rows (no raw prompts/content). */
class AiTablesSchema {
	public static function apply(ISchemaWrapper $schema): bool {
		if ($schema->hasTable('mmc_ai_jobs')) {
			return false;
		}
		$t = $schema->createTable('mmc_ai_jobs');
		$t->addColumn('id', 'integer', ['autoincrement' => true, 'notnull' => true]);
		$t->addColumn('uid', 'string', ['length' => 64, 'notnull' => true]);
		$t->addColumn('feature', 'string', ['length' => 32, 'notnull' => true]);
		$t->addColumn('status', 'string', ['length' => 16, 'notnull' => true, 'default' => 'queued']);
		$t->addColumn('page_uuid', 'string', ['length' => 36, 'notnull' => false]);
		$t->addColumn('object_uuid', 'string', ['length' => 36, 'notnull' => false]);
		$t->addColumn('input_digest', 'string', ['length' => 64, 'notnull' => true]);
		$t->addColumn('input_bytes', 'integer', ['notnull' => true, 'default' => 0]);
		$t->addColumn('provider_task_id', 'bigint', ['notnull' => false]);
		$t->addColumn('error_code', 'string', ['length' => 64, 'notnull' => false]);
		$t->addColumn('idem_key', 'string', ['length' => 128, 'notnull' => true]);
		$t->addColumn('created_at', 'datetime', ['notnull' => true]);
		$t->addColumn('completed_at', 'datetime', ['notnull' => false]);
		$t->setPrimaryKey(['id']);
		$t->addIndex(['uid', 'created_at'], 'mmc_aij_uid_ts');
		$t->addIndex(['provider_task_id'], 'mmc_aij_task');
		$t->addUniqueIndex(['uid', 'idem_key'], 'mmc_aij_idem');
		return true;
	}
}
