import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Miniflare } from "miniflare";

const schemaSql = `
CREATE TABLE finals_ai_active (
  call_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(call_id, scope_key)
);
CREATE TABLE finals_ai_admissions (
  call_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(call_id, scope_key)
);
CREATE TABLE chat_threads (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  title TEXT DEFAULT 'New chat' NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  head_id TEXT,
  revision INTEGER DEFAULT 0 NOT NULL,
  thread_skill_ids TEXT DEFAULT '[]' NOT NULL,
  active_run_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  parent_id TEXT,
  role TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'complete',
  citations TEXT,
  quiz_eligible INTEGER,
  usage TEXT,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE chat_runs (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  assistant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  model TEXT,
  effort TEXT,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE chat_message_reasoning (
  message_id TEXT PRIMARY KEY NOT NULL,
  content TEXT NOT NULL,
  summary TEXT NOT NULL,
  replay TEXT
);
CREATE TABLE chat_attachments (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  status TEXT NOT NULL,
  extracted_text TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE chat_attachment_chunks (
  id TEXT PRIMARY KEY NOT NULL,
  attachment_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  content TEXT NOT NULL,
  locator TEXT,
  UNIQUE (attachment_id, ordinal)
);
CREATE TABLE chat_skills (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT NOT NULL,
  instructions TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner_id, slug)
);
CREATE TABLE chat_quizzes (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE chat_quiz_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  quiz_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (quiz_id, owner_id)
);
CREATE TABLE chat_checkpoints (
  id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (thread_id, message_id)
);
CREATE TABLE chat_vector_shards (
  attachment_id TEXT NOT NULL,
  model TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  PRIMARY KEY (attachment_id, model, ordinal)
);
CREATE TABLE chat_history_vectors (
  message_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  model TEXT NOT NULL,
  "values" TEXT NOT NULL
);
CREATE TABLE chat_upload_sessions (
  attachment_id TEXT PRIMARY KEY,
  upload_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  lease_token TEXT,
  lease_at INTEGER
);
CREATE TABLE chat_upload_parts (
  attachment_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  etag TEXT NOT NULL,
  PRIMARY KEY (attachment_id, part_number)
);
`;

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(schemaSql);

function translateQuery(pgQuery, args) {
  const trimmed = pgQuery.trim();
  if (
    !/^(select|insert into|update|delete from|with)\s/i.test(trimmed) ||
    /(;|--|\/\*)/.test(trimmed) ||
    !/\b(finals_[a-z_]+|chat_[a-z_]+)\b/i.test(trimmed)
  ) {
    throw new Error("Invalid study operation: " + trimmed);
  }
  const bound = [];
  const sql = trimmed.replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g, (_, idx) => {
    bound.push(args[Number(idx)]);
    return "?";
  });
  return { sql, bound };
}

function runStudyBatch(statements) {
  const out = [];
  sqlite.exec("BEGIN");
  try {
    for (const item of statements) {
      const { sql, bound } = translateQuery(item.query, item.args ?? []);
      const stmt = sqlite.prepare(sql);
      if (/^(select|with recursive)\s|\breturning\b/i.test(sql)) {
        const rows = stmt.all(...bound);
        out.push({ results: rows, meta: { changes: rows.length }, success: true });
      } else {
        const info = stmt.run(...bound);
        out.push({ results: [], meta: { changes: Number(info.changes ?? 0) }, success: true });
      }
    }
    sqlite.exec("COMMIT");
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
  return out;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/auth/v1/user") {
    const auth = req.headers.authorization || "";
    if (auth === "Bearer student-token") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "student-1",
        email: "student@ou.edu",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: {},
      }));
      return;
    }
    if (auth === "Bearer admin-token") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "admin-1",
        email: "admin@ou.edu",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { oucop_admin: true },
      }));
      return;
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  if (url.pathname === "/rest/v1/rpc/study_batch" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    try {
      const data = runStudyBatch(body.statements ?? []);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: error.message, code: "P0001" }));
    }
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

function loadServerModules(dir) {
  const modules = [];
  function walk(current, rel = "") {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, nextRel);
      else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
        modules.push({
          type: "ESModule",
          path: nextRel,
          contents: readFileSync(full, "utf8"),
        });
      }
    }
  }
  walk(dir);
  modules.sort((a, b) => (a.path === "index.js" ? -1 : b.path === "index.js" ? 1 : a.path.localeCompare(b.path)));
  return modules;
}

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const supabaseUrl = `http://127.0.0.1:${port}`;

