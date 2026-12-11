# OUCOP 2029

Independent starting point for the OUCOP Class of 2029 study and AI hub. The source snapshot came from P2 Finals Launcher v117. The semester launcher continues to run as its own ChatGPT Site.

The inherited application runs locally with Vinext and a Cloudflare Worker. It uses D1 for application state, R2 for course files and retrieval indexes, and ChatGPT Sites for identity. Before enabling production builds for OUCOP 2029, port those runtime dependencies to Next.js on Netlify, Supabase Postgres and Storage, and a new identity provider. Use separate provider and signing credentials for the hub.

Original launcher development notes follow.

# vinext-starter

A clean full-stack starter running on [vinext](https://github.com/cloudflare/vinext), with optional Cloudflare D1 and Drizzle support.

## Prerequisites

- Node.js `>=22.13.0`
- Portable: Windows, macOS, or Linux; no Bash required
- Managed Linux: managed Linux runtime with Bash, `flock`, `curl`, `sha256sum`, and GNU `timeout`
- Git and `tar` (including Windows `tar.exe`) are required for publishing; portable publication does not require Bash

## Sites Lifecycle

The Sites initializer copies the shared starter and selects managed-linux only when `SITES_MANAGED_LINUX_CONTAINER=1`; otherwise it selects portable. It saves the selection only in ignored `.sites-runtime/execution-profile.json`. Both profiles copy/configure first, then use the plugin's separate `install-dependencies.mjs` step to measure installation independently. Edit source under `app/` and follow the Sites skill for installation, preview, builds, and publishing.

Run `node <plugin-root>/scripts/configure-execution-profile.mjs` only when the profile is unknown for the current checkout and environment. Profile changes do not alter tracked source or require reinstalling otherwise-valid dependencies; restart an existing preview to use the new selection. Do not commit or upload `.sites-runtime/`.

This starter does not use `wrangler.jsonc`.

Publish archives outside the source checkout or under its ignored `outputs/` directory. Local `.env*`, `.dev.vars*`, TypeScript build state, and tool runtime directories are ignored; keep the hosting manifest, migrations, and authored scripts in source control.

`install:ci` runs `npm ci` once against the shared lockfile, disables parent-workspace discovery, and includes required dev/optional dependencies despite production/omit settings. Sharp defaults to prebuilt binaries unless explicitly configured otherwise. Do not overlap installers.

- **Portable:** Preserve host HOME, npm cache, registry, proxy, temporary paths, retry/concurrency settings, and lifecycle-script policy. Use `--prefer-offline --no-audit --no-fund`.
- **Managed Linux:** Use the existing project-local HOME/cache/tmp setup and Linux install lock, tarball preflight, and timeout. Restore the image-seeded npm cache only when its lockfile hash matches; retain network fallback. Builds keep their existing timeout. These helpers are not invoked by the portable profile.

`scripts/sites-env.mjs` preserves the caller's HOME, npm cache, proxy, XDG, and temporary-directory configuration while defaulting Wrangler and Miniflare state to the checkout. If npm reports an unwritable cache, select a writable path with `npm_config_cache` for that install. The `dev` and `start` scripts also keep Wrangler logs inside the checkout. Generated `.sites-runtime/` and `.wrangler/` directories are disposable and ignored by Git.

On portable, `npm run dev` uses `vinext dev` with HMR, starting at port 5173. Vinext records the running server in ignored `.vinext/` state, rejects an ordinary duplicate launch, and recovers stale state after a stopped process; exactly simultaneous starts can race. Pass `--port <port>` or `--hostname <host>` after `npm run dev --` when needed; keep portable previews on loopback.

For managed Linux browser QA, follow the Sites skill's managed preview reference. The daemon runs the project's Vite dev script with `--host 0.0.0.0 --port 4173 --strictPort`; use the CLI's returned URL. The ignored local profile survives the daemon's cleared environment.

The portable profile simulates ChatGPT sign-in only for loopback development requests. Visit `/signin-with-chatgpt?return_to=/` to sign in as `local_seedy` (`seedy@sites.test`, display name `Seedy`) and `/signout-with-chatgpt?return_to=/` to sign out. The development cookie preserves that identity across server restarts. Mock auth is disabled in the managed-linux profile and is not included in production builds; hosted authentication remains dispatch-owned.

The Worker uses `vinext/server/fetch-handler`, including Vinext's config-aware image handling. After building, `npm start` runs that Worker locally through Wrangler on `127.0.0.1`, sharing `.wrangler/state` with dev preview and local D1 migrations; it does not deploy the site or simulate sign-in. Use the URL printed by the server. Pass `npm start -- --port <port>` to select a different built-preview port.

Local previews use Miniflare's placeholder `Request.cf` metadata without a network lookup. Set `CLOUDFLARE_CF_FETCH_ENABLED=true` to opt into fetching preview metadata; this setting does not change hosted request metadata.

Local tool usage metrics are disabled by default. Set `WRANGLER_SEND_METRICS=true` to opt in.

## Included Shape

- edit site code under `app/`
- `app/chatgpt-auth.ts` provides optional dispatch-owned ChatGPT sign-in helpers
- `.openai/hosting.json` declares optional Sites D1 and R2 bindings
- `vite.config.ts` simulates declared bindings for local development
- `worker/index.ts` is the production Worker entrypoint and preserves request-scoped connector bindings
- `scripts/vite/` contains the maintained Vite integrations and the vendored Sites plugin license
- `scripts/connector-preview/` contains the local connector preview Worker and session helpers
- the remaining `scripts/` files select execution profiles and run installation, development, and builds; the plugin's helpers orchestrate the Sites lifecycle
- `dist/` contains generated deployment output; `.vinext/`, `.wrangler/`, and `.sites-runtime/` contain ignored local tool state
- `db/index.ts` reads the D1 binding from the Cloudflare Worker environment
- `db/schema.ts` starts intentionally empty
- `@cloudflare/workers-types` provides Worker types; `cloudflare-env.d.ts` declares optional `DB`/`BUCKET` bindings—update these declarations if binding names change
- `examples/d1/` contains an optional D1 example surface
- `drizzle.config.ts` supports local migration generation when needed

## Workspace Auth Headers

Signed-in visitors receive both `oai-authenticated-user-id` and `oai-authenticated-user-email`. Private Sites require every visitor to sign in; public Sites may also have anonymous visitors, for whom neither header is present.

The user ID is stable for the same user on the same Site and different across Sites. Use it as the durable user key; use email and name for display or contact purposes.

Anonymous AI generation uses a separately provisioned `FINALS_GUEST_SIGNING_KEY` Worker secret when present. It falls back to the server-only `STUDY_AI_API_KEY` so the public site remains functional in environments where runtime secrets cannot yet be extended. Provision the dedicated key when possible and keep it stable so completed guest exam artifacts remain verifiable after OU provider key changes. The signed payload domains keep guest continuations separate from provider requests. Anonymous build and tutor state stays in the browser; short-lived D1 coordination, R2 step responses, retained usage rows, and admission counters support replay safety and provider capacity. Signed guest artifacts contain answer data and are study capabilities, not confidential or proctored assessments.

Semantic retrieval uses the OU LiteLLM `Qwen3 VL Embedding 8B` profile at `https://litellm.lib.ou.edu/v1/embeddings` with the same server-only `STUDY_AI_API_KEY`. The model is text-indexed in batches and reduced to at most a 512-dimensional normalized vector index for Worker memory bounds. Relevant pages are combined with lexical retrieval for tutor and exam-generation requests. Missing or failed embeddings leave full-text search active. `FINALS_EMBEDDING_MODEL`, `FINALS_EMBEDDING_ENDPOINT`, and `FINALS_EMBEDDING_DIMENSIONS` may override those defaults.

Owner maintenance routes accept the stable `GUIDED_LEARNING_OWNER_ID` or any comma-separated verified email in `GUIDED_LEARNING_OWNER_EMAIL`.

The exam builder drafts and verifies at most two questions per model call, honors the configured thinking-control profile, and uses a six-step structured-output ladder: primary schema, primary JSON mode, alternate schema, alternate JSON mode, then one-question variants. A complete malformed response gets one same-request repair; `length`, content filtering, abrupt streams, and empty proposals never receive that repair. Any `length` finish, including partial non-empty JSON, records `output_limit`, retries the same batch with one item, and queues the exact remaining count for general knowledge after a repeated limit. Batch identity and recovery counts persist across resume. Completions stream from LiteLLM and are bounded by a 75-second provider timeout, 85-second work deadline, 95-second request envelope, and 105-second lease.

The owner Course Setup page can canary each configured builder profile through three grounded-course and general-knowledge proposal and verification cycles. Alternate builder selection is default-deny: `FINALS_AI_ALTERNATE_ENABLED` must be exactly `true` and a matching canary pass must be unexpired. A missing gate or D1 error never removes the primary profile.

AI exam generation is intentionally hybrid. A current R2 corpus is used first, then bundled course pages, then a separately model-checked general-knowledge path. Course-evidence questions require an exact quote. General-knowledge questions have no citations and are labeled as model-checked rather than verified against course materials. A missing or stale corpus therefore disables grounded retrieval but does not disable the exam builder for custom-only courses.

Provider admissions are enforced before each actual model call: anonymous sessions allow 120 calls/minute and one active call by default; signed-in users allow 180/minute and two active calls; trusted IP hashes allow 600/minute and 48 active; the global circuit allows 1,200/minute and 96 active. These values are configurable with `FINALS_AI_*` Worker variables. A denied request receives `429` with `Retry-After`, makes no provider request, and does not record provider usage.

Run `npm run verify:ai-exam` before publishing; it builds once and runs every signed, guest, admission, migration, tutor, course, grading, type, and lint gate against that bundle. For rollback proof, extract the prior `dist/server`, then run `P2_V95_SERVER=<absolute-path> npm run verify:ai-exam:rollback`.

SIWC-authenticated workspace sites may also receive `oai-authenticated-user-full-name` when the user's SIWC profile has a non-empty `name` claim. The full-name value is percent-encoded UTF-8 and is accompanied by `oai-authenticated-user-full-name-encoding: percent-encoded-utf-8`.

Treat the full name as optional and fall back to email when it is absent:

```tsx
import { headers } from "next/headers";

export default async function Home() {
  const requestHeaders = await headers();
  const userId = requestHeaders.get("oai-authenticated-user-id");
  const email = requestHeaders.get("oai-authenticated-user-email");
  const encodedFullName = requestHeaders.get("oai-authenticated-user-full-name");
  const fullName =
    encodedFullName &&
    requestHeaders.get("oai-authenticated-user-full-name-encoding") ===
      "percent-encoded-utf-8"
      ? decodeURIComponent(encodedFullName)
      : null;

  const displayName = fullName ?? email;
  // ...
}
```

## Optional Dispatch-Owned ChatGPT Sign-In

Import the ready-to-use helpers from `app/chatgpt-auth.ts` when the site needs optional or required ChatGPT sign-in:

- Use `getChatGPTUser()` for optional signed-in UI.
- Use the returned `userId` as the stable user key for user-owned records; do not use email as a durable identifier.
- Use `requireChatGPTUser(returnTo)` for server-rendered pages that should send anonymous visitors through Sign in with ChatGPT.
- In a Server Component, start sign-in with `<a href={chatGPTSignInPath(returnTo)} target="_top">`. The auth helper module is server-only; do not import it into a Client Component.
- Do not use `fetch`, XHR, a client-side router, or a framework link that can prefetch the sign-in route. SIWC must start as a top-level navigation.
- Never request the AuthAPI authorization endpoint directly. The dispatch-owned `/signin-with-chatgpt` route must start the SIWC flow.
- Use `chatGPTSignOutPath(returnTo)` for browser sign-out links or actions.
- Pass a same-origin relative `returnTo` path for the destination after sign-in or sign-out. The helper validates and safely encodes it.
- Mark protected pages with `export const dynamic = "force-dynamic"` because they depend on per-request identity headers.

Dispatch owns `/signin-with-chatgpt`, `/signout-with-chatgpt`, `/callback`, the OAuth cookies, and identity header injection. Do not implement app routes for those reserved paths. Routes that do not import and call the helper remain anonymous-compatible.

SIWC establishes identity only; it does not prove workspace membership. Use the Sites hosting platform's access policy controls for workspace-wide restrictions, or enforce explicit server-side membership or allowlist checks.

Use SIWC for account pages, user-specific dashboards, saved records, and write actions tied to the current ChatGPT user. Leave public content anonymous.

## Local D1 migrations

For a D1-backed local preview, generate SQL with `npm run db:generate`. Build once through the Sites skill's build entrypoint (or `npm run build` for standalone use) to generate `dist/server/wrangler.json`, rebuilding if bindings change. From the project root, apply each pending migration in order:

```sh
node --import ./scripts/sites-env.mjs ./node_modules/wrangler/bin/wrangler.js d1 execute DB --local --config dist/server/wrangler.json --persist-to .wrangler/state --file drizzle/0000_example.sql
```

Replace the filename with the pending migration and `DB` with your D1 binding name if different. Use `.wrangler/state`, not `.wrangler/state/v3`; Wrangler adds the versioned directories. Do not replay migrations already applied locally. This updates only the preview database; publishing applies production migrations separately.

## Diagnostic Commands

- `npm run install:ci`: perform the one locked dependency install
- `npm run dev`: start the Vite/Vinext development server
- `npm run build`: build the deployable Sites artifact
- `npm run start`: preview the built Worker locally with D1/R2 support
- `npm run db:generate`: generate Drizzle migrations after schema changes

When using the Sites plugin, follow its skill instructions for installation, builds, and publishing. These npm commands remain available for standalone use.

The portable build runs Vinext directly without a host `timeout` command. The managed-linux build uses `scripts/build-verified.sh` and its existing `SITES_BUILD_TIMEOUT` setting.

## Learn More

- [vinext Documentation](https://github.com/cloudflare/vinext)
- [Drizzle D1 Guide](https://orm.drizzle.team/docs/get-started/d1-new)

## Private Chat

The Chat workspace uses the existing Sites owner ID. Set `FINALS_PRIVATE_CHAT=true` on Sites to enable it for that exact account. Keep the existing deployment audience. The owner can check each model and the embedding profiles from Chat’s provider diagnostics. The model selector enables only the capabilities verified with the current hosted key.

Alias overrides use `FINALS_CHAT_MODEL_ALIASES`, a JSON object keyed by `deepseek`, `qwen-flash`, `minimax`, `glm`, and `qwen-small`. `FINALS_CHAT_EMBEDDING_MODEL` and `FINALS_CHAT_EMBEDDING_FALLBACK` override the two embedding aliases. Changing an alias requires re-verification.

Run `npm run verify:chat` for the built-Worker checks using simulated OU responses and local D1/R2. With a separately authorized `STUDY_AI_API_KEY` in the environment, `npm run verify:chat:ou` checks live OU aliases and capabilities. The hosted diagnostics use the existing Sites secret directly.
