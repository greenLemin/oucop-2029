# AGENTS.md — OUCOP 2029

Instructions for automated agents and contributors working in `oucop-2029`.

## Environment & Prerequisites

- **Node.js**: `>=22.13.0` (Node 22 LTS).
- **Package manager**: `npm` (`npm ci` for reproducible installs).
- **Cloudflare Worker runtime**: Built with Vite + Vinext + `@cloudflare/vite-plugin` (`1.37.1`) and deployed with Wrangler `4.92.0` using the generated `dist/server/wrangler.json`.

## Local Build & Verification Commands

Run these commands from the repository root before committing or opening a pull request:

```sh
# 1. Install dependencies cleanly
npm ci

# 2. Full verification suite (build, contrast, citation drawer, catalog/exam/chat/GC checks,
#    worker size cap, body caps, TypeScript check, ESLint, and wrangler deploy --dry-run)
npm run verify:ai-exam

# 3. Standalone build, typecheck, lint, and dry-run commands
npm run build
npx tsc --noEmit
npm run lint
npx wrangler deploy --dry-run
```

To verify the isolated preview build configuration locally without uploading:

```sh
CLOUDFLARE_ENV=preview npm run build
npx wrangler versions upload --config dist/server/wrangler.json --dry-run
```

## Versioned Release & Rollback Commands

All deployment scripts wrap Wrangler `4.92.0` against `dist/server/wrangler.json`:

- `npm run deploy:preview`: Builds with `CLOUDFLARE_ENV=preview` (targeting `course-pdfs-preview`, `FINALS_STORAGE_GC_DRY_RUN=true`, and `crons: []`) and runs `wrangler versions upload`.
- `npm run deploy:version`: Uploads a candidate Worker version from `dist/server/wrangler.json` (`wrangler versions upload --config dist/server/wrangler.json`).
- `npm run deploy:promote -- <version-id>@100 --yes`: Promotes a verified Worker version ID to 100% traffic (`wrangler versions deploy --config dist/server/wrangler.json`).
- `npm run deploy:rollback -- <prior-version-id> --yes`: Rolls back production traffic to a prior Worker version ID (`wrangler rollback --config dist/server/wrangler.json`).

### One-Time Infrastructure Setup

1. Create the preview R2 bucket:
   ```sh
   npx wrangler r2 bucket create course-pdfs-preview
   ```
2. Configure GitHub Actions secrets:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
3. Configure the GitHub `production` Environment with required reviewers so `.github/workflows/deploy-worker.yml` pauses before production promotion.

### Cloudflare Builds Cutover

Keep automatic Cloudflare Builds deployments on `main` enabled until `.github/workflows/deploy-worker.yml` completes a verified end-to-end promotion (build, `verify:ai-exam`, SHA-256 manifest, provenance attestation, preview upload, smoke check, `production` Environment approval, and promotion). Only disable automatic `main` deploys in Cloudflare Builds after that end-to-end verification succeeds.

## Guardrails & Security Rules

- **Never commit secrets**: `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `FINALS_GUEST_SIGNING_KEY`, `FINALS_RATE_LIMIT_KEY`, `OU_LITELLM_API_KEY`, and Cloudflare API tokens belong exclusively in Cloudflare Worker secrets, GitHub Actions secrets, or gitignored `.dev.vars`.
- **Preserve build hygiene**: Do not remove `exclude-local-credentials` in `vite.config.ts` or weaken any check in `npm run verify:ai-exam`.
- **Preview isolation**: Never point `env.preview` or `preview_bucket_name` at the production `course-pdfs` bucket, and keep `FINALS_STORAGE_GC_DRY_RUN` enabled with `crons: []` in `env.preview`.
- **Workflow security**: Pin all GitHub Actions to 40-character commit SHAs, enforce least-privilege top-level and per-job `permissions`, avoid `${{ ... }}` interpolation inside `run:` blocks, and include `github.run_id` and `github.run_attempt` in uploaded artifact names.
