#!/usr/bin/env bash
# Runs test/integration against a real, throwaway OpenBrain built from its repo (OPENBRAIN_DIR),
# under its own compose project with fresh volumes and random passwords. Removes everything afterwards.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
ob="${OPENBRAIN_DIR:-$here/../openbrain}"
project=ektest-openbrain
tmp="$(mktemp -d)"
env="$tmp/env"
{
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
  echo "APP_DB_PASSWORD=$(openssl rand -hex 24)"
  echo "SESSION_SECRET=$(openssl rand -hex 32)"
} > "$env"
compose() { docker compose -p "$project" --project-directory "$ob" --env-file "$env" -f "$ob/compose.yaml" "$@"; }
cleanup() { compose down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT

compose up -d --build --wait db >/dev/null
compose run --rm migrate >/dev/null
compose up -d --build --wait app >/dev/null
token="$(cd "$ob" && node --env-file="$env" scripts/account.ts token owner | tail -1)"
second="$(cd "$ob" && node --env-file="$env" scripts/account.ts add second >/dev/null && node --env-file="$env" scripts/account.ts token second | tail -1)"
tool="$(cd "$ob" && node --env-file="$env" scripts/account.ts token owner --client tool-it | tail -1)"
(cd "$ob" && node --env-file="$env" scripts/account.ts limit owner --client tool-it household=tasks >/dev/null)
app="$(cd "$ob" && node --env-file="$env" scripts/account.ts add itapp --app >/dev/null && node --env-file="$env" scripts/account.ts token itapp --client it | tail -1)"

cd "$here"
OPENBRAIN_IT_URL=http://127.0.0.1:8787 OPENBRAIN_IT_TOKEN="$token" OPENBRAIN_IT_TOKEN2="$second" OPENBRAIN_IT_TOOL_TOKEN="$tool" OPENBRAIN_IT_APP_TOKEN="$app" \
  node --env-file-if-exists=.env --test --test-concurrency=1 'test/integration/*.test.ts'
