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
