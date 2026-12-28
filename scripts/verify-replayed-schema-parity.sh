#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "Error: DATABASE_URL is required (for example: postgresql://postgres:postgres@127.0.0.1:5432/postgres)" >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "Error: psql is required to verify replayed Supabase schema parity." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MIGRATIONS_DIR="${REPO_ROOT}/supabase/migrations"

if [[ ! -d "${MIGRATIONS_DIR}" ]]; then
  echo "Error: Migrations directory not found at ${MIGRATIONS_DIR}" >&2
  exit 1
fi

MIGRATION_FILES=()
while IFS= read -r migration; do
  MIGRATION_FILES+=("${migration}")
done < <(LC_ALL=C find "${MIGRATIONS_DIR}" -maxdepth 1 -type f -name '*.sql' | LC_ALL=C sort)

if [[ "${#MIGRATION_FILES[@]}" -eq 0 ]]; then
  echo "Error: No SQL migrations found in ${MIGRATIONS_DIR}" >&2
  exit 1
fi

echo "Seeding supabase_migrations.schema_migrations from ${#MIGRATION_FILES[@]} local migrations..."
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X <<'SQL'
CREATE SCHEMA IF NOT EXISTS supabase_migrations;
CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (
  version text PRIMARY KEY,
  name text
);
SQL

for migration in "${MIGRATION_FILES[@]}"; do
  base="$(basename "${migration}")"
  version="${base%%_*}"
  psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X -v version="${version}" -v name="${base}" <<'SQL'
INSERT INTO supabase_migrations.schema_migrations(version, name)
VALUES (:'version', :'name')
ON CONFLICT (version) DO NOTHING;
SQL
done

echo "Verifying schema parity against replayed PostgreSQL database..."
(cd "${REPO_ROOT}" && npm run verify:schema-parity)
