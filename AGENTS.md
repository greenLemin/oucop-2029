# AGENTS.md

Repository verification and contributor guide for `oucop-2029`.

## Environment

- Requires **Node.js `>=22.13.0`** (see `engines.node` in `package.json`).
- Install dependencies with `npm ci`. This automatically runs the `prepare` script (`husky`) to install local Git hooks.

## Local verification commands

Run these commands from the repository root before opening or updating a pull request:

1. **Formatting check**
   ```sh
   npm run format:check
   ```
   To auto-format files with Prettier:
   ```sh
   npm run format
   ```
2. **Lint**
   ```sh
   npm run lint
   ```
3. **TypeScript typecheck**
   ```sh
   npx tsc --noEmit
   ```
4. **Full offline verification suite (build, domain checks, typecheck, lint, deploy dry-run)**
   ```sh
   npm run verify:ai-exam
   ```

## Pre-commit hook behavior

- `.husky/pre-commit` runs `npx lint-staged` in strict mode (`set -eu`). Any non-zero exit code blocks the commit.
- Checks are scoped to **staged files only** so commits stay fast and do not run `npm run build` or `npm run verify:ai-exam`:
  - `*.{ts,tsx,js,mjs}`: `eslint --max-warnings=0`
  - `*.{ts,tsx,js,mjs,json,md,css}`: `prettier --check`
- If a commit is blocked by formatting, run `npm run format`, re-stage the updated files, and retry the commit. Do not bypass hooks with `--no-verify`.

## Live-service warning (`npm run verify:preview`)

- **Do not run `npm run verify:preview` during routine local or automated PR verification.**
- `npm run verify:preview` exercises live Cloudflare Workers, R2, Supabase, and OU LiteLLM services: it downloads and hashes all PDFs, creates and removes a temporary account, tests guest import and signed-in study, probes the embedding provider, and generates a guest exam per course.
- OU LiteLLM calls consume live quota and require `.dev.vars` credentials.

## Code style & vendored files

- Formatting is governed by `.prettierrc.json` (double quotes, 2-space indentation, semicolons, LF line endings) and `.editorconfig`.
- Generated directories (`dist/`, `.next/`, `.vinext/`, `.wrangler/`, `.sites-runtime/`, `outputs/`, `public/guided-ocr/`, `work/`), `package-lock.json`, generated data/snapshots (`data/**`, `drizzle/meta/**`), and vendored files (`components/ui/**`, `hooks/use-mobile.ts`, `vendor/**`) are excluded from Prettier via `.prettierignore`.
- Keep all existing ESLint rules in `eslint.config.mjs` intact; do not weaken rules or disable checks for non-vendored code.
