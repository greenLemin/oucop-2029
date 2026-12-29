# OUCOP 2029

[Production](https://oucop-2029.app) · [Supabase project](https://supabase.com/dashboard/project/yeixenfglbqgzbyxfsoe)

The original P2 Finals Launcher remains independent. This project uses Vinext on Cloudflare Workers, R2 for files and Supabase for Auth, PostgreSQL and hybrid search. Existing Sites identities, personal progress and private chats were excluded.

## Build and test

Use Node 22 LTS (`.nvmrc` pins `22`). Run `npm ci`, then `npm run verify:unit` for the fast offline unit verification suites (`verify-answers`, `verify-question-report-polling`, `verify-guest-import`, `verify-finals-rag`, and `verify-quote-quality`) under the shared `scripts/cloudflare-workers-shim.mjs` preload hook, which uses `module.register()` async loader hooks. Run `npm run verify:ai-exam` for the full local release gate, which runs the build, `npm run verify:study`, `npm run verify:unit`, provider transport, catalog, question, size, TypeScript, lint and deployment dry-run checks, and `npm run verify:audit` to audit all dependencies (including bundled devDependencies) for high and critical advisories. Vite and the Cloudflare plugin create `dist/server/index.js`, `dist/client` and the Wrangler deployment configuration. Run `npm run dev` with local bindings for development. Local R2 starts empty.

`npm run verify:preview` exercises live services against a Cloudflare Workers preview URL (`https://*-oucop-2029.jacobalmeida200211.workers.dev`, defaulting to the migration preview). Pass a target deployment via `BASE_URL=<preview_url> npm run verify:preview` or `npm run verify:preview -- --base-url=<preview_url>` (`PREVIEW_URL` is also supported as a fallback). It downloads and hashes active course PDFs, creates and removes a temporary account, tests guest import and signed-in study, probes the embedding provider and generates a small guest exam per active course. OU calls consume quota. Use the version URL directly when testing a release candidate; the migration preview alias may point at an older build.

Run `npm run verify:production` for read-only checks of production PDFs, course availability, all exam versions and drill pools. For read-only production checks without creating accounts or spending AI quota, run `BASE_URL=https://oucop-2029.app npm run verify:classmate` or `npm run verify:classmate -- --base-url=https://oucop-2029.app`. Mutating scripts (`verify:chat` and `scripts/migration/guest.mjs`) reject `https://oucop-2029.app` and unknown hosts; they accept Cloudflare Workers preview URLs on the `jacobalmeida200211` account (or a local Worker on `http://127.0.0.1:<port>`). Set `INCLUDE_INACTIVE_COURSES=1` when building or running smoke scripts to include inactive courses (such as `public-health-policy`); an explicit inactive course filter without it fails with an error. Run `npm run verify:smoke-config` for the offline target allowlist and course manifest checks. The older Sites and D1 fixture scripts are historical and excluded from these commands.

The following tests create temporary accounts or guest records and use live AI quota. Set `ORIGIN` to an allowed OUCOP origin without a trailing slash.

```sh
node --env-file=.dev.vars scripts/migration/verify.mjs "$ORIGIN" --ai --embedding
node scripts/migration/guest.mjs "$ORIGIN"
```

## Runtime settings

Cloudflare binds `COURSE_PDFS` to the private bucket `course-pdfs`. Preserve dashboard variables with `keep_vars`. Keep credentials in Worker secrets and a gitignored, owner-readable `.dev.vars` for local work. Never expose the secret key to the browser.

Because `wrangler.jsonc` does not declare R2 bucket lifecycle rules, apply and verify the declarative 1-day `AbortIncompleteMultipartUpload` lifecycle policy in `r2-lifecycle.json` on `course-pdfs` as a storage backstop for uncommitted multipart uploads:

```sh
npm run r2:lifecycle:apply
npm run verify:r2-lifecycle -- --live
```

| Name | Setting |
| --- | --- |
| SUPABASE_URL | https://yeixenfglbqgzbyxfsoe.supabase.co |
| SUPABASE_PUBLISHABLE_KEY | Project publishable key |
| SUPABASE_SECRET_KEY | Project secret key, server only |
| FINALS_GUEST_SIGNING_KEY | Required independent random secret, 32 bytes (no fallback; guest signing fails closed with HTTP 503 when unset) |
| FINALS_GUEST_SIGNING_KEY_PREVIOUS | Optional previous 32-byte guest signing secret accepted during zero-downtime key rotation (verification only; new signatures always use `FINALS_GUEST_SIGNING_KEY`) |
| FINALS_RATE_LIMIT_KEY | Required separate random secret, 32 bytes (no fallback to `OU_LITELLM_API_KEY`; rate limiting fails closed with HTTP 503 when unset) |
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

On first rollout from builds that fell back to `OU_LITELLM_API_KEY` for guest HMACs, set `FINALS_GUEST_SIGNING_KEY` to the new dedicated secret and temporarily set `FINALS_GUEST_SIGNING_KEY_PREVIOUS` to the prior effective key (`OU_LITELLM_API_KEY`) to preserve existing guest cookies, build continuations, exam artifacts, and guest AI step rows during the grace window. Existing step rows migrate to the new key when accessed; remove `FINALS_GUEST_SIGNING_KEY_PREVIOUS` after the grace window. Later rotations follow the same two-key sequence.

The production sign-in redirect is `https://oucop-2029.app/signin`. Verify the active Cloudflare build triggers before publishing. At the parity review there was no automatic build on push. Apply pending Supabase migrations before deploying Worker changes; CI lints and replays migrations, but applying production migrations and deploying the Worker remain manual operator steps. Run `npx wrangler versions upload --keep-vars` from the verified build and test the returned URL. Record the previous live version and traffic split. Use `npx wrangler versions deploy VERSION_ID@100% --yes` with the tested ID and confirm the custom domain and live version. For recovery, promote the previous compatible version and retain new study records. Version promotion leaves routes and schedules separate. Review storage cleanup in dry-run mode before enabling the two schedules in wrangler.jsonc.

Guests keep progress in browser storage. Sign-in uses verified Supabase email accounts and secure HttpOnly cookies. To grant administration, verify the intended account UUID and set `app_metadata.oucop_admin` to boolean true via the trusted Supabase Admin API. User-editable metadata cannot grant access. Private Chat requires that role and the private Chat flag. Maintenance remains closed.

### Supabase Auth readiness

Before a cohort release, verify the live Supabase Auth configuration on `yeixenfglbqgzbyxfsoe` (read-only) against the repository contract in `supabase/config.toml` (custom SMTP, email quota, email confirmation, Postgres audit logging, minimum password length, forwarded client IP handling, `site_url`, and `uri_allow_list`):

```sh
SUPABASE_PROJECT_REF=yeixenfglbqgzbyxfsoe SUPABASE_ACCESS_TOKEN="<token>" npm run verify:auth-readiness
```

To remediate hosted Auth drift on `yeixenfglbqgzbyxfsoe` (one-time operator action using a Management API token with Auth config write scope; never run automatically from CI), patch the Auth config and re-run the read-only readiness gate:

```sh
curl -fsS -X PATCH "https://api.supabase.com/v1/projects/yeixenfglbqgzbyxfsoe/config/auth" \
  -H "Authorization: Bearer ${SUPABASE_ACCESS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "audit_log_disable_postgres": false,
    "password_min_length": 8,
    "security_sb_forwarded_for_enabled": true
  }'

SUPABASE_PROJECT_REF=yeixenfglbqgzbyxfsoe npm run verify:auth-readiness
```

## Data operations

Supabase schema changes are tracked as forward-only SQL files in `supabase/migrations/` (`YYYYMMDDNNNN_<slug>.sql`). Never rewrite historical migrations. Keep the `study` schema private. The privileged `study_batch` RPC executes server-defined PostgreSQL statements with separate bound parameters. Never accept a SQL statement from client input or grant this function (or any other RPC) to `public`, `anon`, or `authenticated` roles. The historical SQLite migrations are reference material.

### Migration verification (local and CI)

1. **Static migration lint (local and CI, no Docker required):**
   ```sh
   npm run verify:migrations
   ```
   Also runs inside `npm run verify:ai-exam`. Enforces `^\d{12}_[a-z0-9_]+\.sql$`, unique strictly increasing 12-digit prefixes, non-empty SQL, and `service_role`-only RPC boundaries per function overload; rejects broad `GRANT ... ON ALL FUNCTIONS`, `ALTER DEFAULT PRIVILEGES`, and hidden DDL/DCL inside DO or dollar-quoted blocks.
   Run the offline linter self-tests with:
   ```sh
   npm run verify:migrations:test
   ```
2. **Sequential PostgreSQL 17 + `pgvector` replay (same script used by CI):**
   ```sh
   DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/postgres" npm run verify:migrations:replay
   ```
   Or directly via `DATABASE_URL=... bash scripts/replay-supabase-migrations.sh`. Bootstraps the `extensions` schema and `anon`, `authenticated`, and `service_role` roles, then replays every file in `supabase/migrations/` in `LC_ALL=C` sorted order and verifies privileges for every public routine.
3. **CI (`.github/workflows/supabase-migrations-ci.yml`):** Runs on every pull request and push to `main`. Executes `npm run verify:migrations`, `npm run verify:migrations:test`, and replays all migrations against a `pgvector/pgvector:pg17` service container. CI is an offline verification gate only and requires no Supabase or Cloudflare deployment secrets.
4. **Production deploy & live schema parity gate (`.github/workflows/production-deploy.yml`):** Triggers on pushes to `main` touching `supabase/migrations/**` and on manual `workflow_dispatch` (supporting `dry_run_only` and `deploy_worker` inputs) with non-canceling concurrency. After offline lint and ephemeral replay pass, jobs scoped to the protected `production` GitHub Environment preview (`--dry-run --include-all`) and apply pending migrations (`--include-all`), reload the PostgREST schema cache (`NOTIFY pgrst, 'reload schema'`), verify live schema parity via `npm run verify:schema-parity` (migrations, RPC signatures, generated FTS columns, HNSW/GIN/`study.*` indexes, and `service_role`-only `EXECUTE` privileges), and gate Cloudflare Worker upload/promotion behind a passing parity check. Run initial catch-up migrations during a low-traffic window (or with `FINALS_MAINTENANCE` enabled) because `202612180012` regenerates `public.pages.search` and `202612180011` builds six partial HNSW indexes.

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

- `hybrid_search`, `search_course_pages`, and `workspace_hybrid_search` combine halfvec cosine HNSW (via course-scoped partial HNSW indexes `chunks_embedding_<course>`, with the global fallback `public.chunks_embedding` index retained) and full-page composite GIN text search (`pages_course_purpose_search_gin`) through reciprocal rank fusion using dynamic `plpgsql` with validated `%L` course literals. Results carry the source document ID and physical page. The redundant single-column `public.pages_search` GIN index is dropped in `202612180014_search_rpcs_plpgsql_dispatch.sql`. When adding a future course to `public.courses`, adding a matching partial HNSW index (`chunks_embedding_<course>`) on `public.chunks` (`where course = '<course_id>' and embedding is not null`) is recommended to avoid falling back to the retained global `public.chunks_embedding` index.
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
