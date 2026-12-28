import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { courseQuestionBank } from "../fixture-course-bank.mjs";

const ROOT_DIR = fileURLToPath(new URL("../..", import.meta.url));
const DIST_SERVER_DIR = join(ROOT_DIR, "dist", "server");

export const STUDY_SCHEMA_SQL = `
CREATE TABLE attempts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  version TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  deadline INTEGER,
  revision INTEGER DEFAULT 0 NOT NULL,
  answers TEXT DEFAULT '{}' NOT NULL,
  flags TEXT DEFAULT '[]' NOT NULL,
  result TEXT,
  extra TEXT DEFAULT '{}' NOT NULL
);
CREATE TABLE study_artifacts (
  id TEXT NOT NULL,
  owner TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  model TEXT,
  source_ids TEXT DEFAULT '[]' NOT NULL,
  payload TEXT,
  error TEXT,
  PRIMARY KEY(owner, id)
);
CREATE TABLE explanation_quota (
  user_id TEXT PRIMARY KEY NOT NULL,
  requested_at TEXT NOT NULL
);
CREATE TABLE guided_quota (
  owner TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY(owner, day)
);
CREATE TABLE guided_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  finished INTEGER DEFAULT 0 NOT NULL,
  revision INTEGER DEFAULT 0 NOT NULL,
  state TEXT NOT NULL,
  lease TEXT,
  lease_until INTEGER DEFAULT 0 NOT NULL
);
CREATE TABLE finals_ai_calls (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  pool TEXT NOT NULL
);
CREATE INDEX finals_ai_calls_site_day ON finals_ai_calls (pool, day);
CREATE INDEX finals_ai_calls_learner_day ON finals_ai_calls (pool, day, user_id);
CREATE INDEX finals_ai_calls_day ON finals_ai_calls (day);

CREATE TABLE finals_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  course TEXT NOT NULL,
  version TEXT,
  custom_exam_id TEXT,
  title TEXT NOT NULL,
  mode TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deadline INTEGER,
  submitted_at INTEGER,
  score INTEGER,
  revision INTEGER DEFAULT 0 NOT NULL,
  state TEXT NOT NULL,
  review_synced INTEGER DEFAULT 0 NOT NULL
);
CREATE INDEX finals_attempt_learner_activity ON finals_attempts (user_id, course, updated_at);
CREATE INDEX finals_attempt_learner_submitted ON finals_attempts (user_id, course, submitted_at);
CREATE INDEX finals_attempt_saved_exam ON finals_attempts (custom_exam_id, user_id, course, updated_at);
CREATE INDEX finals_attempt_review_sync ON finals_attempts (user_id, course, review_synced, submitted_at, id);

CREATE TABLE finals_chats (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  course TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  messages TEXT DEFAULT '[]' NOT NULL,
  run_id TEXT,
  run_until INTEGER DEFAULT 0 NOT NULL
);
CREATE INDEX finals_chat_learner_activity ON finals_chats (user_id, course, updated_at);

CREATE TABLE finals_custom_exams (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  course TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  revision INTEGER DEFAULT 0 NOT NULL,
  lease TEXT,
  lease_until INTEGER DEFAULT 0 NOT NULL,
  summary_json TEXT,
  dedup_json TEXT
);
CREATE INDEX finals_saved_exam_learner ON finals_custom_exams (user_id, course, updated_at);

CREATE TABLE finals_question_corrections (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  course TEXT NOT NULL,
  subject TEXT NOT NULL,
  question_id TEXT NOT NULL,
  previous_revision TEXT NOT NULL,
  report_id TEXT,
  prior TEXT NOT NULL,
  revision TEXT NOT NULL,
  proofs TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX finals_question_correction_revision ON finals_question_corrections (course, subject, question_id, previous_revision);
CREATE INDEX finals_question_current ON finals_question_corrections (course, subject, question_id, seq);

CREATE TABLE finals_question_reports (
  id TEXT PRIMARY KEY NOT NULL,
  course TEXT NOT NULL,
  subject TEXT NOT NULL,
  question_id TEXT NOT NULL,
  reporter_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  based_on TEXT NOT NULL,
  category TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL,
  lease TEXT,
  lease_until INTEGER DEFAULT 0 NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX finals_question_report_revision ON finals_question_reports (course, subject, question_id, based_on);
CREATE INDEX finals_question_report_queue ON finals_question_reports (status, updated_at);

CREATE TABLE finals_review_state (
  user_id TEXT NOT NULL,
  course TEXT NOT NULL,
  question_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  flagged INTEGER DEFAULT 0 NOT NULL,
  explicit_flag INTEGER DEFAULT 0 NOT NULL,
  missed INTEGER DEFAULT 0 NOT NULL,
  due_at INTEGER,
  due_from_flag INTEGER DEFAULT 0 NOT NULL,
  streak INTEGER DEFAULT 0 NOT NULL,
  last_submission_at INTEGER DEFAULT 0 NOT NULL,
  last_submission_id TEXT DEFAULT '' NOT NULL,
  PRIMARY KEY(user_id, course, question_id)
);
CREATE INDEX finals_review_due ON finals_review_state (user_id, course, due_at, question_id);

CREATE TABLE finals_ai_active (
  call_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(call_id, scope_key)
);
CREATE INDEX finals_ai_active_scope ON finals_ai_active (scope_key, expires_at);

CREATE TABLE finals_ai_admissions (
  call_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(call_id, scope_key)
);
CREATE INDEX finals_ai_admission_scope ON finals_ai_admissions (scope_key, window_start, expires_at);

CREATE TABLE finals_ai_rate_counters (
  scope_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(scope_key, window_start)
);

CREATE TABLE finals_builder_canaries (
  profile_key TEXT PRIMARY KEY NOT NULL,
  model TEXT NOT NULL,
  reasoning_profile TEXT NOT NULL,
  policy_version INTEGER NOT NULL,
  streak INTEGER DEFAULT 0 NOT NULL,
  sample_hash TEXT NOT NULL,
  last_passed_at INTEGER,
  last_failed_at INTEGER,
  expires_at INTEGER DEFAULT 0 NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE finals_guest_steps (
  session_hash TEXT NOT NULL,
  build_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  continuation_hash TEXT NOT NULL,
  lease_token TEXT,
  lease_until INTEGER DEFAULT 0 NOT NULL,
  result_key TEXT,
  result_bytes INTEGER,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(session_hash, build_id, step_id)
);
CREATE INDEX finals_guest_step_build ON finals_guest_steps (session_hash, build_id, expires_at);
CREATE UNIQUE INDEX finals_guest_step_continuation ON finals_guest_steps (session_hash, build_id, continuation_hash);

CREATE TABLE finals_study_items (
  user_id TEXT NOT NULL,
  course TEXT NOT NULL,
  id TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, course, id)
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
CREATE INDEX chat_threads_owner_activity ON chat_threads (owner_id, updated_at);
CREATE INDEX chat_threads_quota_scope ON chat_threads (quota_tier, quota_account);
CREATE INDEX chat_threads_quota_tier_updated ON chat_threads (quota_tier, updated_at);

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
CREATE INDEX chat_messages_thread_order ON chat_messages (thread_id, created_at);
CREATE INDEX chat_messages_parent ON chat_messages (parent_id);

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
CREATE INDEX chat_runs_thread_activity ON chat_runs (thread_id, created_at);
CREATE INDEX chat_runs_owner ON chat_runs (owner_id);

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
CREATE INDEX chat_attachments_thread ON chat_attachments (thread_id);
CREATE INDEX chat_attachments_quota_scope_status ON chat_attachments (quota_tier, quota_account, status);
CREATE INDEX chat_attachments_user ON chat_attachments (user_id);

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
CREATE INDEX chat_skills_owner ON chat_skills (owner_id);
CREATE INDEX chat_skills_quota_scope ON chat_skills (quota_tier, quota_account);

CREATE TABLE chat_quizzes (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX chat_quizzes_thread ON chat_quizzes (thread_id);
CREATE INDEX chat_quizzes_owner ON chat_quizzes (owner_id);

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

CREATE TABLE chat_capabilities (
  key TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL,
  payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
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
CREATE INDEX chat_history_vectors_thread ON chat_history_vectors (thread_id, model);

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

CREATE VIEW chat_search AS
SELECT 'message' AS kind, id AS item_id, thread_id, text AS content FROM chat_messages
UNION ALL
SELECT 'chunk' AS kind, c.id AS item_id, a.thread_id, c.content
FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id = c.attachment_id;
`;

