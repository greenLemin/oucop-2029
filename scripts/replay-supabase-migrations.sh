#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "Error: DATABASE_URL is required (for example: postgresql://postgres:postgres@127.0.0.1:5432/postgres)" >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "Error: psql is required to replay Supabase migrations." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MIGRATIONS_DIR="${REPO_ROOT}/supabase/migrations"

if [[ ! -d "${MIGRATIONS_DIR}" ]]; then
  echo "Error: Migrations directory not found at ${MIGRATIONS_DIR}" >&2
  exit 1
fi

echo "Bootstrapping extensions schema and Supabase roles..."
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X <<'SQL'
CREATE SCHEMA IF NOT EXISTS extensions;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA extensions TO anon, authenticated, service_role;
SQL

mapfile -t MIGRATION_FILES < <(LC_ALL=C find "${MIGRATIONS_DIR}" -maxdepth 1 -type f -name '*.sql' | LC_ALL=C sort)

if [[ "${#MIGRATION_FILES[@]}" -eq 0 ]]; then
  echo "Error: No SQL migrations found in ${MIGRATIONS_DIR}" >&2
  exit 1
fi

for migration in "${MIGRATION_FILES[@]}"; do
  echo "Replaying $(basename "${migration}")..."
  psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X -f "${migration}"
done

echo "Verifying replayed schema objects and RPC privilege boundaries..."
psql "${DATABASE_URL}" -v ON_ERROR_STOP=1 -X <<'SQL'
DO $$
DECLARE
  fn regprocedure;
  expected_rpcs constant regprocedure[] := ARRAY[
    'public.hybrid_search(text,text,extensions.halfvec,text[],integer,text[])'::regprocedure,
    'public.save_embeddings(jsonb)'::regprocedure,
    'public.replace_corpus(text,text,text,jsonb)'::regprocedure,
    'public.study_batch(jsonb)'::regprocedure,
    'public.admit_ai_call(text,text,integer,integer,text,integer,integer,integer,integer,bigint,bigint,bigint,bigint,text,integer,integer,integer,integer)'::regprocedure,
    'public.course_question_bank(text,text)'::regprocedure
  ];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    RAISE EXCEPTION 'Expected vector extension to be installed';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'study') THEN
    RAISE EXCEPTION 'Expected study schema to exist';
  END IF;

  FOREACH fn IN ARRAY expected_rpcs LOOP
    IF NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'Expected service_role to have EXECUTE on %', fn;
    END IF;
    IF has_function_privilege('anon', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'anon must not have EXECUTE on %', fn;
    END IF;
    IF has_function_privilege('authenticated', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'authenticated must not have EXECUTE on %', fn;
    END IF;
  END LOOP;
END
$$;
SQL

echo "Successfully replayed and verified ${#MIGRATION_FILES[@]} Supabase migrations."
