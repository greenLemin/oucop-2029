import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

// In-memory SQLite backing the mock Supabase study_batch RPC
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE finals_ai_admissions (
    call_id text NOT NULL,
    scope_key text NOT NULL,
    window_start integer NOT NULL,
    expires_at integer NOT NULL,
    PRIMARY KEY(call_id, scope_key)
  );
  CREATE TABLE finals_ai_active (
    call_id text NOT NULL,
    scope_key text NOT NULL,
    expires_at integer NOT NULL,
    PRIMARY KEY(call_id, scope_key)
  );
  CREATE TABLE chat_threads (
    id text PRIMARY KEY NOT NULL,
    owner_id text NOT NULL,
    title text DEFAULT 'New chat' NOT NULL,
    created_at integer NOT NULL,
    updated_at integer NOT NULL,
    head_id text,
    revision integer DEFAULT 0 NOT NULL,
    thread_skill_ids text DEFAULT '[]' NOT NULL,
    active_run_id text,
    pinned integer NOT NULL DEFAULT 0
  );
  CREATE TABLE chat_attachments (
    id text PRIMARY KEY NOT NULL,
    thread_id text NOT NULL,
    user_id text NOT NULL,
    name text NOT NULL,
    mime_type text NOT NULL,
    size integer NOT NULL,
    object_key text NOT NULL,
    status text NOT NULL,
    extracted_text text,
    created_at integer NOT NULL
  );
  CREATE TABLE chat_attachment_chunks (
    id text PRIMARY KEY NOT NULL,
    attachment_id text NOT NULL,
    ordinal integer NOT NULL,
    content text NOT NULL,
    locator text,
    UNIQUE(attachment_id, ordinal)
  );
  CREATE TABLE chat_upload_sessions (
    attachment_id text PRIMARY KEY,
    upload_id text NOT NULL,
    state text NOT NULL DEFAULT 'open',
    created_at integer NOT NULL,
    lease_token text,
    lease_at integer
  );
  CREATE TABLE chat_upload_parts (
    attachment_id text NOT NULL,
    part_number integer NOT NULL,
    etag text NOT NULL,
    PRIMARY KEY(attachment_id, part_number)
  );
  CREATE TABLE chat_skills (
    id text PRIMARY KEY NOT NULL,
    owner_id text NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    description text NOT NULL,
    instructions text NOT NULL,
    updated_at integer NOT NULL,
    UNIQUE(owner_id, slug)
  );
