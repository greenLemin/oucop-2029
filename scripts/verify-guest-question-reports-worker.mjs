import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { courseQuestionBank } from "./fixture-course-bank.mjs";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const signingSecret = "guest-report-regression-signing-secret";
const rateLimitSecret = "guest-report-regression-rate-limit-secret";
const supabaseUrl = "https://supabase.test.local";
const signedInToken = "signed-in-token";
const signedInUser = "signed-in-student";
let courseQuestionBankCalls = 0;

function canonical(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value))
    return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value;
  return (
    "{" +
    Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(record[key]))
      .join(",") +
    "}"
  );
}

function signArtifact(artifact, secret) {
  const text = canonical(artifact);
  const key = createHash("sha256")
    .update("P2 Finals HMAC v1\0guest-durable-exam-artifact-v1\0" + secret)
    .digest();
  const sig = createHmac("sha256", key).update(text).digest("base64url");
  return Buffer.from(text, "utf8").toString("base64url") + "." + sig;
}

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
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
    lease_until INTEGER NOT NULL DEFAULT 0,
    detail TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX finals_question_report_revision
    ON finals_question_reports (course, subject, question_id, based_on);
  CREATE TABLE finals_report_snapshots (
    report_id TEXT PRIMARY KEY NOT NULL,
    item TEXT NOT NULL
  );
  CREATE TABLE finals_report_proposals (
    report_id TEXT PRIMARY KEY NOT NULL,
    proposal TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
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
    revision INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    review_summary_json TEXT,
    correction_seq INTEGER
  );
  CREATE TABLE finals_ai_admissions (
    call_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    window_start INTEGER NOT NULL,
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
`);

function runStudyBatch(statements) {
  const out = [];
  sqlite.exec("BEGIN");
  try {
    for (const { query, args } of statements) {
      const bound = [];
      const sql = query.replace(
        /\(\$1->>(\d+)\)(?:::bigint)?|\(\$1->(\d+)\)/g,
        (_, textIndex, jsonIndex) => {
          const raw = args[Number(textIndex ?? jsonIndex)];
          bound.push(Array.isArray(raw) ? JSON.stringify(raw) : raw);
          return "?";
        },
      );
      const trimmed = sql.trim();
      const stmt = sqlite.prepare(trimmed);
      if (/^(select|with)\b/i.test(trimmed) || /\breturning\b/i.test(trimmed)) {
        const rows = stmt.all(...bound);
        out.push({
          results: rows,
          meta: { changes: rows.length },
          success: true,
        });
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
    return out;
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
}

function createWorker(extraBindings = {}) {
  return new Miniflare({
    modules: ["index.js", ...chunks].map((file) => ({
      type: "ESModule",
      path: fileURLToPath(new URL(file, server)),
    })),
    modulesRoot: fileURLToPath(server),
    compatibilityDate: "2026-05-15",
    compatibilityFlags: ["nodejs_compat"],
    r2Buckets: ["COURSE_PDFS"],
    bindings: {
      SUPABASE_URL: supabaseUrl,
      SUPABASE_SECRET_KEY: "test-secret-key",
      SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
      FINALS_GUEST_SIGNING_KEY: signingSecret,
      FINALS_RATE_LIMIT_KEY: rateLimitSecret,
      FINALS_PRIVATE_CHAT: "true",
      ...extraBindings,
    },
    async outboundService(request) {
      const url = new URL(request.url);
      if (url.pathname === "/rest/v1/rpc/study_batch") {
        const { statements } = await request.json();
        return Response.json(runStudyBatch(statements));
      }
      if (url.pathname === "/rest/v1/rpc/admit_rate_scopes") {
        const body = await request.json();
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
            return Response.json({ admitted: false, scope: deniedScope });
          }
          sqlite.exec("COMMIT");
          return Response.json({ admitted: true });
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      }
      if (url.pathname === "/rest/v1/rpc/refund_rate_scopes") {
        const body = await request.json();
        const keys = Array.isArray(body.p_scope_keys) ? body.p_scope_keys : [];
        const windowStart = Number(body.p_window_start);
        for (const key of keys) {
          sqlite
            .prepare("UPDATE finals_ai_rate_counters SET count=MAX(0, count-1) WHERE scope_key=? AND window_start=?")
            .run(String(key), windowStart);
        }
        return Response.json(null);
      }
      if (url.pathname === "/rest/v1/rpc/course_question_bank") {
        const { course_id: course, exam_version: version } = await request.json();
        courseQuestionBankCalls++;
        return Response.json(await courseQuestionBank(course, version));
      }
      if (url.pathname === "/auth/v1/user") {
        const auth = request.headers.get("authorization") ?? "";
        if (auth === "Bearer owner-token") {
          return Response.json({
            id: "owner-1",
            email: "owner@oucop.test",
            email_confirmed_at: "2026-01-01T00:00:00Z",
            app_metadata: { oucop_admin: true },
          });
        }
        if (auth === "Bearer " + signedInToken) {
          return Response.json({
            id: signedInUser,
            email: "student@oucop.test",
            email_confirmed_at: "2026-01-01T00:00:00Z",
            app_metadata: {},
          });
        }
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      throw new Error("Unexpected outbound request: " + request.url);
    },
  });
}

const pk = JSON.parse(
  await readFile(new URL("../data/pharmacokinetics.json", import.meta.url), "utf8"),
);
const baseQuestion = pk.exams.V1[0];
const artifactId = crypto.randomUUID();
const qid = "ai-q-" + crypto.randomUUID();
const signedToken = signArtifact(
  {
    version: 1,
    kind: "p2-finals-guest-exam",
    id: artifactId,
    course: "pharmacokinetics",
    createdAt: Date.now(),
    title: "Guest AI Exam",
    settings: {
      difficulty: "mixed",
      grounded: true,
      total: 1,
      multipleChoice: 1,
      calculations: 0,
      mode: "study",
      focus: { kind: "all" },
    },
    questions: [
      {
        ...baseQuestion,
        id: qid,
        provenance: "course-evidence",
      },
    ],
  },
  signingSecret,
);

function freshArtifact() {
  const id = crypto.randomUUID();
  const questionId = "ai-q-" + crypto.randomUUID();
  return {
    artifactId: id,
    qid: questionId,
    token: signArtifact(
      {
        version: 1,
        kind: "p2-finals-guest-exam",
        id,
        course: "pharmacokinetics",
        createdAt: Date.now(),
        title: "Guest AI Exam",
        settings: {
          difficulty: "mixed",
          grounded: true,
          total: 1,
          multipleChoice: 1,
          calculations: 0,
          mode: "study",
          focus: { kind: "all" },
        },
        questions: [
          {
            ...baseQuestion,
            id: questionId,
            provenance: "course-evidence",
          },
        ],
      },
      signingSecret,
    ),
  };
}

function guestAiBody(artifact, category = "wording") {
  return JSON.stringify({
    action: "report-question",
    category,
    attemptId: crypto.randomUUID(),
    source: {
      kind: "ai",
      artifact: artifact.token,
      artifactId: artifact.artifactId,
      qid: artifact.qid,
    },
  });
}

function guestHeaders(ip) {
  return {
    "Content-Type": "application/json",
    Origin: "http://localhost",
    "Sec-Fetch-Site": "same-origin",
    ...(ip ? { "CF-Connecting-IP": ip } : {}),
  };
}

function guestReport(worker, artifact, ip, category) {
  return worker.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders(ip),
      body: guestAiBody(artifact, category),
    },
  );
}

function signedInAttempt(questionIds) {
  const id = crypto.randomUUID();
  const answers = Object.fromEntries(questionIds.map((questionId) => [questionId, "A"]));
  const state = {
    questionIds,
    answers,
    flags: [],
    checked: [...questionIds],
    cursor: 0,
    requiredFields: Object.fromEntries(questionIds.map((questionId) => [questionId, []])),
  };
  sqlite
    .prepare(
      `INSERT INTO finals_attempts
        (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state)
        VALUES (?,?,'pharmacokinetics','V1',NULL,'Fixture','study',?,?,NULL,NULL,NULL,0,?)`,
    )
    .run(id, signedInUser, Date.now(), Date.now(), JSON.stringify(state));
  return id;
}

const mf = createWorker();
try {
  // Seed one legitimate shared student report before any guest traffic.
  const sharedReportId = crypto.randomUUID();
  const olderTimestamp = Date.now() - 60_000;
  sqlite
    .prepare(
      `INSERT INTO finals_question_reports
        (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,lease,lease_until,detail,created_at,updated_at)
        VALUES (?,'pharmacokinetics','',?,'student-1',?,'orig:pharmacokinetics:shared-1','answer_key','needs_owner',NULL,0,'Legitimate shared report',?,?)`,
    )
    .run(
      sharedReportId,
      baseQuestion.id,
      crypto.randomUUID(),
      olderTimestamp,
      olderTimestamp,
    );

  // 1. Mismatched artifactId must be rejected with HTTP 422 and insert nothing.
  const mismatchedRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("203.0.113.42"),
      body: JSON.stringify({
        action: "report-question",
        category: "wording",
        attemptId: crypto.randomUUID(),
        source: {
          kind: "ai",
          artifact: signedToken,
          artifactId: crypto.randomUUID(),
          qid,
        },
      }),
    },
  );
  assert.equal(
    mismatchedRes.status,
    422,
    "Mismatched artifactId must return HTTP 422",
  );
  assert.equal(
    sqlite
      .prepare("SELECT COUNT(*) AS n FROM finals_question_reports WHERE subject LIKE 'ai:%'")
      .get().n,
    0,
    "Rejected mismatched artifactId must not insert a report",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM finals_report_snapshots").get().n,
    0,
    "Rejected mismatched artifactId must not insert a snapshot",
  );
  assert.equal(
    sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'").get().n,
    0,
    "Rejected mismatched artifactId must not consume report quota",
  );

  // 2. Valid matching artifactId succeeds, binds subject to verified artifact.id, and deduplicates without burning quota.
  const firstRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("203.0.113.42"),
      body: JSON.stringify({
        action: "report-question",
        category: "wording",
        attemptId: crypto.randomUUID(),
        source: { kind: "ai", artifact: signedToken, artifactId, qid },
      }),
    },
  );
  assert.equal(firstRes.status, 200);
  const firstBody = await firstRes.json();
  const stored = sqlite
    .prepare("SELECT id, subject FROM finals_question_reports WHERE id = ?")
    .get(firstBody.id);
  assert.equal(
    stored.subject,
    "ai:" + artifactId,
    "Identity subject must be bound to verifiedArtifact.id",
  );
  assert.equal(
    sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'").get().n,
    1,
    "New report must consume one admission call",
  );
  for (let i = 0; i < 5; i++) {
    const duplicateRes = await mf.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics/guest-ai",
      {
        method: "POST",
        headers: guestHeaders("203.0.113.42"),
        body: JSON.stringify({
          action: "report-question",
          category: "wording",
          attemptId: crypto.randomUUID(),
          source: { kind: "ai", artifact: signedToken, artifactId, qid },
        }),
      },
    );
    assert.equal(duplicateRes.status, 200);
    const duplicateBody = await duplicateRes.json();
    assert.equal(
      duplicateBody.id,
      firstBody.id,
      "Repeated reports on the same signed artifact and question must deduplicate",
    );
  }
  assert.equal(
    sqlite
      .prepare("SELECT COUNT(*) AS n FROM finals_question_reports WHERE subject = ?")
      .get("ai:" + artifactId).n,
    1,
    "Deduplicated report must keep exactly 1 row in finals_question_reports",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM finals_report_snapshots").get().n,
    1,
    "Deduplicated report must keep exactly 1 snapshot in finals_report_snapshots",
  );
  assert.equal(
    sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'").get().n,
    1,
    "Duplicate reports must not consume IP or global quota",
  );

  // 3. New reports from one IP hit HTTP 429 at the 24-hour IP cap (20 total from 203.0.113.42).
  for (let i = 0; i < 19; i++) {
    const res = await guestReport(mf, freshArtifact(), "203.0.113.42");
    assert.equal(res.status, 200, `IP admission ${i + 2} must succeed`);
  }
  assert.equal(
    sqlite
      .prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'")
      .get().n,
    20,
    "Per-IP 24h cap must allow exactly 20 distinct new reports",
  );
  for (let i = 0; i < 25; i++) {
    const res = await guestReport(mf, freshArtifact(), "203.0.113.42");
    assert.equal(res.status, 429, "Requests beyond per-IP 24h cap must return HTTP 429");
    assert.match(res.headers.get("retry-after") ?? "", /^\d+$/);
  }
  const duplicateAfterCap = await guestReport(
    mf,
    { token: signedToken, artifactId, qid },
    "203.0.113.42",
  );
  assert.equal(
    duplicateAfterCap.status,
    200,
    "Existing report lookup must not be locked out by exhausted quota",
  );
  assert.equal(
    sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'").get().n,
    20,
    "Duplicate after cap must not consume extra quota",
  );

  // 4. Different IP is unaffected by the first IP's limit.
  const otherIpRes = await guestReport(mf, freshArtifact(), "203.0.113.99");
  assert.equal(otherIpRes.status, 200, "Other IP must not be blocked by first IP quota");

  // 5. Omitted CF-Connecting-IP (local dev) still reports cleanly and consumes global quota.
  const callsBeforeLocalDev = sqlite
    .prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'")
    .get().n;
  const localDevRes = await guestReport(mf, freshArtifact(), undefined);
  assert.equal(
    localDevRes.status,
    200,
    "Omitted CF-Connecting-IP in local dev must fall back cleanly to session + global cap",
  );
  assert.equal(
    sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'").get().n,
    callsBeforeLocalDev + 1,
    "Local-dev admission still consumes quota",
  );
  const localDevFresh = await guestReport(mf, freshArtifact(), undefined);
  assert.equal(localDevFresh.status, 200);

  // 6. Owner queue visibility: seed 105 newer guest AI reports and 1 signed-in private report;
  //    verify GET /api/finals-admin?view=question-reports still returns the older shared report first.
  const newerBase = Date.now() + 10_000;
  for (let i = 0; i < 105; i++) {
    sqlite
      .prepare(
        `INSERT INTO finals_question_reports
          (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,lease,lease_until,detail,created_at,updated_at)
          VALUES (?,'pharmacokinetics',?,?,?,?,'orig:pk:ai','wording','needs_owner',NULL,0,'Guest AI flood',?,?)`,
      )
      .run(
        crypto.randomUUID(),
        "ai:" + crypto.randomUUID(),
        "ai-q-" + i,
        "p2guest:v1:flood-" + i,
        crypto.randomUUID(),
        newerBase + i,
        newerBase + i,
      );
  }
  const signedInPrivateId = crypto.randomUUID();
  sqlite
    .prepare(
      `INSERT INTO finals_question_reports
        (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,lease,lease_until,detail,created_at,updated_at)
        VALUES (?,'pharmacokinetics','student-2','custom-q-1','student-2',?,'orig:pk:custom','rationale','needs_owner',NULL,0,'Student custom report',?,?)`,
    )
    .run(
      signedInPrivateId,
      crypto.randomUUID(),
      newerBase - 500,
      newerBase - 500,
    );

  const adminRes = await mf.dispatchFetch(
    "http://localhost/api/finals-admin?view=question-reports",
    {
      headers: { Cookie: "oucop_access=owner-token" },
    },
  );
  assert.equal(adminRes.status, 200);
  const adminBody = await adminRes.json();
  assert.equal(adminBody.reports.length, 100);
  assert.equal(
    adminBody.reports[0].id,
    sharedReportId,
    "Shared course-bank report must appear first and never be evicted by guest AI reports",
  );
  assert.equal(adminBody.reports[0].shared, 1);
  assert.equal(adminBody.reports[0].guest_calc, 0, "Shared report keeps guest_calc=0");
  assert.equal(adminBody.reports[0].private_guest, 0, "Shared report is not a private guest report");
  assert.equal(
    adminBody.reports[1].id,
    signedInPrivateId,
    "Signed-in private student report must appear ahead of anonymous guest AI reports",
  );
  assert.equal(adminBody.reports[1].guest_calc, 0, "Signed-in private report keeps guest_calc=0");
  assert.equal(adminBody.reports[1].private_guest, 0, "Signed-in private report is not a private guest report");
  const floodAi = adminBody.reports.find((row) => row.guest_ai === 1);
  assert.ok(floodAi, "Guest AI reports carry guest_ai=1");
  assert.equal(floodAi.guest_calc, 0, "Guest AI reports keep guest_calc=0");
  assert.equal(floodAi.private_guest, 1, "Guest AI reports carry private_guest=1");

  // 7. Global daily cap enforces 429 even when CF-Connecting-IP is omitted and cookies rotate,
  //    while duplicate reports of already-accepted rows remain idempotent.
  sqlite.exec("DELETE FROM finals_ai_admissions; DELETE FROM finals_ai_rate_counters;");
  const cappedMf = createWorker({ FINALS_GUEST_REPORT_GLOBAL_PER_DAY: "2" });
  try {
    const firstGlobal = freshArtifact();
    const secondGlobal = freshArtifact();
    const okRes = await guestReport(cappedMf, firstGlobal, "198.51.100.1");
    assert.equal(okRes.status, 200);
    for (let i = 0; i < 2; i++) {
      const duplicateRes = await guestReport(cappedMf, firstGlobal, "198.51.100.1");
      assert.equal(duplicateRes.status, 200);
    }
    const okRes2 = await guestReport(cappedMf, secondGlobal, "198.51.100.2");
    assert.equal(okRes2.status, 200);
    const globalBlocked = await guestReport(cappedMf, freshArtifact(), undefined);
    assert.equal(
      globalBlocked.status,
      429,
      "Global daily cap must throttle cookie-rotated requests even without CF-Connecting-IP",
    );
    assert.match(globalBlocked.headers.get("retry-after") ?? "", /^\d+$/);
    const duplicateAtGlobalCap = await guestReport(cappedMf, firstGlobal, "198.51.100.1");
    assert.equal(
      duplicateAtGlobalCap.status,
      200,
      "Duplicate reports must remain idempotent after global quota is exhausted",
    );
    assert.equal(
      sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'").get().n,
      2,
      "Only accepted new global reports consume quota",
    );
  } finally {
    await cappedMf.dispose();
  }

  // 8. Signed-in report promotes a guest shared-bank needs_owner row with no proposal.
  const q1 = baseQuestion.id;
  const q2 = pk.exams.V1[1].id;
  const q3 = pk.exams.V1[2].id;
  const attemptId = signedInAttempt([q1, q2, q3]);

  const guestSharedRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.55"),
      body: JSON.stringify({
        action: "report-question",
        category: "wording",
        note: "  Guest slide 9 note  ",
        attemptId: crypto.randomUUID(),
        source: { kind: "premade", version: "V1", qid: q1 },
      }),
    },
  );
  assert.equal(guestSharedRes.status, 200);
  const guestSharedBody = await guestSharedRes.json();
  const guestSharedRow = sqlite
    .prepare("SELECT id,subject,reporter_id,status,based_on,note FROM finals_question_reports WHERE id=?")
    .get(guestSharedBody.id);
  assert.equal(guestSharedRow.subject, "");
  assert.ok(guestSharedRow.reporter_id.startsWith("p2guest:"));
  assert.equal(guestSharedRow.status, "needs_owner");
  assert.equal(guestSharedRow.note, "Guest slide 9 note", "Guest note must be trimmed and persisted");

  const promotedRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        Cookie: "oucop_access=" + signedInToken,
      },
      body: JSON.stringify({
        action: "report-question",
        attemptId,
        qid: q1,
        category: "rationale",
        note: "  Signed-in slide 14 clarification  ",
      }),
    },
  );
  assert.equal(promotedRes.status, 200);
  const promotedBody = await promotedRes.json();
  assert.equal(promotedBody.id, guestSharedBody.id);
  const promotedRow = sqlite
    .prepare("SELECT reporter_id,attempt_id,category,status,note FROM finals_question_reports WHERE id=?")
    .get(guestSharedBody.id);
  assert.equal(promotedRow.reporter_id, signedInUser, "Guest shared report must promote to signed-in reporter");
  assert.equal(promotedRow.attempt_id, attemptId, "Promoted report must bind the signed-in attempt");
  assert.equal(promotedRow.category, "rationale", "Promoted report must use the signed-in category");
  assert.equal(promotedRow.note, "Signed-in slide 14 clarification", "Promoted report must update note when signed-in reporter provides one");

  // 9. Guest shared-bank row with an existing proposal is not promoted.
  const guestProposalRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.56"),
      body: JSON.stringify({
        action: "report-question",
        category: "wording",
        attemptId: crypto.randomUUID(),
        source: { kind: "premade", version: "V1", qid: q2 },
      }),
    },
  );
  assert.equal(guestProposalRes.status, 200);
  const guestProposalBody = await guestProposalRes.json();
  sqlite
    .prepare("INSERT INTO finals_report_proposals (report_id,proposal,created_at) VALUES (?,?,?)")
    .run(
      guestProposalBody.id,
      JSON.stringify({
        prior: { answer: baseQuestion.answer, rationale: baseQuestion.rationale, sources: baseQuestion.sources },
        revision: { answer: baseQuestion.answer, rationale: baseQuestion.rationale, sources: baseQuestion.sources },
        proofs: [],
        basedOn: "original",
      }),
      Date.now(),
    );
  const proposalConflictRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        Cookie: "oucop_access=" + signedInToken,
      },
      body: JSON.stringify({
        action: "report-question",
        attemptId,
        qid: q2,
        category: "rationale",
      }),
    },
  );
  assert.equal(proposalConflictRes.status, 200);
  assert.equal((await proposalConflictRes.json()).id, guestProposalBody.id);
  const proposalConflictRow = sqlite
    .prepare("SELECT reporter_id FROM finals_question_reports WHERE id=?")
    .get(guestProposalBody.id);
  assert.ok(
    proposalConflictRow.reporter_id.startsWith("p2guest:"),
    "Guest row with an existing proposal must not be promoted",
  );

  // 10. Promotion respects the signed-in reporter's 24-hour report limit.
  const guestLimitRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.57"),
      body: JSON.stringify({
        action: "report-question",
        category: "wording",
        attemptId: crypto.randomUUID(),
        source: { kind: "premade", version: "V1", qid: q3 },
      }),
    },
  );
  assert.equal(guestLimitRes.status, 200);
  const guestLimitBody = await guestLimitRes.json();
  const limitNow = Date.now();
  for (let i = 0; i < 11; i++) {
    sqlite
      .prepare(
        `INSERT INTO finals_question_reports
          (id,course,subject,question_id,reporter_id,attempt_id,based_on,category,status,lease,lease_until,detail,created_at,updated_at)
          VALUES (?,'pharmacokinetics',?,?,?,?,'original','wording','needs_owner',NULL,0,NULL,?,?)`,
      )
      .run(
        crypto.randomUUID(),
        signedInUser,
        "limit-q-" + i,
        signedInUser,
        crypto.randomUUID(),
        limitNow,
        limitNow,
      );
  }
  const limitConflictRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        Cookie: "oucop_access=" + signedInToken,
      },
      body: JSON.stringify({
        action: "report-question",
        attemptId,
        qid: q3,
        category: "rationale",
      }),
    },
  );
  assert.equal(limitConflictRes.status, 429);
  const limitConflictRow = sqlite
    .prepare("SELECT reporter_id FROM finals_question_reports WHERE id=?")
    .get(guestLimitBody.id);
  assert.ok(
    limitConflictRow.reporter_id.startsWith("p2guest:"),
    "Promotion must leave guest row untouched when signed-in quota is exhausted",
  );

  // 11. Guest AI questions remain non-publishable even with a proposal.
  const firstProposalCreatedAt = Date.now();
  sqlite
    .prepare("INSERT INTO finals_report_proposals (report_id,proposal,created_at) VALUES (?,?,?)")
    .run(
      firstBody.id,
      JSON.stringify({
        prior: { answer: baseQuestion.answer, rationale: baseQuestion.rationale, sources: baseQuestion.sources },
        revision: { answer: baseQuestion.answer, rationale: baseQuestion.rationale, sources: baseQuestion.sources },
        proofs: [],
        basedOn: "original",
      }),
      firstProposalCreatedAt,
    );
  const firstRowForApprove = sqlite
    .prepare("SELECT updated_at FROM finals_question_reports WHERE id=?")
    .get(firstBody.id);
  const staleGuestAi = await mf.dispatchFetch(
    `http://localhost/api/finals-admin?action=approve-question-report&id=${firstBody.id}&expectedUpdatedAt=${firstRowForApprove.updated_at - 1}&proposalCreatedAt=${firstProposalCreatedAt}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        Cookie: "oucop_access=owner-token",
      },
      body: "{}",
    },
  );
  assert.equal(staleGuestAi.status, 409, "Stale expectedUpdatedAt on guest AI approve must return 409");
  const publishGuestAi = await mf.dispatchFetch(
    `http://localhost/api/finals-admin?action=approve-question-report&id=${firstBody.id}&expectedUpdatedAt=${firstRowForApprove.updated_at}&proposalCreatedAt=${firstProposalCreatedAt}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        Cookie: "oucop_access=owner-token",
      },
      body: "{}",
    },
  );
  assert.equal(publishGuestAi.status, 409, "Guest AI report must never be publishable");
  assert.match((await publishGuestAi.json()).error, /Guest AI questions cannot be published/);

  // 12. Guest calculation reports reconstruct server-side, persist snapshots, reject tampering with 422,
  // carry guest_calc/private_guest metadata, and cannot be published as shared corrections.
  const calcQuestionId = "custom-" + crypto.randomUUID();
  const validCalcPayload = {
    kind: "calculation",
    calculation: {
      id: calcQuestionId,
      templateId: "vancomycin-continuous-auc",
      inputs: { steadyConc: 20 },
      objectiveIds: ["L1-LO5"],
    },
  };
  const calcRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.58"),
      body: JSON.stringify({
        action: "report-question",
        category: "answer_key",
        attemptId: crypto.randomUUID(),
        source: validCalcPayload,
      }),
    },
  );
  assert.equal(calcRes.status, 200, "Valid guest calculation report must succeed");
  const calcBody = await calcRes.json();
  const calcRow = sqlite
    .prepare("SELECT id,subject,question_id,status FROM finals_question_reports WHERE id=?")
    .get(calcBody.id);
  assert.equal(calcRow.subject, "calc:" + calcQuestionId, "Calculation report must use private calc: subject");
  assert.equal(calcRow.question_id, calcQuestionId);
  assert.equal(calcRow.status, "needs_owner");
  const calcSnapshot = sqlite
    .prepare("SELECT item FROM finals_report_snapshots WHERE report_id=?")
    .get(calcBody.id);
  assert.ok(calcSnapshot, "Calculation report must persist a snapshot in finals_report_snapshots");
  const calcSnapshotItem = JSON.parse(calcSnapshot.item);
  assert.equal(calcSnapshotItem.question.id, calcQuestionId);
  assert.equal(calcSnapshotItem.feedback.fieldResults?.[0]?.expected, "480.0");
  const calcDetailRes = await mf.dispatchFetch(
    "http://localhost/api/finals-admin?view=question-report&id=" + calcBody.id,
    {
      method: "GET",
      headers: { Cookie: "oucop_access=owner-token" },
    },
  );
  assert.equal(calcDetailRes.status, 200);
  const calcDetail = await calcDetailRes.json();
  assert.equal(calcDetail.fieldResults?.[0]?.expected, "480.0", "Owner inspection must include calculation field results");
  assert.ok(calcDetail.fieldResults[0].label, "Owner inspection preserves calculation field labels");

  // Tampered calculation inputs must return HTTP 422.
  const tamperedCalcRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.59"),
      body: JSON.stringify({
        action: "report-question",
        category: "answer_key",
        attemptId: crypto.randomUUID(),
        source: {
          kind: "calculation",
          calculation: {
            ...validCalcPayload.calculation,
            id: "custom-" + crypto.randomUUID(),
            inputs: { steadyConc: 999 },
          },
        },
      }),
    },
  );
  assert.equal(tamperedCalcRes.status, 422, "Tampered calculation inputs must be rejected with HTTP 422");

  // Owner queue exposes guest_calc/private_guest flags and sorts calc: after shared/private alongside ai:.
  // Bump updated_at above the future-dated AI flood rows from section 6 so it sits at the top of bucket 2.
  sqlite.prepare("UPDATE finals_question_reports SET updated_at=? WHERE id=?").run(newerBase + 10_000, calcBody.id);
  const queueRes = await mf.dispatchFetch(
    "http://localhost/api/finals-admin?view=question-reports",
    {
      method: "GET",
      headers: { Cookie: "oucop_access=owner-token" },
    },
  );
  assert.equal(queueRes.status, 200);
  const queueBody = await queueRes.json();
  const queuedCalcIndex = queueBody.reports.findIndex((row) => row.id === calcBody.id);
  const queuedPrivateIndex = queueBody.reports.findIndex((row) => row.id === signedInPrivateId);
  const firstAiIndex = queueBody.reports.findIndex((row) => row.guest_ai === 1);
  assert.ok(queuedCalcIndex > -1, "Calculation report appears in owner queue");
  assert.ok(queuedPrivateIndex > -1 && queuedCalcIndex > queuedPrivateIndex,
    "Calculation report sorts after shared and signed-in private reports");
  assert.ok(firstAiIndex > -1 && queuedCalcIndex < firstAiIndex,
    "Newer calculation report sorts ahead of older guest AI reports in the same bucket");
  const queuedCalc = queueBody.reports[queuedCalcIndex];
  assert.equal(queuedCalc.shared, 0, "Calculation report is not shared");
  assert.equal(queuedCalc.guest_ai, 0, "Calculation report keeps guest_ai=0");
  assert.equal(queuedCalc.guest_calc, 1, "Calculation report carries guest_calc=1");
  assert.equal(queuedCalc.private_guest, 1, "Calculation report carries private_guest=1");
  const queuedPrivate = queueBody.reports[queuedPrivateIndex];
  assert.equal(queuedPrivate.guest_calc, 0, "Signed-in private report keeps guest_calc=0");
  assert.equal(queuedPrivate.private_guest, 0, "Signed-in private report keeps private_guest=0");

  // Guest calculation reports remain non-publishable even with a proposal.
  const calcProposalCreatedAt = Date.now();
  sqlite
    .prepare("INSERT INTO finals_report_proposals (report_id,proposal,created_at) VALUES (?,?,?)")
    .run(
      calcBody.id,
      JSON.stringify({
        prior: { answer: "", rationale: "r1", sources: [] },
        revision: { answer: "", rationale: "r2", sources: [] },
        proofs: [],
        basedOn: "original",
      }),
      calcProposalCreatedAt,
    );
  const calcRowForApprove = sqlite
    .prepare("SELECT updated_at FROM finals_question_reports WHERE id=?")
    .get(calcBody.id);
  const publishGuestCalc = await mf.dispatchFetch(
    `http://localhost/api/finals-admin?action=approve-question-report&id=${calcBody.id}&expectedUpdatedAt=${calcRowForApprove.updated_at}&proposalCreatedAt=${calcProposalCreatedAt}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        Cookie: "oucop_access=owner-token",
      },
      body: "{}",
    },
  );
  assert.equal(publishGuestCalc.status, 409, "Guest calculation report must never be publishable");
  assert.match((await publishGuestCalc.json()).error, /Guest calculation questions cannot be published/);

  // 13. Archived/out-of-scope static question submitted as kind "drill" resolves via loadQuestionBank fallback.
  const archivedQuestion = pk.drills.find((item) => item.archived);
  assert.ok(archivedQuestion, "PK archived drill question fixture exists");
  const archivedRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.60"),
      body: JSON.stringify({
        action: "report-question",
        category: "rationale",
        attemptId: crypto.randomUUID(),
        source: { kind: "drill", qid: archivedQuestion.id },
      }),
    },
  );
  assert.equal(archivedRes.status, 200, "Archived static question must resolve via loadQuestionBank fallback");
  const archivedBody = await archivedRes.json();
  const archivedRow = sqlite
    .prepare("SELECT subject,question_id,status FROM finals_question_reports WHERE id=?")
    .get(archivedBody.id);
  assert.equal(archivedRow.subject, "", "Archived static question must use shared empty subject");
  assert.equal(archivedRow.question_id, archivedQuestion.id);
  const archivedSnapshot = sqlite
    .prepare("SELECT item FROM finals_report_snapshots WHERE report_id=?")
    .get(archivedBody.id);
  assert.ok(archivedSnapshot, "Archived static question report must persist snapshot");

  // 14. Guest note validation (>500 chars -> 400 without consuming quota), whitespace-only -> null,
  // and admin inspection returns stored guest note.
  const quotaBeforeOverlong = sqlite
    .prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'")
    .get().n;
  const overlongGuestRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.61"),
      body: JSON.stringify({
        action: "report-question",
        category: "rationale",
        note: "z".repeat(501),
        attemptId: crypto.randomUUID(),
        source: { kind: "ai", artifact: freshArtifact().token, artifactId: crypto.randomUUID(), qid: "ai-q-overlong" },
      }),
    },
  );
  assert.equal(overlongGuestRes.status, 400, "Guest note over 500 characters must return HTTP 400");
  assert.equal(
    sqlite.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM finals_ai_rate_counters WHERE scope_key = 'guest-report-global'").get().n,
    quotaBeforeOverlong,
    "Rejected overlong guest note must not consume quota",
  );

  const blankNoteArt = freshArtifact();
  const blankGuestRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.62"),
      body: JSON.stringify({
        action: "report-question",
        category: "rationale",
        note: "   \n  ",
        attemptId: crypto.randomUUID(),
        source: { kind: "ai", artifact: blankNoteArt.token, artifactId: blankNoteArt.artifactId, qid: blankNoteArt.qid },
      }),
    },
  );
  assert.equal(blankGuestRes.status, 200);
  const blankGuestBody = await blankGuestRes.json();
  const blankGuestRow = sqlite
    .prepare("SELECT note FROM finals_question_reports WHERE id=?")
    .get(blankGuestBody.id);
  assert.equal(blankGuestRow.note, null, "Whitespace-only guest note must store as null");

  const notedGuestArt = freshArtifact();
  const guestNoteText = "Check PK lecture 2 slide 11 for steady-state equation.";
  const notedGuestRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: guestHeaders("198.51.100.63"),
      body: JSON.stringify({
        action: "report-question",
        category: "citation",
        note: ` ${guestNoteText} `,
        attemptId: crypto.randomUUID(),
        source: { kind: "ai", artifact: notedGuestArt.token, artifactId: notedGuestArt.artifactId, qid: notedGuestArt.qid },
      }),
    },
  );
  assert.equal(notedGuestRes.status, 200);
  const notedGuestBody = await notedGuestRes.json();
  const notedGuestInspect = await mf.dispatchFetch(
    "http://localhost/api/finals-admin?view=question-report&id=" + notedGuestBody.id,
    {
      method: "GET",
      headers: { Cookie: "oucop_access=owner-token" },
    },
  );
  assert.equal(notedGuestInspect.status, 200);
  assert.equal((await notedGuestInspect.json()).note, guestNoteText, "Admin inspection must return guest student note");

  assert.ok(courseQuestionBankCalls > 0, "guest question reports exercise course_question_bank RPC");
  console.log(
    "Guest question report identity binding, deduplication without quota burn, atomic IP/global rate limiting, local-dev fallback, owner queue prioritization, signed-in promotion, and guest AI non-publishability verified.",
  );
} finally {
  await mf.dispose();
  sqlite.close();
}
