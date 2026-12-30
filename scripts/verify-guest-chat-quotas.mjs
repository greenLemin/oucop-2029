import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { courseQuestionBank } from "./fixture-course-bank.mjs";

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
CREATE TABLE finals_ai_rate_counters (
  scope_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(scope_key, window_start)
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
  pinned INTEGER NOT NULL DEFAULT 0,
  quota_tier TEXT GENERATED ALWAYS AS (
    CASE
      WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:' THEN 'tutor-account'
      WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 6) = 'guest:' THEN 'guest'
      ELSE 'private-chat'
    END
  ) STORED NOT NULL,
  quota_account TEXT GENERATED ALWAYS AS (
    CASE
      WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:'
        THEN substr(owner_id, instr(substr(owner_id, 7), ':') + 15)
      ELSE owner_id
    END
  ) STORED NOT NULL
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
  created_at INTEGER NOT NULL,
  quota_tier TEXT GENERATED ALWAYS AS (
    CASE
      WHEN user_id LIKE 'tutor:%' AND instr(substr(user_id, 7), ':') > 0 AND substr(user_id, instr(substr(user_id, 7), ':') + 7, 8) = 'account:' THEN 'tutor-account'
      WHEN user_id LIKE 'tutor:%' AND instr(substr(user_id, 7), ':') > 0 AND substr(user_id, instr(substr(user_id, 7), ':') + 7, 6) = 'guest:' THEN 'guest'
      ELSE 'private-chat'
    END
  ) STORED NOT NULL,
  quota_account TEXT GENERATED ALWAYS AS (
    CASE
      WHEN user_id LIKE 'tutor:%' AND instr(substr(user_id, 7), ':') > 0 AND substr(user_id, instr(substr(user_id, 7), ':') + 7, 8) = 'account:'
        THEN substr(user_id, instr(substr(user_id, 7), ':') + 15)
      ELSE user_id
    END
  ) STORED NOT NULL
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
  quota_tier TEXT GENERATED ALWAYS AS (
    CASE
      WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:' THEN 'tutor-account'
      WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 6) = 'guest:' THEN 'guest'
      ELSE 'private-chat'
    END
  ) STORED NOT NULL,
  quota_account TEXT GENERATED ALWAYS AS (
    CASE
      WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:'
        THEN substr(owner_id, instr(substr(owner_id, 7), ':') + 15)
      ELSE owner_id
    END
  ) STORED NOT NULL,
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
CREATE TABLE chat_capabilities (
  key TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE finals_guest_steps (
  session_hash TEXT NOT NULL,
  build_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  result_key TEXT,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (session_hash, build_id, step_id)
);
CREATE TABLE finals_question_reports (
  id TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE finals_report_snapshots (
  report_id TEXT PRIMARY KEY NOT NULL,
  item TEXT NOT NULL
);
CREATE TABLE finals_report_proposals (
  report_id TEXT PRIMARY KEY NOT NULL,
  proposal TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX chat_threads_quota_scope ON chat_threads (quota_tier, quota_account);
CREATE INDEX chat_threads_quota_tier_updated ON chat_threads (quota_tier, updated_at);
CREATE INDEX chat_skills_quota_scope ON chat_skills (quota_tier, quota_account);
CREATE INDEX chat_attachments_quota_scope_status ON chat_attachments (quota_tier, quota_account, status);
CREATE INDEX chat_attachments_user ON chat_attachments (user_id);
CREATE INDEX chat_runs_owner ON chat_runs (owner_id);
CREATE INDEX chat_quizzes_thread ON chat_quizzes (thread_id);
CREATE INDEX chat_quizzes_owner ON chat_quizzes (owner_id);
`;

const studyBatchLog = [];
let outboundRpcCount = 0;
const importTutorThreadsLog = [];
// Pin the mock rate-limit window for the lifetime of this ~10s test run so
// bursts in PASS 1/16/17/24 do not spuriously reset when the wall clock
// crosses a :00 minute boundary mid-burst.
const pinnedRateLimitWindowStart = Math.floor(Date.now() / 60_000) * 60_000;

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(schemaSql);

function assertBooleanWhere(sql) {
  if (
    /\bWHERE\s+-?\d+(?=\s*(?:$|\)|AND\b|OR\b|ON\b|ORDER\b|LIMIT\b|GROUP\b|UNION\b))/i.test(
      sql,
    )
  )
    throw new Error("Invalid non-boolean WHERE predicate: " + sql);
}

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
  assertBooleanWhere(sql);
  return { sql, bound };
}
assert.throws(
  () =>
    translateQuery(
      "INSERT INTO finals_ai_admissions(call_id) SELECT ($1->>'0') WHERE 0",
      ["lock"],
    ),
  /non-boolean WHERE/,
  "mock must reject integer WHERE predicates like PostgreSQL",
);

function runStudyBatch(statements, lockKeys = [], gate = null) {
  const queries = statements.map((item) => item.query);
  queries.lockKeys = Array.isArray(lockKeys) ? lockKeys : [];
  queries.gate = gate?.query ?? null;
  studyBatchLog.push(queries);
  const out = [];
  sqlite.exec("BEGIN");
  try {
    let gatePassed = true;
    if (gate != null) {
      if (typeof gate !== "object" || typeof gate.query !== "string") {
        throw new Error("Invalid study operation");
      }
      const gateTrimmed = gate.query.trim();
      if (!/^select\s/i.test(gateTrimmed)) {
        throw new Error("Invalid study operation: " + gateTrimmed);
      }
      const { sql: gateSql, bound: gateBound } = translateQuery(
        gateTrimmed,
        gate.args ?? [],
      );
      gatePassed = sqlite.prepare(gateSql).all(...gateBound).length > 0;
    }
    for (const item of statements) {
      if (
        /\b(chat_search|to_tsvector|websearch_to_tsquery|#>>)\b/i.test(
          item.query,
        ) ||
        /\bWITH RECURSIVE\b/i.test(item.query)
      ) {
        out.push({ results: [], meta: { changes: 0 }, success: true });
        continue;
      }
      let args = item.args ?? [];
      if (
        /INSERT INTO finals_ai_admissions\(call_id,scope_key,window_start,expires_at\)/i.test(
          item.query,
        ) &&
        args.length === 8
      ) {
        args = [...args];
        args[2] = pinnedRateLimitWindowStart;
        args[3] = Math.max(Number(args[3]), Number(args[6]) + 120_000);
        args[5] = pinnedRateLimitWindowStart;
      }
      const { sql, bound } = translateQuery(item.query, args);
      if (!gatePassed && !/^select\s/i.test(sql)) {
        out.push({ results: [], meta: { changes: 0 }, success: true });
        continue;
      }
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

function admitAiCall(params) {
  const now = Number(params.p_now);
  const windowStart = pinnedRateLimitWindowStart;
  const callId = String(params.p_call_id);
  const admissionExpires = Math.max(Number(params.p_admission_expires_at), now + 120_000);
  const activeExpires = Number(params.p_active_expires_at);
  let hash = 0;
  for (const ch of callId) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) >>> 0;
  const stripe = hash & 15;
  const checks = [];
  const addExact = (scopeKey, perMinute, concurrent, deniedScope) => {
    if (scopeKey == null) return;
    const key = String(scopeKey);
    checks.push({
      scopeKey: key,
      legacy: key,
      exact: true,
      perMinute: Number(perMinute),
      concurrent: Number(concurrent),
      deniedScope,
    });
  };
  addExact(params.p_user_scope, params.p_user_per_minute, params.p_user_concurrent, "user");
  addExact(params.p_anon_ip_scope, params.p_anon_ip_per_minute, params.p_anon_ip_concurrent, "anon-ip");
  addExact(params.p_ip_scope, params.p_ip_per_minute, params.p_ip_concurrent, "ip");
  if (params.p_anon_global_per_minute != null) {
    checks.push({
      scopeKey: `anon-global:${stripe}`,
      legacy: "anon-global",
      exact: false,
      perMinute: Number(params.p_anon_global_per_minute),
      concurrent: Number(params.p_anon_global_concurrent),
      deniedScope: "anon-global",
    });
  }
  checks.push({
    scopeKey: `global:${stripe}`,
    legacy: "global",
    exact: false,
    perMinute: Number(params.p_global_per_minute),
    concurrent: Number(params.p_global_concurrent),
    deniedScope: "global",
  });

  sqlite.prepare("DELETE FROM finals_ai_admissions WHERE expires_at<=?").run(now);
  sqlite.prepare("DELETE FROM finals_ai_active WHERE expires_at<=?").run(now);
  const rateCount = (check) =>
    check.exact
      ? sqlite.prepare(
          "SELECT COUNT(*) AS c FROM finals_ai_admissions WHERE scope_key=? AND window_start=? AND expires_at>?",
        ).get(check.scopeKey, windowStart, now).c
      : sqlite.prepare(
          "SELECT COUNT(*) AS c FROM finals_ai_admissions WHERE (scope_key=? OR scope_key LIKE ?) AND window_start=? AND expires_at>?",
        ).get(check.legacy, check.legacy + ":%", windowStart, now).c;
  const concurrentCount = (check) =>
    check.exact
      ? sqlite.prepare(
          "SELECT COUNT(*) AS c FROM finals_ai_active WHERE scope_key=? AND expires_at>?",
        ).get(check.scopeKey, now).c
      : sqlite.prepare(
          "SELECT COUNT(*) AS c FROM finals_ai_active WHERE (scope_key=? OR scope_key LIKE ?) AND expires_at>?",
        ).get(check.legacy, check.legacy + ":%", now).c;

  for (const check of checks) {
    if (Number(rateCount(check)) >= check.perMinute) {
      return { admitted: false, scope: check.deniedScope, kind: "rate" };
    }
    if (Number(concurrentCount(check)) >= check.concurrent) {
      return { admitted: false, scope: check.deniedScope, kind: "concurrency" };
    }
  }
  for (const check of checks) {
    sqlite.prepare(
      "INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) VALUES (?,?,?,?)",
    ).run(callId, check.scopeKey, windowStart, admissionExpires);
    sqlite.prepare(
      "INSERT INTO finals_ai_active(call_id,scope_key,expires_at) VALUES (?,?,?)",
    ).run(callId, check.scopeKey, activeExpires);
  }
  return { admitted: true };
}

const server = createServer(async (req, res) => {
  outboundRpcCount += 1;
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
    if (auth === "Bearer student2-token") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "student-2",
        email: "student2@ou.edu",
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
      const data = runStudyBatch(
        body.statements ?? [],
        body.lock_keys ?? [],
        body.gate ?? null,
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: error.message, code: "P0001" }));
    }
    return;
  }
  if (url.pathname === "/rest/v1/rpc/admit_rate_scopes" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const now = Number(body.p_now);
    const windowStart = pinnedRateLimitWindowStart;
    const expiresAt = Math.max(Number(body.p_expires_at), now + 120_000);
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
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ admitted: false, scope: deniedScope }));
        return;
      }
      sqlite.exec("COMMIT");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ admitted: true }));
    } catch (error) {
      sqlite.exec("ROLLBACK");
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: error.message, code: "P0001" }));
    }
    void now;
    return;
  }
  if (url.pathname === "/rest/v1/rpc/refund_rate_scopes" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const keys = Array.isArray(body.p_scope_keys) ? body.p_scope_keys : [];
    const windowStart = pinnedRateLimitWindowStart;
    for (const key of keys) {
      sqlite
        .prepare("UPDATE finals_ai_rate_counters SET count=MAX(0, count-1) WHERE scope_key=? AND window_start=?")
        .run(String(key), windowStart);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("null");
    return;
  }
  if (url.pathname === "/rest/v1/rpc/admit_ai_call" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(admitAiCall(body)));
    return;
  }
  if (url.pathname === "/rest/v1/rpc/release_ai_call" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body.p_call_id) {
      sqlite.prepare("DELETE FROM finals_ai_active WHERE call_id=?").run(String(body.p_call_id));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end("null");
    return;
  }
  if (url.pathname === "/rest/v1/rpc/sweep_expired_ai_admissions" && req.method === "POST") {
    for await (const chunk of req) void chunk;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        finals_ai_admissions: 0,
        finals_ai_active: 0,
        finals_ai_rate_counters: 0,
        finals_ai_calls: 0,
        has_more: false,
      }),
    );
    return;
  }
  if (url.pathname === "/rest/v1/rpc/schema_parity_status" && req.method === "POST") {
    for await (const chunk of req) void chunk;
    const contract = JSON.parse(
      readFileSync(new URL("../lib/schema-parity-contract.json", import.meta.url), "utf8"),
    );
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        extensions: ["btree_gin", "plpgsql", "vector"],
        schemas: ["information_schema", "pg_catalog", "public", "study", "supabase_migrations"],
        roles: ["anon", "authenticated", "service_role"],
        migrationsTableExists: true,
        appliedMigrations: [
          ...contract.expectedMigrations.map((m) => m.version),
          ...Object.keys(contract.expectedOutOfBandRemoteMigrations),
        ],
        functions: contract.requiredRpcs.map((rpc) => ({
          schema: rpc.schema,
          name: rpc.name,
          signature: `${rpc.schema}.${rpc.name}(${rpc.argTypes.join(",")})`,
          argTypes: [...rpc.argTypes],
          argCount: rpc.argTypes.length,
          serviceRoleExecute: true,
          anonExecute: false,
          authenticatedExecute: false,
          publicExecute: false,
        })),
        columns: contract.requiredColumns.map((col) => ({
          schema: col.schema,
          table: col.table,
          column: col.column,
          dataType: col.dataType ?? "text",
          isGenerated: col.isGenerated ?? "NEVER",
        })),
        indexes: contract.requiredIndexes.map((idx) => ({
          schema: idx.schema,
          table: idx.table,
          name: idx.name,
          isValid: true,
          isReady: true,
          accessMethod: idx.accessMethod ?? "btree",
        })),
      }),
    );
    return;
  }
  if (url.pathname === "/rest/v1/rpc/import_tutor_threads" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    try {
      const fromOwners = Array.isArray(body.p_from_owners) ? body.p_from_owners.map(String) : [];
      const toOwners = Array.isArray(body.p_to_owners) ? body.p_to_owners.map(String) : [];
      if (!fromOwners.length || fromOwners.length !== toOwners.length) {
        throw new Error("Invalid tutor import owner mappings");
      }
      const accountScope = String(body.p_account_scope ?? "");
      const activeRunCutoff = Number(body.p_active_run_cutoff);
      const uploadCutoff = Number(body.p_upload_cutoff);
      const limits = body.p_limits ?? {};
      const slots = fromOwners.map(() => "?").join(",");
      const lockKeys = ["quota:guest-chat", "quota:tutor-account"];

      const activeAttachmentSql = `(
        a.status != 'uploading'
        OR EXISTS (
          SELECT 1 FROM chat_upload_sessions s
          WHERE s.attachment_id = a.id
            AND ((s.state = 'open' AND s.created_at >= ?)
              OR (s.state IN ('part','completing','deleting') AND s.lease_at >= ?))
        )
        OR (
          NOT EXISTS (SELECT 1 FROM chat_upload_sessions s WHERE s.attachment_id = a.id)
          AND a.created_at >= ?
        )
      )`;

      const transcriptChars = (predicate, args) => {
        const msg = sqlite.prepare(
          `SELECT COALESCE(SUM(length(m.text)+length(m.payload)+length(COALESCE(m.citations,''))+length(COALESCE(m.usage,''))),0) AS c
           FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${predicate}`,
        ).get(...args).c;
        const reasoning = sqlite.prepare(
          `SELECT COALESCE(SUM(length(r.content)+length(r.summary)),0) AS c
           FROM chat_message_reasoning r JOIN chat_messages m ON m.id=r.message_id
           JOIN chat_threads t ON t.id=m.thread_id WHERE ${predicate}`,
        ).get(...args).c;
        const runs = sqlite.prepare(
          `SELECT COALESCE(SUM(length(cr.payload)),0) AS c
           FROM chat_runs cr JOIN chat_threads t ON t.id=cr.thread_id WHERE ${predicate}`,
        ).get(...args).c;
        const quizzes = sqlite.prepare(
          `SELECT COALESCE(SUM(length(q.payload)),0) AS c
           FROM chat_quizzes q JOIN chat_threads t ON t.id=q.thread_id WHERE ${predicate}`,
        ).get(...args).c;
        return Number(msg) + Number(reasoning) + Number(runs) + Number(quizzes);
      };

      let outcome;
      sqlite.exec("BEGIN");
      try {
        const hasGuestData = sqlite.prepare(
          `SELECT 1 AS found FROM chat_threads WHERE owner_id IN (${slots})
           UNION ALL SELECT 1 FROM chat_skills WHERE owner_id IN (${slots}) LIMIT 1`,
        ).get(...fromOwners, ...fromOwners);
        if (!hasGuestData) {
          outcome = { status: "empty", threads: 0, skills: 0, imported: 0 };
        } else {
          const busy = sqlite.prepare(
            `SELECT 1 AS found FROM chat_threads
             WHERE owner_id IN (${slots}) AND active_run_id IS NOT NULL AND updated_at > ? LIMIT 1`,
          ).get(...fromOwners, activeRunCutoff);
          if (busy) {
            outcome = { status: "busy", threads: 0, skills: 0, imported: 0 };
          } else {
            const accountThreadPred = `((t.quota_tier = 'tutor-account' AND t.quota_account = ?) OR (t.quota_tier = 'guest' AND t.quota_account IN (${slots})))`;
            const globalThreadPred = `(t.quota_tier = 'tutor-account' OR (t.quota_tier = 'guest' AND t.quota_account IN (${slots})))`;
            const accountAttPred = `((a.quota_tier = 'tutor-account' AND a.quota_account = ?) OR (a.quota_tier = 'guest' AND a.quota_account IN (${slots})))`;
            const globalAttPred = `(a.quota_tier = 'tutor-account' OR (a.quota_tier = 'guest' AND a.quota_account IN (${slots})))`;
            const accountArgs = [accountScope, ...fromOwners];
            const globalArgs = [...fromOwners];

            const accountThreads = Number(sqlite.prepare(
              `SELECT COUNT(*) AS c FROM chat_threads WHERE ((quota_tier = 'tutor-account' AND quota_account = ?) OR (quota_tier = 'guest' AND quota_account IN (${slots})))`,
            ).get(...accountArgs).c);
            const globalThreads = Number(sqlite.prepare(
              `SELECT COUNT(*) AS c FROM chat_threads WHERE (quota_tier = 'tutor-account' OR (quota_tier = 'guest' AND quota_account IN (${slots})))`,
            ).get(...globalArgs).c);
            const accountSkills = Number(sqlite.prepare(
              `SELECT COUNT(*) AS c FROM chat_skills WHERE ((quota_tier = 'tutor-account' AND quota_account = ?) OR (quota_tier = 'guest' AND quota_account IN (${slots})))`,
            ).get(...accountArgs).c);
            const globalSkills = Number(sqlite.prepare(
              `SELECT COUNT(*) AS c FROM chat_skills WHERE (quota_tier = 'tutor-account' OR (quota_tier = 'guest' AND quota_account IN (${slots})))`,
            ).get(...globalArgs).c);
            const accountAtt = sqlite.prepare(
              `SELECT COUNT(*) AS c, COALESCE(SUM(a.size),0) AS bytes FROM chat_attachments a WHERE ${accountAttPred} AND ${activeAttachmentSql}`,
            ).get(...accountArgs, uploadCutoff, uploadCutoff, uploadCutoff);
            const globalAtt = sqlite.prepare(
              `SELECT COUNT(*) AS c, COALESCE(SUM(a.size),0) AS bytes FROM chat_attachments a WHERE ${globalAttPred} AND ${activeAttachmentSql}`,
            ).get(...globalArgs, uploadCutoff, uploadCutoff, uploadCutoff);
            const accountMessages = Number(sqlite.prepare(
              `SELECT COUNT(*) AS c FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${accountThreadPred}`,
            ).get(...accountArgs).c);
            const accountTranscript = transcriptChars(accountThreadPred, accountArgs);
            const globalMessages = Number(sqlite.prepare(
              `SELECT COUNT(*) AS c FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${globalThreadPred}`,
            ).get(...globalArgs).c);
            const globalTranscript = transcriptChars(globalThreadPred, globalArgs);
            const accountChunks = sqlite.prepare(
              `SELECT COUNT(*) AS c, COALESCE(SUM(length(c.content)),0) AS chars
               FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${accountAttPred}`,
            ).get(...accountArgs);
            const globalChunks = sqlite.prepare(
              `SELECT COUNT(*) AS c, COALESCE(SUM(length(c.content)),0) AS chars
               FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${globalAttPred}`,
            ).get(...globalArgs);

            const exceeded =
              accountThreads > Number(limits.max_threads) ||
              globalThreads > Number(limits.max_global_threads) ||
              accountSkills > Number(limits.max_skills) ||
              globalSkills > Number(limits.max_global_skills) ||
              Number(accountAtt.c) > Number(limits.max_files) ||
              Number(accountAtt.bytes) > Number(limits.max_owner_bytes) ||
              Number(globalAtt.c) > Number(limits.max_global_files) ||
              Number(globalAtt.bytes) > Number(limits.max_global_bytes) ||
              accountMessages > Number(limits.max_messages) ||
              accountTranscript > Number(limits.max_transcript_chars) ||
              globalMessages > Number(limits.max_global_messages) ||
              globalTranscript > Number(limits.max_global_transcript_chars) ||
              Number(accountChunks.c) > Number(limits.max_chunks) ||
              Number(accountChunks.chars) > Number(limits.max_chunk_chars) ||
              Number(globalChunks.c) > Number(limits.max_global_chunks) ||
              Number(globalChunks.chars) > Number(limits.max_global_chunk_chars);

            if (exceeded) {
              outcome = { status: "quota_exceeded", threads: 0, skills: 0, imported: 0 };
            } else {
              let skills = 0;
              for (let i = 0; i < fromOwners.length; i += 1) {
                const info = sqlite.prepare(
                  `UPDATE chat_skills SET owner_id=?, slug=CASE WHEN slug IN
                     (SELECT slug FROM chat_skills WHERE owner_id=?) THEN 'g-' || id ELSE slug END
                   WHERE owner_id=?`,
                ).run(toOwners[i], toOwners[i], fromOwners[i]);
                skills += Number(info.changes ?? 0);
              }
              const mapping = fromOwners.map(() => "WHEN ? THEN ?").join(" ");
              const mappingArgs = fromOwners.flatMap((from, idx) => [from, toOwners[idx]]);
              const threads = Number(sqlite.prepare(
                `UPDATE chat_threads SET owner_id=CASE owner_id ${mapping} END WHERE owner_id IN (${slots})`,
              ).run(...mappingArgs, ...fromOwners).changes ?? 0);
              let other = 0;
              for (const table of ["chat_runs", "chat_quizzes", "chat_quiz_attempts", "chat_checkpoints", "chat_attachments"]) {
                const column = table === "chat_attachments" ? "user_id" : "owner_id";
                other += Number(sqlite.prepare(
                  `UPDATE ${table} SET ${column}=CASE ${column} ${mapping} END WHERE ${column} IN (${slots})`,
                ).run(...mappingArgs, ...fromOwners).changes ?? 0);
              }
              const imported = threads + skills + other;
              outcome = {
                status: imported > 0 ? "imported" : "empty",
                threads,
                skills,
                imported,
              };
            }
          }
        }
        sqlite.exec("COMMIT");
      } catch (innerError) {
        sqlite.exec("ROLLBACK");
        throw innerError;
      }
      importTutorThreadsLog.push({ lockKeys, status: outcome.status, fromOwners, toOwners });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(outcome));
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: error.message, code: "P0001" }));
    }
    return;
  }
  if (url.pathname === "/rest/v1/rpc/course_question_bank" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(await courseQuestionBank(body.course_id, body.exam_version ?? null)));
    return;
  }
  if (url.pathname === "/chat/completions" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const eligibilityCall = bodyText.includes("Classify the supplied answer");
    const content = eligibilityCall ? '{"eligible":false}' : "A".repeat(5_000);
    const payload =
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(payload);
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

const mf = new Miniflare(convertV4MiniflareOptions({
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
    FINALS_GUEST_CHAT_MAX_GLOBAL_CHUNK_CHARS: "2100000",
  },
}));

const base = "http://localhost/api/finals/pharmacokinetics/tutor-chat";
const runHourlyGc = async (worker = mf) => {
  const fetcher = await worker.getWorker();
  const res = await fetcher.scheduled({ cron: "0 * * * *" });
  assert.equal(res.outcome, "ok", "hourly scheduled GC handler must succeed");
};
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

  // 6. Expired guest threads (>7d) are excluded from quota immediately, live writes stay < 10 subrequests, and hourly cron purges them
  const expiredTs = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const staleUploadTs = Date.now() - 2 * 60 * 60 * 1000;
  sqlite.prepare("UPDATE chat_threads SET updated_at = ? WHERE id = ?").run(expiredTs, fileThreadId);

  // Guest at GUEST_MAX_THREADS (3) whose threads are all expired can create a new thread immediately without waiting for cron
  const expiredOwnerRow = sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id = ?").get(threadIds[0]);
  sqlite.prepare("UPDATE chat_threads SET updated_at = ? WHERE owner_id = ?").run(expiredTs, expiredOwnerRow.owner_id);

  // Seed additional expired guest threads (5+ total) and stale uploads (5+ total)
  const seedExpiredThread = sqlite.prepare(
    "INSERT INTO chat_threads(id,owner_id,title,created_at,updated_at) VALUES (?,?,?,?,?)",
  );
  const seedStaleAttachment = sqlite.prepare(
    "INSERT INTO chat_attachments(id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at) VALUES (?,?,?,?,?,?,?,'uploading',NULL,?)",
  );
  const seededExpiredIds = [];
  const seededStaleAttIds = [];
  for (let i = 0; i < 6; i++) {
    const tid = crypto.randomUUID();
    const aid = crypto.randomUUID();
    const owner = `tutor:pharmacokinetics:guest:seed-exp-${i}`;
    seededExpiredIds.push(tid);
    seededStaleAttIds.push(aid);
    seedExpiredThread.run(tid, owner, `seeded-expired-${i}`, expiredTs, expiredTs);
    seedStaleAttachment.run(aid, tid, owner, `seeded-stale-${i}.txt`, "text/plain", 1024, `guest-chat/seed-${i}/${aid}`, staleUploadTs);
  }

  const rpcBeforeThread = outboundRpcCount;
  const freshThreadWhenExpired = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.18", guestCookie),
    body: JSON.stringify({ title: "new-after-ttl-expiry" }),
  });
  const threadSubrequests = outboundRpcCount - rpcBeforeThread;
  assert.equal(freshThreadWhenExpired.status, 201, "guest at max threads with expired threads must create new thread without waiting for cron");
  assert.ok(threadSubrequests < 10, `POST /threads with 5+ expired threads/uploads must stay < 10 subrequests, used ${threadSubrequests}`);
  const freshGuestThreadId = (await freshThreadWhenExpired.json()).thread.id;

  const rpcBeforeDirectUpload = outboundRpcCount;
  const directUploadRes = await mf.dispatchFetch(`${base}/threads/${freshGuestThreadId}/attachments?name=notes.txt`, {
    method: "POST",
    headers: {
      "Content-Type": "text/plain",
      "Content-Length": "5",
      Origin: "http://localhost",
      Cookie: guestCookie,
      "CF-Connecting-IP": "198.51.100.18",
    },
    body: "hello",
  });
  const directUploadSubrequests = outboundRpcCount - rpcBeforeDirectUpload;
  assert.equal(directUploadRes.status, 201, "direct guest attachment upload must succeed with expired threads/uploads present");
  assert.ok(directUploadSubrequests < 10, `POST /attachments with 5+ expired threads/uploads must stay < 10 subrequests, used ${directUploadSubrequests}`);

  const rpcBeforeMpStart = outboundRpcCount;
  const mpStartRes = await mf.dispatchFetch(`${base}/threads/${freshGuestThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.18", guestCookie),
    body: JSON.stringify({ name: "slides.pdf", mimeType: "application/pdf", size: 1024 }),
  });
  const mpStartSubrequests = outboundRpcCount - rpcBeforeMpStart;
  assert.equal(mpStartRes.status, 200, "multipart start must succeed with expired threads/uploads present");
  assert.ok(mpStartSubrequests < 10, `POST /attachments/multipart with 5+ expired threads/uploads must stay < 10 subrequests, used ${mpStartSubrequests}`);

  // Expired thread is NOT purged synchronously on live writes
  assert.ok(
    sqlite.prepare("SELECT id FROM chat_threads WHERE id = ?").get(fileThreadId),
    "live writes must not synchronously purge expired guest threads",
  );

  // Hourly cron sweeps expired guest threads and their attachments
  await runHourlyGc();
  await runHourlyGc();
  const expiredRow = sqlite.prepare("SELECT id FROM chat_threads WHERE id = ?").get(fileThreadId);
  assert.equal(expiredRow, undefined, "expired guest thread (>7d) must be purged by hourly GC");
  const expiredAtt = sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE thread_id = ?").get(fileThreadId).c;
  assert.equal(expiredAtt, 0, "expired guest thread attachments must be purged by hourly GC");
  // Clean up fresh guest thread attachments so subsequent global byte quota checks start from known state
  const delFresh = await mf.dispatchFetch(`${base}/threads/${freshGuestThreadId}`, {
    method: "DELETE",
    headers: { Origin: "http://localhost", Cookie: guestCookie, "CF-Connecting-IP": "198.51.100.18" },
  });
  assert.equal(delFresh.status, 204);
  console.log("PASS 6: expired guest threads excluded from quota, live writes stay <10 subrequests, and hourly GC purges them cleanly");

  // 7. Signed-in student tutor chat uses tutor-chat/ prefix & higher limits; admin private chat keeps private-chat/ prefix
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
  assert.ok(studentKey.startsWith("tutor-chat/"), `signed-in tutor attachment must use tutor-chat/ prefix, got ${studentKey}`);

  const studentExtract = await mf.dispatchFetch(`${base}/threads/${studentThreadId}/attachments/${studentFileId}/extract`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.10", "oucop_access=student-token"),
    body: JSON.stringify({ pages: [{ content: "page 601", locator: { page: 601 } }], offset: 600, done: true }),
  });
  assert.equal(studentExtract.status, 200, "signed-in student extract at offset 600 must still succeed");

  let adminThreadId = "";
  for (let i = 0; i < 4; i++) {
    const r = await mf.dispatchFetch("http://localhost/api/chat/threads", {
      method: "POST",
      headers: jsonHeaders("198.51.100.10", "oucop_access=admin-token"),
      body: JSON.stringify({ title: `admin-thread-${i}` }),
    });
    assert.equal(r.status, 201, `admin private chat thread ${i} must succeed`);
    adminThreadId = (await r.json()).thread.id;
  }
  const adminFile = await mf.dispatchFetch(`http://localhost/api/chat/threads/${adminThreadId}/attachments?name=archive.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: "oucop_access=admin-token",
      "CF-Connecting-IP": "198.51.100.10",
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(adminFile.status, 201, "admin private chat direct upload must succeed");
  const adminFileId = (await adminFile.json()).attachment.id;
  const adminKey = sqlite.prepare("SELECT object_key FROM chat_attachments WHERE id = ?").get(adminFileId).object_key;
  assert.ok(adminKey.startsWith("private-chat/"), `admin private chat attachment must keep private-chat/ prefix, got ${adminKey}`);
  const adminMp = await mf.dispatchFetch(`http://localhost/api/chat/threads/${adminThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders("198.51.100.10", "oucop_access=admin-token"),
    body: JSON.stringify({ name: "archive-mp.pdf", mimeType: "application/pdf", size: 1024 }),
  });
  assert.equal(adminMp.status, 200, "admin private chat multipart start must succeed");
  const adminMpId = (await adminMp.json()).attachment.id;
  const adminMpKey = sqlite.prepare("SELECT object_key FROM chat_attachments WHERE id = ?").get(adminMpId).object_key;
  assert.ok(adminMpKey.startsWith("private-chat/"), `admin private chat multipart must keep private-chat/ prefix, got ${adminMpKey}`);
  console.log("PASS 7: signed-in tutor chat uses tutor-chat/ prefix and admin private chat preserves private-chat/ prefix");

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
  // Active guest run blocks import with HTTP 409 + Retry-After header (checked inside dual-locked RPC)
  const importMigrationSql = readFileSync(
    new URL("../supabase/migrations/202612180024_tutor_import_rpc_and_attachment_index.sql", import.meta.url),
    "utf8",
  );
  const guestLockPos = importMigrationSql.indexOf("pg_advisory_xact_lock(hashtextextended('quota:guest-chat', 0))");
  const tutorLockPos = importMigrationSql.indexOf("pg_advisory_xact_lock(hashtextextended('quota:tutor-account', 0))");
  assert.ok(guestLockPos !== -1 && tutorLockPos !== -1 && guestLockPos < tutorLockPos,
    "import_tutor_threads migration must acquire quota:guest-chat before quota:tutor-account");
  const quotaScopeMigrationSql = readFileSync(
    new URL("../supabase/migrations/202612180023_chat_quota_scope_and_batch_gate.sql", import.meta.url),
    "utf8",
  );
  assert.match(
    importMigrationSql,
    /create\s+index\s+if\s+not\s+exists\s+chat_attachments_user\s+on\s+study\.chat_attachments\s*\(\s*user_id\s*\)/i,
    "migration must index study.chat_attachments(user_id)",
  );
  assert.match(
    quotaScopeMigrationSql,
    /create\s+index\s+if\s+not\s+exists\s+chat_attachments_user\s+on\s+study\.chat_attachments\s*\(\s*user_id\s*\)/i,
    "quota scope migration must index study.chat_attachments(user_id)",
  );

  sqlite.prepare("UPDATE chat_threads SET active_run_id = ?, updated_at = ? WHERE id = ?").run(
    "active-guest-run",
    Date.now(),
    syncThreadId,
  );
  const batchStartBeforeBusyImport = studyBatchLog.length;
  const rpcStartBeforeBusyImport = importTutorThreadsLog.length;
  const busyImportRes = await mf.dispatchFetch("http://localhost/api/finals/tutor-import", {
    method: "POST",
    headers: {
      Origin: "http://localhost",
      Cookie: `${syncGuestCookie}; oucop_access=student-token`,
      "CF-Connecting-IP": "198.51.100.19",
    },
  });
  assert.equal(busyImportRes.status, 409, "active guest run must block tutor-import with HTTP 409");
  assert.equal(busyImportRes.headers.get("retry-after"), "3", "active-run 409 must include Retry-After header");
  assert.equal(
    (await busyImportRes.json()).error,
    "Finish the guest response before syncing Tutor chats.",
    "active-run 409 must preserve user-facing message",
  );
  const busyRpcCalls = importTutorThreadsLog.slice(rpcStartBeforeBusyImport);
  assert.equal(busyRpcCalls.length, 1, "active-run guard must execute inside import_tutor_threads RPC");
  assert.equal(busyRpcCalls[0].status, "busy", "import_tutor_threads RPC must return busy when active_run_id is live");
  assert.deepEqual(
    busyRpcCalls[0].lockKeys,
    ["quota:guest-chat", "quota:tutor-account"],
    "import_tutor_threads RPC must acquire quota:guest-chat before quota:tutor-account",
  );
  const unlockedActiveRunBatch = studyBatchLog
    .slice(batchStartBeforeBusyImport)
    .some((queries) => queries.some((q) => /active_run_id/i.test(q)));
  assert.equal(unlockedActiveRunBatch, false, "importTutorThreads must not query active_run_id outside the RPC lock");
  assert.ok(
    sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id = ?").get(syncThreadId).owner_id.includes(":guest:"),
    "busy import must leave guest thread untouched",
  );
  sqlite.prepare("UPDATE chat_threads SET active_run_id = NULL WHERE id = ?").run(syncThreadId);
  const rpcStartBeforeOkImport = importTutorThreadsLog.length;
  const importRes = await mf.dispatchFetch("http://localhost/api/finals/tutor-import", {
    method: "POST",
    headers: {
      Origin: "http://localhost",
      Cookie: `${syncGuestCookie}; oucop_access=student-token`,
      "CF-Connecting-IP": "198.51.100.19",
    },
  });
  assert.equal(importRes.status, 200, "tutor-import should transfer guest threads cleanly");
  assert.equal((await importRes.json()).status, "imported", "tutor-import should report imported threads");
  const okRpcCalls = importTutorThreadsLog.slice(rpcStartBeforeOkImport);
  assert.equal(okRpcCalls.length, 1, "successful import must execute via import_tutor_threads RPC");
  assert.equal(okRpcCalls[0].status, "imported");
  assert.deepEqual(okRpcCalls[0].lockKeys, ["quota:guest-chat", "quota:tutor-account"]);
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
  console.log("PASS 8: importTutorThreads transfers guest threads and attachments cleanly via dual-locked RPC");

  // 9. Invalid requests do not spend guest write rate-limit budget
  const quotaLogStart = studyBatchLog.length;
  const invalidIp = "198.51.100.20";
  const writeAdmissions = () =>
    sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS c FROM finals_ai_rate_counters WHERE scope_key LIKE 'chat-write:%'").get().c;
  const beforeInvalid = writeAdmissions();
  for (let i = 0; i < 10; i++) {
    const r = await mf.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders(invalidIp),
      body: "{not-json",
    });
    assert.equal(r.status, 400, `invalid JSON request ${i} must return 400, not spend write limit`);
  }
  assert.equal(writeAdmissions(), beforeInvalid, "invalid requests must not insert chat-write admissions");
  const afterInvalid = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(invalidIp),
    body: JSON.stringify({ title: "after-invalid-requests" }),
  });
  assert.equal(afterInvalid.status, 201, "valid request after invalid burst must still be allowed");
  console.log("PASS 9: invalid guest requests do not consume write rate-limit budget");

  // 10. Concurrent guest quota writes are serialized with advisory lock marker
  const raceIp = "198.51.100.21";
  const raceSeed = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(raceIp),
    body: JSON.stringify({ title: "race-seed" }),
  });
  assert.equal(raceSeed.status, 201);
  const raceCookie = raceSeed.headers.get("set-cookie")?.split(";")[0] || "";
  const raceSeedId = (await raceSeed.json()).thread.id;
  const raceDelete = await mf.dispatchFetch(`${base}/threads/${raceSeedId}`, {
    method: "DELETE",
    headers: { Origin: "http://localhost", Cookie: raceCookie, "CF-Connecting-IP": raceIp },
  });
  assert.equal(raceDelete.status, 204);
  const raceStamp = Date.now();
  const concurrentThreads = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      mf.dispatchFetch(`${base}/threads`, {
        method: "POST",
        headers: jsonHeaders(raceIp, raceCookie),
        body: JSON.stringify({ title: `race-thread-${raceStamp}-${i}` }),
      }),
    ),
  );
  const threadStatuses = concurrentThreads.map((r) => r.status).sort();
  assert.deepEqual(threadStatuses, [201, 201, 201, 429, 429], "concurrent guest thread cap must hold at 3");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_threads WHERE title LIKE ?").get(`race-thread-${raceStamp}-%`).c,
    3,
    "exactly 3 concurrent guest threads may be stored",
  );
  const quotaBatches = studyBatchLog
    .slice(quotaLogStart)
    .filter((queries) => queries.some((query) => /INSERT INTO chat_(threads|skills|attachments|attachment_chunks)\b/i.test(query)));
  assert.ok(quotaBatches.length > 0, "expected guest quota batches in log");
  for (const queries of quotaBatches) {
    assert.deepEqual(
      queries.lockKeys,
      ["quota:guest-chat"],
      "every guest quota write batch must pass the quota:guest-chat domain lock key",
    );
    assert.ok(
      !queries.some((query) => /INSERT INTO finals_ai_admissions/i.test(query)),
      "guest quota batches must not emit legacy finals_ai_admissions no-op inserts",
    );
  }
  console.log("PASS 10: concurrent guest thread writes serialize with advisory-lock marker and honor cap");

  // 11. Stale upload reservations are reclaimed/ignored instead of locking out global quota
  const staleAt = Date.now() - 2 * 60 * 60 * 1000;
  sqlite.prepare("UPDATE chat_attachments SET created_at=? WHERE status='uploading'").run(staleAt);
  sqlite.prepare("UPDATE chat_upload_sessions SET created_at=? WHERE state='open'").run(staleAt);
  const staleTemplate = sqlite.prepare("SELECT thread_id,user_id FROM chat_attachments WHERE status='uploading' LIMIT 1").get();
  assert.ok(staleTemplate, "expected earlier multipart reservations to test stale reclaim");
  const insertStale = sqlite.prepare(
    "INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at) VALUES (?,?,?,?,?,?,?,'uploading',NULL,?)",
  );
  insertStale.run(crypto.randomUUID(), staleTemplate.thread_id, staleTemplate.user_id, "stale-old.txt", "text/plain", 1024, "guest-chat/stale/old", staleAt);
  insertStale.run(crypto.randomUUID(), staleTemplate.thread_id, staleTemplate.user_id, "stale-huge.txt", "text/plain", 20 * 1024 * 1024, "guest-chat/stale/huge", staleAt + 2000);
  const staleIp = "198.51.100.23";
  const staleThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(staleIp),
    body: JSON.stringify({ title: "stale-reclaim-thread" }),
  });
  assert.equal(staleThreadRes.status, 201);
  const staleCookie = staleThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const staleThreadId = (await staleThreadRes.json()).thread.id;
  const staleUploadRpcBefore = outboundRpcCount;
  const staleUpload = await mf.dispatchFetch(`${base}/threads/${staleThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(staleIp, staleCookie),
    body: JSON.stringify({ name: "fresh.pdf", mimeType: "application/pdf", size: 5 * 1024 * 1024 }),
  });
  const staleUploadSubrequests = outboundRpcCount - staleUploadRpcBefore;
  assert.equal(staleUpload.status, 200, "stale reservations must not lock out global guest byte quota");
  assert.ok(staleUploadSubrequests < 10, `POST /attachments/multipart with stale uploads must stay < 10 subrequests, used ${staleUploadSubrequests}`);
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE name='stale-old.txt'").get().c,
    1,
    "live upload write must not synchronously purge stale reservations",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE name='stale-huge.txt'").get().c,
    1,
    "quota must ignore remaining expired reservation without inline purge",
  );
  const concurrentUploads = await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      mf.dispatchFetch(`${base}/threads/${staleThreadId}/attachments/multipart`, {
        method: "POST",
        headers: jsonHeaders(staleIp, staleCookie),
        body: JSON.stringify({ name: `race-file-${i}.pdf`, mimeType: "application/pdf", size: 5 * 1024 * 1024 }),
      }),
    ),
  );
  const uploadStatuses = concurrentUploads.map((r) => r.status).sort();
  assert.deepEqual(uploadStatuses, [200, 200, 429, 429], "concurrent guest file byte quota must hold at 15 MiB");
  // Hourly scheduled GC reclaims the stale upload reservations while preserving the 3 active reservations
  await runHourlyGc();
  await runHourlyGc();
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE name='stale-old.txt'").get().c,
    0,
    "hourly GC must reclaim expired direct upload reservation",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE name='stale-huge.txt'").get().c,
    0,
    "hourly GC must reclaim expired huge upload reservation",
  );
  const activeGuestFiles = sqlite
    .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(size),0) AS bytes FROM chat_attachments WHERE user_id LIKE 'tutor:%:guest:%' AND status='uploading'")
    .get();
  assert.equal(Number(activeGuestFiles.c), 3);
  assert.equal(Number(activeGuestFiles.bytes), 3 * 5 * 1024 * 1024);
  console.log("PASS 11: stale upload reservations are ignored on live writes, reclaimed by hourly GC, and concurrent byte quota stays atomic");

  // 11b. Expired guest multipart sessions cannot resume, upload parts, or complete, and completion re-checks quotas atomically
  const r2Bucket = await mf.getR2Bucket("COURSE_PDFS");
  const ttlIp = "198.51.100.70";
  const ttlThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(ttlIp),
    body: JSON.stringify({ title: "multipart-ttl-thread" }),
  });
  assert.equal(ttlThreadRes.status, 201);
  const ttlCookie = ttlThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const ttlThreadId = (await ttlThreadRes.json()).thread.id;

  // Start two multipart sessions and upload part 1 to the first while fresh
  const mpStart1 = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp, ttlCookie),
    body: JSON.stringify({ name: "expired-complete.pdf", mimeType: "application/pdf", size: 9 }),
  });
  assert.equal(mpStart1.status, 200);
  const expiredCompleteId = (await mpStart1.json()).attachment.id;
  const partPut1 = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${expiredCompleteId}/parts/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: ttlCookie,
      "CF-Connecting-IP": ttlIp,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(partPut1.status, 200);

  const mpStart2 = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp, ttlCookie),
    body: JSON.stringify({ name: "expired-part.pdf", mimeType: "application/pdf", size: 9 }),
  });
  assert.equal(mpStart2.status, 200);
  const expiredPartId = (await mpStart2.json()).attachment.id;

  // Age both sessions past the 1-hour guest reservation TTL
  const expiredSessionAt = Date.now() - 61 * 60 * 1000;
  sqlite
    .prepare("UPDATE chat_upload_sessions SET created_at=? WHERE attachment_id IN (?,?)")
    .run(expiredSessionAt, expiredCompleteId, expiredPartId);

  // Resume, part upload, and completion on expired sessions must all return 410 with zero R2 completion
  const expiredResume = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp, ttlCookie),
    body: JSON.stringify({ attachmentId: expiredCompleteId }),
  });
  assert.equal(expiredResume.status, 410, "resuming an expired guest multipart session must return 410");

  const expiredPartUpload = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${expiredPartId}/parts/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: ttlCookie,
      "CF-Connecting-IP": ttlIp,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(expiredPartUpload.status, 410, "uploading a part to an expired guest multipart session must return 410");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_parts WHERE attachment_id=?").get(expiredPartId).c,
    0,
    "expired part upload must not record any uploaded part",
  );

  const expiredComplete = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${expiredCompleteId}/complete`, {
    method: "POST",
    headers: jsonHeaders(ttlIp, ttlCookie),
    body: "{}",
  });
  assert.equal(expiredComplete.status, 410, "completing an expired guest multipart session must return 410");
  const expiredCompleteRow = sqlite
    .prepare("SELECT status, object_key FROM chat_attachments WHERE id=?")
    .get(expiredCompleteId);
  assert.equal(expiredCompleteRow.status, "uploading", "expired completion must not transition attachment status");
  assert.equal(
    await r2Bucket.head(expiredCompleteRow.object_key),
    null,
    "expired completion must not complete the R2 object",
  );

  // Fresh multipart upload completes normally and remains idempotent on retry even after >1 hour
  const ttlIp2 = "198.51.100.71";
  const mpStartValid = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp2, ttlCookie),
    body: JSON.stringify({ name: "valid-mp.pdf", mimeType: "application/pdf", size: 9 }),
  });
  assert.equal(mpStartValid.status, 200);
  const validMpId = (await mpStartValid.json()).attachment.id;
  const partPutValid = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${validMpId}/parts/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: ttlCookie,
      "CF-Connecting-IP": ttlIp2,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(partPutValid.status, 200);
  const completeValid = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${validMpId}/complete`, {
    method: "POST",
    headers: jsonHeaders(ttlIp2, ttlCookie),
    body: "{}",
  });
  assert.equal(completeValid.status, 200, "fresh guest multipart upload should complete");
  sqlite
    .prepare("UPDATE chat_upload_sessions SET created_at=? WHERE attachment_id=?")
    .run(expiredSessionAt, validMpId);
  const completeRetry = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${validMpId}/complete`, {
    method: "POST",
    headers: jsonHeaders(ttlIp2, ttlCookie),
    body: "{}",
  });
  assert.equal(completeRetry.status, 200, "retrying completion on an already-complete guest upload must stay idempotent");

  // Completion-time quota rejection cleans up the reservation, parts, session, and R2 object so retry is safe
  const mpStartQuota = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp2, ttlCookie),
    body: JSON.stringify({ name: "quota-race.pdf", mimeType: "application/pdf", size: 9 }),
  });
  assert.equal(mpStartQuota.status, 200);
  const quotaRaceId = (await mpStartQuota.json()).attachment.id;
  const quotaRaceKey = sqlite
    .prepare("SELECT object_key FROM chat_attachments WHERE id=?")
    .get(quotaRaceId).object_key;
  const partPutQuota = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${quotaRaceId}/parts/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: ttlCookie,
      "CF-Connecting-IP": ttlIp2,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(partPutQuota.status, 200);
  const ttlOwnerId = sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id=?").get(ttlThreadId).owner_id;
  const quotaFillIds = [];
  for (let i = 0; i < 4; i++) {
    const fillId = crypto.randomUUID();
    quotaFillIds.push(fillId);
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at) VALUES (?,?,?,?,?,?,?,'uploaded',NULL,?)",
      )
      .run(
        fillId,
        ttlThreadId,
        ttlOwnerId,
        `quota-fill-${i}.pdf`,
        "application/pdf",
        9,
        `guest-chat/fill/${crypto.randomUUID()}`,
        Date.now(),
      );
  }
  const quotaBlockedComplete = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${quotaRaceId}/complete`, {
    method: "POST",
    headers: jsonHeaders(ttlIp2, ttlCookie),
    body: "{}",
  });
  assert.equal(quotaBlockedComplete.status, 429, "completing a guest multipart upload when quota is full must return 429");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE id=?").get(quotaRaceId).c,
    0,
    "quota-blocked completion must delete the uploading attachment reservation",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_sessions WHERE attachment_id=?").get(quotaRaceId).c,
    0,
    "quota-blocked completion must delete the upload session",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_parts WHERE attachment_id=?").get(quotaRaceId).c,
    0,
    "quota-blocked completion must delete uploaded parts",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachment_chunks WHERE attachment_id=?").get(quotaRaceId).c,
    0,
    "quota-blocked completion must delete extracted chunks",
  );
  assert.equal(
    await r2Bucket.head(quotaRaceKey),
    null,
    "quota-blocked completion must not leave a completed R2 object",
  );
  const lingeringActiveReservations = sqlite
    .prepare(
      "SELECT COUNT(*) AS c FROM chat_attachments a JOIN chat_upload_sessions s ON s.attachment_id=a.id WHERE a.user_id=? AND a.status='uploading' AND s.state IN ('completing','deleting')",
    )
    .get(ttlOwnerId).c;
  assert.equal(
    Number(lingeringActiveReservations),
    0,
    "quota-blocked completion must not leave a lingering active lease reservation",
  );
  const quotaRejectedResume = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp2, ttlCookie),
    body: JSON.stringify({ attachmentId: quotaRaceId }),
  });
  assert.equal(
    quotaRejectedResume.status,
    404,
    "retrying a quota-rejected upload session must report missing so stale client state restarts",
  );
  const ttlIp3 = "198.51.100.72";
  const releaseFill = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${quotaFillIds[0]}`, {
    method: "DELETE",
    headers: { Origin: "http://localhost", Cookie: ttlCookie, "CF-Connecting-IP": ttlIp3 },
  });
  assert.equal(releaseFill.status, 204);
  const retryUpload = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments?name=quota-retry.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: ttlCookie,
      "CF-Connecting-IP": ttlIp3,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(retryUpload.status, 201, "fresh upload must succeed after quota rejection cleanup");

  // Race the quota between the pre-completion check and the locked status transition
  const releaseFill2 = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${quotaFillIds[1]}`, {
    method: "DELETE",
    headers: { Origin: "http://localhost", Cookie: ttlCookie, "CF-Connecting-IP": ttlIp3 },
  });
  assert.equal(releaseFill2.status, 204);
  const mpStartTransition = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp3, ttlCookie),
    body: JSON.stringify({ name: "quota-transition-race.txt", mimeType: "text/plain", size: 5 }),
  });
  assert.equal(mpStartTransition.status, 200);
  const transitionRaceId = (await mpStartTransition.json()).attachment.id;
  const transitionRaceKey = sqlite
    .prepare("SELECT object_key FROM chat_attachments WHERE id=?")
    .get(transitionRaceId).object_key;
  const transitionPart = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${transitionRaceId}/parts/1`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": "5",
      Origin: "http://localhost",
      Cookie: ttlCookie,
      "CF-Connecting-IP": ttlIp3,
    },
    body: "hello",
  });
  assert.equal(transitionPart.status, 200);
  const triggerFillId = crypto.randomUUID();
  sqlite.exec(`
    CREATE TRIGGER quota_race_after_chunk
    AFTER INSERT ON chat_attachment_chunks
    WHEN NEW.attachment_id = '${transitionRaceId}'
    BEGIN
      INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at)
      VALUES ('${triggerFillId}','${ttlThreadId}','${ttlOwnerId}','quota-trigger-fill.pdf','application/pdf',9,'guest-chat/fill/${triggerFillId}','uploaded',NULL,${Date.now()});
    END;
  `);
  const transitionBlockedComplete = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/${transitionRaceId}/complete`, {
    method: "POST",
    headers: jsonHeaders(ttlIp3, ttlCookie),
    body: "{}",
  });
  sqlite.exec("DROP TRIGGER IF EXISTS quota_race_after_chunk");
  assert.equal(
    transitionBlockedComplete.status,
    429,
    "quota fill during completion must make the locked status transition reject with 429",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE id=?").get(triggerFillId).c,
    1,
    "quota race trigger must have inserted the competing attachment",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE id=?").get(transitionRaceId).c,
    0,
    "transition-rejected completion must delete the attachment reservation",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_sessions WHERE attachment_id=?").get(transitionRaceId).c,
    0,
    "transition-rejected completion must delete the upload session",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_parts WHERE attachment_id=?").get(transitionRaceId).c,
    0,
    "transition-rejected completion must delete uploaded parts",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachment_chunks WHERE attachment_id=?").get(transitionRaceId).c,
    0,
    "transition-rejected completion must delete extracted chunks",
  );
  assert.equal(
    await r2Bucket.head(transitionRaceKey),
    null,
    "transition-rejected completion must not leave a completed R2 object",
  );
  const transitionRejectedResume = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}/attachments/multipart`, {
    method: "POST",
    headers: jsonHeaders(ttlIp3, ttlCookie),
    body: JSON.stringify({ attachmentId: transitionRaceId }),
  });
  assert.equal(
    transitionRejectedResume.status,
    404,
    "retrying a transition-rejected upload must report missing so stale client state restarts",
  );
  const cleanupTtlThread = await mf.dispatchFetch(`${base}/threads/${ttlThreadId}`, {
    method: "DELETE",
    headers: { Origin: "http://localhost", Cookie: ttlCookie, "CF-Connecting-IP": ttlIp3 },
  });
  assert.equal(cleanupTtlThread.status, 204);
  console.log("PASS 11b: expired guest multipart sessions return 410 and quota-rejected completion cleans up atomically");

  // 12. Expired guest skill purge skips skills referenced by active threads
  const skillIp = "198.51.100.24";
  const skillThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(skillIp),
    body: JSON.stringify({ title: "skill-ref-thread" }),
  });
  assert.equal(skillThreadRes.status, 201);
  const skillCookie = skillThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const skillThreadId = (await skillThreadRes.json()).thread.id;
  const createSkill = async (slug) => {
    const r = await mf.dispatchFetch(`${base}/skills`, {
      method: "POST",
      headers: jsonHeaders(skillIp, skillCookie),
      body: JSON.stringify({ name: slug, slug, description: "d", instructions: "do helpful things" }),
    });
    assert.equal(r.status, 201);
    return (await r.json()).skill.id;
  };
  const referencedSkill = await createSkill("referenced-skill");
  const unreferencedSkill = await createSkill("unreferenced-skill");
  sqlite.prepare("UPDATE chat_threads SET thread_skill_ids=? WHERE id=?").run(JSON.stringify([referencedSkill]), skillThreadId);
  const skillExpired = Date.now() - 8 * 24 * 60 * 60 * 1000;
  sqlite.prepare("UPDATE chat_skills SET updated_at=? WHERE owner_id=(SELECT owner_id FROM chat_threads WHERE id=?)").run(skillExpired, skillThreadId);
  sqlite.prepare("UPDATE chat_threads SET updated_at=? WHERE id=?").run(Date.now(), skillThreadId);
  await runHourlyGc();
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_skills WHERE id=?").get(referencedSkill).c,
    1,
    "expired skill referenced by an active thread must not be purged",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_skills WHERE id=?").get(unreferencedSkill).c,
    0,
    "unreferenced expired guest skill should be purged by hourly GC",
  );
  console.log("PASS 12: hourly GC guest skill purge preserves active thread references");

  // 13. Per-owner and global extracted chunk text caps
  const chunkLogStart = studyBatchLog.length;
  const chunkIp = "198.51.100.26";
  const chunkThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(chunkIp),
    body: JSON.stringify({ title: "chunk-text-cap" }),
  });
  assert.equal(chunkThreadRes.status, 201);
  const chunkCookie = chunkThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const chunkThreadId = (await chunkThreadRes.json()).thread.id;
  const chunkPdf = await mf.dispatchFetch(`${base}/threads/${chunkThreadId}/attachments?name=chunk.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: chunkCookie,
      "CF-Connecting-IP": chunkIp,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(chunkPdf.status, 201);
  const chunkPdfId = (await chunkPdf.json()).attachment.id;
  sqlite.prepare(
    "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?, '{}')",
  ).run(crypto.randomUUID(), chunkPdfId, 0, "x".repeat(2_000_000));
  const overOwnerChunkChars = await mf.dispatchFetch(`${base}/threads/${chunkThreadId}/attachments/${chunkPdfId}/extract`, {
    method: "POST",
    headers: jsonHeaders(chunkIp, chunkCookie),
    body: JSON.stringify({ pages: [{ content: "overflow" }], offset: 1, done: true }),
  });
  assert.equal(overOwnerChunkChars.status, 429, "guest owner chunk character cap must be enforced");
  const replaceChunk = await mf.dispatchFetch(`${base}/threads/${chunkThreadId}/attachments/${chunkPdfId}/extract`, {
    method: "POST",
    headers: jsonHeaders(chunkIp, chunkCookie),
    body: JSON.stringify({ pages: [{ content: "small" }], offset: 0, done: true }),
  });
  assert.equal(replaceChunk.status, 200, "replacing a chunk must account for excluded ordinal range");
  assert.equal(
    sqlite.prepare("SELECT content FROM chat_attachment_chunks WHERE attachment_id=? AND ordinal=0").get(chunkPdfId).content,
    "small",
  );
  const globalChunkIp = "198.51.100.27";
  const globalChunkThread = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(globalChunkIp),
    body: JSON.stringify({ title: "global-chunk-fill" }),
  });
  const globalChunkCookie = globalChunkThread.headers.get("set-cookie")?.split(";")[0] || "";
  const globalChunkThreadId = (await globalChunkThread.json()).thread.id;
  const globalChunkPdf = await mf.dispatchFetch(`${base}/threads/${globalChunkThreadId}/attachments?name=fill.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: globalChunkCookie,
      "CF-Connecting-IP": globalChunkIp,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(globalChunkPdf.status, 201);
  const globalChunkPdfId = (await globalChunkPdf.json()).attachment.id;
  sqlite.prepare(
    "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?, '{}')",
  ).run(crypto.randomUUID(), globalChunkPdfId, 0, "a".repeat(1_500_000));
  const globalChunkIpB = "198.51.100.28";
  const globalChunkThreadB = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(globalChunkIpB),
    body: JSON.stringify({ title: "global-chunk-over" }),
  });
  const globalChunkCookieB = globalChunkThreadB.headers.get("set-cookie")?.split(";")[0] || "";
  const globalChunkThreadIdB = (await globalChunkThreadB.json()).thread.id;
  const globalChunkPdfB = await mf.dispatchFetch(`${base}/threads/${globalChunkThreadIdB}/attachments?name=over.pdf`, {
    method: "POST",
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": "9",
      Origin: "http://localhost",
      Cookie: globalChunkCookieB,
      "CF-Connecting-IP": globalChunkIpB,
    },
    body: "%PDF-1.4\n",
  });
  assert.equal(globalChunkPdfB.status, 201);
  const globalChunkPdfIdB = (await globalChunkPdfB.json()).attachment.id;
  const overGlobalChunks = await mf.dispatchFetch(`${base}/threads/${globalChunkThreadIdB}/attachments/${globalChunkPdfIdB}/extract`, {
    method: "POST",
    headers: jsonHeaders(globalChunkIpB, globalChunkCookieB),
    body: JSON.stringify({
      pages: Array.from({ length: 50 }, () => ({ content: "b".repeat(14_000) })),
      offset: 0,
      done: true,
    }),
  });
  assert.equal(overGlobalChunks.status, 429, "global guest chunk character cap must be enforced");
  const underGlobalChunks = await mf.dispatchFetch(`${base}/threads/${globalChunkThreadIdB}/attachments/${globalChunkPdfIdB}/extract`, {
    method: "POST",
    headers: jsonHeaders(globalChunkIpB, globalChunkCookieB),
    body: JSON.stringify({ pages: [{ content: "ok" }], offset: 0, done: true }),
  });
  assert.equal(underGlobalChunks.status, 200, "small guest extract under global chunk cap must succeed");
  const chunkBatches = studyBatchLog
    .slice(chunkLogStart)
    .filter((queries) => queries.some((query) => /INSERT INTO chat_attachment_chunks\(id,attachment_id,ordinal,content,locator\)/i.test(query)));
  assert.ok(chunkBatches.length >= 2, "expected guest chunk insert batches");
  for (const queries of chunkBatches) {
    assert.deepEqual(queries.lockKeys, ["quota:guest-chat"]);
  }
  console.log("PASS 13: per-owner and global extracted chunk text caps enforced atomically");

  // 14. Guest message/run count and transcript text caps
  const runLogStart = studyBatchLog.length;
  const alias = "DeepSeek V4 Flash 1017";
  const capabilityFingerprint = createHash("sha256")
    .update(JSON.stringify(["test-litellm-key", alias]))
    .digest("hex");
  sqlite.prepare(
    "INSERT OR REPLACE INTO chat_capabilities (key,fingerprint,payload,updated_at) VALUES (?,?,?,?)",
  ).run("deepseek", capabilityFingerprint, JSON.stringify({ efforts: ["off"], media: [], usage: false }), Date.now());
  const messageCapIp = "198.51.100.29";
  const messageCapThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(messageCapIp),
    body: JSON.stringify({ title: "message-cap-thread" }),
  });
  assert.equal(messageCapThreadRes.status, 201);
  const messageCapCookie = messageCapThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const messageCapThreadId = (await messageCapThreadRes.json()).thread.id;
  const insertMessage = sqlite.prepare(
    "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,'x','complete','{}')",
  );
  for (let i = 0; i < 300; i++) insertMessage.run(crypto.randomUUID(), messageCapThreadId, Date.now() + i);
  const overMessages = await mf.dispatchFetch(`${base}/threads/${messageCapThreadId}/runs`, {
    method: "POST",
    headers: jsonHeaders(messageCapIp, messageCapCookie),
    body: JSON.stringify({ id: crypto.randomUUID(), text: "hello", model: "deepseek", effort: "off" }),
  });
  assert.equal(overMessages.status, 429, "guest message count cap must reject beginRun");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_runs WHERE thread_id=?").get(messageCapThreadId).c,
    0,
    "rejected beginRun must not create a run",
  );
  const transcriptIp = "198.51.100.30";
  const transcriptThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(transcriptIp),
    body: JSON.stringify({ title: "transcript-cap-thread" }),
  });
  assert.equal(transcriptThreadRes.status, 201);
  const transcriptCookie = transcriptThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const transcriptThreadId = (await transcriptThreadRes.json()).thread.id;
  sqlite.prepare(
    "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,?,'complete','{}')",
  ).run(crypto.randomUUID(), transcriptThreadId, Date.now(), "t".repeat(2_000_000));
  const overTranscript = await mf.dispatchFetch(`${base}/threads/${transcriptThreadId}/runs`, {
    method: "POST",
    headers: jsonHeaders(transcriptIp, transcriptCookie),
    body: JSON.stringify({ id: crypto.randomUUID(), text: "hello", model: "deepseek", effort: "off" }),
  });
  assert.equal(overTranscript.status, 429, "guest transcript character cap must reject beginRun");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE thread_id=?").get(transcriptThreadId).c,
    1,
  );
  const longInputIp = "198.51.100.31";
  const longInputThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(longInputIp),
    body: JSON.stringify({ title: "long-guest-input" }),
  });
  assert.equal(longInputThreadRes.status, 201);
  const longInputCookie = longInputThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const longInputThreadId = (await longInputThreadRes.json()).thread.id;
  const longInput = await mf.dispatchFetch(`${base}/threads/${longInputThreadId}/runs`, {
    method: "POST",
    headers: jsonHeaders(longInputIp, longInputCookie),
    body: JSON.stringify({ id: crypto.randomUUID(), text: "z".repeat(12_001), model: "deepseek", effort: "off" }),
  });
  assert.equal(longInput.status, 413, "guest run text over per-message cap must be rejected");
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS c FROM chat_runs WHERE thread_id=?").get(longInputThreadId).c,
    0,
  );
  const runBatches = studyBatchLog
    .slice(runLogStart)
    .filter((queries) => queries.some((query) => /UPDATE chat_threads SET title=/i.test(query)));
  assert.ok(runBatches.length >= 2, "expected guest beginRun quota batches");
  for (const queries of runBatches) {
    assert.deepEqual(queries.lockKeys, ["quota:guest-chat"]);
  }
  console.log("PASS 14: guest message/run count and transcript text caps enforced");

  // 15. Final saveRun quota rejection leaves message/run/thread coherent and
  // guards snapshotRunSkills payload growth
  const consistencyIp = "198.51.100.32";
  const seedThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(consistencyIp),
    body: JSON.stringify({ title: "quota-seed-thread" }),
  });
  assert.equal(seedThreadRes.status, 201);
  const consistencyCookie =
    seedThreadRes.headers.get("set-cookie")?.split(";")[0] || "";
  const seedThreadId = (await seedThreadRes.json()).thread.id;
  const runThreadRes = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: jsonHeaders(consistencyIp, consistencyCookie),
    body: JSON.stringify({ title: "quota-run-thread" }),
  });
  assert.equal(runThreadRes.status, 201);
  const runThreadId = (await runThreadRes.json()).thread.id;
  const capSkillIds = [];
  for (let i = 0; i < 3; i++) {
    const skillRes = await mf.dispatchFetch(`${base}/skills`, {
      method: "POST",
      headers: jsonHeaders(consistencyIp, consistencyCookie),
      body: JSON.stringify({
        name: `Cap skill ${i}`,
        slug: `cap-skill-${i}`,
        description: "d",
        instructions: `INSTRUCTIONS-${i}-` + "s".repeat(4400),
      }),
    });
    assert.equal(skillRes.status, 201);
    capSkillIds.push((await skillRes.json()).skill.id);
  }
  sqlite
    .prepare(
      "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,?,'complete','{}')",
    )
    .run(
      crypto.randomUUID(),
      seedThreadId,
      Date.now(),
      "q".repeat(1_998_000),
    );
  const consistencyRunId = crypto.randomUUID();
  const consistencyRunRes = await mf.dispatchFetch(
    `${base}/threads/${runThreadId}/runs`,
    {
      method: "POST",
      headers: jsonHeaders(consistencyIp, consistencyCookie),
      body: JSON.stringify({
        id: consistencyRunId,
        text: "hi",
        model: "deepseek",
        effort: "off",
        threadSkillIds: capSkillIds,
      }),
    },
  );
  assert.equal(consistencyRunRes.status, 200);
  const consistencyBody = await consistencyRunRes.text();
  assert.ok(
    consistencyBody.includes("event: error"),
    "quota-rejected final save must emit an error event",
  );
  assert.ok(
    consistencyBody.includes("Guest chat storage limit reached"),
    "quota-rejected final save must propagate the quota error",
  );
  assert.ok(
    !consistencyBody.includes("event: done"),
    "quota-rejected final save must not emit done",
  );
  for (let i = 0; i < 50; i++) {
    const thread = sqlite
      .prepare("SELECT active_run_id FROM chat_threads WHERE id=?")
      .get(runThreadId);
    const run = sqlite
      .prepare("SELECT status FROM chat_runs WHERE id=?")
      .get(consistencyRunId);
    if (thread?.active_run_id === null && run && run.status !== "running")
      break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const runRow = sqlite
    .prepare("SELECT status,assistant_id,payload FROM chat_runs WHERE id=?")
    .get(consistencyRunId);
  assert.ok(runRow, "run row must exist");
  assert.equal(runRow.status, "interrupted");
  assert.equal(
    sqlite
      .prepare("SELECT active_run_id FROM chat_threads WHERE id=?")
      .get(runThreadId).active_run_id,
    null,
    "thread active_run_id must be released after quota failure",
  );
  const assistantRow = sqlite
    .prepare("SELECT status,text FROM chat_messages WHERE id=?")
    .get(runRow.assistant_id);
  assert.equal(
    assistantRow.status,
    "interrupted",
    "assistant message must not remain pending after quota failure",
  );
  assert.equal(assistantRow.text, "", "over-cap assistant answer must not be stored");
  assert.ok(
    !runRow.payload.includes("INSTRUCTIONS-0"),
    "snapshotRunSkills must not bypass guest transcript quota",
  );
  const storedTotal = sqlite
    .prepare(
      `SELECT
        (SELECT COALESCE(SUM(length(m.text)+length(m.payload)+length(COALESCE(m.citations,''))+length(COALESCE(m.usage,''))),0)
           FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id
          WHERE t.owner_id=(SELECT owner_id FROM chat_threads WHERE id=?))
        + (SELECT COALESCE(SUM(length(r.content)+length(r.summary)),0)
             FROM chat_message_reasoning r JOIN chat_messages m ON m.id=r.message_id
             JOIN chat_threads t ON t.id=m.thread_id
            WHERE t.owner_id=(SELECT owner_id FROM chat_threads WHERE id=?))
        + (SELECT COALESCE(SUM(length(cr.payload)),0)
             FROM chat_runs cr JOIN chat_threads t ON t.id=cr.thread_id
            WHERE t.owner_id=(SELECT owner_id FROM chat_threads WHERE id=?))
        + (SELECT COALESCE(SUM(length(q.payload)),0)
             FROM chat_quizzes q JOIN chat_threads t ON t.id=q.thread_id
            WHERE t.owner_id=(SELECT owner_id FROM chat_threads WHERE id=?)) AS total`,
    )
    .get(runThreadId, runThreadId, runThreadId, runThreadId).total;
  assert.ok(
    Number(storedTotal) <= 2_000_000,
    `guest transcript storage must stay capped, got ${storedTotal}`,
  );
  const snapshotBatches = studyBatchLog
    .slice(runLogStart)
    .filter((queries) => queries.some((query) => /UPDATE chat_runs SET payload=/i.test(query)));
  assert.ok(snapshotBatches.length > 0, "expected guarded guest skill snapshot batch");
  for (const queries of snapshotBatches) {
    assert.deepEqual(queries.lockKeys, ["quota:guest-chat"]);
  }
  console.log(
    "PASS 15: quota-rejected saveRun keeps message/run/thread consistent and guards skill snapshots",
  );

  // 16. Missing CF-Connecting-IP uses the fallback write-limit scope
  const missingIpHeaders = {
    "Content-Type": "application/json",
    Origin: "http://localhost",
    // Miniflare injects 127.0.0.1 unless the header is explicitly blank.
    "CF-Connecting-IP": "",
  };
  for (let i = 0; i < 8; i++) {
    const r = await mf.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: missingIpHeaders,
      body: JSON.stringify({ title: `missing-ip-${i}` }),
    });
    assert.equal(r.status, 201, `missing-IP guest request ${i} should fit fallback limit`);
  }
  const missingIpBlocked = await mf.dispatchFetch(`${base}/threads`, {
    method: "POST",
    headers: missingIpHeaders,
    body: JSON.stringify({ title: "missing-ip-blocked" }),
  });
  assert.equal(
    missingIpBlocked.status,
    429,
    "9th missing-IP guest write must hit chat-write:ip:missing fallback scope",
  );
  assert.ok(Number(missingIpBlocked.headers.get("retry-after")) >= 1);
  const missingIpRows = sqlite
    .prepare(
      "SELECT COALESCE(SUM(count), 0) AS c FROM finals_ai_rate_counters WHERE scope_key='chat-write:ip:missing'",
    )
    .get().c;
  const ipScopeRows = sqlite
    .prepare(
      "SELECT COALESCE(SUM(count), 0) AS c FROM finals_ai_rate_counters WHERE scope_key LIKE 'chat-write:ip:%'",
    )
    .get().c;
  assert.ok(
    missingIpRows === 8 || (missingIpRows === 0 && ipScopeRows >= 8),
    "blank CF-Connecting-IP requests must consume an IP-scoped write admission",
  );
  const builtSource = readdirSync("dist/server", { recursive: true })
    .filter((file) => /\.[cm]?js$/.test(file))
    .map((file) => readFileSync(join("dist/server", file), "utf8"))
    .join("\n");
  assert.ok(
    builtSource.includes("chat-write:ip:missing"),
    "built worker must include the missing-IP write-limit fallback scope",
  );
  assert.ok(
    builtSource.includes("quota:guest-chat") &&
      builtSource.includes("quota:tutor-account") &&
      builtSource.includes("quota:guest-steps") &&
      builtSource.includes("admit_rate_scopes"),
    "built worker must use domain-scoped quota lock keys and admit_rate_scopes",
  );
  assert.ok(
    !builtSource.includes("guest-quota-lock"),
    "built worker must not include the legacy guest-quota-lock no-op insert",
  );
  console.log("PASS 16: missing CF-Connecting-IP write limiter fallback scope enforced");

  // 17. Invalid limit config values fall back to finite positive floors
  const limitsWorker = new Miniflare(convertV4MiniflareOptions({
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
      FINALS_GUEST_CHAT_WRITES_USER_PER_MINUTE: "2.9",
      FINALS_GUEST_CHAT_WRITES_IP_PER_MINUTE: "-5",
      FINALS_GUEST_CHAT_WRITES_GLOBAL_PER_MINUTE: "-1",
    },
  }));
  try {
    const limitIp = "198.51.100.60";
    const firstLimit = await limitsWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders(limitIp),
      body: JSON.stringify({ title: "limit-floor-1" }),
    });
    assert.equal(firstLimit.status, 201, "negative/zero limit env values must fall back");
    const limitCookie = firstLimit.headers.get("set-cookie")?.split(";")[0] || "";
    const secondLimit = await limitsWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders(limitIp, limitCookie),
      body: JSON.stringify({ title: "limit-floor-2" }),
    });
    assert.equal(secondLimit.status, 201, "floor(2.9) allows second guest write");
    const thirdLimit = await limitsWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders(limitIp, limitCookie),
      body: JSON.stringify({ title: "limit-floor-3" }),
    });
    assert.equal(thirdLimit.status, 429, "floor(2.9) blocks third guest write");
  } finally {
    await limitsWorker.dispose();
  }
  console.log("PASS 17: invalid/negative write-limit env values are parsed with finite floor fallback");

  // 18. The 0007 study_batch rewrite preserves the 0004 advisory lock marker
  // used by guestQuotaLock() and guest report admission batches.
  const migrationSource = readFileSync(
    "supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
    "utf8",
  );
  const batchStart = migrationSource.indexOf(
    "create or replace function public.study_batch",
  );
  const batchSql = migrationSource.slice(batchStart);
  assert.match(
    batchSql,
    /if statements::text like '%INSERT INTO finals_ai_admissions%' then\s+perform pg_advisory_xact_lock\(290010\);/,
    "0007 study_batch must keep the 0004 admission marker lock",
  );
  assert.ok(
    batchSql.indexOf("pg_advisory_xact_lock(290010)") <
      batchSql.indexOf("for item in select * from jsonb_array_elements(statements)"),
    "admission marker lock must be acquired before statement execution",
  );
  assert.match(batchSql, /revoke all on function public\.study_batch\(jsonb\) from public, anon, authenticated;/);
  assert.match(batchSql, /grant execute on function public\.study_batch\(jsonb\) to service_role;/);
  console.log("PASS 18: 0007 study_batch retains guest admission advisory-lock marker and grants");

  // 19-24. Signed-in tutor-account quota tier, write rate limits, tutor-chat/ prefix,
  // stale upload cleanup, extraction caps, and importTutorThreads cap enforcement.
  sqlite.exec(`
    DELETE FROM finals_ai_admissions;
    DELETE FROM finals_ai_rate_counters;
    DELETE FROM finals_ai_active;
    DELETE FROM chat_attachment_chunks;
    DELETE FROM chat_upload_parts;
    DELETE FROM chat_upload_sessions;
    DELETE FROM chat_attachments;
    DELETE FROM chat_message_reasoning;
    DELETE FROM chat_messages;
    DELETE FROM chat_runs;
    DELETE FROM chat_quizzes;
    DELETE FROM chat_quiz_attempts;
    DELETE FROM chat_checkpoints;
    DELETE FROM chat_skills;
    DELETE FROM chat_threads;
  `);

  const tutorWorker = new Miniflare(convertV4MiniflareOptions({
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
      FINALS_TUTOR_CHAT_WRITES_USER_PER_MINUTE: "40",
      FINALS_TUTOR_CHAT_WRITES_IP_PER_MINUTE: "60",
      FINALS_TUTOR_CHAT_WRITES_GLOBAL_PER_MINUTE: "200",
      FINALS_TUTOR_CHAT_MAX_THREADS: "4",
      FINALS_TUTOR_CHAT_MAX_GLOBAL_THREADS: "6",
      FINALS_TUTOR_CHAT_MAX_SKILLS: "3",
      FINALS_TUTOR_CHAT_MAX_GLOBAL_SKILLS: "5",
      FINALS_TUTOR_CHAT_MAX_FILES: "3",
      FINALS_TUTOR_CHAT_MAX_GLOBAL_FILES: "5",
      FINALS_TUTOR_CHAT_MAX_FILE_BYTES: String(2 * 1024 * 1024),
      FINALS_TUTOR_CHAT_MAX_OWNER_BYTES: String(3 * 1024 * 1024),
      FINALS_TUTOR_CHAT_MAX_GLOBAL_BYTES: String(4 * 1024 * 1024),
      FINALS_TUTOR_CHAT_MAX_EXTRACT_PAGES: "5",
      FINALS_TUTOR_CHAT_MAX_ATTACHMENT_CHUNKS: "6",
      FINALS_TUTOR_CHAT_MAX_CHUNKS: "8",
      FINALS_TUTOR_CHAT_MAX_CHUNK_CHARS: "5000",
      FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNKS: "10",
      FINALS_TUTOR_CHAT_MAX_GLOBAL_CHUNK_CHARS: "7000",
      FINALS_TUTOR_CHAT_MAX_MESSAGE_CHARS: "500",
      FINALS_TUTOR_CHAT_MAX_STUDY_CONTEXT_CHARS: "300",
      FINALS_TUTOR_CHAT_MAX_MESSAGES: "4",
      FINALS_TUTOR_CHAT_MAX_TRANSCRIPT_CHARS: "8000",
      FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGES: "100",
      FINALS_TUTOR_CHAT_MAX_GLOBAL_MESSAGE_CHARS: "50000",
    },
  }));
  const baseCourse2 = "http://localhost/api/finals/pharmaceutical-care-i-health-module/tutor-chat";

  try {
    // PASS 19: Concurrent per-account thread cap across courses, global cap, skill cap, and NO 7-day TTL deletion
    const tutorLogStart = studyBatchLog.length;
    const concurrentAcctThreads = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        tutorWorker.dispatchFetch(`${i < 3 ? base : baseCourse2}/threads`, {
          method: "POST",
          headers: jsonHeaders("198.51.100.70", "oucop_access=student-token"),
          body: JSON.stringify({ title: `acct-race-${i}` }),
        }),
      ),
    );
    assert.deepEqual(
      concurrentAcctThreads.map((r) => r.status).sort(),
      [201, 201, 201, 201, 429, 429],
      "concurrent tutor-account thread cap must hold at 4 across courses",
    );
    const createdStudentThreads = sqlite
      .prepare("SELECT id, owner_id FROM chat_threads WHERE owner_id LIKE 'tutor:%:account:student-1'")
      .all();
    assert.equal(createdStudentThreads.length, 4);
    const overThread = await tutorWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.70", "oucop_access=student-token"),
      body: JSON.stringify({ title: "acct-over" }),
    });
    assert.equal(overThread.status, 429);
    const overThreadJson = await overThread.json();
    assert.match(overThreadJson.error, /Delete old threads/i);

    // Second student hits global thread cap (6 total: 4 from student-1 + 2 from student-2)
    const s2Threads = [];
    for (let i = 0; i < 2; i++) {
      const r = await tutorWorker.dispatchFetch(`${base}/threads`, {
        method: "POST",
        headers: jsonHeaders("198.51.100.71", "oucop_access=student2-token"),
        body: JSON.stringify({ title: `s2-thread-${i}` }),
      });
      assert.equal(r.status, 201);
      s2Threads.push((await r.json()).thread.id);
    }
    const s2GlobalBlocked = await tutorWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.71", "oucop_access=student2-token"),
      body: JSON.stringify({ title: "s2-global-over" }),
    });
    assert.equal(s2GlobalBlocked.status, 429, "tutor-account global thread cap must reject 7th thread");

    // Verify old (>7d) tutor-account thread is NOT deleted when hourly guest TTL GC runs
    const oldAccountTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
    sqlite.prepare("UPDATE chat_threads SET updated_at=? WHERE id=?").run(oldAccountTs, createdStudentThreads[0].id);
    const guestTrigger = await tutorWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.72"),
      body: JSON.stringify({ title: "guest-purge-check" }),
    });
    assert.equal(guestTrigger.status, 201);
    await runHourlyGc(tutorWorker);
    assert.ok(
      sqlite.prepare("SELECT id FROM chat_threads WHERE id=?").get(createdStudentThreads[0].id),
      "7-day guest TTL must NOT delete signed-in tutor-account threads",
    );

    // Skills cap (3 per account across courses)
    for (let i = 0; i < 3; i++) {
      const r = await tutorWorker.dispatchFetch(`${i < 2 ? base : baseCourse2}/skills`, {
        method: "POST",
        headers: jsonHeaders("198.51.100.70", "oucop_access=student-token"),
        body: JSON.stringify({
          name: `Acct Skill ${i}`,
          slug: `acct-skill-${i}`,
          description: "d",
          instructions: "help",
        }),
      });
      assert.equal(r.status, 201);
    }
    const overSkill = await tutorWorker.dispatchFetch(`${base}/skills`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.70", "oucop_access=student-token"),
      body: JSON.stringify({
        name: "Acct Skill 4",
        slug: "acct-skill-4",
        description: "d",
        instructions: "help",
      }),
    });
    assert.equal(overSkill.status, 429, "4th tutor-account skill across courses must return 429");
    const tutorQuotaBatches = studyBatchLog
      .slice(tutorLogStart)
      .filter((queries) => queries.some((query) => /INSERT INTO chat_(threads|skills)\b/i.test(query)));
    assert.ok(tutorQuotaBatches.length > 0);
    const seenLocks = new Set();
    for (const queries of tutorQuotaBatches) {
      assert.equal(queries.lockKeys.length, 1, "each quota batch must lock a single domain scope");
      assert.ok(
        queries.lockKeys[0] === "quota:tutor-account" || queries.lockKeys[0] === "quota:guest-chat",
        `unexpected domain lock key: ${queries.lockKeys[0]}`,
      );
      seenLocks.add(queries.lockKeys[0]);
    }
    assert.ok(seenLocks.has("quota:tutor-account"), "signed-in tutor batches must lock quota:tutor-account");
    assert.ok(seenLocks.has("quota:guest-chat"), "guest-purge-check batch must lock quota:guest-chat");
    console.log("PASS 19: tutor-account thread/skill per-account & global caps serialize atomically without guest TTL deletion");

    // PASS 20: Direct & multipart uploads (tutor-chat/ prefix, 413 file size, 429 owner/global bytes & count, stale upload cleanup)
    const pkStudentThread = createdStudentThreads.find((t) => t.owner_id.includes("pharmacokinetics")).id;
    const s2Thread = s2Threads[0];

    const oversizedDirect = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments?name=too-big.pdf`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/pdf",
          "Content-Length": String(2 * 1024 * 1024 + 1),
          Origin: "http://localhost",
          Cookie: "oucop_access=student-token",
          "CF-Connecting-IP": "198.51.100.73",
        },
        body: new Uint8Array(2 * 1024 * 1024 + 1),
      },
    );
    assert.equal(oversizedDirect.status, 413, "tutor-account direct upload > maxFileBytes must return 413");

    const oversizedMultipart = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/multipart`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.73", "oucop_access=student-token"),
        body: JSON.stringify({ name: "too-big.pdf", mimeType: "application/pdf", size: 2 * 1024 * 1024 + 1 }),
      },
    );
    assert.equal(oversizedMultipart.status, 413, "tutor-account multipart > maxFileBytes must return 413");

    // Direct upload uses tutor-chat/ prefix
    const directPdf = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments?name=notes.pdf`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/pdf",
          "Content-Length": "9",
          Origin: "http://localhost",
          Cookie: "oucop_access=student-token",
          "CF-Connecting-IP": "198.51.100.73",
        },
        body: "%PDF-1.4\n",
      },
    );
    assert.equal(directPdf.status, 201);
    const directPdfId = (await directPdf.json()).attachment.id;
    const directKey = sqlite.prepare("SELECT object_key FROM chat_attachments WHERE id=?").get(directPdfId).object_key;
    assert.ok(directKey.startsWith("tutor-chat/"), `direct upload must use tutor-chat/, got ${directKey}`);

    // Concurrent multipart uploads: 2x 1.5 MiB fit in 3 MiB owner cap, 3rd rejected with 429
    const concurrentMp = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        tutorWorker.dispatchFetch(`${base}/threads/${pkStudentThread}/attachments/multipart`, {
          method: "POST",
          headers: jsonHeaders("198.51.100.73", "oucop_access=student-token"),
          body: JSON.stringify({ name: `mp-${i}.pdf`, mimeType: "application/pdf", size: 1500 * 1024 }),
        }),
      ),
    );
    assert.deepEqual(
      concurrentMp.map((r) => r.status).sort(),
      [200, 200, 429, 429],
      "concurrent tutor-account multipart byte quota must hold at 3 MiB",
    );
    const mpKeys = sqlite
      .prepare("SELECT object_key FROM chat_attachments WHERE user_id LIKE 'tutor:%:account:student-1' AND status='uploading'")
      .all();
    assert.equal(mpKeys.length, 2);
    for (const row of mpKeys) {
      assert.ok(row.object_key.startsWith("tutor-chat/"), `multipart upload must use tutor-chat/, got ${row.object_key}`);
    }

    // Second student hits global byte cap (4 MiB: student-1 has ~3 MiB, student-2 1.5 MiB rejected)
    const s2GlobalByteOver = await tutorWorker.dispatchFetch(
      `${base}/threads/${s2Thread}/attachments/multipart`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.74", "oucop_access=student2-token"),
        body: JSON.stringify({ name: "s2-over.pdf", mimeType: "application/pdf", size: 1500 * 1024 }),
      },
    );
    assert.equal(s2GlobalByteOver.status, 429, "tutor-account global byte cap must reject overflow");

    // Stale 'uploading' reservations (>1h) for tutor:%:account:% are excluded & purged automatically
    const staleTutorAt = Date.now() - 2 * 60 * 60 * 1000;
    sqlite.prepare("UPDATE chat_attachments SET created_at=? WHERE status='uploading'").run(staleTutorAt);
    sqlite.prepare("UPDATE chat_upload_sessions SET created_at=? WHERE state='open'").run(staleTutorAt);
    const s2AfterStale = await tutorWorker.dispatchFetch(
      `${base}/threads/${s2Thread}/attachments/multipart`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.74", "oucop_access=student2-token"),
        body: JSON.stringify({ name: "s2-after-stale.pdf", mimeType: "application/pdf", size: 1500 * 1024 }),
      },
    );
    assert.equal(s2AfterStale.status, 200, "expired tutor-account uploading reservations must be excluded from quota");
    await runHourlyGc(tutorWorker);
    const staleRemaining = sqlite
      .prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE user_id LIKE 'tutor:%:account:student-1' AND status='uploading'")
      .get().c;
    assert.equal(staleRemaining, 0, "stale tutor-account uploading rows must be purged by hourly GC");
    console.log("PASS 20: tutor-account uploads enforce tutor-chat/ prefix, byte/count caps, and hourly GC stale reservation purge");

    // PASS 20b: tutor-account multipart sessions reject aged resumes/parts/completions with 410,
    // keep completed retries idempotent, and re-check tier quotas atomically on completion.
    const tutorR2Bucket = await tutorWorker.getR2Bucket("COURSE_PDFS");
    const tutorMpIp = "198.51.100.80";
    const tutorMpStart = (name, size = 9) =>
      tutorWorker.dispatchFetch(`${base}/threads/${pkStudentThread}/attachments/multipart`, {
        method: "POST",
        headers: jsonHeaders(tutorMpIp, "oucop_access=student-token"),
        body: JSON.stringify({ name, mimeType: "application/pdf", size }),
      });
    const tutorMpPartPut = (id) =>
      tutorWorker.dispatchFetch(`${base}/threads/${pkStudentThread}/attachments/${id}/parts/1`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "9",
          Origin: "http://localhost",
          Cookie: "oucop_access=student-token",
          "CF-Connecting-IP": tutorMpIp,
        },
        body: "%PDF-1.4\n",
      });
    const tutorMpComplete = (id) =>
      tutorWorker.dispatchFetch(`${base}/threads/${pkStudentThread}/attachments/${id}/complete`, {
        method: "POST",
        headers: jsonHeaders(tutorMpIp, "oucop_access=student-token"),
        body: "{}",
      });
    const tutorTestAttachmentIds = [];

    const expiredCompleteStart = await tutorMpStart("tutor-expired-complete.pdf");
    assert.equal(expiredCompleteStart.status, 200);
    const tutorExpiredCompleteId = (await expiredCompleteStart.json()).attachment.id;
    tutorTestAttachmentIds.push(tutorExpiredCompleteId);
    assert.equal((await tutorMpPartPut(tutorExpiredCompleteId)).status, 200);

    const expiredPartStart = await tutorMpStart("tutor-expired-part.pdf");
    assert.equal(expiredPartStart.status, 200);
    const tutorExpiredPartId = (await expiredPartStart.json()).attachment.id;
    tutorTestAttachmentIds.push(tutorExpiredPartId);

    const tutorExpiredAt = Date.now() - 61 * 60 * 1000;
    sqlite
      .prepare("UPDATE chat_upload_sessions SET created_at=? WHERE attachment_id IN (?,?)")
      .run(tutorExpiredAt, tutorExpiredCompleteId, tutorExpiredPartId);

    const expiredTutorResume = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/multipart`,
      {
        method: "POST",
        headers: jsonHeaders(tutorMpIp, "oucop_access=student-token"),
        body: JSON.stringify({ attachmentId: tutorExpiredCompleteId }),
      },
    );
    assert.equal(expiredTutorResume.status, 410, "resuming an expired tutor-account multipart session must return 410");

    const expiredTutorPart = await tutorMpPartPut(tutorExpiredPartId);
    assert.equal(expiredTutorPart.status, 410, "uploading a part to an expired tutor-account session must return 410");
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_parts WHERE attachment_id=?").get(tutorExpiredPartId).c,
      0,
      "expired tutor-account part upload must not record a part",
    );

    const expiredTutorComplete = await tutorMpComplete(tutorExpiredCompleteId);
    assert.equal(expiredTutorComplete.status, 410, "completing an expired tutor-account session must return 410");
    const expiredTutorRow = sqlite
      .prepare("SELECT status, object_key FROM chat_attachments WHERE id=?")
      .get(tutorExpiredCompleteId);
    assert.equal(expiredTutorRow.status, "uploading", "expired tutor-account completion must not transition status");
    assert.equal(
      await tutorR2Bucket.head(expiredTutorRow.object_key),
      null,
      "expired tutor-account completion must not complete the R2 object",
    );

    // Fresh tutor-account multipart completion works and stays idempotent after its session is aged
    const validTutorMpStart = await tutorMpStart("tutor-valid-mp.pdf");
    assert.equal(validTutorMpStart.status, 200);
    const tutorValidMpId = (await validTutorMpStart.json()).attachment.id;
    tutorTestAttachmentIds.push(tutorValidMpId);
    assert.equal((await tutorMpPartPut(tutorValidMpId)).status, 200);
    assert.equal((await tutorMpComplete(tutorValidMpId)).status, 200, "fresh tutor-account multipart upload should complete");
    sqlite
      .prepare("UPDATE chat_upload_sessions SET created_at=? WHERE attachment_id=?")
      .run(tutorExpiredAt, tutorValidMpId);
    assert.equal(
      (await tutorMpComplete(tutorValidMpId)).status,
      200,
      "retrying completion on an already-complete tutor-account upload must stay idempotent",
    );

    // Completion-time quota re-check rejects with 429 and cleans up R2, shards, chunks, parts, attachment, and session
    const quotaTutorMpStart = await tutorMpStart("tutor-quota-race.pdf");
    assert.equal(quotaTutorMpStart.status, 200);
    const tutorQuotaRaceId = (await quotaTutorMpStart.json()).attachment.id;
    tutorTestAttachmentIds.push(tutorQuotaRaceId);
    const tutorQuotaRaceKey = sqlite
      .prepare("SELECT object_key FROM chat_attachments WHERE id=?")
      .get(tutorQuotaRaceId).object_key;
    assert.equal((await tutorMpPartPut(tutorQuotaRaceId)).status, 200);
    const tutorQuotaShardKey = `${tutorQuotaRaceKey}/vectors/qwen/0`;
    sqlite
      .prepare(
        "INSERT INTO chat_vector_shards (attachment_id,model,ordinal,object_key) VALUES (?,?,?,?)",
      )
      .run(tutorQuotaRaceId, "qwen", 0, tutorQuotaShardKey);
    await tutorR2Bucket.put(tutorQuotaShardKey, "shard");
    const tutorOwnerId = sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id=?").get(pkStudentThread).owner_id;
    const tutorFillId = crypto.randomUUID();
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at) VALUES (?,?,?,?,?,?,?,'uploaded',NULL,?)",
      )
      .run(
        tutorFillId,
        pkStudentThread,
        tutorOwnerId,
        "tutor-quota-fill.pdf",
        "application/pdf",
        3 * 1024 * 1024,
        `tutor-chat/fill/${crypto.randomUUID()}`,
        Date.now(),
      );
    const quotaBlockedTutorComplete = await tutorMpComplete(tutorQuotaRaceId);
    assert.equal(
      quotaBlockedTutorComplete.status,
      429,
      "completing a tutor-account multipart upload when quota is full must return 429",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE id=?").get(tutorQuotaRaceId).c,
      0,
      "quota-blocked tutor-account completion must delete the attachment row",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_sessions WHERE attachment_id=?").get(tutorQuotaRaceId).c,
      0,
      "quota-blocked tutor-account completion must delete the upload session row",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_parts WHERE attachment_id=?").get(tutorQuotaRaceId).c,
      0,
      "quota-blocked tutor-account completion must delete uploaded parts",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachment_chunks WHERE attachment_id=?").get(tutorQuotaRaceId).c,
      0,
      "quota-blocked tutor-account completion must delete attachment chunks",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_vector_shards WHERE attachment_id=?").get(tutorQuotaRaceId).c,
      0,
      "quota-blocked tutor-account completion must delete vector shard rows",
    );
    assert.equal(
      await tutorR2Bucket.head(tutorQuotaRaceKey),
      null,
      "quota-blocked tutor-account completion must not leave a completed R2 object",
    );
    assert.equal(
      await tutorR2Bucket.head(tutorQuotaShardKey),
      null,
      "quota-blocked tutor-account completion must delete vector shard objects in R2",
    );
    sqlite.prepare("DELETE FROM chat_attachments WHERE id=?").run(tutorFillId);

    // indexTextAttachment 429 rejection for tutor-account cleans up completed R2 object and all DB rows
    const tutorChunkFillId = crypto.randomUUID();
    sqlite
      .prepare(
        "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,0,?,'{}')",
      )
      .run(tutorChunkFillId, directPdfId, "z".repeat(4500));
    const tutorIndexStart = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/multipart`,
      {
        method: "POST",
        headers: jsonHeaders(tutorMpIp, "oucop_access=student-token"),
        body: JSON.stringify({ name: "tutor-index-429.txt", mimeType: "text/plain", size: 1000 }),
      },
    );
    assert.equal(tutorIndexStart.status, 200);
    const tutorIndexRaceId = (await tutorIndexStart.json()).attachment.id;
    tutorTestAttachmentIds.push(tutorIndexRaceId);
    const tutorIndexRaceKey = sqlite
      .prepare("SELECT object_key FROM chat_attachments WHERE id=?")
      .get(tutorIndexRaceId).object_key;
    const tutorIndexPart = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/${tutorIndexRaceId}/parts/1`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "1000",
          Origin: "http://localhost",
          Cookie: "oucop_access=student-token",
          "CF-Connecting-IP": tutorMpIp,
        },
        body: "t".repeat(1000),
      },
    );
    assert.equal(tutorIndexPart.status, 200);
    const tutorIndexShardKey = `${tutorIndexRaceKey}/vectors/qwen/0`;
    sqlite
      .prepare(
        "INSERT INTO chat_vector_shards (attachment_id,model,ordinal,object_key) VALUES (?,?,?,?)",
      )
      .run(tutorIndexRaceId, "qwen", 0, tutorIndexShardKey);
    await tutorR2Bucket.put(tutorIndexShardKey, "shard");
    const indexBlockedTutorComplete = await tutorMpComplete(tutorIndexRaceId);
    assert.equal(
      indexBlockedTutorComplete.status,
      429,
      "tutor-account multipart completion hitting chunk quota in indexTextAttachment must return 429",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE id=?").get(tutorIndexRaceId).c,
      0,
      "indexTextAttachment 429 must delete tutor-account attachment row",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_sessions WHERE attachment_id=?").get(tutorIndexRaceId).c,
      0,
      "indexTextAttachment 429 must delete tutor-account upload session row",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_parts WHERE attachment_id=?").get(tutorIndexRaceId).c,
      0,
      "indexTextAttachment 429 must delete tutor-account upload parts",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachment_chunks WHERE attachment_id=?").get(tutorIndexRaceId).c,
      0,
      "indexTextAttachment 429 must delete tutor-account attachment chunks",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_vector_shards WHERE attachment_id=?").get(tutorIndexRaceId).c,
      0,
      "indexTextAttachment 429 must delete tutor-account vector shards",
    );
    assert.equal(
      await tutorR2Bucket.head(tutorIndexRaceKey),
      null,
      "indexTextAttachment 429 must delete the completed tutor-account R2 object",
    );
    assert.equal(
      await tutorR2Bucket.head(tutorIndexShardKey),
      null,
      "indexTextAttachment 429 must delete tutor-account vector shard object in R2",
    );
    sqlite.prepare("DELETE FROM chat_attachment_chunks WHERE id=?").run(tutorChunkFillId);

    // transitionAttachmentStatus 429 rejection for tutor-account cleans up completed R2 object, shards, chunks, parts, attachment, and session
    const tutorTransitionStart = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/multipart`,
      {
        method: "POST",
        headers: jsonHeaders(tutorMpIp, "oucop_access=student-token"),
        body: JSON.stringify({ name: "tutor-transition-429.txt", mimeType: "text/plain", size: 5 }),
      },
    );
    assert.equal(tutorTransitionStart.status, 200);
    const tutorTransitionRaceId = (await tutorTransitionStart.json()).attachment.id;
    tutorTestAttachmentIds.push(tutorTransitionRaceId);
    const tutorTransitionRaceKey = sqlite
      .prepare("SELECT object_key FROM chat_attachments WHERE id=?")
      .get(tutorTransitionRaceId).object_key;
    const tutorTransitionPart = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/${tutorTransitionRaceId}/parts/1`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": "5",
          Origin: "http://localhost",
          Cookie: "oucop_access=student-token",
          "CF-Connecting-IP": tutorMpIp,
        },
        body: "hello",
      },
    );
    assert.equal(tutorTransitionPart.status, 200);
    const tutorTransitionShardKey = `${tutorTransitionRaceKey}/vectors/qwen/0`;
    sqlite
      .prepare(
        "INSERT INTO chat_vector_shards (attachment_id,model,ordinal,object_key) VALUES (?,?,?,?)",
      )
      .run(tutorTransitionRaceId, "qwen", 0, tutorTransitionShardKey);
    await tutorR2Bucket.put(tutorTransitionShardKey, "shard");
    const tutorTriggerFillId = crypto.randomUUID();
    sqlite.exec(`
      CREATE TRIGGER tutor_quota_race_after_chunk
      AFTER INSERT ON chat_attachment_chunks
      WHEN NEW.attachment_id = '${tutorTransitionRaceId}'
      BEGIN
        INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at)
        VALUES ('${tutorTriggerFillId}','${pkStudentThread}','${tutorOwnerId}','tutor-trigger-fill.pdf','application/pdf',${3 * 1024 * 1024},'tutor-chat/fill/${tutorTriggerFillId}','uploaded',NULL,${Date.now()});
      END;
    `);
    const transitionBlockedTutorComplete = await tutorMpComplete(tutorTransitionRaceId);
    sqlite.exec("DROP TRIGGER IF EXISTS tutor_quota_race_after_chunk");
    assert.equal(
      transitionBlockedTutorComplete.status,
      429,
      "quota fill during tutor-account completion must make transitionAttachmentStatus reject with 429",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE id=?").get(tutorTriggerFillId).c,
      1,
      "tutor quota race trigger must have inserted the competing attachment",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE id=?").get(tutorTransitionRaceId).c,
      0,
      "transitionAttachmentStatus 429 must delete tutor-account attachment row",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_sessions WHERE attachment_id=?").get(tutorTransitionRaceId).c,
      0,
      "transitionAttachmentStatus 429 must delete tutor-account upload session row",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_parts WHERE attachment_id=?").get(tutorTransitionRaceId).c,
      0,
      "transitionAttachmentStatus 429 must delete tutor-account upload parts",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachment_chunks WHERE attachment_id=?").get(tutorTransitionRaceId).c,
      0,
      "transitionAttachmentStatus 429 must delete tutor-account attachment chunks",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS c FROM chat_vector_shards WHERE attachment_id=?").get(tutorTransitionRaceId).c,
      0,
      "transitionAttachmentStatus 429 must delete tutor-account vector shards",
    );
    assert.equal(
      await tutorR2Bucket.head(tutorTransitionRaceKey),
      null,
      "transitionAttachmentStatus 429 must delete the completed tutor-account R2 object",
    );
    assert.equal(
      await tutorR2Bucket.head(tutorTransitionShardKey),
      null,
      "transitionAttachmentStatus 429 must delete tutor-account vector shard object in R2",
    );
    sqlite.prepare("DELETE FROM chat_attachments WHERE id=?").run(tutorTriggerFillId);

    // Remove test rows so later tutor-account chunk/import assertions see the original quota state
    for (const attachmentId of tutorTestAttachmentIds) {
      sqlite.prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?").run(attachmentId);
      sqlite.prepare("DELETE FROM chat_upload_parts WHERE attachment_id=?").run(attachmentId);
      sqlite.prepare("DELETE FROM chat_upload_sessions WHERE attachment_id=?").run(attachmentId);
      sqlite.prepare("DELETE FROM chat_attachments WHERE id=?").run(attachmentId);
    }
    console.log("PASS 20b: tutor-account multipart sessions enforce 410 TTL, idempotent complete, and atomic completion quotas");

    // PASS 21: Extracted chunk caps (per-attachment 413, per-account & global 429, and text attachment indexing)
    const overAttachmentOffset = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/${directPdfId}/extract`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.75", "oucop_access=student-token"),
        body: JSON.stringify({ pages: [{ content: "p" }], offset: 6, done: true }),
      },
    );
    assert.equal(overAttachmentOffset.status, 413, "tutor-account extract over per-attachment chunk cap must return 413");

    const okExtract = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/${directPdfId}/extract`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.75", "oucop_access=student-token"),
        body: JSON.stringify({
          pages: [
            { content: "c".repeat(2000), locator: { page: 1 } },
            { content: "c".repeat(2000), locator: { page: 2 } },
          ],
          offset: 0,
          done: false,
        }),
      },
    );
    assert.equal(okExtract.status, 200);

    const overOwnerChars = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments/${directPdfId}/extract`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.75", "oucop_access=student-token"),
        body: JSON.stringify({
          pages: [{ content: "c".repeat(1500), locator: { page: 3 } }],
          offset: 2,
          done: true,
        }),
      },
    );
    assert.equal(overOwnerChars.status, 429, "tutor-account extract exceeding per-account chunk char cap must return 429");

    // indexTextAttachment also enforces tutor-account chunk char cap (4000 existing + 1200 > 5000)
    const overTextUpload = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/attachments?name=big-notes.txt`,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": "1200",
          Origin: "http://localhost",
          Cookie: "oucop_access=student-token",
          "CF-Connecting-IP": "198.51.100.75",
        },
        body: "n".repeat(1200),
      },
    );
    assert.equal(overTextUpload.status, 429, "indexTextAttachment must enforce tutor-account chunk char cap");

    // Global chunk char cap (7000 total: student-1 has 4000, student-2 uploading 3500 fails with 429)
    const s2TextOverGlobal = await tutorWorker.dispatchFetch(
      `${base}/threads/${s2Thread}/attachments?name=global-notes.txt`,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": "3500",
          Origin: "http://localhost",
          Cookie: "oucop_access=student2-token",
          "CF-Connecting-IP": "198.51.100.76",
        },
        body: "g".repeat(3500),
      },
    );
    assert.equal(s2TextOverGlobal.status, 429, "tutor-account global chunk char cap must reject overflow");
    console.log("PASS 21: tutor-account extraction and text indexing enforce per-attachment, per-account, and global chunk caps");

    // PASS 22: Message size (413) and message count / transcript char caps (429)
    const longTutorMsg = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/runs`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.77", "oucop_access=student-token"),
        body: JSON.stringify({ id: crypto.randomUUID(), text: "m".repeat(501), model: "deepseek", effort: "off" }),
      },
    );
    assert.equal(longTutorMsg.status, 413, "tutor-account message over maxMessageChars must return 413");

    for (let i = 0; i < 4; i++) {
      sqlite.prepare(
        "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,'x','complete','{}')",
      ).run(crypto.randomUUID(), pkStudentThread, Date.now() + i);
    }
    const overTutorMsgs = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}/runs`,
      {
        method: "POST",
        headers: jsonHeaders("198.51.100.77", "oucop_access=student-token"),
        body: JSON.stringify({ id: crypto.randomUUID(), text: "hello", model: "deepseek", effort: "off" }),
      },
    );
    assert.equal(overTutorMsgs.status, 429, "tutor-account message count cap must reject beginRun with 429");
    console.log("PASS 22: tutor-account message length (413) and message count (429) caps enforced");

    // PASS 23: Guest-to-account importTutorThreads enforces tutor-account thread/skill caps
    const guestImportSeed = await tutorWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.78"),
      body: JSON.stringify({ title: "guest-to-import" }),
    });
    assert.equal(guestImportSeed.status, 201);
    const guestImportCookie = guestImportSeed.headers.get("set-cookie")?.split(";")[0] || "";
    const guestImportThreadId = (await guestImportSeed.json()).thread.id;

    // student-1 already has 4 threads (= maxThreads), so importing 1 guest thread must fail with 409 without Retry-After
    const blockedImport = await tutorWorker.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: {
        Origin: "http://localhost",
        Cookie: `${guestImportCookie}; oucop_access=student-token`,
        "CF-Connecting-IP": "198.51.100.78",
      },
    });
    assert.equal(blockedImport.status, 409, "importTutorThreads must return 409 when over tutor-account thread cap");
    assert.equal(
      blockedImport.headers.get("retry-after"),
      null,
      "importTutorThreads account-limit 409 must omit Retry-After so GuestMerge treats it as permanent",
    );
    assert.ok(
      sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id=?").get(guestImportThreadId).owner_id.includes(":guest:"),
      "rejected import must leave guest thread untouched",
    );

    // Delete 1 student-1 thread, then retry import -> succeeds!
    const delForImport = await tutorWorker.dispatchFetch(
      `${base}/threads/${pkStudentThread}`,
      {
        method: "DELETE",
        headers: { Origin: "http://localhost", Cookie: "oucop_access=student-token", "CF-Connecting-IP": "198.51.100.78" },
      },
    );
    assert.equal(delForImport.status, 204);
    const okImport = await tutorWorker.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: {
        Origin: "http://localhost",
        Cookie: `${guestImportCookie}; oucop_access=student-token`,
        "CF-Connecting-IP": "198.51.100.78",
      },
    });
    assert.equal(okImport.status, 200, "importTutorThreads must succeed once account has room");
    assert.equal((await okImport.json()).status, "imported");

    // Free one thread slot on student-1 so thread caps pass while testing message, transcript, and chunk quotas
    sqlite.prepare("DELETE FROM finals_ai_admissions").run();
    sqlite.prepare("DELETE FROM finals_ai_rate_counters").run();
    const delImported = await tutorWorker.dispatchFetch(
      `${base}/threads/${guestImportThreadId}`,
      {
        method: "DELETE",
        headers: { Origin: "http://localhost", Cookie: "oucop_access=student-token", "CF-Connecting-IP": "198.51.100.78" },
      },
    );
    assert.equal(delImported.status, 204);

    const quotaGuestSeed = await tutorWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.79"),
      body: JSON.stringify({ title: "guest-quota-checks" }),
    });
    assert.equal(quotaGuestSeed.status, 201);
    const quotaGuestCookie = quotaGuestSeed.headers.get("set-cookie")?.split(";")[0] || "";
    const quotaGuestThreadId = (await quotaGuestSeed.json()).thread.id;
    const quotaGuestOwner = sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id=?").get(quotaGuestThreadId).owner_id;
    // Free one skill slot on student-1 so skill quota passes while testing message/transcript/chunk rejections
    // (proving zero partial skill transfers when a later quota check fails).
    sqlite.prepare(
      "DELETE FROM chat_skills WHERE id IN (SELECT id FROM chat_skills WHERE owner_id LIKE 'tutor:%:account:student-1' LIMIT 1)",
    ).run();
    const quotaGuestSkillId = crypto.randomUUID();
    sqlite.prepare(
      "INSERT INTO chat_skills (id,owner_id,name,slug,description,instructions,updated_at) VALUES (?,?,?,?,?,?,?)",
    ).run(quotaGuestSkillId, quotaGuestOwner, "Guest Skill", "guest-skill", "desc", "inst", Date.now());
    const s2Owner = sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id=?").get(s2Thread).owner_id;

    const tryQuotaImport = () =>
      tutorWorker.dispatchFetch("http://localhost/api/finals/tutor-import", {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          Cookie: `${quotaGuestCookie}; oucop_access=student-token`,
          "CF-Connecting-IP": "198.51.100.79",
        },
      });
    const assertGuestStillUntouched = (label, attachmentId = null) => {
      assert.ok(
        sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id=?").get(quotaGuestThreadId).owner_id.includes(":guest:"),
        `${label} must leave guest thread untouched`,
      );
      assert.ok(
        sqlite.prepare("SELECT owner_id FROM chat_skills WHERE id=?").get(quotaGuestSkillId).owner_id.includes(":guest:"),
        `${label} must leave guest skill untouched (zero partial transfers)`,
      );
      if (attachmentId) {
        assert.ok(
          sqlite.prepare("SELECT user_id FROM chat_attachments WHERE id=?").get(attachmentId).user_id.includes(":guest:"),
          `${label} must leave guest attachment untouched (zero partial transfers)`,
        );
      }
    };

    // Per-account maxMessages (4)
    const msgIds = [];
    for (let i = 0; i < 5; i++) {
      const id = crypto.randomUUID();
      msgIds.push(id);
      sqlite.prepare(
        "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,'x','complete','{}')",
      ).run(id, quotaGuestThreadId, Date.now() + i);
    }
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over per-account maxMessages");
    assertGuestStillUntouched("per-account maxMessages rejection");
    sqlite.prepare("DELETE FROM chat_messages WHERE thread_id=?").run(quotaGuestThreadId);

    // Per-account maxTranscriptChars (8000)
    sqlite.prepare(
      "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,?,'complete','{}')",
    ).run(crypto.randomUUID(), quotaGuestThreadId, Date.now(), "t".repeat(8001));
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over per-account maxTranscriptChars");
    assertGuestStillUntouched("per-account maxTranscriptChars rejection");
    sqlite.prepare("DELETE FROM chat_messages WHERE thread_id=?").run(quotaGuestThreadId);

    // Per-account maxChunks (8) and maxChunkChars (5000)
    const guestAttId = crypto.randomUUID();
    sqlite.prepare(
      "INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at) VALUES (?,?,?,?,?,?,?,'uploaded',NULL,?)",
    ).run(guestAttId, quotaGuestThreadId, quotaGuestOwner, "guest.pdf", "application/pdf", 128, `guest-chat/q/${guestAttId}`, Date.now());
    for (let i = 0; i < 9; i++) {
      sqlite.prepare(
        "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?,?)",
      ).run(crypto.randomUUID(), guestAttId, i, "c", "{}");
    }
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over per-account maxChunks");
    assertGuestStillUntouched("per-account maxChunks rejection", guestAttId);
    sqlite.prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?").run(guestAttId);

    for (let i = 0; i < 2; i++) {
      sqlite.prepare(
        "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?,?)",
      ).run(crypto.randomUUID(), guestAttId, i, "c".repeat(2600), "{}");
    }
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over per-account maxChunkChars");
    assertGuestStillUntouched("per-account maxChunkChars rejection", guestAttId);
    sqlite.prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?").run(guestAttId);

    // Global maxGlobalChunks (10) and maxGlobalChunkChars (7000)
    const s2AttId = crypto.randomUUID();
    sqlite.prepare(
      "INSERT INTO chat_attachments (id,thread_id,user_id,name,mime_type,size,object_key,status,extracted_text,created_at) VALUES (?,?,?,?,?,?,?,'uploaded',NULL,?)",
    ).run(s2AttId, s2Thread, s2Owner, "s2.pdf", "application/pdf", 128, `tutor-chat/q/${s2AttId}`, Date.now());
    for (let i = 0; i < 7; i++) {
      sqlite.prepare(
        "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?,?)",
      ).run(crypto.randomUUID(), s2AttId, i, "s".repeat(600), "{}");
    }
    for (let i = 0; i < 4; i++) {
      sqlite.prepare(
        "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?,?)",
      ).run(crypto.randomUUID(), guestAttId, i, "g".repeat(100), "{}");
    }
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over maxGlobalChunks");
    assertGuestStillUntouched("maxGlobalChunks rejection", guestAttId);

    sqlite.prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id=?").run(guestAttId);
    for (let i = 0; i < 2; i++) {
      sqlite.prepare(
        "INSERT INTO chat_attachment_chunks (id,attachment_id,ordinal,content,locator) VALUES (?,?,?,?,?)",
      ).run(crypto.randomUUID(), guestAttId, i, "g".repeat(1500), "{}");
    }
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over maxGlobalChunkChars");
    assertGuestStillUntouched("maxGlobalChunkChars rejection", guestAttId);

    sqlite.prepare("DELETE FROM chat_attachment_chunks WHERE attachment_id IN (?,?)").run(guestAttId, s2AttId);
    sqlite.prepare("DELETE FROM chat_attachments WHERE id IN (?,?)").run(guestAttId, s2AttId);

    // Global maxGlobalMessages (100) and maxGlobalTranscriptChars (50000)
    for (let i = 0; i < 99; i++) {
      sqlite.prepare(
        "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,'s','complete','{}')",
      ).run(crypto.randomUUID(), s2Thread, Date.now() + i);
    }
    for (let i = 0; i < 2; i++) {
      sqlite.prepare(
        "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,'g','complete','{}')",
      ).run(crypto.randomUUID(), quotaGuestThreadId, Date.now() + i);
    }
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over maxGlobalMessages");
    assertGuestStillUntouched("maxGlobalMessages rejection");
    sqlite.prepare("DELETE FROM chat_messages WHERE thread_id IN (?,?)").run(s2Thread, quotaGuestThreadId);

    sqlite.prepare(
      "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,?,'complete','{}')",
    ).run(crypto.randomUUID(), s2Thread, Date.now(), "s".repeat(45000));
    sqlite.prepare(
      "INSERT INTO chat_messages (id,thread_id,parent_id,role,created_at,text,status,payload) VALUES (?,?,NULL,'user',?,?,'complete','{}')",
    ).run(crypto.randomUUID(), quotaGuestThreadId, Date.now(), "g".repeat(6000));
    assert.equal((await tryQuotaImport()).status, 409, "importTutorThreads must reject when over maxGlobalTranscriptChars");
    assertGuestStillUntouched("maxGlobalTranscriptChars rejection");

    // Once global transcript excess is cleared, the guest thread imports cleanly
    sqlite.prepare("DELETE FROM chat_messages WHERE thread_id=?").run(s2Thread);
    const okQuotaImport = await tryQuotaImport();
    assert.equal(okQuotaImport.status, 200, "importTutorThreads must succeed once message, transcript, and chunk quotas fit");
    assert.equal((await okQuotaImport.json()).status, "imported");
    console.log("PASS 23: importTutorThreads enforces all per-account and global tutor-account caps atomically");
  } finally {
    await tutorWorker.dispose();
  }

  // PASS 24: Signed-in tutor-account write rate limiting returns 429 + Retry-After, while admin Private Chat is exempt
  const tutorRateWorker = new Miniflare(convertV4MiniflareOptions({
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
      FINALS_TUTOR_CHAT_WRITES_USER_PER_MINUTE: "2",
      FINALS_TUTOR_CHAT_WRITES_IP_PER_MINUTE: "10",
      FINALS_TUTOR_CHAT_WRITES_GLOBAL_PER_MINUTE: "50",
    },
  }));
  try {
    sqlite.prepare("DELETE FROM finals_ai_admissions").run();
    sqlite.prepare("DELETE FROM finals_ai_rate_counters").run();
    for (let i = 0; i < 2; i++) {
      const r = await tutorRateWorker.dispatchFetch(`${base}/threads`, {
        method: "POST",
        headers: jsonHeaders("198.51.100.80", "oucop_access=student2-token"),
        body: JSON.stringify({ title: `rate-${i}` }),
      });
      assert.equal(r.status, 201);
    }
    const rateBlocked = await tutorRateWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.80", "oucop_access=student2-token"),
      body: JSON.stringify({ title: "rate-blocked" }),
    });
    assert.equal(rateBlocked.status, 429, "3rd tutor-account write within minute must return 429");
    assert.ok(Number(rateBlocked.headers.get("retry-after")) >= 1, "tutor-account 429 must include Retry-After");

    // POST /api/finals/tutor-import without a guest cookie returns missing_session without consuming write rate limits
    const noCookieImport = await tutorRateWorker.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: {
        Origin: "http://localhost",
        Cookie: "oucop_access=student2-token",
        "CF-Connecting-IP": "198.51.100.80",
      },
    });
    assert.equal(noCookieImport.status, 200, "tutor-import without guest cookie must still return 200 missing_session");
    assert.equal((await noCookieImport.json()).status, "missing_session");

    // POST /api/finals/tutor-import with a guest cookie enforces admitTutorAccountWrite (429 + Retry-After)
    const rateGuestSeed = await tutorRateWorker.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.81"),
      body: JSON.stringify({ title: "rate-limit-guest" }),
    });
    assert.equal(rateGuestSeed.status, 201);
    const rateGuestCookie = rateGuestSeed.headers.get("set-cookie")?.split(";")[0] || "";
    const rateBlockedImport = await tutorRateWorker.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: {
        Origin: "http://localhost",
        Cookie: `${rateGuestCookie}; oucop_access=student2-token`,
        "CF-Connecting-IP": "198.51.100.80",
      },
    });
    assert.equal(rateBlockedImport.status, 429, "tutor-import must enforce admitTutorAccountWrite and return 429");
    assert.ok(Number(rateBlockedImport.headers.get("retry-after")) >= 1, "tutor-import 429 must include Retry-After");

    // Admin Private Chat on /api/chat/threads is completely exempt from tutor write rate limits
    for (let i = 0; i < 4; i++) {
      const r = await tutorRateWorker.dispatchFetch("http://localhost/api/chat/threads", {
        method: "POST",
        headers: jsonHeaders("198.51.100.80", "oucop_access=admin-token"),
        body: JSON.stringify({ title: `admin-exempt-${i}` }),
      });
      assert.equal(r.status, 201, `admin private chat write ${i} must stay exempt from tutor write limits`);
    }
    console.log("PASS 24: tutor-account write rate limiting returns 429 + Retry-After on chat and tutor-import and exempts admin Private Chat");
  } finally {
    await tutorRateWorker.dispose();
  }

  // 25. Strict same-origin CSRF enforcement on tutor-chat, guest-ai, and import routes
  const csrfRejectVariants = [
    { label: "Sec-Fetch-Site: same-site", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-site" } },
    { label: "Sec-Fetch-Site: none", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "none" } },
    { label: "empty Origin", headers: { "Content-Type": "application/json", Origin: "" } },
    { label: "omitted Origin and Sec-Fetch-Site", headers: { "Content-Type": "application/json" } },
    { label: "mismatched Origin", headers: { "Content-Type": "application/json", Origin: "https://evil.example" } },
  ];
  const tutorMutationCases = [
    { method: "POST", path: "/threads", body: JSON.stringify({ title: "csrf-rejected" }) },
    { method: "PATCH", path: `/threads/${seedThreadId}`, body: JSON.stringify({ pinned: true }) },
    { method: "DELETE", path: `/threads/${seedThreadId}` },
    { method: "PUT", path: `/threads/${seedThreadId}`, body: JSON.stringify({}) },
  ];
  for (const variant of csrfRejectVariants) {
    for (const mutation of tutorMutationCases) {
      const res = await mf.dispatchFetch(`${base}${mutation.path}`, {
        method: mutation.method,
        headers: { ...variant.headers, Cookie: consistencyCookie, "CF-Connecting-IP": "198.51.100.70" },
        ...(mutation.body !== undefined ? { body: mutation.body } : {}),
      });
      assert.equal(
        res.status,
        403,
        `tutor-chat ${mutation.method} with ${variant.label} must return 403`,
      );
    }
    const guestAiPost = await mf.dispatchFetch("http://localhost/api/finals/pharmacokinetics/guest-ai", {
      method: "POST",
      headers: { ...variant.headers, "CF-Connecting-IP": "198.51.100.70" },
      body: JSON.stringify({ action: "tutor", mode: "ask", text: "test" }),
    });
    assert.equal(
      guestAiPost.status,
      403,
      `guest-ai POST with ${variant.label} must return 403`,
    );
    const tutorImportPost = await mf.dispatchFetch("http://localhost/api/finals/tutor-import", {
      method: "POST",
      headers: { ...variant.headers, Cookie: consistencyCookie },
    });
    assert.equal(
      tutorImportPost.status,
      403,
      `tutor-import POST with ${variant.label} must return 403`,
    );
    const draftImportPost = await mf.dispatchFetch("http://localhost/api/guest/import-draft", {
      method: "POST",
      headers: { ...variant.headers },
      body: JSON.stringify({ course: "pharmacokinetics", continuation: "invalid" }),
    });
    assert.equal(
      draftImportPost.status,
      403,
      `guest/import-draft POST with ${variant.label} must return 403`,
    );
  }
  assert.equal(
    (await mf.dispatchFetch(`${base}/models`)).status,
    200,
    "tutor-chat GET without Origin/Sec-Fetch-Site must succeed",
  );
  assert.equal(
    (await mf.dispatchFetch(`${base}/models`, {
      headers: { Origin: "http://localhost" },
    })).status,
    200,
    "tutor-chat GET with matching Origin must succeed",
  );
  assert.equal(
    (await mf.dispatchFetch(`${base}/models`, {
      headers: { Origin: "null" },
    })).status,
    403,
    "tutor-chat GET with opaque Origin: null must return 403",
  );
  assert.equal(
    (await mf.dispatchFetch(`${base}/models`, {
      headers: { Origin: "https://evil.example" },
    })).status,
    403,
    "tutor-chat GET with mismatched Origin must return 403",
  );
  assert.equal(
    (await mf.dispatchFetch(`${base}/models`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    })).status,
    403,
    "tutor-chat GET with Sec-Fetch-Site: cross-site must return 403",
  );
  assert.equal(
    (await mf.dispatchFetch("http://localhost/api/finals/pharmacokinetics/guest-ai")).status,
    200,
    "guest-ai GET without Origin/Sec-Fetch-Site must succeed",
  );
  assert.equal(
    (await mf.dispatchFetch("http://localhost/api/finals/pharmacokinetics/guest-ai", {
      headers: { Origin: "http://localhost" },
    })).status,
    200,
    "guest-ai GET with matching Origin must succeed",
  );
  assert.equal(
    (await mf.dispatchFetch("http://localhost/api/finals/pharmacokinetics/guest-ai", {
      headers: { Origin: "null" },
    })).status,
    403,
    "guest-ai GET with opaque Origin: null must return 403",
  );
  assert.equal(
    (await mf.dispatchFetch("http://localhost/api/finals/pharmacokinetics/guest-ai", {
      headers: { Origin: "https://evil.example" },
    })).status,
    403,
    "guest-ai GET with mismatched Origin must return 403",
  );
  assert.equal(
    (await mf.dispatchFetch("http://localhost/api/finals/pharmacokinetics/guest-ai", {
      headers: { "Sec-Fetch-Site": "cross-site" },
    })).status,
    403,
    "guest-ai GET with Sec-Fetch-Site: cross-site must return 403",
  );
  console.log("PASS 25: strict same-origin CSRF checks enforced on tutor-chat, guest-ai, and import routes");

  // 26. Course Tutor Chat source viewer (/chat/source), GET /attachments/:id/source, and MIME PDF sniffing
  {
    const guestSourceThreadRes = await mf.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.71"),
      body: JSON.stringify({ title: "guest-source-viewer" }),
    });
    assert.equal(guestSourceThreadRes.status, 201);
    const guestSourceCookie = (guestSourceThreadRes.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(guestSourceCookie.startsWith("p2_finals_guest="));
    const guestSourceThreadId = (await guestSourceThreadRes.json()).thread.id;

    const guestTxt = "Bioavailability study notes for guest source viewer";
    const guestUploadRes = await mf.dispatchFetch(
      `${base}/threads/${guestSourceThreadId}/attachments?name=guest-notes.txt`,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": String(Buffer.byteLength(guestTxt)),
          Origin: "http://localhost",
          Cookie: guestSourceCookie,
          "CF-Connecting-IP": "198.51.100.71",
        },
        body: guestTxt,
      },
    );
    assert.equal(guestUploadRes.status, 201);
    const guestAttId = (await guestUploadRes.json()).attachment.id;
    const guestChunkRow = sqlite
      .prepare("SELECT id FROM chat_attachment_chunks WHERE attachment_id = ? LIMIT 1")
      .get(guestAttId);
    assert.ok(guestChunkRow?.id, "text upload should create an indexed chunk");

    // Guest GET /attachments/:id/source returns 200 for owning cookie, 404 for cookieless or other account
    const guestSourceApi = await mf.dispatchFetch(
      `${base}/threads/${guestSourceThreadId}/attachments/${guestAttId}/source?chunk=${encodeURIComponent(guestChunkRow.id)}`,
      { headers: { Cookie: guestSourceCookie } },
    );
    assert.equal(guestSourceApi.status, 200);
    assert.equal(guestSourceApi.headers.get("Cache-Control"), "private, no-store");
    const guestSourceBody = await guestSourceApi.json();
    assert.equal(guestSourceBody.file.name, "guest-notes.txt");
    assert.match(guestSourceBody.part.content, /Bioavailability study notes/);

    assert.equal(
      (await mf.dispatchFetch(
        `${base}/threads/${guestSourceThreadId}/attachments/${guestAttId}/source?chunk=${encodeURIComponent(guestChunkRow.id)}`,
      )).status,
      404,
      "cookieless request to /source must return 404",
    );
    assert.equal(
      (await mf.dispatchFetch(
        `${base}/threads/${guestSourceThreadId}/attachments/${guestAttId}/source?chunk=${encodeURIComponent(guestChunkRow.id)}`,
        { headers: { Cookie: "oucop_access=student-token" } },
      )).status,
      404,
      "signed-in student cannot read guest /source",
    );

    // Guest SSR /chat/source/<thread>/<id>?course=pharmacokinetics renders client fallback without leaking content
    const guestViewerPage = await mf.dispatchFetch(
      `http://localhost/chat/source/${guestSourceThreadId}/${guestAttId}?chunk=${encodeURIComponent(guestChunkRow.id)}&course=pharmacokinetics`,
    );
    assert.equal(guestViewerPage.status, 200);
    const guestViewerHtml = await guestViewerPage.text();
    assert.match(guestViewerHtml, /Loading source excerpt/);
    assert.match(guestViewerHtml, /href="\/courses\/pharmacokinetics\?view=tutor"/);
    assert.doesNotMatch(guestViewerHtml, /Bioavailability study notes/);

    const assertNotFoundPage = async (res, label) => {
      const html = await res.text();
      assert.ok(
        res.status === 404 || /Page unavailable/.test(html),
        `${label}: expected 404 or Page unavailable boundary, got status ${res.status}`,
      );
      assert.doesNotMatch(html, /source-viewer-header|guest-notes\.txt|student-slides\.txt|Hepatic extraction ratio|Bioavailability study notes/, `${label}: must not leak source viewer content`);
    };

    // Unknown course slug renders 404 / Page unavailable
    await assertNotFoundPage(
      await mf.dispatchFetch(
        `http://localhost/chat/source/${guestSourceThreadId}/${guestAttId}?course=unknown-course`,
        { headers: { Cookie: "oucop_access=student-token" } },
      ),
      "unknown course slug in /chat/source",
    );

    // Signed-in student Tutor Chat /chat/source renders excerpt, course back link, and tutor download link
    const studentSourceThreadRes = await mf.dispatchFetch(`${base}/threads`, {
      method: "POST",
      headers: jsonHeaders("198.51.100.72", "oucop_access=student-token"),
      body: JSON.stringify({ title: "student-source-viewer" }),
    });
    assert.equal(studentSourceThreadRes.status, 201);
    const studentSourceThreadId = (await studentSourceThreadRes.json()).thread.id;

    const studentTxt = "Hepatic extraction ratio notes for signed-in student";
    const studentTxtRes = await mf.dispatchFetch(
      `${base}/threads/${studentSourceThreadId}/attachments?name=student-slides.txt`,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "Content-Length": String(Buffer.byteLength(studentTxt)),
          Origin: "http://localhost",
          Cookie: "oucop_access=student-token",
          "CF-Connecting-IP": "198.51.100.72",
        },
        body: studentTxt,
      },
    );
    assert.equal(studentTxtRes.status, 201);
    const studentAttId = (await studentTxtRes.json()).attachment.id;
    const studentChunkRow = sqlite
      .prepare("SELECT id FROM chat_attachment_chunks WHERE attachment_id = ? LIMIT 1")
      .get(studentAttId);
    assert.ok(studentChunkRow?.id);

    const studentViewerRes = await mf.dispatchFetch(
      `http://localhost/chat/source/${studentSourceThreadId}/${studentAttId}?chunk=${encodeURIComponent(studentChunkRow.id)}&course=pharmacokinetics`,
      { headers: { Cookie: "oucop_access=student-token" } },
    );
    assert.equal(studentViewerRes.status, 200);
    const studentViewerHtml = await studentViewerRes.text();
    assert.match(studentViewerHtml, /student-slides\.txt/);
    assert.match(studentViewerHtml, /Hepatic extraction ratio notes/);
    assert.match(studentViewerHtml, /href="\/courses\/pharmacokinetics\?view=tutor"/);
    assert.match(
      studentViewerHtml,
      new RegExp(
        `href="/api/finals/pharmacokinetics/tutor-chat/threads/${studentSourceThreadId}/attachments/${studentAttId}\\?download=1"`,
      ),
    );
    await assertNotFoundPage(
      await mf.dispatchFetch(
        `http://localhost/chat/source/${studentSourceThreadId}/${studentAttId}?chunk=${encodeURIComponent(studentChunkRow.id)}`,
        { headers: { Cookie: "oucop_access=student-token" } },
      ),
      "omitting course param keeps Private Chat chatAllowed gate",
    );
    await assertNotFoundPage(
      await mf.dispatchFetch(
        `http://localhost/chat/source/${studentSourceThreadId}/${studentAttId}?chunk=${encodeURIComponent(studentChunkRow.id)}&course=pharmacokinetics`,
        { headers: { Cookie: "oucop_access=admin-token" } },
      ),
      "different user cannot view another student's Tutor Chat source",
    );

    // Extensionless %PDF- served inline, spoofed application/pdf served as attachment
    const extlessValidId = crypto.randomUUID();
    const extlessSpoofId = crypto.randomUUID();
    const validPdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    const spoofBytes = Buffer.from("<html><body>not a pdf</body></html>");
    const r2 = await mf.getR2Bucket("COURSE_PDFS");
    const validKey = `tutor-chat/extless/${extlessValidId}`;
    const spoofKey = `tutor-chat/extless/${extlessSpoofId}`;
    await r2.put(validKey, validPdfBytes);
    await r2.put(spoofKey, spoofBytes);
    const studentOwnerId = sqlite
      .prepare("SELECT owner_id FROM chat_threads WHERE id = ?")
      .get(studentSourceThreadId).owner_id;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, ?, 'application/pdf', ?, ?, 'ready', ?)",
      )
      .run(extlessValidId, studentSourceThreadId, studentOwnerId, "Extensionless_Handout", validPdfBytes.length, validKey, Date.now());
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, ?, 'application/pdf', ?, ?, 'ready', ?)",
      )
      .run(extlessSpoofId, studentSourceThreadId, studentOwnerId, "Spoofed_Handout", spoofBytes.length, spoofKey, Date.now());

    const inlinePdfRes = await mf.dispatchFetch(
      `${base}/threads/${studentSourceThreadId}/attachments/${extlessValidId}`,
      { headers: { Cookie: "oucop_access=student-token" } },
    );
    assert.equal(inlinePdfRes.status, 200);
    assert.equal(inlinePdfRes.headers.get("Content-Type"), "application/pdf");
    assert.match(inlinePdfRes.headers.get("Content-Disposition") ?? "", /^inline;/);

    const spoofPdfRes = await mf.dispatchFetch(
      `${base}/threads/${studentSourceThreadId}/attachments/${extlessSpoofId}`,
      { headers: { Cookie: "oucop_access=student-token" } },
    );
    assert.equal(spoofPdfRes.status, 200);
    assert.equal(spoofPdfRes.headers.get("Content-Type"), "application/octet-stream");
    assert.match(spoofPdfRes.headers.get("Content-Disposition") ?? "", /^attachment;/);
  }
  console.log("PASS 26: Tutor Chat source viewer (/chat/source), /attachments/:id/source auth, and extensionless PDF MIME sniffing verified end-to-end in Worker");

  console.log("ALL GUEST & TUTOR ACCOUNT CHAT QUOTA & RATE LIMIT CHECKS PASSED");
} finally {
  await mf.dispose();
  server.close();
}