`);

function executeStudyBatch(statements) {
  const out = [];
  for (const { query, args } of statements) {
    // Validate the exact study_batch SQL guardrails from 202612180004_transactions.sql
    const trimmed = query.trim();
    if (
      !/^(select|insert into|update|delete from|with)\s/i.test(trimmed) ||
      /(;|--|\/\*)/.test(trimmed) ||
      !/\b(finals_[a-z_]+|chat_[a-z_]+)\b/i.test(trimmed)
    ) {
      throw new Error("Invalid study operation: " + trimmed);
    }
    const bound = [];
    const sqliteSql = trimmed.replace(/\(\$1->>(\d+)\)(?:::bigint)?|\(\$1->(\d+)\)/g, (_m, a, b) => {
      const idx = Number(a ?? b);
      bound.push(args[idx] ?? null);
      return "?";
    });
    const stmt = sqlite.prepare(sqliteSql);
    if (/^(select|with recursive)\s|\breturning\b/i.test(trimmed)) {
      const rows = stmt.all(...bound);
      out.push({ results: rows, meta: { changes: rows.length }, success: true });
    } else {
      const info = stmt.run(...bound);
      out.push({ results: [], meta: { changes: Number(info.changes ?? 0) }, success: true });
    }
  }
  return out;
}

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    SUPABASE_URL: "https://mock-supabase.invalid",
    SUPABASE_PUBLISHABLE_KEY: "pub-key",
    SUPABASE_SECRET_KEY: "sec-key",
    FINALS_GUEST_SIGNING_KEY: "test-guest-signing-key",
    FINALS_RATE_LIMIT_KEY: "test-rate-limit-key",
    FINALS_GUEST_THREAD_USER_PER_MINUTE: "10",
    FINALS_GUEST_THREAD_IP_PER_MINUTE: "3",
    FINALS_GUEST_THREAD_GLOBAL_PER_MINUTE: "6",
    FINALS_GUEST_MAX_THREADS_PER_OWNER: "2",
    FINALS_GUEST_MAX_THREADS_GLOBAL: "4",
  },
  async outboundService(request) {
    const url = new URL(request.url);
    if (url.pathname === "/auth/v1/user") {
      const auth = request.headers.get("authorization") ?? "";
      if (auth === "Bearer valid-student-token") {
        return Response.json({
          id: "student-123",
          email: "student@ou.edu",
          email_confirmed_at: "2026-01-01T00:00:00Z",
          app_metadata: {},
        });
      }
      return Response.json({ message: "Unauthorized" }, { status: 401 });
    }
    if (url.pathname === "/rest/v1/rpc/study_batch") {
      const { statements } = await request.json();
      try {
        const result = executeStudyBatch(statements);
        return Response.json(result);
      } catch (err) {
        return Response.json({ message: err.message, code: "P0001" }, { status: 400 });
      }
    }
    return new Response("Not Found", { status: 404 });
  },
});

const base = "http://localhost/api/finals/pharmaceutical-care-i-health-module/tutor-chat";

try {
  // 1. Acceptance criterion proof: guest creates a thread, then attempts attachment / multipart / parts / complete / extract / index / skill writes
  const threadRes = await worker.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ title: "security-probe-thread-1" }),
  });
  assert.equal(threadRes.status, 201, await threadRes.clone().text());
  const cookie = (threadRes.headers.get("Set-Cookie") ?? "").split(";")[0];
  assert.ok(cookie.startsWith("p2_finals_guest="), "guest cookie must be set");
  const { thread } = await threadRes.json();

  const uploadRes = await worker.dispatchFetch(
    `${base}/threads/${thread.id}/attachments?name=probe-1.txt`,
    {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "text/plain",
        "Content-Length": "23",
        "cf-connecting-ip": "203.0.113.10",
      },
      body: "security-probe-marker-1",
    },
  );
  assert.equal(uploadRes.status, 401, "guest direct upload must return 401");

  const multipartRes = await worker.dispatchFetch(
    `${base}/threads/${thread.id}/attachments/multipart`,
    {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
      body: JSON.stringify({ name: "probe.pdf", mimeType: "application/pdf", size: 1024 }),
    },
  );
  assert.equal(multipartRes.status, 401, "guest startMultipart must return 401");

  const fakeFileId = crypto.randomUUID();
  const partRes = await worker.dispatchFetch(
    `${base}/threads/${thread.id}/attachments/${fakeFileId}/parts/1`,
    {
      method: "PUT",
      headers: { Cookie: cookie, "Content-Type": "application/octet-stream", "cf-connecting-ip": "203.0.113.10" },
      body: "chunk",
    },
  );
  assert.equal(partRes.status, 401, "guest uploadPart must return 401");

  const completeRes = await worker.dispatchFetch(
    `${base}/threads/${thread.id}/attachments/${fakeFileId}/complete`,
    {
      method: "POST",
      headers: { Cookie: cookie, "cf-connecting-ip": "203.0.113.10" },
    },
  );
  assert.equal(completeRes.status, 401, "guest completeMultipart must return 401");

  const extractRes = await worker.dispatchFetch(
    `${base}/threads/${thread.id}/attachments/${fakeFileId}/extract`,
    {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
      body: JSON.stringify({ pages: [{ content: "extracted" }], offset: 0, done: true }),
    },
  );
  assert.equal(extractRes.status, 401, "guest saveExtractedPages must return 401");

  const indexRes = await worker.dispatchFetch(
    `${base}/threads/${thread.id}/index`,
    {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
      body: JSON.stringify({ id: fakeFileId }),
    },
  );
  assert.equal(indexRes.status, 401, "guest indexAttachment must return 401");

  const skillPostRes = await worker.dispatchFetch(`${base}/skills`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ name: "S", slug: "s", description: "", instructions: "hi" }),
  });
  assert.equal(skillPostRes.status, 401, "guest POST /skills must return 401");

  const skillPatchRes = await worker.dispatchFetch(`${base}/skills/${crypto.randomUUID()}`, {
    method: "PATCH",
    headers: { Cookie: cookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ name: "S", slug: "s", description: "", instructions: "hi" }),
  });
  assert.equal(skillPatchRes.status, 401, "guest PATCH /skills/:id must return 401");

  // Verify zero R2 objects and zero DB attachment/chunk/skill rows
  const bucket = await worker.getR2Bucket("COURSE_PDFS");
  const listed = await bucket.list({ prefix: "private-chat/" });
  assert.equal(listed.objects.length, 0, "R2 must have 0 objects after rejected guest uploads");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments").get().c, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachment_chunks").get().c, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM chat_skills").get().c, 0);

  // Verify raw IP is NOT stored in finals_ai_admissions
  const scopes = sqlite.prepare("SELECT scope_key FROM finals_ai_admissions").all().map((r) => r.scope_key);
  assert.ok(scopes.some((s) => s.startsWith("guest-thread:ip:")), "IP scope must be recorded");
  assert.ok(scopes.every((s) => !s.includes("203.0.113.10")), "raw IP must never be stored");

  // 2. Per-owner active thread cap (limit = 2): same guest cookie creates 2nd thread (201), 3rd fails with 429
  const t2 = await worker.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ title: "security-probe-thread-2" }),
  });
  assert.equal(t2.status, 201, "2nd thread for same guest should succeed");

  const t3SameOwner = await worker.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ title: "security-probe-thread-3" }),
  });
  assert.equal(t3SameOwner.status, 429, "3rd thread for same guest must hit per-owner active thread cap (429)");

  // 3. Per-IP rate limit (limit = 3/min): 3 requests already counted on IP 203.0.113.10, so next new guest session from same IP hits 429 with Retry-After!
  const t4SameIp = await worker.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ title: "security-probe-thread-4" }),
  });
  assert.equal(t4SameIp.status, 429, "4th thread from same IP must hit per-IP rate limit (429)");
  assert.match(t4SameIp.headers.get("Retry-After") ?? "", /^\d+$/, "429 must include Retry-After header");

  // 4. Global active guest thread cap (limit = 4): 2 threads exist so far; create 2 more from different IPs, then 5th fails with 429
  for (const ip of ["198.51.100.1", "198.51.100.2"]) {
    const res = await worker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ title: "other-ip-thread" }),
    });
    assert.equal(res.status, 201, `thread from ${ip} should succeed`);
  }
  const t5GlobalCap = await worker.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "198.51.100.3" },
    body: JSON.stringify({ title: "over-global-cap" }),
  });
  assert.equal(t5GlobalCap.status, 429, "5th global guest thread must hit global cap (429)");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_threads WHERE owner_id LIKE 'tutor:%:guest:%'").get().c,
    4,
    "exact global cap of 4 guest threads must be enforced",
  );

  // 5. Signed-in student regression check: can still create threads, upload files, and create skills even when guest global cap is full!
  const authCookie = "oucop_access=valid-student-token";
  const signedThreadRes = await worker.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: { Cookie: authCookie, "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ title: "Signed-in student chat" }),
  });
  assert.equal(signedThreadRes.status, 201, await signedThreadRes.clone().text());
  const { thread: signedThread } = await signedThreadRes.json();

  const signedUploadRes = await worker.dispatchFetch(
    `${base}/threads/${signedThread.id}/attachments?name=notes.txt`,
    {
      method: "POST",
      headers: {
        Cookie: authCookie,
        "Content-Type": "text/plain",
        "Content-Length": "11",
        "cf-connecting-ip": "203.0.113.10",
      },
      body: "study notes",
    },
  );
  assert.equal(signedUploadRes.status, 201, await signedUploadRes.clone().text());
  const signedObjects = await bucket.list({ prefix: "private-chat/" });
  assert.equal(signedObjects.objects.length, 1, "signed-in student upload must persist to R2");

  const signedSkillRes = await worker.dispatchFetch(`${base}/skills`, {
    method: "POST",
    headers: { Cookie: authCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Quiz Helper", slug: "quiz-helper", description: "", instructions: "Be concise" }),
  });
  assert.equal(signedSkillRes.status, 201, await signedSkillRes.clone().text());

  console.log("ALL SECURITY & REGRESSION CHECKS PASSED!");
} finally {
  await worker.dispose();
}
