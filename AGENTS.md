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

- Runs on every `pull_request` and `push` to `main`. Executes `npm run verify:migrations`, `npm run verify:migrations:test`, replays all migrations against `pgvector/pgvector:pg17`, and runs `npm run verify:schema-parity` (via `bash scripts/verify-replayed-schema-parity.sh`) against the replayed PostgreSQL 17 database.
- CI is an offline verification gate only. It does not apply migrations to production or deploy the Cloudflare Worker, and it requires no Supabase or Cloudflare deployment secrets.

### Production Deploy & Schema Parity Gate (`.github/workflows/production-deploy.yml`)

- Triggers on pushes to `main` touching `supabase/migrations/**`, `r2-lifecycle.json`, `wrangler.jsonc`, application/Worker code, or live verification scripts, and on manual `workflow_dispatch` (with `dry_run_only`, `deploy_worker`, `run_live_ai_verification`, and `promote_builder_canary` inputs), using non-canceling concurrency (`production-deploy`).
- Runs offline migration lint, unit tests, and ephemeral PostgreSQL 17 + `pgvector` replay before requesting `production` GitHub Environment approval.
- Inside the protected `production` GitHub Environment, runs a `--dry-run --include-all` plan against `SUPABASE_PROJECT_REF`, applies pending migrations with `--include-all`, reloads the PostgREST schema cache (`NOTIFY pgrst, 'reload schema'`), verifies live schema parity via `npm run verify:schema-parity`, and only then allows R2 lifecycle enforcement (`npm run r2:lifecycle:apply` + `npm run verify:r2-lifecycle -- --live`), Cloudflare Worker build, version upload (`--keep-vars`), promotion (`@100%`), read-only `npm run verify:production`, and live AI & parity verification (`npm run verify:production:live`).
- Required `production` GitHub Environment secrets: `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, `SUPABASE_PROJECT_REF`, optional `SUPABASE_DB_URL` (recommended session pooler URI for IPv4 runners), `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and optional canary/Supabase auth secrets (`CANARY_EMAIL` + `CANARY_PASSWORD`, or `SUPABASE_URL` + `SUPABASE_SECRET_KEY`) for authenticated live AI checks.
- Offline self-tests: `npm run verify:schema-parity:test` and `npm run verify:production:live:test` (both included in `npm run verify:ai-exam`).

## Branch Protection & Required Status Checks (`main`)

GitHub repository ruleset `29886711` ("Copilot review for default branch") enforces strict branch currency (`strict_required_status_checks_policy: true`) and requires all four status checks below to pass on an up-to-date branch before merging into `main`:

1. `Static & domain checks` (`.github/workflows/ci.yml`, job `checks`)
2. `Build & Worker checks` (`.github/workflows/ci.yml`, job `build`)
3. `Lint and replay migrations (PostgreSQL 17 + pgvector)` (`.github/workflows/supabase-migrations-ci.yml`, job `verify-migrations`)
4. `npm-audit` (`.github/workflows/dependency-audit.yml`, job `npm-audit`) — triggers on every PR targeting `main`, runs `npm run verify:audit` (`npm audit --audit-level=high`) when `package.json` or `package-lock.json` changes (as well as on `push`, `schedule`, and `workflow_dispatch`), and exits cleanly with `success` without external registry calls on non-dependency PRs.

### Keeping Ruleset `29886711` Synchronized

- **Never rename** any of the four workflow job names above (or their `name:` fields) without also updating GitHub ruleset `29886711`; otherwise GitHub will wait indefinitely on the old status check name and block merges.
- **Offline parity check and self-tests** (both included in `npm run verify:ai-exam` and `.github/workflows/ci.yml` — zero network calls or tokens):
  ```sh
  npm run verify:branch-protection -- --offline
  npm run verify:branch-protection:test
  ```
