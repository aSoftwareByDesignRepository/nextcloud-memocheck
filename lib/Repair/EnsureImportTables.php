<?php
declare(strict_types=1);

namespace OCA\MemoCheck\Repair;

use OC\DB\ConnectionAdapter;
use OC\DB\SchemaWrapper;
use OCA\MemoCheck\Migration\ImportTablesSchema;
use OCP\IDBConnection;
use OCP\Migration\IOutput;
use OCP\Migration\IRepairStep;
use RuntimeException;

/** Creates the import-batch table idempotently (FM-10). No-op when it exists. */
final class EnsureImportTables implements IRepairStep {
	public function __construct(
		private readonly IDBConnection $db,
	) {
	}

	public function getName(): string {
		return 'Ensure MemoCheck import-batch table';
	}

	public function run(IOutput $output): void {
		$schema = $this->createSchemaWrapper();
		if (ImportTablesSchema::apply($schema)) {
			$this->db->migrateToSchema($schema->getWrappedSchema());
			$output->info('MemoCheck: import tables created.');
		}
	}

	private function createSchemaWrapper(): SchemaWrapper {
		$connection = $this->db;
		if ($connection instanceof ConnectionAdapter) {
			$connection = $connection->getInner();
		}
		if (!method_exists($connection, 'createSchema')) {
			throw new RuntimeException('Database connection does not support schema inspection.');
		}
		return new SchemaWrapper($connection);
	}
}
