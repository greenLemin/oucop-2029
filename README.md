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

Cloudflare binds `COURSE_PDFS` to the private bucket `course-pdfs`. Preserve dashboard variables with `keep_vars`. Keep credentials in Worker secrets and a gitignored, owner-readable `.dev.vars` for local work. Never expose the secret key to the browser.

| Name | Setting |
| --- | --- |
| SUPABASE_URL | https://yeixenfglbqgzbyxfsoe.supabase.co |
| SUPABASE_PUBLISHABLE_KEY | Project publishable key |
| SUPABASE_SECRET_KEY | Project secret key, server only |
| FINALS_GUEST_SIGNING_KEY | Independent random secret, 32 bytes |
| FINALS_RATE_LIMIT_KEY | Separate random secret, 32 bytes |
| OU_LITELLM_API_KEY | OU secret |
| OU_LITELLM_BASE_URL | https://litellm.lib.ou.edu/v1 |
| FINALS_EMBEDDING_ENDPOINT | https://litellm.lib.ou.edu/v1/embeddings |
| FINALS_EMBEDDING_MODEL | Qwen3 VL Embedding 8B |
| FINALS_EMBEDDING_DIMENSIONS | 512 |
| FINALS_AI_ALTERNATE_ENABLED | false |
| FINALS_LIVE_AI | true |
| FINALS_MAINTENANCE | false |
| FINALS_PRIVATE_CHAT | true |
| FINALS_QUESTION_REPORT_AUTO | true |
| FINALS_STORAGE_GC_DRY_RUN | Optional; set `true` to log storage GC candidate counts without mutating R2 or Postgres |

The production sign-in redirect is `https://oucop-2029.app/signin`. Verify the active Cloudflare build triggers before publishing and keep uncoordinated Cloudflare Builds auto-deploy on `main` disabled (or paused during schema releases) so production Worker deployments run through `.github/workflows/supabase-migrations-cd.yml` only after pending Supabase migrations succeed. At the parity review there was no automatic build on push. For manual version rollouts, run `npx wrangler versions upload --keep-vars` from the verified build and test the returned URL. Record the previous live version and traffic split. Use `npx wrangler versions deploy VERSION_ID@100% --yes` with the tested ID and confirm the custom domain and live version. For recovery, promote the previous compatible version and retain new study records. Version promotion leaves routes and schedules separate. Review storage cleanup in dry-run mode before enabling the two schedules in wrangler.jsonc.

Guests keep progress in browser storage. Sign-in uses verified Supabase email accounts and secure HttpOnly cookies. To grant administration, verify the intended account UUID and set `app_metadata.oucop_admin` to boolean true via the trusted Supabase Admin API. User-editable metadata cannot grant access. Private Chat requires that role and the private Chat flag. Maintenance remains closed.

## Data operations

Supabase schema changes are tracked as forward-only SQL files in `supabase/migrations/` (`YYYYMMDDNNNN_<slug>.sql`). Never rewrite historical migrations. Keep the `study` schema private. The privileged `study_batch` RPC executes server-defined PostgreSQL statements with separate bound parameters. Never accept a SQL statement from client input or grant this function (or any other RPC) to `public`, `anon`, or `authenticated` roles. The historical SQLite migrations are reference material.

### Automated migration CI/CD and local verification

1. **Static migration lint (local and CI, no Docker required):**
   ```sh
   npm run verify:migrations
   ```
   Also runs inside `npm run verify:ai-exam`. Enforces `^\d{12}_[a-z0-9_]+\.sql$`, unique strictly increasing 12-digit prefixes, non-empty SQL, and `service_role`-only RPC grants.
2. **Sequential PostgreSQL 17 + `pgvector` replay (same script used by CI):**
   ```sh
   DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/postgres" npm run verify:migrations:replay
   ```
   Or directly via `DATABASE_URL=... bash scripts/replay-supabase-migrations.sh`. Bootstraps the `extensions` schema and `anon`, `authenticated`, and `service_role` roles, then replays every file in `supabase/migrations/` in sorted order.
3. **CI (`.github/workflows/supabase-migrations-ci.yml`):** Runs on every pull request and push to `main`. Executes `npm run verify:migrations` and replays all migrations against a `pgvector/pgvector:pg17` service container.
4. **Gated production CD (`.github/workflows/supabase-migrations-cd.yml`):** Triggers on pushes to `main` touching `supabase/migrations/**` or `supabase/config.toml`, and via manual `workflow_dispatch`:
   - `preview-migrations`: Runs `npm run verify:migrations`, `supabase link`, and `supabase db push --dry-run`.
   - `push-migrations`: Pauses for approval in the GitHub `production` environment, then applies pending migrations with `supabase db push`.
   - `deploy-worker`: Runs `npm ci`, `npm run build`, and `npx wrangler deploy` only after `push-migrations` succeeds, ensuring database schema changes always lead Worker code.

Configure these GitHub Actions secrets for `.github/workflows/supabase-migrations-cd.yml` (never commit credentials or expose `SUPABASE_SECRET_KEY`):

| GitHub Actions Secret | Purpose |
| --- | --- |
| `SUPABASE_ACCESS_TOKEN` | Personal access token for `supabase link` / `supabase db push` |
| `SUPABASE_DB_PASSWORD` | PostgreSQL database password for project `yeixenfglbqgzbyxfsoe` |
| `SUPABASE_PROJECT_REF` | Supabase project ref (`yeixenfglbqgzbyxfsoe`) |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token for gated `wrangler deploy` |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID for gated `wrangler deploy` |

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
