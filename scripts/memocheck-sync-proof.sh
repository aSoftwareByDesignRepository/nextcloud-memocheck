#!/usr/bin/env bash
# OT-01 — MemoCheck sync-integrity proof generator.
#
# Executes the concurrency/idempotency matrix against the live Docker fixture
# and emits documentation/memocheck/audits/sync-proof-<date>.md — the dated,
# machine-generated artifact the "provably cannot lose acknowledged work"
# claim is allowed to cite (OT-07 claim registry consumes this file).
#
# Exit 0 only when every matrix suite is green. Any red suite still produces
# an artifact — marked FAILED so the registry flags dependent claims.
#
# Usage: bash scripts/memocheck-sync-proof.sh
set -uo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_DIR="$(cd "$APP_DIR/../.." && pwd)"
CORE_DIR="$COMPOSE_DIR/apps/_shared/memocheck-core"
OUT_DIR="$(cd "$COMPOSE_DIR/.." && pwd)/documentation/memocheck/audits"
DATE="$(date +%F)"
OUT="$OUT_DIR/sync-proof-$DATE.md"

# The node smokes launch Chromium via tests/e2e/helpers.mjs, which honors
# PLAYWRIGHT_CHROMIUM_EXECUTABLE. On lab machines the Playwright browser
# revision cache can mismatch the installed playwright version, making an
# unpinned launch fail even though the matrix itself is green — pin the
# known-good headless-shell binary when the env var is unset.
if [ -z "${PLAYWRIGHT_CHROMIUM_EXECUTABLE:-}" ]; then
	for cand in "$HOME"/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell; do
		[ -x "$cand" ] && PLAYWRIGHT_CHROMIUM_EXECUTABLE="$cand" && break
	done
	export PLAYWRIGHT_CHROMIUM_EXECUTABLE
fi
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

mkdir -p "$OUT_DIR"

step() {
	# step <id> <display-name> <workdir> <command...>
	local id="$1" name="$2" dir="$3"
	shift 3
	{
		echo "===== [$id] $name"
		echo "\$ (cd $dir && $*)"
	} >>"$LOG"
	local out rc
	out="$(cd "$dir" && "$@" 2>&1)"
	rc=$?
	{
		echo "$out"
		echo "----- [$id] exit=$rc"
		echo
	} >>"$LOG"
	eval "STEP_RC_$id=$rc"
	eval "STEP_OUT_$id=\$(echo \"\$out\" | tail -n 60)"
}

# --- environment capture ---
NC_STATUS="$(cd "$COMPOSE_DIR" && docker compose exec -T nextcloud php occ status --output=json 2>/dev/null || true)"
NC_VERSION="$(echo "$NC_STATUS" | tr ',' '\n' | grep '"version"' | head -1 | sed 's/.*: *"//;s/".*//')"
APP_VERSION="$(grep -o '<version>[^<]*</version>' "$APP_DIR/appinfo/info.xml" | sed 's/<[^>]*>//g')"
PHP_VERSION="$(cd "$COMPOSE_DIR" && docker compose exec -T nextcloud php -r 'echo PHP_VERSION;' 2>/dev/null || true)"
GIT_SHA="$(cd "$APP_DIR" && git rev-parse --short HEAD 2>/dev/null || echo 'n/a')"

# --- matrix suites ---
step integration "PHPUnit integration (FM-07 merge matrix, live NC)" "$COMPOSE_DIR" \
	docker compose exec -T -u www-data -w /var/www/html/custom_apps/memocheck nextcloud \
	php -d opcache.enable=0 -d opcache.enable_cli=0 vendor/bin/phpunit --testsuite integration

step parity "MMD1 TS/PHP parity (merge semantics)" "$CORE_DIR" \
	node --experimental-strip-types --test tests/parity.test.mjs

step storm "Live concurrency/idempotency storm" "$APP_DIR" \
	node tests/e2e/sync-storm.mjs

step apismoke "API contract smoke (ops pipeline + replay)" "$APP_DIR" \
	node tests/e2e/api-smoke.mjs

# --- result extraction ---
extract() {
	# extract <id> -> "result text" (best-effort counts from the suite output)
	local id="$1" rc out
	eval "rc=\$STEP_RC_$id"; eval "out=\$STEP_OUT_$id"
	local counts
	counts="$(echo "$out" | grep -oE '(OK \([0-9]+ tests?, [0-9]+ assertions?\)|ALL PASS \([0-9]+ checks?\)|pass [0-9]+)' | tail -1)"
	# A green exit code with no countable test output means the suite did not
	# actually run (e.g. PHPUnit exiting before suite construction) — that is
	# a failure of the proof, never a pass.
	if [ "$rc" -eq 0 ] && [ -n "$counts" ]; then
		echo "PASS ($counts)"
	elif [ "$rc" -eq 0 ]; then
		echo "FAIL (exit 0 but no test counts — silent no-run)"
	else
		echo "FAIL (exit $rc)"
	fi
}