const mf = new Miniflare({
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  modules: loadServerModules("dist/server"),
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    SUPABASE_URL: supabaseUrl,
    SUPABASE_PUBLISHABLE_KEY: "test-pub-key",
    SUPABASE_SECRET_KEY: "test-secret-key",
    OU_LITELLM_BASE_URL: supabaseUrl,
    OU_LITELLM_API_KEY: "test-litellm-key",
    FINALS_RATE_LIMIT_KEY: "test-rate-limit-key",
    FINALS_GUEST_SIGNING_KEY: "test-guest-signing-key",
    FINALS_PRIVATE_CHAT: "true",
    FINALS_GUEST_CHAT_WRITES_IP_PER_MINUTE: "8",
    FINALS_GUEST_CHAT_WRITES_USER_PER_MINUTE: "20",
    FINALS_GUEST_CHAT_WRITES_GLOBAL_PER_MINUTE: "100",
    FINALS_GUEST_CHAT_MAX_GLOBAL_BYTES: String(20 * 1024 * 1024),
  },
});

const base = "http://localhost/api/finals/pharmacokinetics/tutor-chat";
const jsonHeaders = (ip, cookie = "") => ({
  "Content-Type": "application/json",
  Origin: "http://localhost",
  "CF-Connecting-IP": ip,
  ...(cookie ? { Cookie: cookie } : {}),
});

