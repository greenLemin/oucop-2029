import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { courseQuestionBank } from "./fixture-course-bank.mjs";

async function verifyMigrationContracts() {
  const migrationDir = new URL("../supabase/migrations/", import.meta.url);
  const migrationNames = await readdir(migrationDir);
  assert.ok(
    migrationNames.includes("202612180007_ai_admission_and_study_batch.sql"),
    "AI admission migration must use the 202612180007 slot",
  );
  assert.ok(
    !migrationNames.includes("202612180006_ai_admission_and_study_batch.sql"),
    "duplicate 0006 AI admission migration must not remain",
  );
  const migration = await readFile(
    new URL("202612180007_ai_admission_and_study_batch.sql", migrationDir),
    "utf8",
  );
  const admitStart = migration.indexOf("create or replace function public.admit_ai_call");
  const admitEnd = migration.indexOf("revoke all on function public.admit_ai_call");
  assert.ok(admitStart >= 0 && admitEnd > admitStart);
  const admit = migration.slice(admitStart, admitEnd);
  const globalLock = admit.indexOf(
    "perform pg_advisory_xact_lock(hashtextextended('admit_ai_call:global', 0));",
  );
  const subtransaction = admit.indexOf("Subtransaction ensures any limit denial");
  const globalCheck = admit.indexOf("where scope_key = any(v_global_scopes)");
  assert.ok(globalLock >= 0, "global caps need a hard transaction-scoped advisory lock");
  assert.ok(
    globalLock < subtransaction && globalLock < globalCheck,
    "global advisory lock must cover global check+insert inside the atomic section",
  );
  assert.match(
    admit,
    /exception\s+when sqlstate 'P0001' then\s+return jsonb_build_object/,
    "denial subtransaction must return without orphan rows",
  );
  assert.match(
    migration,
    /revoke all on function public\.admit_ai_call\([\s\S]*?\) from public, anon, authenticated;/,
  );
  assert.match(
    migration,
    /grant execute on function public\.admit_ai_call\([\s\S]*?\) to service_role;/,
  );

  const batchStart = migration.indexOf("create or replace function public.study_batch");
  assert.ok(batchStart > admitEnd);
  const batch = migration.slice(batchStart);
  assert.match(
    batch,
    /if statements::text like '%INSERT INTO finals_ai_admissions%' then\s+perform pg_advisory_xact_lock\(290010\);/,
    "study_batch must preserve the 0004 guest quota/report admission serialization marker",
  );
  assert.ok(
    batch.indexOf("pg_advisory_xact_lock(290010)") <
      batch.indexOf("for item in select * from jsonb_array_elements(statements)"),
    "admission marker lock must be acquired before executing any statement",
  );
  assert.match(
    batch,
    /query !~\* '\^\(select\|insert into\|update\|delete from\|with\)\\s' or\s+query ~ '\(;\|--\|\/\\\*\)' or query !~\* '\\m\(finals_\[a-z_\]\+\|chat_\[a-z_\]\+\)\\M'/,
    "study_batch SQL allowlist guard must remain intact",
  );
  for (const scannerContract of [
    "dollar_tag",
    "escape_single",
    "E'\\\\'",
    "main_kw",
    "SEARCH/CYCLE",
    "elsif word = 'returning'",
    "and main_kw in ('insert', 'update', 'delete', 'merge')",
    "if paren_depth = 0 then",
    "and main_kw = ''",
    "Parenthesized main statement immediately after the CTE list",
  ]) {
    assert.ok(
      batch.includes(scannerContract),
      `study_batch scanner contract missing: ${scannerContract}`,
    );
  }
  assert.match(
    batch,
    /revoke all on function public\.study_batch\(jsonb\) from public, anon, authenticated;/,
  );
  assert.match(
    batch,
    /grant execute on function public\.study_batch\(jsonb\) to service_role;/,
  );

  const overview = await readFile(
    new URL("../components/finals/AiOverview.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    overview,
    /scope_key='global' OR scope_key LIKE 'global:%'/,
    "AiOverview must aggregate legacy and striped global scopes",
  );
  assert.ok(
    !overview.includes("unixepoch()"),
    "AiOverview must not use SQLite-only unixepoch() syntax",
  );
  assert.match(
    overview,
    /\.first<number>\("count"\)/,
    "AiOverview must read the count column returned by Postgres",
  );
  assert.ok(
    !overview.includes('.first<number>("count(*)")'),
    "AiOverview must not assume a bare count(*) column name",
  );
}

await verifyMigrationContracts();

const serverDir = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(serverDir, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);

const course = "pharmacokinetics";
const courseData = JSON.parse(
  await readFile(new URL(`../data/${course}.json`, import.meta.url), "utf8"),
);
const objective =
  courseData.objectives.find((entry) => entry.topic === "Vancomycin") ??
  courseData.objectives[0];
const pageText =
  "The blue classroom card is the marked reference. " +
  "Beta-blocker pharmacology changes heart rate and blood pressure. " +
  "Teaching handout for pharmacokinetics.";
const documentsDigest = [...courseData.documents]
  .sort((a, b) => a.id.localeCompare(b.id))
  .map(({ id, sha256, pages }) => [id, sha256, pages]);
const manifest = createHash("sha256")
  .update(JSON.stringify(documentsDigest))
  .digest("hex");

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE finals_ai_calls (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    pool TEXT NOT NULL
  );
  CREATE TABLE finals_ai_admissions (
    call_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (call_id, scope_key)
  );
  CREATE TABLE finals_ai_active (
    call_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (call_id, scope_key)
  );
  CREATE TABLE finals_ai_rate_counters (
    scope_key TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (scope_key, window_start)
  );
  CREATE TABLE finals_ai_active_counters (
    scope_key TEXT PRIMARY KEY,
    active_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO finals_ai_active_counters(scope_key, active_count, updated_at) VALUES
    ('anon-global', 0, 0),
    ('global', 0, 0);
`);

let providerCalls = 0;
let admitRpcCalls = 0;
const studyBatchLog = [];

function runStudyBatch(statements) {
  studyBatchLog.push(statements.map((item) => item.query));
  const out = [];
  sqlite.exec("BEGIN");
  try {
    for (const { query, args = [] } of statements) {
      const bound = [];
      const sql = query
        .replace(
          /\(\$1->>(\d+)\)(?:::bigint)?|\(\$1->(\d+)\)/g,
          (_, textIndex, jsonIndex) => {
            const raw = args[Number(textIndex ?? jsonIndex)];
            bound.push(Array.isArray(raw) ? JSON.stringify(raw) : raw);
            return "?";
          },
        )
        .trim();
      const stmt = sqlite.prepare(sql);
      if (/^(select|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
        const rows = stmt.all(...bound);
        out.push({ results: rows, meta: { changes: rows.length }, success: true });
      } else {
        const info = stmt.run(...bound);
        out.push({
          results: [],
          meta: { changes: Number(info.changes ?? 0) },
          success: true,
        });
      }
    }
    sqlite.exec("COMMIT");
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
  return out;
}

function isCounterScope(scopeKey) {
  return scopeKey === "global" || scopeKey === "anon-global";
}

function releaseAiCall(callId) {
  const rows = sqlite
    .prepare("SELECT scope_key FROM finals_ai_active WHERE call_id=?")
    .all(callId);
  if (rows.length === 0) return;
  const decrements = new Map();
  for (const row of rows) {
    if (!isCounterScope(row.scope_key)) continue;
    decrements.set(row.scope_key, (decrements.get(row.scope_key) ?? 0) + 1);
  }
  sqlite.prepare("DELETE FROM finals_ai_active WHERE call_id=?").run(callId);
  for (const [scopeKey, count] of decrements) {
    sqlite
      .prepare(
        "UPDATE finals_ai_active_counters SET active_count = MAX(0, active_count - ?) WHERE scope_key=?",
      )
      .run(count, scopeKey);
  }
}

function admitAiCall(params) {
  const now = Number(params.p_now);
  const windowStart = Number(params.p_window_start);
  const callId = String(params.p_call_id);
  const admissionExpires = Number(params.p_admission_expires_at);
  const activeExpires = Number(params.p_active_expires_at);
  const checks = [];
  const addRow = (scopeKey, perMinute, concurrent, deniedScope) => {
    if (scopeKey == null) return;
    checks.push({
      kind: "row",
      scopeKey: String(scopeKey),
      perMinute: Number(perMinute),
      concurrent: Number(concurrent),
      deniedScope,
    });
  };
  const addCounter = (scopeKey, perMinute, concurrent, deniedScope) => {
    if (perMinute == null) return;
    checks.push({
      kind: "counter",
      scopeKey,
      perMinute: Number(perMinute),
      concurrent: Number(concurrent),
      deniedScope,
    });
  };
  addRow(params.p_user_scope, params.p_user_per_minute, params.p_user_concurrent, "user");
  addRow(params.p_anon_ip_scope, params.p_anon_ip_per_minute, params.p_anon_ip_concurrent, "anon-ip");
  addRow(params.p_ip_scope, params.p_ip_per_minute, params.p_ip_concurrent, "ip");
  addCounter(
    "anon-global",
    params.p_anon_global_per_minute,
    params.p_anon_global_concurrent,
    "anon-global",
  );
  addCounter("global", params.p_global_per_minute, params.p_global_concurrent, "global");

  sqlite.prepare("DELETE FROM finals_ai_rate_counters WHERE expires_at<=?").run(now);
  sqlite
    .prepare(
      `DELETE FROM finals_ai_active
       WHERE expires_at<=?
         AND scope_key NOT IN ('global', 'anon-global')
         AND scope_key NOT LIKE 'global:%'
         AND scope_key NOT LIKE 'anon-global:%'`,
    )
    .run(now);

  const rateCount = (check) => {
    const row = sqlite
      .prepare(
        "SELECT count FROM finals_ai_rate_counters WHERE scope_key=? AND window_start=? AND expires_at>?",
      )
      .get(check.scopeKey, windowStart, now);
    return Number(row?.count ?? 0);
  };
  const rowConcurrentCount = (check) =>
    Number(
      sqlite
        .prepare("SELECT COUNT(*) AS c FROM finals_ai_active WHERE scope_key=? AND expires_at>?")
        .get(check.scopeKey, now).c,
    );
  const counterActive = (scopeKey) =>
    Number(
      sqlite
        .prepare("SELECT active_count FROM finals_ai_active_counters WHERE scope_key=?")
        .get(scopeKey).active_count,
    );

  for (const check of checks) {
    if (rateCount(check) >= check.perMinute) {
      return { admitted: false, scope: check.deniedScope, kind: "rate" };
    }
    if (check.kind === "row") {
      if (rowConcurrentCount(check) >= check.concurrent) {
        return { admitted: false, scope: check.deniedScope, kind: "concurrency" };
      }
      continue;
    }
    if (counterActive(check.scopeKey) < check.concurrent) continue;
    // Self-heal expired leases for this counter scope in full, then recheck live rows.
    sqlite
      .prepare(
        `DELETE FROM finals_ai_active
         WHERE (scope_key=? OR scope_key LIKE ?) AND expires_at<=?`,
      )
      .run(check.scopeKey, `${check.scopeKey}:%`, now);
    const live = Number(
      sqlite
        .prepare(
          `SELECT COUNT(*) AS c FROM finals_ai_active
           WHERE (scope_key=? OR scope_key LIKE ?) AND expires_at>?`,
        )
        .get(check.scopeKey, `${check.scopeKey}:%`, now).c,
    );
    if (live >= check.concurrent) {
      return { admitted: false, scope: check.deniedScope, kind: "concurrency" };
    }
    sqlite
      .prepare("UPDATE finals_ai_active_counters SET active_count=?, updated_at=? WHERE scope_key=?")
      .run(live, now, check.scopeKey);
  }

  for (const check of checks) {
    sqlite
      .prepare(
        `INSERT INTO finals_ai_rate_counters(scope_key, window_start, count, expires_at)
         VALUES (?,?,?,?)
         ON CONFLICT(scope_key, window_start) DO UPDATE SET
           count = finals_ai_rate_counters.count + 1,
           expires_at = MAX(finals_ai_rate_counters.expires_at, excluded.expires_at)`,
      )
      .run(check.scopeKey, windowStart, 1, admissionExpires);
    if (check.kind === "counter") {
      sqlite
        .prepare(
          `UPDATE finals_ai_active_counters
           SET active_count = active_count + 1, updated_at = ?
           WHERE scope_key=?`,
        )
        .run(now, check.scopeKey);
    }
    sqlite
      .prepare("INSERT INTO finals_ai_active(call_id, scope_key, expires_at) VALUES (?,?,?)")
      .run(callId, check.scopeKey, activeExpires);
  }
  if (params.p_user_id && params.p_day && params.p_pool) {
    sqlite
      .prepare("INSERT INTO finals_ai_calls(id, user_id, day, pool) VALUES (?,?,?,?)")
      .run(callId, String(params.p_user_id), String(params.p_day), String(params.p_pool));
  }
  return { admitted: true };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const sendJson = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/rest/v1/courses") {
    const row = { id: course, manifest, revision: "fixture-revision" };
    const single = (req.headers.accept ?? "").includes("vnd.pgrst.object");
    sendJson(200, single ? row : [row]);
    return;
  }
  if (url.pathname === "/rest/v1/documents") {
    sendJson(200, courseData.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })));
    return;
  }
  if (url.pathname === "/rest/v1/pages") {
    const filter = url.searchParams.get("document_id") ?? "";
    const ids = filter.startsWith("in.(")
      ? filter.slice(4, -1).split(",").map((id) => id.replace(/^"|"$/g, ""))
      : filter.startsWith("eq.") ? [filter.slice(3)] : courseData.documents.map(({ id }) => id);
    const rows = ids.flatMap((id) => {
      const doc = courseData.documents.find((entry) => entry.id === id);
      if (!doc) return [];
      return Array.from({ length: doc.pages }, (_, index) => ({
        documentId: doc.id,
        page: index + 1,
        purpose: "teaching",
        text: `${pageText} ${doc.id} page ${index + 1}.`,
      }));
    });
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam === null ? rows.length : Number(limitParam);
    if (req.method === "HEAD") {
      res.writeHead(200, {
        "Content-Range": rows.length ? `0-${rows.length - 1}/${rows.length}` : "*/0",
      });
      res.end();
      return;
    }
    sendJson(200, rows.slice(offset, offset + limit));
    return;
  }
  if (url.pathname === "/rest/v1/rpc/hybrid_search" && req.method === "POST") {
    sendJson(200, []);
    return;
  }
  if (url.pathname === "/rest/v1/rpc/study_batch" && req.method === "POST") {
    const requestChunks = [];
    for await (const chunk of req) requestChunks.push(chunk);
    const body = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
    try {
      sendJson(200, runStudyBatch(body.statements ?? []));
    } catch (error) {
      sendJson(400, { message: error.message, code: "P0001" });
    }
    return;
  }
  if (url.pathname === "/rest/v1/rpc/admit_ai_call" && req.method === "POST") {
    const requestChunks = [];
    for await (const chunk of req) requestChunks.push(chunk);
    const body = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
    admitRpcCalls++;
    sendJson(200, admitAiCall(body));
    return;
  }
  if (url.pathname === "/rest/v1/rpc/release_ai_call" && req.method === "POST") {
    const requestChunks = [];
    for await (const chunk of req) requestChunks.push(chunk);
    const body = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
    if (body.p_call_id) releaseAiCall(String(body.p_call_id));
    sendJson(200, null);
    return;
  }
  if (url.pathname === "/rest/v1/rpc/admit_rate_scopes" && req.method === "POST") {
    const requestChunks = [];
    for await (const chunk of req) requestChunks.push(chunk);
    const body = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
    const windowStart = Number(body.p_window_start);
    const expiresAt = Number(body.p_expires_at);
    const scopes = Array.isArray(body.p_scopes) ? body.p_scopes : [];
    const deduped = new Map();
    for (const item of scopes) {
      const key = String(item.scope_key).trim();
      const limit = Number(item.limit);
      deduped.set(key, deduped.has(key) ? Math.min(deduped.get(key), limit) : limit);
    }
    const ordered = [...deduped.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    sqlite.exec("BEGIN");
    try {
      let deniedScope = null;
      for (const [scopeKey, limit] of ordered) {
        if (limit <= 0) {
          deniedScope = scopeKey;
          break;
        }
        const existing = sqlite
          .prepare("SELECT count FROM finals_ai_rate_counters WHERE scope_key=? AND window_start=?")
          .get(scopeKey, windowStart);
        if (!existing) {
          sqlite
            .prepare("INSERT INTO finals_ai_rate_counters(scope_key,window_start,count,expires_at) VALUES (?,?,1,?)")
            .run(scopeKey, windowStart, expiresAt);
        } else if (Number(existing.count) < limit) {
          sqlite
            .prepare("UPDATE finals_ai_rate_counters SET count=count+1, expires_at=MAX(expires_at, ?) WHERE scope_key=? AND window_start=?")
            .run(expiresAt, scopeKey, windowStart);
        } else {
          deniedScope = scopeKey;
          break;
        }
      }
      if (deniedScope !== null) {
        sqlite.exec("ROLLBACK");
        sendJson(200, { admitted: false, scope: deniedScope });
        return;
      }
      sqlite.exec("COMMIT");
      sendJson(200, { admitted: true });
      return;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      sendJson(400, { message: error.message, code: "P0001" });
      return;
    }
  }
  if (url.pathname === "/rest/v1/rpc/refund_rate_scopes" && req.method === "POST") {
    const requestChunks = [];
    for await (const chunk of req) requestChunks.push(chunk);
    const body = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
    const keys = Array.isArray(body.p_scope_keys) ? body.p_scope_keys : [];
    const windowStart = Number(body.p_window_start);
    for (const key of keys) {
      sqlite
        .prepare("UPDATE finals_ai_rate_counters SET count=MAX(0, count-1) WHERE scope_key=? AND window_start=?")
        .run(String(key), windowStart);
    }
    sendJson(200, null);
    return;
  }
  if (url.pathname === "/rest/v1/rpc/course_question_bank" && req.method === "POST") {
    const requestChunks = [];
    for await (const chunk of req) requestChunks.push(chunk);
    const body = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
    sendJson(200, await courseQuestionBank(body.course_id, body.exam_version ?? null));
    return;
  }
  if (url.pathname === "/embeddings" && req.method === "POST") {
    sendJson(503, { error: { message: "fixture embeddings unavailable" } });
    return;
  }
  if (url.pathname === "/chat/completions" && req.method === "POST") {
    const requestChunks = [];
    for await (const chunk of req) requestChunks.push(chunk);
    const request = JSON.parse(Buffer.concat(requestChunks).toString("utf8"));
    providerCalls++;
    const input = JSON.parse(request.messages[1].content);
    let content;
    if (input.task?.startsWith("Read every")) {
      assert.ok(Array.isArray(input.evidence) && input.evidence.length, "provider request must include lecture evidence");
      content = JSON.stringify({ notes: "Fixture lecture outline." });
    } else if (input.task?.startsWith("Write ")) {
      const evidence = input.evidence?.[0];
      const citation = Array.isArray(evidence) ? evidence[0] : evidence?.id;
      assert.ok(citation, "provider request must include evidence");
      content = JSON.stringify({
        items: [{
          stem: "Which synthetic classroom reference card is the marked study example?",
          options: ["Blue classroom card", "Red classroom card", "Green classroom card", "Purple classroom card"],
          answer: 0,
          citation,
        }],
      });
    } else {
      assert.fail("Unexpected guest generation task: " + input.task);
    }
    if (request.stream) {
      const payload =
        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(payload);
    } else {
      sendJson(200, { choices: [{ message: { content }, finish_reason: "stop" }] });
    }
    return;
  }
  sendJson(404, { error: "not found" });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const supabaseUrl = `http://127.0.0.1:${port}`;

const worker = new Miniflare(convertV4MiniflareOptions({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, serverDir)),
  })),
  modulesRoot: fileURLToPath(serverDir),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    SUPABASE_URL: supabaseUrl,
    SUPABASE_PUBLISHABLE_KEY: "test-pub-key",
    SUPABASE_SECRET_KEY: "test-secret-key",
    OU_LITELLM_BASE_URL: supabaseUrl,
    OU_LITELLM_API_KEY: "fixture-token",
    GUIDED_LEARNING_TEXT_MODEL: "fixture-model",
    FINALS_AI_ALTERNATE_ENABLED: "false",
    FINALS_LIVE_AI: "true",
    FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key",
    FINALS_RATE_LIMIT_KEY: "fixture-rate-limit-key",
    FINALS_AI_ANON_PER_MINUTE: "5",
    FINALS_AI_ANON_CONCURRENT: "4",
    FINALS_AI_ANON_GLOBAL_PER_MINUTE: "100",
    FINALS_AI_ANON_GLOBAL_CONCURRENT: "10",
    FINALS_AI_GLOBAL_PER_MINUTE: "1000",
  },
}));

