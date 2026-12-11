<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Initial MemoCheck schema (derived indexes; canonical content lives in Nextcloud Files).
 */
class Version000100Date20261207000000 extends SimpleMigrationStep {
	/** @param Closure(): ISchemaWrapper $schemaClosure */
	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();

		if (!$schema->hasTable('mmc_file_index')) {
			$t = $schema->createTable('mmc_file_index');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('file_id', Types::BIGINT, ['notnull' => true]);
			$t->addColumn('entity_type', Types::STRING, ['notnull' => true, 'length' => 16]);
			$t->addColumn('entity_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('notebook_uuid', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('path_hash', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('etag', Types::STRING, ['notnull' => false, 'length' => 128]);
			$t->addColumn('content_hash', Types::STRING, ['notnull' => false, 'length' => 128]);
			$t->addColumn('index_state', Types::STRING, ['notnull' => true, 'length' => 24, 'default' => 'unindexed']);
			$t->addColumn('indexed_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_fidx_pk');
			$t->addUniqueIndex(['file_id'], 'mmc_fidx_file_uq');
			$t->addIndex(['entity_type', 'entity_uuid'], 'mmc_fidx_entity_idx');
			$t->addIndex(['notebook_uuid'], 'mmc_fidx_nb_idx');
		}

		if (!$schema->hasTable('mmc_page_rev')) {
			$t = $schema->createTable('mmc_page_rev');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('page_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('file_id', Types::BIGINT, ['notnull' => false]);
			$t->addColumn('revision', Types::BIGINT, ['notnull' => true, 'default' => 0]);
			$t->addColumn('sync_generation', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('etag', Types::STRING, ['notnull' => false, 'length' => 128]);
			$t->addColumn('state_hash', Types::STRING, ['notnull' => false, 'length' => 128]);
			$t->addColumn('last_writer_uid', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('updated_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_prev_pk');
			$t->addUniqueIndex(['page_uuid'], 'mmc_prev_page_uq');
		}

		if (!$schema->hasTable('mmc_ops')) {
			$t = $schema->createTable('mmc_ops');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('page_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('op_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('batch_uuid', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('actor_uid', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('device_id', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('base_revision', Types::BIGINT, ['notnull' => true, 'default' => 0]);
			$t->addColumn('result_revision', Types::BIGINT, ['notnull' => false]);
			$t->addColumn('op_type', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('payload_json', Types::TEXT, ['notnull' => true]);
			$t->addColumn('created_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_ops_pk');
			$t->addUniqueIndex(['page_uuid', 'op_uuid'], 'mmc_ops_page_op_uq');
			$t->addIndex(['page_uuid', 'id'], 'mmc_ops_page_id_idx');
		}

		if (!$schema->hasTable('mmc_op_claim')) {
			$t = $schema->createTable('mmc_op_claim');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('actor_uid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('batch_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('page_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('result_revision', Types::BIGINT, ['notnull' => false]);
			$t->addColumn('response_json', Types::TEXT, ['notnull' => false]);
			$t->addColumn('created_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_claim_pk');
			$t->addUniqueIndex(['actor_uid', 'batch_uuid'], 'mmc_claim_actor_batch_uq');
		}

		return $schema;
	}
}
