# AGENTS.md

Local verification and CI instructions for developers and coding agents working in `oucop-2029`.

## Environment and Bootstrap

- **Node.js**: Use Node 22 LTS (`.nvmrc` pins major `22`; CI reads `.nvmrc`; `package.json` `engines.node` requires `>=22.15.0`). Verification scripts (`verify:chat-memoization`, `verify:office-extract`, etc.) require Node 22.18+ for `node:module` `registerHooks` load-hook behavior and default TypeScript type-stripping in Worker threads.
- **Install dependencies**: Run `npm ci` to install exact lockfile versions before running any checks or builds.

## Local Verification Gate

Run the full 47-check offline release gate locally before pushing changes or opening a pull request:

```sh
npm run verify:ai-exam
```

All checks in `verify:ai-exam` and in `.github/workflows/ci.yml` run completely offline — no Cloudflare API tokens, Supabase secrets, `.dev.vars`, or live OU network calls are required. `npm run verify:preview` exercises live Cloudflare/Supabase/OU services (and consumes OU API quota); it is excluded from CI.

`npm run verify:ai-exam` invokes `node scripts/run-verify.mjs`, which runs all 47 checks across three phases using local package CLIs invoked through Node from `node_modules` (no shell):

1. **Phase 1 (Static and offline)** — Runs `tsc --noEmit` first for fast feedback, then `eslint . --ignore-pattern dist --ignore-pattern .next --max-warnings=0` and all 38 `dist/`-independent verification suites in a bounded-concurrency worker pool.
2. **Phase 2 (Build)** — Runs `vite build` once to produce `dist/server/` and `dist/client/`.
3. **Phase 3 (Build-artifact checks)** — Runs the 6 `dist/`-dependent checks (`verify:worker-size`, `verify:body-caps`, `verify:waituntil-cleanup`, `verify:guest-chat-quotas`, `verify:signout`, and `wrangler deploy --dry-run`) in parallel with bounded concurrency. Phase 3 is skipped automatically if Phase 2 fails.

Failures are isolated within each phase so all scheduled checks run to completion and a per-suite timing table plus buffered failure logs are printed at the end.

## Stage Sub-Scripts

Re-run only the domain you are editing:

| Command | Runner flag | What it runs |
| --- | --- | --- |
| `npm run verify:static` | `--stage=static` | `tsc --noEmit` and `eslint . --ignore-pattern dist --ignore-pattern .next --max-warnings=0` |
| `npm run verify:offline` | `--stage=offline` | All 38 `dist/`-independent verification scripts |
| `npm run verify:dist` | `--stage=dist` | All 6 `dist/`-dependent checks (requires an existing `dist/` build from `npm run build`) |

You can also run the build stage directly via `npm run build` or `node scripts/run-verify.mjs --stage=build`.

## Concurrency and Serial Debugging

By default, `scripts/run-verify.mjs` caps concurrency at `Math.min(os.availableParallelism(), 4)` (and caps Phase 3 at 3 to bound parallel Miniflare memory usage). Each check has a 15-minute timeout; override it with `VERIFY_CHECK_TIMEOUT_MS` (milliseconds).

Override concurrency with `VERIFY_CONCURRENCY` or `--concurrency=<n>`:

```sh
# Deterministic serial debugging
VERIFY_CONCURRENCY=1 npm run verify:ai-exam

# Explicit CLI concurrency override
node scripts/run-verify.mjs --stage=offline --concurrency=2
```

## CI Workflow Commands (`.github/workflows/ci.yml`)

CI runs two jobs in parallel on `ubuntu-latest` (Node version from `.nvmrc`) for every pull request targeting `main` and every push to `main`. The two jobs split the commands from `npm run verify:ai-exam` (`scripts/run-verify.mjs`); `npm run verify:ci-parity` fails CI if `verify:ai-exam` contains a command the workflow does not cover.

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

## Standalone `verify:*` Scripts

All standalone verification scripts invoke `node` or local `tsx` directly (no `npx` wrapper overhead):

### Offline (`dist/`-independent)
- `npm run verify:ci-parity`
- `npm run verify:contrast`
- `npm run verify:citation-drawer`
- `npm run verify:final-sync`
- `npm run verify:exam-queue`
- `npm run verify:pda`
- `npm run verify:exam-builder`
- `npm run verify:guest-practice`
- `npm run verify:guest-token-security`
- `npm run verify:study` (runs `verify-pk-finals`, `verify-public-health`, `verify-guest-merge`, `verify-guest-review-remap`, `verify-question-report-polling`, `verify-guest-step-store`, `verify-chat-upload-deletion`, `verify-study-sync`, and `verify-quiz-eligibility`)
- `npm run verify:study-sync`
- `npm run verify:quiz-eligibility`
- `npm run verify:catalog-loaders`
- `npm run verify:chat-runs`
- `npm run verify:chat-ui`
- `npm run verify:chat-memoization`
- `npm run verify:chat-security-headers`
- `npm run verify:storage-gc`
- `npm run verify:ai-admission-sql`
- `npm run verify:course-indexes`
- `npm run verify:dual-fts`
- `npm run verify:corpus-snapshots`
- `npm run verify:chat-subrequests`
- `npm run verify:chat-thread-detail`
- `npm run verify:unit` (runs `verify-answers`, `verify-question-report-polling`, `verify-guest-import`, `verify-finals-rag`, and `verify-quote-quality` with `scripts/cloudflare-workers-shim.mjs`)
- `npm run verify:quote-quality`
- `npm run verify:provider-transport`
- `npm run verify:smoke-config`
- `npm run verify:office-extract`
- `npm run verify:review-batching`
- `npm run verify:chat-retrieval-concurrency`

### Build-artifact (`dist/`-dependent; run `npm run build` first)
- `npm run verify:worker-size`
- `npm run verify:body-caps`
- `npm run verify:waituntil-cleanup`
- `npm run verify:guest-chat-quotas`
- `npm run verify:signout`

### Live / Preview (networked; not part of `verify:ai-exam`)
- `npm run verify:classmate`
- `npm run verify:chat`
- `npm run verify:preview`
- `npm run verify:production`
