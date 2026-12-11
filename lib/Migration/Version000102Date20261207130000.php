<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Snapshot actor/external-edit metadata and the operation-replay index
 * required by SPEC.md FM-07 version history and merge reconstruction.
 */
class Version000102Date20261207130000 extends SimpleMigrationStep {
	/** @param Closure(): ISchemaWrapper $schemaClosure */
	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();

		if ($schema->hasTable('mmc_snapshots')) {
			$table = $schema->getTable('mmc_snapshots');
			if (!$table->hasColumn('actor_uid')) {
				$table->addColumn('actor_uid', Types::STRING, ['notnull' => false, 'length' => 64]);
			}
			if (!$table->hasColumn('external_edit')) {
				$table->addColumn('external_edit', Types::BOOLEAN, ['notnull' => false, 'default' => false]);
			}
		}

		if ($schema->hasTable('mmc_ops')) {
			$table = $schema->getTable('mmc_ops');
			if (!$table->hasIndex('mmc_ops_page_result_idx')) {
				$table->addIndex(['page_uuid', 'result_revision'], 'mmc_ops_page_result_idx');
			}
		}

		return $schema;
	}
}
