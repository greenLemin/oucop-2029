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

CI runs two jobs in parallel on `ubuntu-latest` (Node version from `.nvmrc`) for every pull request targeting `main` and every push to `main`. The two jobs split the commands from `npm run verify:ai-exam`; `npm run verify:ci-parity` fails CI if `verify:ai-exam` contains a command the workflow does not cover.

### `checks` job (static & domain invariants — no `dist/` required)

```sh
npm run verify:ci-parity
npx tsc --noEmit
npm run lint
npm run verify:contrast
npm run verify:citation-drawer
npm run verify:final-sync
npm run verify:exam-queue
npm run verify:pda
npm run verify:exam-builder
npm run verify:guest-practice
npm run verify:guest-token-security
npm run verify:study
npm run verify:catalog-loaders
npm run verify:chat-runs
npm run verify:chat-ui
npm run verify:chat-memoization
npm run verify:chat-security-headers
npm run verify:storage-gc
npm run verify:ai-admission-sql
npm run verify:course-indexes
npm run verify:migrations
npm run verify:dual-fts
npm run verify:corpus-snapshots
npm run verify:narrow-corpus
npm run verify:chat-subrequests
npm run verify:unit
npx tsx scripts/verify-provider-transport.ts
npm run verify:smoke-config
npm run verify:office-extract
npm run verify:review-batching
npm run verify:chat-retrieval-concurrency
npm run verify:hmac-secrets
```

### `build` job (production build & Worker checks — requires `dist/`)

```sh
npm run build
npm run verify:worker-size
npm run verify:waituntil-cleanup
npm run verify:body-caps
npm run verify:guest-chat-quotas
npm run verify:signout
npx wrangler deploy --dry-run
```

`npm run verify:worker-size` enforces the 2.0 MiB Worker gzip cap (`scripts/verify-worker-size.mjs`) and SSR bundle invariants against `dist/server/`.

## Dependency Audit (`.github/workflows/dependency-audit.yml`)

Run the high-severity dependency audit locally whenever updating `package.json` or `package-lock.json`:

```sh
npm run verify:audit
```

`npm run verify:audit` executes `npm audit --audit-level=high` (covering all dependencies, including `devDependencies` bundled into the Worker). `.github/workflows/dependency-audit.yml` runs the same command on pull requests touching `package.json` or `package-lock.json`, pushes to `main`, and a weekly schedule using the Node version from `.nvmrc`.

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

## Branch Protection & Required Status Checks (`main`)

GitHub repository ruleset `29886711` ("Copilot review for default branch") enforces strict branch currency (`strict_required_status_checks_policy: true`) and requires all four status checks below to pass on an up-to-date branch before merging into `main`:

1. `Static & domain checks` (`.github/workflows/ci.yml`, job `checks`)
2. `Build & Worker checks` (`.github/workflows/ci.yml`, job `build`)
3. `Lint and replay migrations (PostgreSQL 17 + pgvector)` (`.github/workflows/supabase-migrations-ci.yml`, job `verify-migrations`)
4. `npm-audit` (`.github/workflows/dependency-audit.yml`, job `npm-audit`) — triggers on every PR targeting `main`, runs `npm run verify:audit` (`npm audit --audit-level=high`) when `package.json` or `package-lock.json` changes (as well as on `push`, `schedule`, and `workflow_dispatch`), and exits cleanly with `success` without external registry calls on non-dependency PRs.

### Keeping Ruleset `29886711` Synchronized

- **Never rename** any of the four workflow job names above (or their `name:` fields) without also updating GitHub ruleset `29886711`; otherwise GitHub will wait indefinitely on the old status check name and block merges.
- Updating ruleset `29886711` requires repository admin permissions and cannot be applied by git commits alone. Apply changes through the GitHub UI (**Settings → Rules → Rulesets → Copilot review for default branch**, `https://github.com/greenLemin/oucop-2029/rules/29886711`) or via the GitHub REST API (`PUT /repos/greenLemin/oucop-2029/rulesets/29886711`).

## Verify runner

`npm run verify:ai-exam` runs `node scripts/run-verify.mjs`, executing static checks, offline verifiers, the production build, and dist-dependent checks in phases with bounded concurrency, per-check 15-minute timeout (`VERIFY_CHECK_TIMEOUT_MS` override), and stage flags (`--stage=static|offline|build|dist`). `verify:static`, `verify:offline`, and `verify:dist` wrap the corresponding stages; `verify:ci-parity` ensures every runner check is covered by `.github/workflows/ci.yml`.
