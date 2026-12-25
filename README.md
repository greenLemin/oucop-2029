# OUCOP 2029

[Production](https://oucop-2029.app) · [Supabase project](https://supabase.com/dashboard/project/yeixenfglbqgzbyxfsoe)

The original P2 Finals Launcher remains independent. This project uses Vinext on Cloudflare Workers, R2 for files and Supabase for Auth, PostgreSQL and hybrid search. Existing Sites identities, personal progress and private chats were excluded.

## Build and test

The release suite runs on Node 24. Run `npm ci`, then `npm run verify:ai-exam` for the build, catalog, question, size, TypeScript, lint and deployment dry-run checks. Vite and the Cloudflare plugin create `dist/server/index.js`, `dist/client` and the Wrangler deployment configuration. Run `npm run dev` with local bindings for development. Local R2 starts empty.

`npm run verify:preview` exercises live services. It downloads and hashes all PDFs, creates and removes a temporary account, tests guest import and signed-in study, probes the embedding provider and generates a small guest exam per course. OU calls consume quota. Use the version URL directly when testing a release candidate. The migration preview alias may point at an older build.

Run `npm run verify:production` for read-only checks of production PDFs, course availability, all exam versions and drill pools. The following tests create temporary accounts or guest records and use live AI quota. Set `ORIGIN` to the OUCOP version URL or production origin without a trailing slash.

```sh
node --env-file=.dev.vars scripts/migration/verify.mjs "$ORIGIN" --ai --embedding
node scripts/migration/guest.mjs "$ORIGIN"
```

## Runtime settings

Cloudflare binds `COURSE_PDFS` to `course-pdfs` in production (with `preview_bucket_name: "course-pdfs-preview"`) and binds `CF_VERSION_METADATA` via `version_metadata` for release tracking and rollbacks. Non-secret default runtime settings are version-controlled under `vars` in `wrangler.jsonc` while `keep_vars: true` preserves dashboard overrides. Keep the five secret/key credentials exclusively in Cloudflare Worker secrets and a gitignored, owner-readable `.dev.vars` for local work (`vite.config.ts` strips `.dev.vars` from build output). Never commit secrets or Cloudflare API tokens to `wrangler.jsonc` or git history, and never expose secret keys to the browser.

| Name | Source | Setting |
| --- | --- | --- |
| SUPABASE_URL | `wrangler.jsonc` `vars` | https://yeixenfglbqgzbyxfsoe.supabase.co |
| SUPABASE_PUBLISHABLE_KEY | Worker secret / `.dev.vars` | Project publishable key |
| SUPABASE_SECRET_KEY | Worker secret / `.dev.vars` | Project secret key, server only |
| FINALS_GUEST_SIGNING_KEY | Worker secret / `.dev.vars` | Independent random secret, 32 bytes |
| FINALS_RATE_LIMIT_KEY | Worker secret / `.dev.vars` | Separate random secret, 32 bytes |
| OU_LITELLM_API_KEY | Worker secret / `.dev.vars` | OU secret |
| OU_LITELLM_BASE_URL | `wrangler.jsonc` `vars` | https://litellm.lib.ou.edu/v1 |
| FINALS_EMBEDDING_ENDPOINT | `wrangler.jsonc` `vars` | https://litellm.lib.ou.edu/v1/embeddings |
| FINALS_EMBEDDING_MODEL | `wrangler.jsonc` `vars` | Qwen3 VL Embedding 8B |
| FINALS_EMBEDDING_DIMENSIONS | `wrangler.jsonc` `vars` | 512 |
| FINALS_AI_ALTERNATE_ENABLED | `wrangler.jsonc` `vars` | false |
| FINALS_LIVE_AI | `wrangler.jsonc` `vars` | true |
| FINALS_MAINTENANCE | `wrangler.jsonc` `vars` | false |
| FINALS_PRIVATE_CHAT | `wrangler.jsonc` `vars` | true |
| FINALS_QUESTION_REPORT_AUTO | `wrangler.jsonc` `vars` | true |
| FINALS_STORAGE_GC_DRY_RUN | `env.preview` `vars` (`true`) / optional prod override | Set `true` to log storage GC candidate counts without mutating R2 or Postgres |

### Preview environment isolation

Create the isolated preview R2 bucket once before uploading preview builds:

```sh
npx wrangler r2 bucket create course-pdfs-preview
```

`wrangler.jsonc` defines an explicit `env.preview` block that binds `COURSE_PDFS` exclusively to `course-pdfs-preview`, sets `FINALS_STORAGE_GC_DRY_RUN` to `"true"`, and disables scheduled crons (`"triggers": { "crons": [] }`) so preview deployments cannot mutate production PDFs or execute destructive storage garbage collection. To build and upload an isolated preview version locally:

```sh
npm run deploy:preview
```

### Automated versioned CD and rollback

Production releases are managed by `.github/workflows/deploy-worker.yml` on pushes to `main` and `workflow_dispatch`:

1. **Build, Verify, Attest, and Upload Version**: Runs `npm ci`, `npm run verify:ai-exam`, and `npm run build`, writes `SHA256SUMS.txt` for `dist/server/index.js` and `dist/server/wrangler.json`, generates a signed build provenance attestation (`actions/attest-build-provenance`), archives the release bundle under a run-unique artifact name, and uploads a candidate Worker version via `npm run deploy:version`.
2. **Smoke Check Preview Version**: Probes core routes (`/`, `/signin`, `/courses/pharmacy-practice-iii`) on the uploaded version preview URL before unlocking promotion.
3. **Promote Version to Production**: Pauses at the GitHub `production` Environment approval gate (configure required reviewers in repository Settings → Environments → `production`), verifies `SHA256SUMS.txt`, and promotes the exact tested version ID (`wrangler versions deploy <version-id>@100 --yes`).

Configure these repository secrets in GitHub before enabling the workflow:

- `CLOUDFLARE_API_TOKEN` (scoped with Workers Scripts Edit and Account Settings Read)
- `CLOUDFLARE_ACCOUNT_ID`

Local versioned release and rollback commands (after `npm run build`):

```sh
npm run deploy:version
npm run deploy:promote -- <version-id>@100 --yes
npm run deploy:rollback -- <prior-version-id> --yes --message "Revert regression"
```

Operators can inspect the active Worker version via `CF_VERSION_METADATA` or `npx wrangler versions list --config dist/server/wrangler.json`, record the previous live version and traffic split before promotion, and confirm the custom domain and live version after promotion. For recovery, promote the previous compatible version (or dispatch `Deploy Cloudflare Worker` with `promote_version_id` set to the last known-good version UUID) while retaining new study records. Version promotion leaves routes and schedules separate. Review storage cleanup in dry-run mode before enabling the two schedules in `wrangler.jsonc`.

### Cloudflare Builds cutover

Verify the active Cloudflare build triggers before publishing (at the parity review there was no automatic build on push). If automatic Cloudflare Builds deployments on `main` are enabled, do **not** disable them until `.github/workflows/deploy-worker.yml` completes a verified end-to-end run (upload, preview smoke check, `production` Environment approval, and production promotion). Once verified, ensure automatic `main`-branch deploys in Cloudflare Builds remain disabled so GitHub Actions is the sole production deployment path. The production sign-in redirect is `https://oucop-2029.app/signin`; set the Supabase Auth site URL and exact allowed sign-in redirect to the production origin and its `/signin` path at cutover, keeping preview redirects only while in use.

Guests keep progress in browser storage. Sign-in uses verified Supabase email accounts and secure HttpOnly cookies. To grant administration, verify the intended account UUID and set `app_metadata.oucop_admin` to boolean true via the trusted Supabase Admin API. User-editable metadata cannot grant access. Private Chat requires that role and the private Chat flag. Maintenance remains closed.

## Data operations

The initial database is populated. Apply the SQL files in `supabase/migrations` in order only on a fresh project. The historical SQLite migrations are reference material. Keep the study schema private. The privileged study_batch RPC executes server-defined PostgreSQL statements with separate bound parameters. Never accept a SQL statement from client input or grant this function to public, anon or authenticated roles.

For a fresh import, set `P2_EXPORT` to the original outputs directory containing the upchecks and final-mock-release exports. Retain the sibling public/finals/editions directory. Run these from the checkout root with Wrangler authenticated. The OCR step requires PyMuPDF and Tesseract with English data.

```sh
npx tsx scripts/migration/collect.ts
python3 scripts/migration/ocr.py
python3 scripts/migration/upload.py
node --env-file=.dev.vars scripts/migration/seed.mjs
node --env-file=.dev.vars scripts/migration/embed.mjs
```

The import scripts target this catalog snapshot. For a different catalog, review OCR decisions and start with fresh staging and chunk IDs. Reusing IDs for changed text can misalign existing embeddings. The admin corpus replacement transaction invalidates changed course vectors. Rerun embedding generation after replacement.

## Database updates

For the existing project, compare the remote migration names and definitions with the SQL files before applying missing changes. The parity release applied 006 through 009 for search filtering, AI admission and study operations, storage cleanup indexing, and catalog reads. Four noncontent chunks were excluded. All 9,433 remaining chunks had embeddings when verified.

## Historical migration results

Cloudflare build 051aba19-cc06-42ec-b30a-78bb93e7c6e1 compiled successfully. Its deploy failed with error 10181 because DB referenced 00000000-0000-4000-8000-000000000000. The new deployment configuration removes D1 and uses the correct Worker and R2 names.

Preview version `7e3bc20e-0249-4867-9c44-4b7f1f1e50c3` passed live PDF downloads, authentication, session refresh, sign-out, duplicate guest import, saved exam resume, submission, grading, review and role checks. The Qwen probe passed in the application after a standalone indexing probe received an HTML 403. Bulk vectors were generated locally through the OU endpoint. One-question guest generation reached ready across all six courses during migration testing. The broad Health Module test was still drafting after six steps. Single-lecture generation completed. Long all-lecture completion, delivery of signup email, and class-wide concurrency remain unverified.

All 202 PDFs totaling 187,118,791 bytes passed SHA-256 checks after remote upload and again through the preview viewer routes. R2 keys follow `finals/{course}/{documentId}/{sha256}.pdf` with zero database mismatches. OCR supplemented 56 low-text pages. One image-only photo slide remains without searchable text, Pharmacy Practice III lecture 4 page 23. All 5,741 physical page records are present. The 9,437 text chunks have 512-dimensional half-precision embeddings.

The database measured 94,975,667 bytes at verification. Operational rows include test diagnostics and expiring rate and guest records. Temporary test users were removed.

### Public RPCs and search

- `hybrid_search` combines halfvec cosine HNSW and full-page GIN text search through reciprocal rank fusion. Results carry the source document ID and physical page.
- `save_embeddings` writes missing vectors in batches.
- `replace_corpus` verifies the manifest and atomically replaces the course pages and chunks.
- `study_batch` runs study operations atomically. The private `study.chat_search` view unifies message and attachment text.

### Table counts at verification

| Table | Rows |
| --- | ---: |
| `public.chunks` | 9437 |
| `public.courses` | 6 |
| `public.documents` | 202 |
| `public.drills` | 551 |
| `public.objectives` | 242 |
| `public.pages` | 5741 |
| `public.practice_exams` | 55 |
| `public.practice_questions` | 2590 |
| `study.attempts` | 0 |
| `study.chat_attachment_chunks` | 0 |
| `study.chat_attachments` | 0 |
| `study.chat_capabilities` | 1 |
| `study.chat_checkpoints` | 0 |
| `study.chat_history_vectors` | 0 |
| `study.chat_message_reasoning` | 0 |
| `study.chat_messages` | 0 |
| `study.chat_quiz_attempts` | 0 |
| `study.chat_quizzes` | 0 |
| `study.chat_runs` | 0 |
| `study.chat_skills` | 0 |
| `study.chat_threads` | 0 |
| `study.chat_upload_parts` | 0 |
| `study.chat_upload_sessions` | 0 |
| `study.chat_vector_shards` | 0 |
| `study.explanation_quota` | 0 |
| `study.finals_ai_active` | 0 |
| `study.finals_ai_admissions` | 18 |
| `study.finals_ai_calls` | 25 |
| `study.finals_attempts` | 0 |
| `study.finals_builder_canaries` | 1 |
| `study.finals_chats` | 0 |
| `study.finals_custom_exams` | 0 |
| `study.finals_guest_steps` | 11 |
| `study.finals_question_corrections` | 0 |
| `study.finals_question_reports` | 0 |
| `study.finals_report_proposals` | 0 |
| `study.finals_report_snapshots` | 0 |
| `study.finals_review_state` | 0 |
| `study.finals_study_items` | 0 |
| `study.guided_quota` | 0 |
| `study.guided_sessions` | 0 |
| `study.study_artifacts` | 0 |
