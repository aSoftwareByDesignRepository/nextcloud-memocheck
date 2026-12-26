<?php

declare(strict_types=1);

/**
 * SPDX-FileCopyrightText: 2026 Nextcloud DB-Standards (auto-generated)
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Tables that must exist after memocheck's current migrations ran —
 * every table ever created minus those intentionally dropped by later
 * migrations. Schema-repair (Ensure*Schema) and schema-readiness probes
 * use EXPECTED_TABLES; uninstall drop lists use UninstallDropTables::TABLES
 * (which deliberately keeps dropped legacy tables for complete cleanup).
 *
 * Regenerate via:
 *     php scripts/check-nextcloud-db-standards.php sync-uninstall --app=memocheck
 */
namespace OCA\MemoCheck\Repair;

final class SchemaTableCatalog
{
	/** @var list<string> */
	public const EXPECTED_TABLES = [
		'mmc_agent_audit',
		'mmc_agent_tokens',
		'mmc_agent_webhooks',
		'mmc_ai_jobs',
		'mmc_conflicts',
		'mmc_file_index',
		'mmc_import_batch',
		'mmc_mobile_seats',
		'mmc_op_claim',
		'mmc_ops',
		'mmc_page_rev',
		'mmc_ref_idx',
		'mmc_remind_idx',
		'mmc_remind_sent',
		'mmc_search_idx',
		'mmc_snapshots',
		'mmc_vis_index',
	];

	/** @var list<string> tables dropped intentionally by later migrations */
	public const DROPPED_LEGACY_TABLES = [

	];
}
