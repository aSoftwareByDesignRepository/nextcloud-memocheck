<?php
declare(strict_types=1);

namespace OCA\MemoCheck\Repair;

use OC\DB\ConnectionAdapter;
use OC\DB\SchemaWrapper;
use OCA\MemoCheck\Migration\AiTablesSchema;
use OCP\IDBConnection;
use OCP\Migration\IOutput;
use OCP\Migration\IRepairStep;
use RuntimeException;

/** Creates the AI jobs table idempotently (FM-15). No-op when it exists. */
final class EnsureAiTables implements IRepairStep {
	public function __construct(
		private readonly IDBConnection $db,
	) {
	}

	public function getName(): string {
		return 'Ensure MemoCheck AI job tables';
	}

	public function run(IOutput $output): void {
		$schema = $this->createSchemaWrapper();
		if (AiTablesSchema::apply($schema)) {
			$this->db->migrateToSchema($schema->getWrappedSchema());
			$output->info('MemoCheck: AI tables created.');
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
