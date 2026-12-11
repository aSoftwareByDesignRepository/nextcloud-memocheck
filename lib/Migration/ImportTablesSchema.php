<?php
declare(strict_types=1);
namespace OCA\MemoCheck\Migration;

use OCP\DB\ISchemaWrapper;

/** FM-10 import batches — staged dry-run → commit → one-action undo. */
class ImportTablesSchema {
	public static function apply(ISchemaWrapper $schema): bool {
		if ($schema->hasTable('mmc_import_batch')) {
			return false;
		}
		$t = $schema->createTable('mmc_import_batch');
		$t->addColumn('id', 'integer', ['autoincrement' => true, 'notnull' => true]);
		$t->addColumn('uid', 'string', ['length' => 64, 'notnull' => true]);
		$t->addColumn('batch_uuid', 'string', ['length' => 36, 'notnull' => true]);
		$t->addColumn('kind', 'string', ['length' => 16, 'notnull' => true]);
		$t->addColumn('status', 'string', ['length' => 16, 'notnull' => true, 'default' => 'staged']);
		$t->addColumn('staging_path', 'string', ['length' => 400, 'notnull' => false]);
		$t->addColumn('summary', 'text', ['notnull' => false]);
		$t->addColumn('undo_manifest', 'text', ['notnull' => false]);
		$t->addColumn('created_at', 'datetime', ['notnull' => true]);
		$t->addColumn('committed_at', 'datetime', ['notnull' => false]);
		$t->addColumn('undone_at', 'datetime', ['notnull' => false]);
		$t->setPrimaryKey(['id']);
		$t->addUniqueIndex(['batch_uuid'], 'mmc_impb_uuid');
		$t->addIndex(['uid', 'created_at'], 'mmc_impb_uid_ts');
		return true;
	}
}