export function createStudySqlite() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.function("pg_input_is_valid", (value, type) => {
    if (value == null) return 0;
    if (type === "jsonb" || type === "json") {
      try {
        JSON.parse(String(value));
        return 1;
      } catch {
        return 0;
      }
    }
    return 1;
  });
  sqlite.function("jsonb_typeof", (value) => {
    if (value == null) return null;
    try {
      const parsed = JSON.parse(String(value));
      if (parsed === null) return "null";
      if (Array.isArray(parsed)) return "array";
      return typeof parsed;
    } catch {
      return null;
    }
  });
  sqlite.function("jsonb_array_length", (value) => {
    if (value == null) return null;
    try {
      const parsed = JSON.parse(String(value));
      return Array.isArray(parsed) ? parsed.length : null;
    } catch {
      return null;
    }
  });
  sqlite.function("jsonb_set", (target, pathExpr, replacement) => {
    try {
      const obj = target ? JSON.parse(String(target)) : {};
      const key = String(pathExpr ?? "").replace(/^\{|\}$/g, "");
      const parsedVal = replacement == null ? null : JSON.parse(String(replacement));
      if (key && obj && typeof obj === "object" && !Array.isArray(obj)) {
        obj[key] = parsedVal;
      }
      return JSON.stringify(obj);
    } catch {
      return String(target ?? "{}");
    }
  });
  sqlite.function("pg_regex_match", (value, pattern) => {
    if (value == null || pattern == null) return 0;
    try {
      return new RegExp(String(pattern)).test(String(value)) ? 1 : 0;
    } catch {
      return 0;
    }
  });
  sqlite.exec(STUDY_SCHEMA_SQL);
  return sqlite;
}

