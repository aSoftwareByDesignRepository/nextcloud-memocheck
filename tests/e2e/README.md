# MemoCheck executable proof suites

These are real running-instance proofs, not unit mocks. They drive the Docker
Nextcloud at `http://127.0.0.1:8081` with Playwright.

## Prerequisites

```bash
cd nextcloud
docker compose up -d nextcloud mariadb
docker compose exec -u www-data nextcloud php occ app:list | grep memocheck
```

Create the throwaway lab users once (safe to skip if they already exist):

```bash
docker compose exec -T -e OC_PASS='mmc-e2e-passphrase-2026' \
  -u www-data nextcloud php occ user:add --password-from-env \
  --display-name='MemoCheck E2E' mmc_e2e

docker compose exec -T -e OC_PASS='mmc-e2e-passphrase-2026-b' \
  -u www-data nextcloud php occ user:add --password-from-env \
  --display-name='MemoCheck E2E B' mmc_e2e_b

# Dedicated admin for the admin-only suites (agent, companion, license, ...).
# The shared `admin` account's password drifts between sessions; the harness
# owns its own admin instead. Override with NC_E2E_ADMIN / NC_E2E_ADMIN_PASS.
docker compose exec -T -e OC_PASS='mmc-admin-pass-2026' \
  -u www-data nextcloud php occ user:add --password-from-env \
  --display-name='MemoCheck Admin' --group admin mmc_admin
```

Playwright resolves from the workspace `website/node_modules`. If it lives
elsewhere, set `PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs`.

Install PHP test dependencies once (host has composer; the resulting `vendor/`
is mounted into the container and is gitignored):

```bash
cd nextcloud/apps/memocheck
composer install --no-interaction --no-progress
```

Environment overrides: `NC_BASE_URL`, `NC_E2E_USER`, `NC_E2E_PASS`,
`NC_E2E_OTHER_USER`, `NC_E2E_OTHER_PASS`.

## Run

```bash
# PHPUnit: pure document core (no server writes)
cd nextcloud
docker compose exec -T -u www-data nextcloud php \
  /var/www/html/custom_apps/memocheck/vendor/bin/phpunit \
  -c /var/www/html/custom_apps/memocheck/phpunit.xml --testsuite unit

# PHPUnit: booted-server integration (creates and cleans a timestamped notebook)
docker compose exec -T -u www-data nextcloud php \
  /var/www/html/custom_apps/memocheck/vendor/bin/phpunit \
  -c /var/www/html/custom_apps/memocheck/phpunit.xml --testsuite integration

# Server service layer (PHP, creates a timestamped notebook, cleans up)
docker compose exec -T -u www-data nextcloud php \
  /var/www/html/custom_apps/memocheck/tests/runtime/service-smoke.php

# App disable/re-enable recovery (run from nextcloud/)
bash apps/memocheck/tests/runtime/reinstall-proof.sh

# HTTP contract (SPEC §5.15, FM-01/06/07/10/14)
node apps/memocheck/tests/e2e/api-smoke.mjs

# Browser surface (FM-03 shell, constrained FM-04 text editing, FM-10 search,
# FM-14 notebook view, FM-13 diagnostics reindex)
node apps/memocheck/tests/e2e/ui-smoke.mjs
```

If routes were just changed, restart the container once so Nextcloud's local
route cache is rebuilt:

```bash
docker compose restart nextcloud
```