- **Live ruleset verification** (compares live GitHub ruleset `29886711` against the canonical four checks, `strict_required_status_checks_policy: true`, `do_not_enforce_on_create: false`, and GitHub Actions `integration_id: 15368`):
  ```sh
  BRANCH_PROTECTION_AUDIT_TOKEN="<token>" npm run verify:branch-protection
  ```
  - **Required token scope:** Reading repository rulesets requires a fine-grained PAT or GitHub App token with **`Repository administration: Read`** permission (passed via `BRANCH_PROTECTION_AUDIT_TOKEN`, `GH_TOKEN`, or `gh auth login`). The default GitHub Actions `GITHUB_TOKEN` cannot read repository rulesets.
  - `.github/workflows/branch-protection-audit.yml` runs on a daily schedule (`0 14 * * *`) and via `workflow_dispatch`; it always runs `--offline` and then runs the live ruleset check, failing closed (exit `1`) when the `BRANCH_PROTECTION_AUDIT_TOKEN` repository secret is missing or invalid. Do **not** add `branch-protection-audit.yml` to `required_status_checks`.
- **Applying ruleset `29886711` updates** requires repository admin permissions (`Repository administration: Read and write`) and cannot be applied by git commits alone. Apply changes through the GitHub UI (**Settings → Rules → Rulesets → Copilot review for default branch**, `https://github.com/greenLemin/oucop-2029/rules/29886711`) or via the following read-modify-write `gh api` command (which preserves existing `pull_request` rule parameters, `required_approving_review_count`, merge methods, `bypass_actors`, and `~DEFAULT_BRANCH` targeting):
  ```sh
  gh api /repos/greenLemin/oucop-2029/rulesets/29886711 \
    | jq '{
        name,
        target,
        enforcement: "active",
        bypass_actors,
        conditions,
        rules: (
          [(.rules // [])[] | select(.type != "required_status_checks")] + [{
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: true,
              do_not_enforce_on_create: false,
              required_status_checks: [
                { context: "Static & domain checks", integration_id: 15368 },
                { context: "Build & Worker checks", integration_id: 15368 },
                { context: "Lint and replay migrations (PostgreSQL 17 + pgvector)", integration_id: 15368 },
                { context: "npm-audit", integration_id: 15368 }
              ]
            }
          }]
        )
      }' \
    | gh api -X PUT /repos/greenLemin/oucop-2029/rulesets/29886711 --input -
  ```
  After applying the update, confirm with `npm run verify:branch-protection`.

## Verify runner

`npm run verify:ai-exam` runs `node scripts/run-verify.mjs`, executing static checks, offline verifiers, the production build, and dist-dependent checks in phases with bounded concurrency, per-check 3-minute timeout (`--timeout=<ms>` or `VERIFY_CHECK_TIMEOUT_MS` override), and stage flags (`--stage=static|offline|build|dist`). `verify:static`, `verify:offline`, and `verify:dist` wrap the corresponding stages; `verify:ci-parity` ensures every runner check is covered by `.github/workflows/ci.yml` and guards disk `scripts/verify-*.{ts,mjs}` files against `ALL_VERIFY_CHECKS` / `NON_OFFLINE_VERIFY_SCRIPTS`.

### Deterministic Offline Verification Rule

Because `scripts/run-verify.mjs` executes up to four Node processes in parallel on shared CI runners, offline verification scripts (`OFFLINE_CHECKS`) must **never** assert wall-clock `performance.now()` budgets or rely on real `setTimeout`/`setInterval` timing races:

- Use deterministic fake clocks (stubbing `setTimeout`, `clearTimeout`, and `AbortSignal.timeout`, as in `scripts/verify-question-report-polling.ts` and `scripts/verify-supabase-timeouts.ts`) for timeout, backoff, and cleanup-deadline tests.
- Use deferred Promise barriers (always settled/aborted in `finally` blocks) and synchronous stub-entry aborts to verify concurrency overlap, cancellation, and background `waitUntil` handoff.
- Use structural invariants (exact output, ordering, deduplication, call/lifecycle counts, or spy hooks such as `globalThis.scheduler.yield`) rather than latency micro-benchmarks.
- Keep any real-timer or wall-clock latency measurements behind an opt-in `--benchmark-only` CLI flag so they do not gate CI.
