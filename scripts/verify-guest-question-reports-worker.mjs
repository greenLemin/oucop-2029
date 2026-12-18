import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const signingSecret = "guest-report-regression-signing-secret";
const rateLimitSecret = "guest-report-regression-rate-limit-secret";
const supabaseUrl = "https://supabase.test.local";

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
  CREATE TABLE finals_ai_admissions (
    call_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (call_id, scope_key)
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
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": "203.0.113.42",
      },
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

  // 2. Valid matching artifactId succeeds, binds subject to verified artifact.id, and deduplicates.
  const firstRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": "203.0.113.42",
      },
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

  const duplicateRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": "203.0.113.42",
      },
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

  // 3. Cookie-less burst from one IP hits HTTP 429 at the 24-hour IP cap (20 total from 203.0.113.42).
  // Already consumed 2 admissions above; 18 more succeed, then 21st..101st must return 429.
  let succeeded = 2;
  let throttled = 0;
  for (let i = 0; i < 99; i++) {
    const res = await mf.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics/guest-ai",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          "Sec-Fetch-Site": "same-origin",
          "CF-Connecting-IP": "203.0.113.42",
        },
        body: JSON.stringify({
          action: "report-question",
          category: "wording",
          attemptId: crypto.randomUUID(),
          source: { kind: "ai", artifact: signedToken, artifactId, qid },
        }),
      },
    );
    if (res.status === 200) succeeded++;
    else if (res.status === 429) {
      throttled++;
      assert.match(res.headers.get("retry-after") ?? "", /^\d+$/);
    } else {
      assert.fail(`Unexpected status ${res.status}: ${await res.text()}`);
    }
  }
  assert.equal(succeeded, 20, "Per-IP 24h cap must allow 20 requests");
  assert.equal(throttled, 81, "Requests beyond per-IP 24h cap must return HTTP 429");

  // 4. Different IP is unaffected by the first IP's limit.
  const otherIpRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        "CF-Connecting-IP": "203.0.113.99",
      },
      body: JSON.stringify({
        action: "report-question",
        category: "wording",
        attemptId: crypto.randomUUID(),
        source: { kind: "ai", artifact: signedToken, artifactId, qid },
      }),
    },
  );
  assert.equal(otherIpRes.status, 200, "Other IP must not be blocked by first IP quota");

  // 5. Missing CF-Connecting-IP (local dev) falls back gracefully to session + global cap.
  const localDevRes = await mf.dispatchFetch(
    "http://localhost/api/finals/pharmacokinetics/guest-ai",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        action: "report-question",
        category: "wording",
        attemptId: crypto.randomUUID(),
        source: { kind: "ai", artifact: signedToken, artifactId, qid },
      }),
    },
  );
  assert.equal(
    localDevRes.status,
    200,
    "Missing CF-Connecting-IP in local dev must fall back cleanly to session + global cap",
  );

  // 6. Owner queue visibility: seed 105 newer guest AI reports and 2 signed-in private reports;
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
  assert.equal(
    adminBody.reports[1].id,
    signedInPrivateId,
    "Signed-in private student report must appear ahead of anonymous guest AI reports",
  );

  // 7. Global daily cap enforces 429 even when CF-Connecting-IP is omitted and cookies rotate.
  sqlite.exec("DELETE FROM finals_ai_admissions");
  const cappedMf = createWorker({ FINALS_GUEST_REPORT_GLOBAL_PER_DAY: "2" });
  try {
    for (let i = 0; i < 2; i++) {
      const okRes = await cappedMf.dispatchFetch(
        "http://localhost/api/finals/pharmacokinetics/guest-ai",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://localhost",
            "Sec-Fetch-Site": "same-origin",
          },
          body: JSON.stringify({
            action: "report-question",
            category: "wording",
            attemptId: crypto.randomUUID(),
            source: { kind: "ai", artifact: signedToken, artifactId, qid },
          }),
        },
      );
      assert.equal(okRes.status, 200);
    }
    const globalBlocked = await cappedMf.dispatchFetch(
      "http://localhost/api/finals/pharmacokinetics/guest-ai",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({
          action: "report-question",
          category: "wording",
          attemptId: crypto.randomUUID(),
          source: { kind: "ai", artifact: signedToken, artifactId, qid },
        }),
      },
    );
    assert.equal(
      globalBlocked.status,
      429,
      "Global daily cap must throttle cookie-rotated requests even without CF-Connecting-IP",
    );
    assert.match(globalBlocked.headers.get("retry-after") ?? "", /^\d+$/);
  } finally {
    await cappedMf.dispose();
  }

  console.log(
    "Guest question report identity binding, deduplication, IP/global rate limiting, local-dev fallback, and owner queue prioritization verified.",
  );
} finally {
  await mf.dispose();
  sqlite.close();
}
