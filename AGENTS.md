# AGENTS.md

## Environment and Bootstrap

- **Node.js**: Use Node 22 LTS (`.nvmrc` pins major `22`; CI reads `.nvmrc`). Verification scripts (`verify:chat-memoization`, `verify:office-extract`, etc.) require Node 22.18+ for `node:module` `registerHooks` load-hook behavior and default TypeScript type-stripping in Worker threads.
- **Install dependencies**: Run `npm ci` to install exact lockfile versions before running any checks or builds.

## Local Verification Gate

Run the full offline release gate locally before pushing changes:

```sh
npm run verify:ai-exam
```

All checks in `verify:ai-exam` and in `.github/workflows/ci.yml` run completely offline — no Cloudflare API tokens, Supabase secrets, `.dev.vars`, or live OU network calls are required.

`npm run verify:preview` exercises live Cloudflare/Supabase/OU services (and consumes OU API quota); it is excluded from CI.

## CI Workflow Commands (`.github/workflows/ci.yml`)

CI runs two jobs in parallel on `ubuntu-latest` (Node version from `.nvmrc`) for every pull request targeting `main` and every push to `main`. Both jobs delegate to the staged parallel runner in `scripts/run-verify.mjs` (`STATIC_CHECKS`, `OFFLINE_CHECKS`, `BUILD_CHECKS`, and `DIST_CHECKS`), which is the single canonical list of offline verification checks. `npm run verify:ci-parity` fails CI if `verify:ai-exam` contains a command the workflow does not cover.

### `checks` job (static & domain invariants — no `dist/` required)

```sh
npm run verify:ci-parity
npm run verify:static
npm run verify:offline
```

### `build` job (production build & Worker checks — requires `dist/`)

```sh
npm run build
npm run verify:dist
```

See `scripts/run-verify.mjs` for the exact suite lists in each stage. As part of `verify:dist`, `npm run verify:worker-size` enforces the 2.0 MiB Worker gzip cap (`scripts/verify-worker-size.mjs`) and SSR bundle invariants against `dist/server/`.

## Supabase Migration Verification & Rules

- **Static migration validation (no Docker required):**
  ```sh
  npm run verify:migrations
  ```
  Validates every file in `supabase/migrations/` for:
  - Filename format `^\d{12}_[a-z0-9_]+\.sql$`
  - Unique, strictly increasing 12-digit numeric prefixes
  - Non-empty executable SQL
  - `service_role`-only RPC boundaries per function overload (`REVOKE ALL ON FUNCTION ... FROM public, anon, authenticated` and `GRANT EXECUTE ON FUNCTION ... TO service_role`)
  - No broad `GRANT ... ON ALL FUNCTIONS`, `ALTER DEFAULT PRIVILEGES`, or DDL/DCL hidden inside DO or dollar-quoted blocks

- **Offline migration linter self-tests:**
  ```sh
  npm run verify:migrations:test
  ```

- **Sequential PostgreSQL 17 + `pgvector` migration replay (same script used by CI):**
  ```sh
  DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/postgres" npm run verify:migrations:replay
  ```
  Or invoke the script directly:
  ```sh
  DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/postgres" bash scripts/replay-supabase-migrations.sh
  ```
  This bootstraps the `extensions` schema and `anon`, `authenticated`, and `service_role` roles, then replays every `supabase/migrations/*.sql` file in sorted order against PostgreSQL 17 with `pgvector` (for example, `docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 pgvector/pgvector:pg17`).

### Migration Authoring Rules

1. **Never rewrite historical migrations** already committed under `supabase/migrations/`. Always add a new forward migration with a strictly higher 12-digit prefix (`YYYYMMDDNNNN_<slug>.sql`).
2. **Preserve `service_role` boundaries:** Every new or replaced SQL function/RPC must revoke privileges from `public, anon, authenticated` and grant `EXECUTE` only to `service_role`. Never grant `study` schema tables or `study_batch` to `public`, `anon`, or `authenticated`.
3. **Keep `supabase/config.toml` valid** and keep `verify:ai-exam` guardrails intact.

### Migration CI Workflow (`.github/workflows/supabase-migrations-ci.yml`)

- Runs on every `pull_request` and `push` to `main`. Executes `npm run verify:migrations`, `npm run verify:migrations:test`, and replays all migrations against `pgvector/pgvector:pg17`.
- CI is an offline verification gate only. It does not apply migrations to production or deploy the Cloudflare Worker, and it requires no Supabase or Cloudflare deployment secrets. Applying production migrations and deploying the Worker remain manual operator steps.

## Verify runner

`npm run verify:ai-exam` runs `node scripts/run-verify.mjs`, executing static checks, offline verifiers, the production build, and dist-dependent checks in phases with bounded concurrency, per-check 15-minute timeout (`VERIFY_CHECK_TIMEOUT_MS` override), and stage flags (`--stage=static|offline|build|dist`). `verify:static`, `verify:offline`, and `verify:dist` wrap the corresponding stages; `verify:ci-parity` ensures every runner check is covered by `.github/workflows/ci.yml`.