ROWS=""
row() { ROWS="$ROWS| $1 | $2 | $3 | $4 |\n"; }

R_INT="$(extract integration)"
R_PAR="$(extract parity)"
R_STORM="$(extract storm)"
R_API="$(extract apismoke)"

row "disjoint-object merge" "Stale batches touching different objects merge without conflicts" "PHPUnit \`testStaleDisjointMergeSameBlockConflictAndOperationPull\`; parity merge tests" "$R_INT / $R_PAR"
row "same-block conflict" "Overlapping stale edits keep stored text canonical and preserve the loser as a conflict-copy object" "PHPUnit integration; sync-storm §4 live merge" "$R_INT / $R_STORM"
row "delete-wins" "Delete vs stale edit: delete wins, edited version survives" "PHPUnit \`testDeleteWinsOverStaleEditAndSnapshotRestore\`" "$R_INT"
row "replay storm" "N concurrent identical batchUuids: clean accept-or-409, never divergent revisions, op applied exactly once" "sync-storm §1 (6 racers)" "$R_STORM"
row "unreconstructable-base quarantine" "Unreconstructable base preserves incoming content as conflict copy, never silent loss" "PHPUnit \`testUnreconstructableBasePreservesIncomingContentAsConflictCopy\`" "$R_INT"
row "exactly-once retries" "Replayed batchUuid returns the recorded result; CAS losers converge on retry" "sync-storm §1–§3; api-smoke replay; integration replay asserts" "$R_STORM / $R_API / $R_INT"

OVERALL="PASS"
for id in integration parity storm apismoke; do
	eval "rc=\$STEP_RC_$id"
	[ "$rc" -eq 0 ] || OVERALL="FAIL"
done
# exit codes alone miss the silent-no-run case that extract() flags FAIL
# (exit 0 but no countable test output); a row-level FAIL flips OVERALL.
case " $R_INT $R_PAR $R_STORM $R_API " in
	*" FAIL"*) OVERALL="FAIL" ;;
esac

LOG_HASH="$(sha256sum "$LOG" | cut -d' ' -f1)"

cat >"$OUT" <<EOF
<!-- GENERATED by nextcloud/apps/memocheck/scripts/memocheck-sync-proof.sh — do not edit by hand -->
# MemoCheck sync-integrity proof — $DATE

**Result: $OVERALL** · run-log sha256: \`$LOG_HASH\`

## Environment

| Field | Value |
|---|---|
| Date (UTC) | $(date -u '+%Y-%m-%d %H:%M:%SZ') |
| Nextcloud | ${NC_VERSION:-unknown} |
| memocheck app | ${APP_VERSION:-unknown} |
| PHP | ${PHP_VERSION:-unknown} |
| App git SHA | $GIT_SHA |
| Fixture | docker compose service \`nextcloud\` (mariadb backing) |

## Matrix

| Row | Claim | Proven by | Result |
|---|---|---|---|
$(echo -e "$ROWS")

## Executed commands (verbatim)

\`\`\`bash
docker compose exec -T -u www-data -w /var/www/html/custom_apps/memocheck nextcloud php -d opcache.enable=0 -d opcache.enable_cli=0 vendor/bin/phpunit --testsuite integration
(cd apps/_shared/memocheck-core && node --experimental-strip-types --test tests/parity.test.mjs)
(cd apps/memocheck && node tests/e2e/sync-storm.mjs)
(cd apps/memocheck && node tests/e2e/api-smoke.mjs)
\`\`\`

## What this proof does NOT cover

- Sustained multi-client load beyond the 6-racer bursts (no k6/jmeter soak).
- PHP-FPM worker distribution of concurrent requests — races land on whichever
  workers the pool assigns; coverage is probabilistic, not exhaustive.
- Client-side offline queue correctness or network partitions inside the stack.
- The file-lock contention ceiling: NC's locking is fail-fast and
  \`putContentCas\` retries bounded (~6 s window); longer lock storms still
  resolve as honest 409, which is within the proven contract but outside
  the green-matrix guarantee.

## Copy rule

Per OT-07: comparative sync-safety copy may only cite the most recent
**green** artifact, and a stale (>90 days) or red artifact removes the claim.
EOF

echo "wrote $OUT (overall: $OVERALL)"
[ "$OVERALL" = "PASS" ]
