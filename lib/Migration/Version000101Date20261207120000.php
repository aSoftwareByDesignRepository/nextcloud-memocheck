<?php

declare(strict_types=1);

namespace OCA\MemoCheck\Migration;

use Closure;
use OCP\DB\ISchemaWrapper;
use OCP\DB\Types;
use OCP\Migration\IOutput;
use OCP\Migration\SimpleMigrationStep;

/**
 * Derived search/reference/conflict/snapshot/visibility tables (FM-07/FM-10/FM-11/FM-14).
 * Canonical content stays in Files; these tables are rebuildable.
 */
class Version000101Date20261207120000 extends SimpleMigrationStep {
	/** @param Closure(): ISchemaWrapper $schemaClosure */
	public function changeSchema(IOutput $output, Closure $schemaClosure, array $options): ?ISchemaWrapper {
		/** @var ISchemaWrapper $schema */
		$schema = $schemaClosure();

		if (!$schema->hasTable('mmc_search_idx')) {
			$t = $schema->createTable('mmc_search_idx');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('page_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('file_id', Types::BIGINT, ['notnull' => false]);
			$t->addColumn('title', Types::STRING, ['notnull' => false, 'length' => 512]);
			$t->addColumn('plaintext', Types::TEXT, ['notnull' => false]);
			$t->addColumn('content_hash', Types::STRING, ['notnull' => false, 'length' => 128]);
			$t->addColumn('indexed_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_sidx_pk');
			$t->addUniqueIndex(['page_uuid'], 'mmc_sidx_page_uq');
			$t->addIndex(['file_id'], 'mmc_sidx_file_idx');
		}

		if (!$schema->hasTable('mmc_ref_idx')) {
			$t = $schema->createTable('mmc_ref_idx');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('source_page_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('target_type', Types::STRING, ['notnull' => true, 'length' => 24]);
			$t->addColumn('target_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('block_id', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('snippet', Types::STRING, ['notnull' => false, 'length' => 512]);
			$t->addColumn('indexed_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_ridx_pk');
			$t->addIndex(['target_type', 'target_uuid'], 'mmc_ridx_target_idx');
			$t->addIndex(['source_page_uuid'], 'mmc_ridx_source_idx');
		}

		if (!$schema->hasTable('mmc_conflicts')) {
			$t = $schema->createTable('mmc_conflicts');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('page_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('object_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('conflict_object_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('batch_uuid', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('state', Types::STRING, ['notnull' => true, 'length' => 16, 'default' => 'open']);
			$t->addColumn('resolution', Types::STRING, ['notnull' => false, 'length' => 24]);
			$t->addColumn('created_at', Types::DATETIME, ['notnull' => false]);
			$t->addColumn('resolved_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_conf_pk');
			$t->addIndex(['page_uuid', 'state'], 'mmc_conf_page_state_idx');
		}

		if (!$schema->hasTable('mmc_snapshots')) {
			$t = $schema->createTable('mmc_snapshots');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('page_uuid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('revision', Types::BIGINT, ['notnull' => true]);
			$t->addColumn('appdata_path', Types::STRING, ['notnull' => true, 'length' => 512]);
			$t->addColumn('state_hash', Types::STRING, ['notnull' => true, 'length' => 128]);
			$t->addColumn('byte_count', Types::BIGINT, ['notnull' => true, 'default' => 0]);
			$t->addColumn('created_at', Types::DATETIME, ['notnull' => false]);
			$t->setPrimaryKey(['id'], 'mmc_snap_pk');
			$t->addUniqueIndex(['page_uuid', 'revision'], 'mmc_snap_page_rev_uq');
			$t->addIndex(['page_uuid', 'created_at'], 'mmc_snap_page_time_idx');
		}

		if (!$schema->hasTable('mmc_vis_index')) {
			$t = $schema->createTable('mmc_vis_index');
			$t->addColumn('id', Types::BIGINT, ['autoincrement' => true, 'notnull' => true]);
			$t->addColumn('uid', Types::STRING, ['notnull' => true, 'length' => 64]);
			$t->addColumn('file_id', Types::BIGINT, ['notnull' => true]);
			$t->addColumn('notebook_uuid', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('visible_path_hash', Types::STRING, ['notnull' => false, 'length' => 64]);
			$t->addColumn('last_seen_seq', Types::BIGINT, ['notnull' => false, 'default' => 0]);
			$t->setPrimaryKey(['id'], 'mmc_vis_pk');
			$t->addUniqueIndex(['uid', 'file_id'], 'mmc_vis_uid_file_uq');
		}

		return $schema;
	}
}