try {
  // 1. Cookieless thread spam from one IP is rate-limited (429 + Retry-After)
  for (let i = 0; i < 8; i++) {
    const r = await mf.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.10"),
      body: JSON.stringify({ title: `spam-${i}` }),
    });
    assert.equal(r.status, 201, `cookieless thread ${i} should succeed within IP burst`);
  }
  const beforeBlocked = sqlite.prepare("SELECT COUNT(*) AS c FROM chat_threads").get().c;
  const blocked = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.10"),
    body: JSON.stringify({ title: "spam-blocked" }),
  });
  assert.equal(blocked.status, 429, "9th cookieless POST from same IP must return 429");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1, "429 must include Retry-After");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM chat_threads").get().c, beforeBlocked);
  console.log("PASS 1: cookieless IP rate limiting blocks thread spam with 429");

  // 2. Per-guest thread cap (3) and skill cap (3), plus quota recovery on delete
  let guestCookie = "";
  const threadIds = [];
  for (let i = 0; i < 3; i++) {
    const r = await mf.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.11", guestCookie),
      body: JSON.stringify({ title: `guest-thread-${i}` }),
    });
    assert.equal(r.status, 201);
    if (!guestCookie) guestCookie = r.headers.get("set-cookie")?.split(";")[0] || "";
    threadIds.push((await r.json()).thread.id);
  }
  const thread4 = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.11", guestCookie),
    body: JSON.stringify({ title: "guest-thread-4" }),
  });
  assert.equal(thread4.status, 429, "4th thread for same guest must return 429");

  // Delete 1 thread (DELETE is not blocked and frees quota)
  const delThread = await mf.dispatchFetch(`${base}/threads/${threadIds[2]}`, {
    method: "DELETE",
    headers: { Origin: "http://localhost", Cookie: guestCookie, "CF-Connecting-IP": "198.51.100.11" },
  });
  assert.equal(delThread.status, 204);
  const threadAfterDel = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.11", guestCookie),
    body: JSON.stringify({ title: "guest-thread-reclaimed" }),
  });
  assert.equal(threadAfterDel.status, 201, "deleting a thread should free guest thread quota");

  // Skills cap (3 per guest)
  for (let i = 0; i < 3; i++) {
    const r = await mf.dispatchFetch(`${base}/skills`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.12", guestCookie),
      body: JSON.stringify({
        name: `Skill ${i}`,
        slug: `skill-${i}`,
        description: "desc",
        instructions: "do something helpful",
      }),
    });
    assert.equal(r.status, 201);
  }
  const skill4 = await mf.dispatchFetch(`${base}/skills`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.12", guestCookie),
    body: JSON.stringify({
      name: "Skill 4",
      slug: "skill-4",
      description: "desc",
      instructions: "should fail",
    }),
  });
  assert.equal(skill4.status, 429, "4th skill for same guest must return 429");
  console.log("PASS 2: per-guest thread cap (3) and skill cap (3) enforced");

  // 3. Guest attachment size cap (5 MiB), count cap (5), guest-chat/ prefix, and extract caps
  const tRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.13"),
    body: JSON.stringify({ title: "files-thread" }),
  });
  assert.equal(tRes.status, 201);
  const fileCookie = tRes.headers.get("set-cookie")?.split(";")[0] || "";
  const fileThreadId = (await tRes.json()).thread.id;

  // Oversized direct upload (> 5 MiB) -> 413
  const oversized = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments?name=huge.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(6 * 1024 * 1024),
      Origin: "http://localhost",
      Cookie: fileCookie,
      "CF-Connecting-IP": "198.51.100.13",
    },
    body: new Uint8Array(6 * 1024 * 1024),
  });
  assert.equal(oversized.status, 413, "guest upload > 5 MiB must return 413");

  // Oversized multipart start (> 5 MiB) -> 413
  const oversizedMp = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.13", fileCookie),
    body: JSON.stringify({ name: "huge.pdf", mimeType: "application/pdf", size: 6 * 1024 * 1024 }),
  });
  assert.equal(oversizedMp.status, 413, "guest multipart > 5 MiB must return 413");

  // Upload 1 PDF and 4 small text files (5 total)
  const pdfUpload = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments?name=slides.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: fileCookie,
      "CF-Connecting-IP": "198.51.100.13",
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(pdfUpload.status, 201);
  const pdfId = (await pdfUpload.json()).attachment.id;
  const pdfRow = sqlite.prepare("SELECT object_key FROM chat_attachments WHERE id = ?").get(pdfId);
  assert.ok(pdfRow.object_key.startsWith("guest-chat/"), `guest attachment key must use guest-chat/ prefix, got ${pdfRow.object_key}`);

  const textIds = [];
  for (let i = 0; i < 4; i++) {
    const r = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments?name=note-${i}.txt`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "Content-Length": "5",
        Origin: "http://localhost",
        Cookie: fileCookie,
        "CF-Connecting-IP": "198.51.100.14",
      },
      body: "hello",
    });
    assert.equal(r.status, 201);
    textIds.push((await r.json()).attachment.id);
  }

  // 6th file must be rejected with 429 (both direct and multipart)
  const file6 = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments?name=extra.txt`, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      "Content-Length": "5",
      Origin: "http://localhost",
      Cookie: fileCookie,
      "CF-Connecting-IP": "198.51.100.14",
    },
    body: "extra",
  });
  assert.equal(file6.status, 429, "6th guest file must return 429");

  const mp6 = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.14", fileCookie),
    body: JSON.stringify({ name: "extra.pdf", mimeType: "application/pdf", size: 100 }),
  });
  assert.equal(mp6.status, 429, "6th guest multipart file must return 429");
  console.log("PASS 3: guest file size (5 MiB), count (5), and guest-chat/ R2 prefix enforced");

  // 4. Guest /extract offset & total chunk caps
  const highOffset = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments/${pdfId}/extract`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.15", fileCookie),
    body: JSON.stringify({ pages: [{ content: "p", locator: { page: 1 } }], offset: 10000, done: true }),
  });
  assert.equal(highOffset.status, 403, "guest extract with offset 10000 must return 403");

  const tooManyPages = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments/${pdfId}/extract`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.15", fileCookie),
    body: JSON.stringify({
      pages: Array.from({ length: 51 }, (_, i) => ({ content: `p${i}` })),
      offset: 0,
      done: false,
    }),
  });
  assert.equal(tooManyPages.status, 403, "guest extract with > 50 pages per call must return 403");

  const validExtract = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments/${pdfId}/extract`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.15", fileCookie),
    body: JSON.stringify({ pages: [{ content: "valid page", locator: { page: 1 } }], offset: 0, done: false }),
  });
  assert.equal(validExtract.status, 200, "valid guest extract should succeed");

  // Seed chunks up to 500 total for this guest owner, then verify 501st chunk is rejected with 429
  const insertChunk = sqlite.prepare(
    "INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content, locator) VALUES (?, ?, ?, ?, '{}')",
  );
  // 4 text files already have 1 chunk each + 1 pdf chunk = 5 chunks; insert 495 more on pdfId (ordinals 1..495)
  for (let o = 1; o <= 495; o++) {
    insertChunk.run(crypto.randomUUID(), pdfId, o, `chunk-${o}`);
  }
  const overChunks = await mf.dispatchFetch(`${base}/threads/${fileThreadId}/attachments/${pdfId}/extract`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.15", fileCookie),
    body: JSON.stringify({ pages: [{ content: "chunk-501" }], offset: 496, done: true }),
  });
  assert.equal(overChunks.status, 429, "guest extract exceeding 500 total chunks must return 429");
  console.log("PASS 4: guest /extract offset and 500-chunk per-owner caps enforced");

  // 5. Atomic per-guest (15 MiB) and global (20 MiB test cap) byte quotas via multipart
  const q1Thread = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.16"),
    body: JSON.stringify({ title: "quota-1" }),
  });
  const q1Cookie = q1Thread.headers.get("set-cookie")?.split(";")[0] || "";
  const q1ThreadId = (await q1Thread.json()).thread.id;
  const fiveMiB = 5 * 1024 * 1024;
  const q1Attachments = [];
  for (let i = 0; i < 3; i++) {
    const r = await mf.dispatchFetch(`${base}/threads/${q1ThreadId}/attachments/multipart`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.16", q1Cookie),
      body: JSON.stringify({ name: `part-${i}.pdf`, mimeType: "application/pdf", size: fiveMiB }),
    });
    assert.equal(r.status, 200, `5 MiB reservation ${i} should fit in 15 MiB per-guest quota`);
    q1Attachments.push((await r.json()).attachment.id);
  }
  const q1Over = await mf.dispatchFetch(`${base}/threads/${q1ThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.16", q1Cookie),
    body: JSON.stringify({ name: "over-owner.pdf", mimeType: "application/pdf", size: 1 }),
  });
  assert.equal(q1Over.status, 429, "exceeding 15 MiB per-guest byte quota must return 429");

  // Second guest pushes global guest bytes to ~20 MiB, then third guest is blocked by global byte cap
  const q2Thread = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.17"),
    body: JSON.stringify({ title: "quota-2" }),
  });
  const q2Cookie = q2Thread.headers.get("set-cookie")?.split(";")[0] || "";
  const q2ThreadId = (await q2Thread.json()).thread.id;
  const q2Res = await mf.dispatchFetch(`${base}/threads/${q2ThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.17", q2Cookie),
    body: JSON.stringify({ name: "global-fill.pdf", mimeType: "application/pdf", size: 4 * 1024 * 1024 }),
  });
  assert.equal(q2Res.status, 200);
  const q2OverGlobal = await mf.dispatchFetch(`${base}/threads/${q2ThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.17", q2Cookie),
    body: JSON.stringify({ name: "global-over.pdf", mimeType: "application/pdf", size: 2 * 1024 * 1024 }),
  });
  assert.equal(q2OverGlobal.status, 429, "exceeding global guest byte quota must return 429");

  // Deleting an open multipart attachment frees quota
  const delMp = await mf.dispatchFetch(`${base}/threads/${q1ThreadId}/attachments/${q1Attachments[0]}`, {
    method: "DELETE",
    headers: { Origin: "http://localhost", Cookie: q1Cookie, "CF-Connecting-IP": "198.51.100.16" },
  });
  assert.equal(delMp.status, 204);
  const q2AfterDel = await mf.dispatchFetch(`${base}/threads/${q2ThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.17", q2Cookie),
    body: JSON.stringify({ name: "global-after-delete.pdf", mimeType: "application/pdf", size: 2 * 1024 * 1024 }),
  });
  assert.equal(q2AfterDel.status, 200, "deleting a guest attachment must reclaim global byte quota");
  console.log("PASS 5: atomic per-guest (15 MiB) and global guest byte quotas enforced and reclaimed on delete");

  // 6. Expired guest thread cleanup (> 7 days old)
  const expiredTs = Date.now() - 8 * 24 * 60 * 60 * 1000;
  sqlite.prepare("UPDATE chat_threads SET updated_at = ? WHERE id = ?").run(expiredTs, fileThreadId);
  const triggerCleanup = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.18"),
    body: JSON.stringify({ title: "trigger-cleanup" }),
  });
  assert.equal(triggerCleanup.status, 201);
  const expiredRow = sqlite.prepare("SELECT id FROM chat_threads WHERE id = ?").get(fileThreadId);
  assert.equal(expiredRow, undefined, "expired guest thread (>7d) must be purged");
  const expiredAtt = sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE thread_id = ?").get(fileThreadId).c;
  assert.equal(expiredAtt, 0, "expired guest thread attachments must be purged");
  console.log("PASS 6: expired guest threads and attachments purged cleanly");

  // 7. Signed-in student tutor chat and admin private chat keep existing limits & private-chat/ prefix
  let studentThreadId = "";
  for (let i = 0; i < 4; i++) {
    const r = await mf.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.10", "oucop_access=student-token"),
      body: JSON.stringify({ title: `student-thread-${i}` }),
    });
    assert.equal(r.status, 201, `signed-in student thread ${i} must not hit guest cap or guest IP rate limit`);
    studentThreadId = (await r.json()).thread.id;
  }
  const studentFile = await mf.dispatchFetch(`${base}/threads/${studentThreadId}/attachments?name=lecture.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: "oucop_access=student-token",
      "CF-Connecting-IP": "198.51.100.10",
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(studentFile.status, 201);
  const studentFileId = (await studentFile.json()).attachment.id;
  const studentKey = sqlite.prepare("SELECT object_key FROM chat_attachments WHERE id = ?").get(studentFileId).object_key;
  assert.ok(studentKey.startsWith("private-chat/"), `signed-in attachment must keep private-chat/ prefix, got ${studentKey}`);

  const studentExtract = await mf.dispatchFetch(`${base}/threads/${studentThreadId}/attachments/${studentFileId}/extract`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.10", "oucop_access=student-token"),
    body: JSON.stringify({ pages: [{ content: "page 601", locator: { page: 601 } }], offset: 600, done: true }),
  });
  assert.equal(studentExtract.status, 200, "signed-in student extract at offset 600 must still succeed");

  for (let i = 0; i < 4; i++) {
    const r = await mf.dispatchFetch("http://localhost/api/chat/threads", {
      method: "POST",
      headers: jsonHeaders("198.51.100.10", "oucop_access=admin-token"),
      body: JSON.stringify({ title: `admin-thread-${i}` }),
    });
    assert.equal(r.status, 201, `admin private chat thread ${i} must succeed`);
  }
  console.log("PASS 7: signed-in student tutor chat and admin private chat preserve existing limits");

  // 8. Guest thread + attachment transfer cleanly on sign-in via importTutorThreads
  const syncThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.19"),
    body: JSON.stringify({ title: "guest-sync-thread" }),
  });
  assert.equal(syncThreadRes.status, 201);
  const syncGuestCookie = syncThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const syncThreadId = (await syncThreadRes.json()).thread.id;
  const syncFileRes = await mf.dispatchFetch(`${base}/threads/${syncThreadId}/attachments?name=sync.txt`, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      "Content-Length": "4",
      Origin: "http://localhost",
      Cookie: syncGuestCookie,
      "CF-Connecting-IP": "198.51.100.19",
    },
    body: "sync",
  });
  assert.equal(syncFileRes.status, 201);
  const importRes = await mf.dispatchFetch("http://localhost/api/finals/tutor-import", {
    method: "POST",
    headers: {
      Origin: "http://localhost",
      Cookie: `${syncGuestCookie}; oucop_access=student-token`,
      "CF-Connecting-IP": "198.51.100.19",
    },
  });
  assert.equal(importRes.status, 204, "tutor-import should transfer guest threads cleanly");
  const transferred = await mf.dispatchFetch(`${base}/threads/${syncThreadId}`, {
    method: "GET",
    headers: {
      Origin: "http://localhost",
      Cookie: "oucop_access=student-token",
    },
  });
  assert.equal(transferred.status, 200, "signed-in student should access transferred guest thread");
  const transferredData = await transferred.json();
  assert.equal(transferredData.attachments.length, 1, "transferred thread should preserve guest attachment");
  console.log("PASS 8: importTutorThreads transfers guest threads and attachments cleanly on sign-in");
  console.log("ALL GUEST CHAT QUOTA & RATE LIMIT CHECKS PASSED");
} finally {
  await mf.dispose();
  server.close();
}
