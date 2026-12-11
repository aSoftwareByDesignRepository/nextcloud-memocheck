<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * MMC2 mobile-seat assignments (SPEC.md FM-13). Seat rows are admin-managed;
 * the purchased cap lives in the signed license payload, never in this table.
 */
class Version000103Date20261208000000 extends SimpleMigrationStep {
	/** @param Closure(): ISchemaWrapper $schemaClosure */
	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();

		if (!$schema->hasTable('mmc_mobile_seats')) {
			$t = $schema->createTable('mmc_mobile_seats');
			$t->addColumn('id', Types::INTEGER, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('user_id', Types::STRING, ['length' => 64, 'notnull' => true]);
			$t->addColumn('assigned_by', Types::STRING, ['length' => 64, 'notnull' => true]);
			$t->addColumn('assigned_at', Types::DATETIME, ['notnull' => true]);
			$t->setPrimaryKey(['id'], 'mmc_seat_pk');
			$t->addUniqueIndex(['user_id'], 'mmc_seat_uid_uq');
		}

		return $schema;
	}
}