const endpoint = `http://localhost/api/finals/${course}/guest-ai`;
const headers = {
  "Content-Type": "application/json",
  Origin: "http://localhost",
  "Sec-Fetch-Site": "same-origin",
  "CF-Connecting-IP": "203.0.113.10",
};
const post = async (payload, cookie) => {
  const response = await worker.dispatchFetch(endpoint, {
    method: "POST",
    headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  return { response, text, body: text ? JSON.parse(text) : undefined };
};

try {
  const created = await post({
    action: "create", id: crypto.randomUUID(), title: "Admission fixture",
    settings: {
      total: 1, multipleChoice: 1, calculations: 0, mode: "study",
      focus: { kind: "objectives", ids: [objective.id] },
    },
  }, "");
  assert.equal(created.response.status, 201, created.text);
  const guestCookie = created.response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(guestCookie, "guest AI draft must issue a session cookie");
  assert.equal(providerCalls, 0);

  const allowed = await post({ action: "advance", continuation: created.body.continuation }, guestCookie);
  assert.equal(allowed.response.status, 200, allowed.text);
  assert.equal(allowed.body.build.status, "building", allowed.text);
  assert.ok(allowed.body.continuation, "guest draft continuation must persist");
  assert.equal(providerCalls, 1);
  assert.ok(admitRpcCalls >= 1, "provider admission must use admit_ai_call RPC");
  assert.ok(
    !studyBatchLog.some((queries) =>
      queries.some((query) => /INSERT INTO finals_ai_admissions/i.test(query)),
    ),
    "provider admission must not emulate admission through study_batch inserts",
  );
  const admitted = sqlite
    .prepare("SELECT COUNT(*) AS total FROM finals_ai_rate_counters")
    .get();
  assert.ok(admitted.total >= 1, "an allowed provider call must persist its admission window");
  const userScope = sqlite
    .prepare(`SELECT scope_key,window_start,expires_at FROM finals_ai_rate_counters
      WHERE scope_key LIKE 'user:%' LIMIT 1`)
    .get();
  assert.ok(userScope, "the admitted provider call must include a per-user scope");
  const globalScope = sqlite
    .prepare(`SELECT scope_key FROM finals_ai_rate_counters
      WHERE scope_key = 'global' LIMIT 1`)
    .get();
  assert.ok(globalScope, "the admitted provider call must include the unstriped global counter scope");
  const globalActive = sqlite
    .prepare(`SELECT active_count FROM finals_ai_active_counters WHERE scope_key = 'global'`)
    .get();
  assert.ok(
    globalActive && Number(globalActive.active_count) >= 0 && Number(globalActive.active_count) <= 1,
    "the admitted provider call must track and release the global active counter",
  );

  sqlite
    .prepare(
      `UPDATE finals_ai_rate_counters SET count = 200
       WHERE scope_key=? AND window_start=?`,
    )
    .run(userScope.scope_key, userScope.window_start);
  const rateRowsBefore = sqlite
    .prepare("SELECT COUNT(*) AS total FROM finals_ai_rate_counters")
    .get().total;
  const activeRowsBefore = sqlite
    .prepare("SELECT COUNT(*) AS total FROM finals_ai_active")
    .get().total;
  const adoptBefore = admitRpcCalls;

  const denied = await post({ action: "advance", continuation: allowed.body.continuation }, guestCookie);
  assert.equal(denied.response.status, 429, denied.text);
  assert.match(denied.response.headers.get("retry-after") ?? "", /^\d+$/);
  assert.ok(admitRpcCalls > adoptBefore, "denied admission must still use admit_ai_call RPC");
  assert.equal(providerCalls, 1, "Denied admission must happen before the provider request");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS total FROM finals_ai_rate_counters").get().total,
    rateRowsBefore,
    "Denied admission must not leave orphan rate counter rows",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS total FROM finals_ai_active").get().total,
    activeRowsBefore,
    "Denied admission must not leave orphan active leases",
  );
  const audit = sqlite
    .prepare("SELECT COUNT(*) AS total FROM finals_ai_calls")
    .get();
  assert.equal(audit.total, 1, "Denied provider admission must not create a usage row");
  console.log(
    "AI admission verified atomic per-user limiting, admit_ai_call RPC usage, Retry-After, and zero provider/audit writes after denial.",
  );
} finally {
  await worker.dispose();
  await new Promise((resolve) => server.close(resolve));
  sqlite.close();
}
