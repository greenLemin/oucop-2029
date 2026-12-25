# Repository Agent & Contributor Guide

## Verification Commands (Local & CI Parity)

Use Node.js `>=22.13.0` and run `npm ci` before running verification scripts.

- **Static migration validation (no Docker required):**
  ```sh
  npm run verify:migrations
  ```
  Validates every file in `supabase/migrations/` for:
  - Filename format `^\d{12}_[a-z0-9_]+\.sql$`
  - Unique, strictly increasing 12-digit numeric prefixes
  - Non-empty executable SQL
  - `service_role`-only RPC boundaries (`REVOKE ALL ON FUNCTION ... FROM public, anon, authenticated` and `GRANT EXECUTE ON FUNCTION ... TO service_role`)

- **Full local release guardrail suite (no Docker required):**
  ```sh
  npm run verify:ai-exam
  ```
  Runs the production Vite build, `npm run verify:migrations`, `npm run verify:ai-admission-sql`, all catalog/exam/chat/storage/size/contrast verifiers, `tsc --noEmit`, `npm run lint`, and `wrangler deploy --dry-run`.

- **Sequential PostgreSQL 17 + `pgvector` migration replay (same script used by CI):**
  ```sh
  DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/postgres" npm run verify:migrations:replay
  ```
  Or invoke the script directly:
  ```sh
  DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/postgres" bash scripts/replay-supabase-migrations.sh
  ```
  This bootstraps the `extensions` schema and `anon`, `authenticated`, and `service_role` roles, then replays every `supabase/migrations/*.sql` file in sorted order against PostgreSQL 17 with `pgvector` (for example, `docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 pgvector/pgvector:pg17`).

## Supabase Migration Rules

1. **Never rewrite historical migrations** (`202612180001_catalog.sql` through `202612180009_catalog_read_rpc.sql`). Always add a new forward migration with a strictly higher 12-digit prefix (`YYYYMMDDNNNN_<slug>.sql`).
2. **Preserve `service_role` boundaries:** Every new or replaced SQL function/RPC must revoke privileges from `public, anon, authenticated` and grant `EXECUTE` only to `service_role`. Never grant `study` schema tables or `study_batch` to `public`, `anon`, or `authenticated`.
3. **Keep `supabase/config.toml` valid** and keep `verify:ai-exam` guardrails intact.

## CI/CD Workflows & Required Secrets

- **CI (`.github/workflows/supabase-migrations-ci.yml`)**: Runs on every `pull_request` and `push` to `main`. Executes `npm run verify:migrations` and replays all migrations against `pgvector/pgvector:pg17`.
- **CD (`.github/workflows/supabase-migrations-cd.yml`)**: Runs on `push` to `main` touching `supabase/migrations/**` or `supabase/config.toml`, and via manual `workflow_dispatch`.
  1. `preview-migrations`: Runs `npm run verify:migrations`, `supabase link`, and `supabase db push --dry-run`.
  2. `push-migrations`: Requires GitHub `production` environment approval before running `supabase db push`.
  3. `deploy-worker`: Runs `npm ci`, `npm run build`, and `npx wrangler deploy` only after `push-migrations` succeeds so schema changes always lead Worker code.
- **Required GitHub Actions secrets:**
  - `SUPABASE_ACCESS_TOKEN`
  - `SUPABASE_DB_PASSWORD`
  - `SUPABASE_PROJECT_REF` (production ref: `yeixenfglbqgzbyxfsoe`)
  - `CLOUDFLARE_API_TOKEN`
  - `CLOUDFLARE_ACCOUNT_ID`
  - Never commit credentials or expose `SUPABASE_SECRET_KEY` in workflows or client code.