export function loadServerModules(dir = DIST_SERVER_DIR) {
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
  modules.sort((a, b) =>
    a.path === "index.js" ? -1 : b.path === "index.js" ? 1 : a.path.localeCompare(b.path),
  );
  return modules;
}

export function authCookie(user) {
  return `oucop_access=${user}-token`;
}

function translatePgToSqlite(pgQuery, args = []) {
  const bound = [];
  let sql = pgQuery.trim();
  if (sql.includes("$1->")) {
    sql = sql.replace(
      /\(\$1->>(\d+)\)(?:::(?:bigint|jsonb|text|integer))?|\(\$1->(\d+)\)(?:::(?:bigint|jsonb|text|integer))?/g,
      (_, textIdx, jsonIdx) => {
        const raw = args[Number(textIdx ?? jsonIdx)];
        bound.push(raw === undefined ? null : Array.isArray(raw) ? JSON.stringify(raw) : raw);
        return "?";
      },
    );
  } else {
    for (const raw of args) {
      bound.push(raw === undefined ? null : Array.isArray(raw) ? JSON.stringify(raw) : raw);
    }
  }
  sql = sql
    .replace(
      /\(([a-zA-Z_][a-zA-Z0-9_.]*)::jsonb((?:\s*-\s*'[^']+')+)\)/g,
      (_, col, keysPart) => {
        const keys = [...keysPart.matchAll(/'([^']+)'/g)].map((m) => `'$.${m[1]}'`);
        return `json_remove(${col}, ${keys.join(", ")})`;
      },
    )
    .replace(
      /([a-zA-Z_][a-zA-Z0-9_.]*)(?:::jsonb)?\s*#>>\s*'\{([^}]+)\}'/g,
      (_, col, path) => `json_extract(${col}, '$.${path.split(",").map((s) => s.trim()).join(".")}')`,
    )
    .replace(/extract\(\s*epoch\s+from\s+clock_timestamp\(\)\s*\)/gi, "unixepoch('subsec')")
    .replace(/\bfloor\(/gi, "CAST(")
    .replace(/SELECT\s+jsonb_array_elements_text\(([^)]+)\)/gi, "SELECT value FROM json_each($1)")
    .replace(/jsonb_array_elements_text\(/gi, "json_each(")
    .replace(/jsonb_array_elements\(/gi, "json_each(")
    .replace(/(\([^()]+\)|[a-zA-Z_][a-zA-Z0-9_.]*)\s*~\s*'((?:\\'|[^'])*)'/g, "pg_regex_match($1, '$2')")
    .replace(/(\([^()]+\))::bigint/g, "CAST($1 AS INTEGER)")
    .replace(/::[a-zA-Z_][a-zA-Z0-9_]*/g, "")
    .replace(/\bLEAST\(/gi, "min(")
    .replace(/\bGREATEST\(/gi, "max(")
    .replace(/(?<!\bLIMIT\s+(?:-?\d+|\?)\s+)\bOFFSET\s+(\d+|\?)/gi, "LIMIT -1 OFFSET $1")
    .replace(/^UPDATE\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+(?!SET\b|AS\b)([a-zA-Z_][a-zA-Z0-9_]*)\s+SET\b/i, "UPDATE $1 AS $2 SET");
  const returningMatch = /\bRETURNING\s+([\s\S]+)$/i.exec(sql);
  if (returningMatch && /\(\s*SELECT\b/i.test(returningMatch[1])) {
    const returningPlaceholders = (returningMatch[1].match(/\?/g) ?? []).length;
    if (returningPlaceholders > 0) {
      bound.splice(bound.length - returningPlaceholders, returningPlaceholders);
    }
    sql = sql.slice(0, returningMatch.index) + "RETURNING *";
  }
  return { sql, bound };
}

function parsePostgrestIn(raw) {
  if (!raw) return null;
  const match = /^(?:not\.)?in\.\((.*)\)$/.exec(raw);
  if (!match) return null;
  const negated = raw.startsWith("not.");
  const values = match[1]
    ? match[1].split(",").map((part) => part.trim().replace(/^"(.*)"$/, "$1"))
    : [];
  return { negated, values: new Set(values) };
}

function parsePostgrestEq(raw) {
  if (!raw || !raw.startsWith("eq.")) return null;
  return raw.slice(3);
}

function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(data));
}

export async function createSupabaseWorkerFixture({
  bindings = {},
  adminUsers = [],
  onRequest = null,
  customAuth = null,
} = {}) {
  const sqlite = createStudySqlite();
  const adminSet = new Set(adminUsers);
  const corpora = new Map();
  const pinnedWindowStart = Math.floor(Date.now() / 60_000) * 60_000;

  function seedCourseCorpus(course, { documents = [], pages = [], revision = "fixture", manifest } = {}) {
    const sortedDocs = [...documents]
      .map(({ id, sha256, pages: pageCount }) => ({ id, sha256, pages: pageCount }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const computedManifest =
      manifest ??
      createHash("sha256")
        .update(JSON.stringify(sortedDocs.map(({ id, sha256, pages: p }) => [id, sha256, p])))
        .digest("hex");
    const normalizedPages = pages.map((page) => ({
      course,
      document_id: String(page.document_id ?? page.documentId),
      page: Number(page.page),
      purpose: String(page.purpose ?? "teaching"),
      body: String(page.body ?? page.text ?? ""),
    }));
    corpora.set(course, {
      id: course,
      manifest: computedManifest,
      revision,
      documents: sortedDocs,
      pages: normalizedPages,
    });
    return { manifest: computedManifest, revision };
  }

  async function seedTeachingCorpus(course, proofText = "The blue classroom card is the marked reference.") {
    const data = JSON.parse(await readFile(join(ROOT_DIR, "data", `${course}.json`), "utf8"));
    const objective = data.objectives[0];
    const documents = data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages }));
    seedCourseCorpus(course, {
      documents,
      revision: "test",
      pages: [
        {
          documentId: objective.evidencePages[0].documentId,
          page: objective.evidencePages[0].page,
          purpose: "teaching",
          text: `${proofText} ${objective.title}`,
        },
      ],
    });
    return objective.id;
  }

  function runStudyBatch(statements, gate = null) {
    const out = [];
    sqlite.exec("BEGIN");
    try {
      let gatePassed = true;
      if (gate != null) {
        const { sql: gateSql, bound: gateBound } = translatePgToSqlite(gate.query, gate.args ?? []);
        gatePassed = sqlite.prepare(gateSql).all(...gateBound).length > 0;
      }
      for (const item of statements) {
        if (/\b(to_tsvector|websearch_to_tsquery|#>>)\b/i.test(item.query)) {
          out.push({ results: [], meta: { changes: 0 }, success: true });
          continue;
        }
        const { sql, bound } = translatePgToSqlite(item.query, item.args ?? []);
        if (!gatePassed && !/^(?:select|with)\b/i.test(sql)) {
          out.push({ results: [], meta: { changes: 0 }, success: true });
          continue;
        }
        const stmt = sqlite.prepare(sql);
        if (/^(?:select|with)\b/i.test(sql) || /\breturning\b/i.test(sql)) {
          const rows = stmt.all(...bound);
          out.push({ results: rows, meta: { changes: rows.length }, success: true });
        } else {
          const info = stmt.run(...bound);
          out.push({ results: [], meta: { changes: Number(info.changes ?? 0) }, success: true });
        }
      }
      sqlite.exec("COMMIT");
      return out;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  function admitAiCall(params) {
    const now = Number(params.p_now);
    const windowStart = pinnedWindowStart;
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
        ? sqlite
            .prepare(
              "SELECT COUNT(*) AS c FROM finals_ai_admissions WHERE scope_key=? AND window_start=? AND expires_at>?",
            )
            .get(check.scopeKey, windowStart, now).c
        : sqlite
            .prepare(
              "SELECT COUNT(*) AS c FROM finals_ai_admissions WHERE (scope_key=? OR scope_key LIKE ?) AND window_start=? AND expires_at>?",
            )
            .get(check.legacy, check.legacy + ":%", windowStart, now).c;
    const concurrentCount = (check) =>
      check.exact
        ? sqlite
            .prepare("SELECT COUNT(*) AS c FROM finals_ai_active WHERE scope_key=? AND expires_at>?")
            .get(check.scopeKey, now).c
        : sqlite
            .prepare(
              "SELECT COUNT(*) AS c FROM finals_ai_active WHERE (scope_key=? OR scope_key LIKE ?) AND expires_at>?",
            )
            .get(check.legacy, check.legacy + ":%", now).c;

    for (const check of checks) {
      if (Number(rateCount(check)) >= check.perMinute) {
        return { admitted: false, scope: check.deniedScope, kind: "rate" };
      }
      if (Number(concurrentCount(check)) >= check.concurrent) {
        return { admitted: false, scope: check.deniedScope, kind: "concurrency" };
      }
    }
    for (const check of checks) {
      sqlite
        .prepare("INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) VALUES (?,?,?,?)")
        .run(callId, check.scopeKey, windowStart, admissionExpires);
      sqlite
        .prepare("INSERT INTO finals_ai_active(call_id,scope_key,expires_at) VALUES (?,?,?)")
        .run(callId, check.scopeKey, activeExpires);
    }
    const usagePool = params.p_pool ?? params.p_usage_pool;
    const usageDay = params.p_day ?? params.p_usage_day;
    const usageUserId = params.p_user_id ?? params.p_usage_user_id;
    if (usagePool && usageDay && usageUserId) {
      sqlite
        .prepare("INSERT OR IGNORE INTO finals_ai_calls(id,user_id,day,pool) VALUES (?,?,?,?)")
        .run(callId, String(usageUserId), String(usageDay), String(usagePool));
    }
    return { admitted: true };
  }

  function importTutorThreads(body) {
    const fromOwners = Array.isArray(body.p_from_owners) ? body.p_from_owners.map(String) : [];
    const toOwners = Array.isArray(body.p_to_owners) ? body.p_to_owners.map(String) : [];
    if (!fromOwners.length || fromOwners.length !== toOwners.length) {
      throw new Error("Invalid tutor import owner mappings");
    }
    const activeRunCutoff = Number(body.p_active_run_cutoff);
    const slots = fromOwners.map(() => "?").join(",");

    sqlite.exec("BEGIN");
    try {
      const hasGuestData = sqlite
        .prepare(
          `SELECT 1 AS found FROM chat_threads WHERE owner_id IN (${slots})
           UNION ALL SELECT 1 FROM chat_skills WHERE owner_id IN (${slots}) LIMIT 1`,
        )
        .get(...fromOwners, ...fromOwners);
      if (!hasGuestData) {
        sqlite.exec("COMMIT");
        return { status: "empty", threads: 0, skills: 0, imported: 0 };
      }
      const busy = sqlite
        .prepare(
          `SELECT 1 AS found FROM chat_threads
           WHERE owner_id IN (${slots}) AND active_run_id IS NOT NULL AND updated_at > ? LIMIT 1`,
        )
        .get(...fromOwners, activeRunCutoff);
      if (busy) {
        sqlite.exec("COMMIT");
        return { status: "busy", threads: 0, skills: 0, imported: 0 };
      }
      let skills = 0;
      for (let i = 0; i < fromOwners.length; i += 1) {
        const info = sqlite
          .prepare(
            `UPDATE chat_skills SET owner_id=?, slug=CASE WHEN slug IN
               (SELECT slug FROM chat_skills WHERE owner_id=?) THEN 'g-' || id ELSE slug END
             WHERE owner_id=?`,
          )
          .run(toOwners[i], toOwners[i], fromOwners[i]);
        skills += Number(info.changes ?? 0);
      }
      const mapping = fromOwners.map(() => "WHEN ? THEN ?").join(" ");
      const mappingArgs = fromOwners.flatMap((from, idx) => [from, toOwners[idx]]);
      const threads = Number(
        sqlite
          .prepare(
            `UPDATE chat_threads SET owner_id=CASE owner_id ${mapping} END WHERE owner_id IN (${slots})`,
          )
          .run(...mappingArgs, ...fromOwners).changes ?? 0,
      );
      let other = 0;
      for (const table of [
        "chat_runs",
        "chat_quizzes",
        "chat_quiz_attempts",
        "chat_checkpoints",
        "chat_attachments",
      ]) {
        const column = table === "chat_attachments" ? "user_id" : "owner_id";
        other += Number(
          sqlite
            .prepare(
              `UPDATE ${table} SET ${column}=CASE ${column} ${mapping} END WHERE ${column} IN (${slots})`,
            )
            .run(...mappingArgs, ...fromOwners).changes ?? 0,
        );
      }
      const imported = threads + skills + other;
      sqlite.exec("COMMIT");
      return {
        status: imported > 0 ? "imported" : "empty",
        threads,
        skills,
        imported,
      };
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  function searchCorpusPages({
    courseIds,
    keywords = "",
    docIds = null,
    allowedPurposes = null,
    extraPages = [],
    requestedPage = null,
    limit = 20,
    includeCourse = false,
  }) {
    const terms = tokenize(keywords);
    const docSet = Array.isArray(docIds) && docIds.length ? new Set(docIds) : null;
    const purposeSet =
      Array.isArray(allowedPurposes) && allowedPurposes.length ? new Set(allowedPurposes) : null;
    const extraKeys = new Set(
      (extraPages ?? []).map((p) => `${p.document_id ?? p.documentId}:${Number(p.page)}`),
    );

    const scored = [];
    for (const courseId of courseIds) {
      const corpus = corpora.get(courseId);
      if (!corpus) continue;
      for (const page of corpus.pages) {
        const key = `${page.document_id}:${page.page}`;
        const isExtra = extraKeys.has(key);
        if (!isExtra) {
          if (docSet && !docSet.has(page.document_id)) continue;
          if (purposeSet && !purposeSet.has(page.purpose)) continue;
          if (requestedPage != null && page.page !== Number(requestedPage)) continue;
        }
        const lower = page.body.toLowerCase();
        let score = isExtra ? 10 : 0;
        for (const term of terms) {
          if (lower.includes(term)) score += 1;
        }
        if (terms.length === 0 || score > 0 || isExtra) {
          scored.push({
            score,
            row: includeCourse
              ? {
                  course: courseId,
                  document_id: page.document_id,
                  page: page.page,
                  purpose: page.purpose,
                  body: page.body,
                }
              : {
                  document_id: page.document_id,
                  page: page.page,
                  purpose: page.purpose,
                  body: page.body,
                },
          });
        }
      }
    }
    scored.sort((a, b) => b.score - a.score || a.row.page - b.row.page);
    return scored.slice(0, limit).map((item) => item.row);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (onRequest) {
      const handled = await onRequest(req, res, url);
      if (handled !== false) return;
    }

    if (url.pathname === "/auth/v1/user") {
      if (customAuth) {
        const result = await customAuth(req, res);
        if (result !== false) return;
      }
      const auth = req.headers.authorization || "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      const user = token.endsWith("-token") ? token.slice(0, -6) : "";
      if (user) {
        sendJson(res, 200, {
          id: user,
          email: `${user}@sites.test`,
          email_confirmed_at: "2026-01-01T00:00:00Z",
          app_metadata: adminSet.has(user) ? { oucop_admin: true } : {},
        });
        return;
      }
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }

    if (url.pathname === "/rest/v1/rpc/study_batch" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        const data = runStudyBatch(body.statements ?? [], body.gate ?? null);
        sendJson(res, 200, data);
      } catch (error) {
        if (process.env.FIXTURE_DEBUG) console.error("study_batch error:", error.message, JSON.stringify(body.statements));
        sendJson(res, 400, { message: error.message, code: "P0001" });
      }
      return;
    }

    if (url.pathname === "/rest/v1/rpc/admit_ai_call" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      sendJson(res, 200, admitAiCall(body));
      return;
    }

    if (url.pathname === "/rest/v1/rpc/release_ai_call" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      if (body.p_call_id) {
        sqlite.prepare("DELETE FROM finals_ai_active WHERE call_id=?").run(String(body.p_call_id));
      }
      sendJson(res, 200, null);
      return;
    }

    if (url.pathname === "/rest/v1/rpc/admit_rate_scopes" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const now = Number(body.p_now);
      const windowStart = pinnedWindowStart;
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
              .prepare(
                "INSERT INTO finals_ai_rate_counters(scope_key,window_start,count,expires_at) VALUES (?,?,1,?)",
              )
              .run(scopeKey, windowStart, expiresAt);
          } else if (Number(existing.count) < limit) {
            sqlite
              .prepare(
                "UPDATE finals_ai_rate_counters SET count=count+1, expires_at=MAX(expires_at, ?) WHERE scope_key=? AND window_start=?",
              )
              .run(expiresAt, scopeKey, windowStart);
          } else {
            deniedScope = scopeKey;
            break;
          }
        }
        if (deniedScope !== null) {
          sqlite.exec("ROLLBACK");
          sendJson(res, 200, { admitted: false, scope: deniedScope });
          return;
        }
        sqlite.exec("COMMIT");
        sendJson(res, 200, { admitted: true });
      } catch (error) {
        sqlite.exec("ROLLBACK");
        sendJson(res, 400, { message: error.message, code: "P0001" });
      }
      return;
    }

    if (url.pathname === "/rest/v1/rpc/refund_rate_scopes" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const keys = Array.isArray(body.p_scope_keys) ? body.p_scope_keys : [];
      for (const key of keys) {
        sqlite
          .prepare("UPDATE finals_ai_rate_counters SET count=MAX(0, count-1) WHERE scope_key=? AND window_start=?")
          .run(String(key), pinnedWindowStart);
      }
      sendJson(res, 200, null);
      return;
    }

    if (url.pathname === "/rest/v1/rpc/sweep_expired_ai_admissions" && req.method === "POST") {
      await readBody(req);
      sendJson(res, 200, {
        finals_ai_admissions: 0,
        finals_ai_active: 0,
        finals_ai_rate_counters: 0,
        finals_ai_calls: 0,
        has_more: false,
      });
      return;
    }

    if (url.pathname === "/rest/v1/rpc/import_tutor_threads" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        sendJson(res, 200, importTutorThreads(body));
      } catch (error) {
        sendJson(res, 400, { message: error.message, code: "P0001" });
      }
      return;
    }

    if (url.pathname === "/rest/v1/rpc/course_question_bank" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      sendJson(res, 200, await courseQuestionBank(body.course_id, body.exam_version ?? null));
      return;
    }

    if (url.pathname === "/rest/v1/rpc/course_is_shared_question" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const bank = await courseQuestionBank(body.course_id);
      const qid = String(body.question_id ?? "");
      const found =
        Object.values(bank.exams ?? {}).some((list) => list.some((q) => q.id === qid)) ||
        (bank.drills ?? []).some((q) => q.id === qid);
      sendJson(res, 200, found);
      return;
    }

    if (url.pathname === "/rest/v1/rpc/course_drill_ids" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const bank = await courseQuestionBank(body.course_id);
      sendJson(res, 200, (bank.drills ?? []).map((q) => q.id));
      return;
    }

    if (url.pathname === "/rest/v1/drills" && (req.method === "GET" || req.method === "HEAD")) {
      const courseEq = parsePostgrestEq(url.searchParams.get("course"));
      const idEq = parsePostgrestEq(url.searchParams.get("id"));
      const idIn = parsePostgrestIn(url.searchParams.get("id"));
      const bank = courseEq ? await courseQuestionBank(courseEq) : { drills: [] };
      let rows = (bank.drills ?? []).map((q) => ({
        id: q.id,
        course: courseEq,
        payload: q,
        archived: q.archived ?? null,
        objectiveIds: q.objectiveIds ?? null,
      }));
      if (idEq !== null) rows = rows.filter((r) => r.id === idEq);
      else if (idIn) rows = rows.filter((r) => (idIn.negated ? !idIn.values.has(r.id) : idIn.values.has(r.id)));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 1000);
      const sliced = rows.slice(offset, offset + limit);
      const contentRange = rows.length > 0 ? `${offset}-${offset + sliced.length - 1}/${rows.length}` : "*/0";
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Range": contentRange });
        res.end();
        return;
      }
      sendJson(res, 200, sliced, { "Content-Range": contentRange });
      return;
    }

    if (url.pathname === "/rest/v1/practice_questions" && (req.method === "GET" || req.method === "HEAD")) {
      const courseEq = parsePostgrestEq(url.searchParams.get("course"));
      const versionEq = parsePostgrestEq(url.searchParams.get("version"));
      const idEq = parsePostgrestEq(url.searchParams.get("id"));
      const idIn = parsePostgrestIn(url.searchParams.get("id"));
      const bank = courseEq ? await courseQuestionBank(courseEq, versionEq) : { exams: {} };
      let rows = [];
      for (const [version, questions] of Object.entries(bank.exams ?? {})) {
        for (const q of questions) {
          rows.push({
            id: q.id,
            course: courseEq,
            version,
            payload: q,
            archived: q.archived ?? null,
            objectiveIds: q.objectiveIds ?? null,
          });
        }
      }
      if (idEq !== null) rows = rows.filter((r) => r.id === idEq);
      else if (idIn) rows = rows.filter((r) => (idIn.negated ? !idIn.values.has(r.id) : idIn.values.has(r.id)));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 1000);
      const sliced = rows.slice(offset, offset + limit);
      const contentRange = rows.length > 0 ? `${offset}-${offset + sliced.length - 1}/${rows.length}` : "*/0";
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Range": contentRange });
        res.end();
        return;
      }
      sendJson(res, 200, sliced, { "Content-Range": contentRange });
      return;
    }

    if (url.pathname === "/rest/v1/courses" && (req.method === "GET" || req.method === "HEAD")) {
      const idParam = url.searchParams.get("id");
      let rows = [...corpora.values()].map(({ id, manifest, revision }) => ({ id, manifest, revision }));
      const eq = parsePostgrestEq(idParam);
      const inFilter = parsePostgrestIn(idParam);
      if (eq !== null) rows = rows.filter((r) => r.id === eq);
      else if (inFilter) rows = rows.filter((r) => (inFilter.negated ? !inFilter.values.has(r.id) : inFilter.values.has(r.id)));
      const wantsSingle = (req.headers.accept ?? "").includes("application/vnd.pgrst.object+json");
      if (wantsSingle) {
        if (rows.length !== 1) {
          sendJson(res, 406, { code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" });
          return;
        }
        sendJson(res, 200, rows[0]);
        return;
      }
      sendJson(res, 200, rows);
      return;
    }

    if (url.pathname === "/rest/v1/pages" && (req.method === "GET" || req.method === "HEAD")) {
      const courseEq = parsePostgrestEq(url.searchParams.get("course"));
      const docParam = url.searchParams.get("document_id");
      const pageEq = parsePostgrestEq(url.searchParams.get("page"));
      const purposeParam = url.searchParams.get("purpose");
      let rows = [];
      for (const corpus of corpora.values()) {
        if (courseEq !== null && corpus.id !== courseEq) continue;
        rows.push(...corpus.pages);
      }
      const docEq = parsePostgrestEq(docParam);
      const docIn = parsePostgrestIn(docParam);
      if (docEq !== null) rows = rows.filter((r) => r.document_id === docEq);
      else if (docIn) rows = rows.filter((r) => (docIn.negated ? !docIn.values.has(r.document_id) : docIn.values.has(r.document_id)));
      if (pageEq !== null) rows = rows.filter((r) => r.page === Number(pageEq));
      const purposeEq = parsePostgrestEq(purposeParam);
      const purposeIn = parsePostgrestIn(purposeParam);
      if (purposeEq !== null) rows = rows.filter((r) => r.purpose === purposeEq);
      else if (purposeIn) rows = rows.filter((r) => (purposeIn.negated ? !purposeIn.values.has(r.purpose) : purposeIn.values.has(r.purpose)));

      let total = rows.length;
      if (req.method === "HEAD" && pageEq === null && purposeParam === null) {
        let docTotal = 0;
        let hasDocs = false;
        for (const corpus of corpora.values()) {
          if (courseEq !== null && corpus.id !== courseEq) continue;
          for (const doc of corpus.documents ?? []) {
            if (docEq !== null && doc.id !== docEq) continue;
            if (docIn && (docIn.negated ? docIn.values.has(doc.id) : !docIn.values.has(doc.id))) continue;
            hasDocs = true;
            docTotal += Number(doc.pages ?? 0);
          }
        }
        if (hasDocs) total = docTotal;
      }
      const contentRange = total > 0 ? `0-${total - 1}/${total}` : `*/0`;
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Range": contentRange });
        res.end();
        return;
      }
      const wantsSingle = (req.headers.accept ?? "").includes("application/vnd.pgrst.object+json");
      if (wantsSingle) {
        if (rows.length !== 1) {
          sendJson(res, 406, { code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" });
          return;
        }
        sendJson(res, 200, rows[0]);
        return;
      }
      sendJson(res, 200, rows, { "Content-Range": contentRange });
      return;
    }

    if (url.pathname === "/rest/v1/chunks" && (req.method === "GET" || req.method === "HEAD")) {
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Range": "*/0" });
        res.end();
        return;
      }
      sendJson(res, 200, [], { "Content-Range": "*/0" });
      return;
    }

    if (url.pathname === "/rest/v1/rpc/corpus_status" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const corpus = corpora.get(body.course_id);
      if (!corpus) {
        sendJson(res, 200, {
          course_id: body.course_id,
          ready: false,
          manifest: null,
          revision: null,
          page_count: 0,
          chunk_count: 0,
          embedded_count: 0,
        });
        return;
      }
      sendJson(res, 200, {
        course_id: corpus.id,
        ready: true,
        manifest: corpus.manifest,
        revision: corpus.revision,
        page_count: corpus.pages.length,
        chunk_count: corpus.pages.length,
        embedded_count: 0,
      });
      return;
    }

    if (url.pathname === "/rest/v1/rpc/corpus_pages_by_keys" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const corpus = corpora.get(body.course_id);
      if (!corpus) {
        sendJson(res, 200, []);
        return;
      }
      const wanted = new Set(
        (body.page_keys ?? []).map((k) => `${k.document_id ?? k.documentId}:${Number(k.page)}`),
      );
      const rows = corpus.pages.filter((p) => wanted.has(`${p.document_id}:${p.page}`));
      sendJson(res, 200, rows);
      return;
    }

    if (url.pathname === "/rest/v1/rpc/search_course_pages" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const rows = searchCorpusPages({
        courseIds: [body.course_id],
        keywords: body.keywords ?? "",
        docIds: body.doc_ids ?? null,
        allowedPurposes: body.allowed_purposes ?? null,
        extraPages: body.extra_pages ?? [],
        requestedPage: body.requested_page ?? null,
        limit: Number(body.limit_count ?? 20),
        includeCourse: false,
      });
      sendJson(res, 200, rows);
      return;
    }

    if (url.pathname === "/rest/v1/rpc/survey_course_pages" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const rows = searchCorpusPages({
        courseIds: [body.course_id],
        keywords: "",
        docIds: body.doc_ids ?? null,
        allowedPurposes: body.allowed_purposes ?? null,
        extraPages: body.extra_pages ?? [],
        limit: Number(body.total_limit ?? 20),
        includeCourse: false,
      });
      sendJson(res, 200, rows);
      return;
    }

    if (url.pathname === "/rest/v1/rpc/workspace_hybrid_search" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const rows = searchCorpusPages({
        courseIds: Array.isArray(body.course_ids) ? body.course_ids : [],
        keywords: body.keywords ?? "",
        docIds: body.doc_ids ?? null,
        allowedPurposes: body.allowed_purposes ?? null,
        requestedPage: body.requested_page ?? null,
        limit: Number(body.limit_count ?? 20),
        includeCourse: true,
      });
      sendJson(res, 200, rows);
      return;
    }

    sendJson(res, 404, { error: `Unhandled mock Supabase route: ${req.method} ${url.pathname}` });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const resolvedBindings = typeof bindings === "function" ? bindings(baseUrl) : bindings;

  const worker = new Miniflare(
    convertV4MiniflareOptions({
      compatibilityDate: "2026-05-15",
      compatibilityFlags: ["nodejs_compat"],
      modules: loadServerModules(),
      r2Buckets: ["COURSE_PDFS"],
      bindings: {
        SUPABASE_URL: baseUrl,
        SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
        SUPABASE_SECRET_KEY: "test-secret-key",
        FINALS_RATE_LIMIT_KEY: "test-rate-limit-key",
        ...resolvedBindings,
      },
    }),
  );

  async function dispose() {
    await worker.dispose();
    await new Promise((resolve) => server.close(resolve));
    sqlite.close();
  }

  return {
    worker,
    sqlite,
    server,
    baseUrl,
    authCookie,
    seedCourseCorpus,
    seedTeachingCorpus,
    dispose,
  };
}
