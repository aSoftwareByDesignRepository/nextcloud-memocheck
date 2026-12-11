#!/usr/bin/env bash
# Proves that Canonical .mmpage files survive an app disable/re-enable cycle and
# that the derived index can be rebuilt afterwards (SPEC §FM-01, §FM-13).
#
# Run from the repository `nextcloud/` directory:
#   bash apps/memocheck/tests/runtime/reinstall-proof.sh
set -euo pipefail

SERVICE="${NC_SERVICE:-nextcloud}"
APP_DIR=/var/www/html/custom_apps/memocheck
FILES_DIR=/var/www/html/data/admin/files/MemoCheck
uid=admin

count_files() {
  docker compose exec -T "$SERVICE" sh -c "find '$FILES_DIR' -name '*.mmpage' 2>/dev/null | wc -l" | tr -d '[:space:]'
}

echo "app version: $(docker compose exec -T -u www-data "$SERVICE" php occ app:list 2>/dev/null | grep -i memocheck | head -1 | tr -s ' ')"
before=$(count_files)
echo "mmpage files before disable: $before"
test "$before" -gt 0

docker compose exec -T -u www-data "$SERVICE" php occ app:disable memocheck >/dev/null
after_disable=$(count_files)
echo "mmpage files while app disabled: $after_disable"
test "$after_disable" -eq "$before"

docker compose exec -T -u www-data "$SERVICE" php occ app:enable memocheck >/dev/null
after_enable=$(count_files)
echo "mmpage files after re-enable: $after_enable"
test "$after_enable" -eq "$before"

# Rebuild the index from files after reinstalling the app code.
docker compose exec -T -u www-data "$SERVICE" php -r '
require "/var/www/html/lib/base.php";
OC_App::loadApp("memocheck");
$svc = OCP\Server::get(OCA\MemoCheck\Service\NotebookService::class);
$stats = $svc->reindex("admin");
$books = $svc->listNotebooks("admin");
echo "indexed pages: " . (int)($stats["pages"] ?? -1) . "\n";
echo "notebooks after reindex: " . count($books) . "\n";
if (count($books) < 1 || (int)($stats["pages"] ?? 0) < 1) { exit(1); }
'

echo "REINSTALL PROOF: PASS"
