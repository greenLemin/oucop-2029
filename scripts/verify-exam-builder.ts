import assert from "node:assert/strict";
import {
  estimateBuildTime,
  filterObjectivesByTopic,
  filterTeachingDocuments,
  formatExamSettingsSummary,
  formatMaterialScopeSummary,
} from "../components/finals/ExamBuilderControls";
import type { DocumentSummary, Objective } from "../lib/finals/types";

const objectives: Objective[] = [
  { id: "L1-LO1", title: "Define bioavailability", topic: "Pharmacokinetics" },
  { id: "L1-LO2", title: "Describe volume of distribution", topic: "Pharmacokinetics" },
  { id: "L2-LO1", title: "Explain renal clearance", topic: "Renal elimination" },
  { id: "L3-LO1", title: "Compare first-pass metabolism", topic: "Metabolism" },
];
const topics = ["Pharmacokinetics", "Renal elimination", "Metabolism", "Empty topic"];

assert.deepEqual(
  filterObjectivesByTopic(objectives, topics, ""),
  [
    { topic: "Pharmacokinetics", items: [objectives[0], objectives[1]] },
    { topic: "Renal elimination", items: [objectives[2]] },
    { topic: "Metabolism", items: [objectives[3]] },
  ],
  "groups objectives in topic order and drops empty groups",
);
assert.deepEqual(
  filterObjectivesByTopic(objectives, topics, "  RENAL clearance "),
  [{ topic: "Renal elimination", items: [objectives[2]] }],
  "objective search is trimmed, case-insensitive, and matches title or topic",
);
assert.deepEqual(
  filterObjectivesByTopic(objectives, topics, "pharmacokinetics"),
  [{ topic: "Pharmacokinetics", items: [objectives[0], objectives[1]] }],
  "objective search matches topic names",
);
assert.deepEqual(
  filterObjectivesByTopic(objectives, topics, "missing"),
  [],
  "objective search with no matches returns no groups",
);

const documents: DocumentSummary[] = [
  { id: "slides", title: "Lecture slides", pages: 10, group: "PK", kind: "slide" },
  { id: "handout", title: "Handout", pages: 5, group: "PK", kind: "handout", teaching: true },
  { id: "supplement", title: "Supplement", pages: 3, group: "PK", kind: "supplement" },
  { id: "guide", title: "Study guide", pages: 8, group: "PK", kind: "study-guide" },
  { id: "reference", title: "Reference", pages: 4, group: "PK", kind: "reference" },
  { id: "calc", title: "Calculation reference", pages: 2, group: "PK", kind: "calculation-reference" },
  { id: "drugs", title: "Drug table", pages: 2, group: "PK", kind: "drugs" },
  { id: "assignment", title: "Assignment", pages: 6, group: "PK", kind: "assignment" },
  { id: "case", title: "Case", pages: 7, group: "PK", kind: "case" },
  { id: "excluded", title: "Excluded slides", pages: 10, group: "PK", kind: "slide", teaching: false },
  { id: "exam", title: "Exam", pages: 12, group: "PK", kind: "exam" },
  { id: "exam-key", title: "Exam key", pages: 12, group: "PK", kind: "exam-key" },
  { id: "scope", title: "Scope guide", pages: 1, group: "PK", kind: "scope-guide" },
  { id: "syllabus", title: "Syllabus", pages: 1, group: "PK", kind: "syllabus" },
  { id: "unknown", title: "Unknown", pages: 1, group: "PK", kind: "unknown" },
];

assert.deepEqual(
  filterTeachingDocuments(documents).map(({ id }) => id),
  ["slides", "handout", "supplement", "guide", "reference", "calc", "drugs", "assignment", "case"],
  "keeps allowed teaching document kinds and honors explicit teaching:false exclusions",
);
assert.deepEqual(filterTeachingDocuments([]), [], "handles empty document lists");

assert.equal(
  formatMaterialScopeSummary("all", [], [], 0),
  "All materials",
  "hides document summary when no teaching documents exist",
);
assert.equal(
  formatMaterialScopeSummary("all", [], [], 3),
  "All materials · All teaching documents",
  "shows all teaching documents when none are selected",
);
assert.equal(
  formatMaterialScopeSummary("all", [], ["doc-1"], 3),
  "All materials · 1 document selected",
  "uses singular document label",
);
assert.equal(
  formatMaterialScopeSummary("all", [], ["doc-1", "doc-2"], 3),
  "All materials · 2 documents selected",
  "uses plural document label",
);
assert.equal(
  formatMaterialScopeSummary("lectures", ["L1"], [], 0),
  "1 lecture topic",
  "uses singular lecture label",
);
assert.equal(
  formatMaterialScopeSummary("lectures", ["L1", "L2"], [], 3),
  "2 lecture topics · All teaching documents",
  "uses plural lecture label with document summary",
);
assert.equal(
  formatMaterialScopeSummary("lectures", [], [], 3),
  "No lecture topics selected · All teaching documents",
  "reports empty lecture selection",
);
assert.equal(
  formatMaterialScopeSummary("objectives", ["obj-1"], ["doc-1"], 3),
  "1 learning objective · 1 document selected",
  "uses singular objective and document labels",
);
assert.equal(
  formatMaterialScopeSummary("objectives", ["obj-1", "obj-2"], [], 0),
  "2 learning objectives",
  "uses plural objective label",
);
assert.equal(
  formatMaterialScopeSummary("objectives", [], [], 0),
  "No objectives selected",
  "reports empty objective selection",
);

assert.equal(
  formatExamSettingsSummary({ mode: "study", minutes: "", title: "" }),
  "After each question · Untimed · Optional title",
  "summarizes defaults",
);
assert.equal(
  formatExamSettingsSummary({ mode: "exam", minutes: "45", title: "  Midterm 1  " }),
  "After submission · 45 min · Midterm 1",
  "summarizes exam mode, timer, and trimmed title",
);
assert.equal(
  formatExamSettingsSummary({ mode: "study", minutes: "90", title: "   " }),
  "After each question · 90 min · Optional title",
  "treats whitespace-only titles as optional",
);

assert.equal(estimateBuildTime(0), "Est. 20–40 sec build", "zero falls back to minimum time");
assert.equal(estimateBuildTime(1), "Est. 20–40 sec build", "one question estimate");
assert.equal(estimateBuildTime(5), "Est. 20–40 sec build", "five question boundary");
assert.equal(estimateBuildTime(5.6), "Est. 45–90 sec build", "rounds fractional counts before bucketing");
assert.equal(estimateBuildTime(6), "Est. 45–90 sec build", "six question boundary");
assert.equal(estimateBuildTime(15), "Est. 45–90 sec build", "fifteen question boundary");
assert.equal(estimateBuildTime(16), "Est. 1–2 min build", "sixteen question boundary");
assert.equal(estimateBuildTime(30), "Est. 1–2 min build", "thirty question boundary");
assert.equal(estimateBuildTime(31), "Est. 2–3 min build", "thirty-one question boundary");
assert.equal(estimateBuildTime(55), "Est. 2–3 min build", "fifty-five question boundary");
assert.equal(estimateBuildTime(56), "Est. 3–5 min build", "fifty-six question boundary");
assert.equal(estimateBuildTime(80), "Est. 3–5 min build", "eighty question boundary");
assert.equal(estimateBuildTime(81), "Est. 5–7 min build", "eighty-one question boundary");
assert.equal(estimateBuildTime(240), "Est. 5–7 min build", "large counts stay in longest bucket");
assert.equal(estimateBuildTime(Number.NaN), "Est. 20–40 sec build", "invalid count falls back to minimum time");

// In-place partial draft finalization tests (finalizeSavedPartial)
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { PGlite } from "@electric-sql/pglite";

const pg = new PGlite();
await pg.exec(`
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END $$;
`);
await pg.exec(readFileSync(new URL("../supabase/migrations/202612180002_study.sql", import.meta.url), "utf8"));
await pg.exec("SET search_path = public;");
await pg.exec(readFileSync(new URL("../supabase/migrations/202612180004_transactions.sql", import.meta.url), "utf8"));
await pg.exec(readFileSync(new URL("../supabase/migrations/202612180017_finals_custom_exams_summary_json.sql", import.meta.url), "utf8"));
await pg.exec(readFileSync(new URL("../supabase/migrations/202612180025_finals_custom_exams_dedup_json.sql", import.meta.url), "utf8"));

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!url.includes("/rest/v1/rpc/study_batch")) {
    throw new Error(`Unexpected fetch URL: ${url}`);
  }
  const body = JSON.parse(String(init?.body ?? "{}")) as {
    statements: { query: string; args: unknown[] }[];
  };
  const { rows } = await pg.query<{ result: unknown }>(
    "SELECT public.study_batch($1::jsonb) AS result",
    [JSON.stringify(body.statements)],
  );
  return new Response(JSON.stringify(rows[0].result), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { shortCircuit: true, url: "stub:cloudflare-workers" };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:cloudflare-workers") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const env = { SUPABASE_URL: 'http://pglite.local', SUPABASE_SECRET_KEY: 'test-key' };",
      };
    }
    return nextLoad(url, context);
  },
});

const { buildState, customSummary, finalizeSavedPartial, findSaved, listSaved, readySet } = await import("../lib/finals/custom-store");

try {
  const scope = { user: "user-1", course: "pharmacokinetics" };
  const baseSettings = {
    total: 5,
    multipleChoice: 3,
    calculations: 2,
    focus: { kind: "all" as const },
    mode: "study" as const,
  };
  const sampleQuestions = [
    {
      id: "q-mc-1",
      number: 1,
      stem: "Which parameter represents volume of distribution?",
      choices: [{ id: "A", text: "Vd" }, { id: "B", text: "CL" }],
      answer: "A",
      rationale: "Vd is volume of distribution.",
      objectiveIds: ["L1-LO1"],
    },
    {
      id: "q-calc-1",
      number: 2,
      stem: "Calculate half-life given k = 0.1 h^-1.",
      fields: [{ id: "t12", label: "Half-life", unit: "h", answer: "6.93", tolerance: 0.1 }],
      rationale: "t1/2 = 0.693 / 0.1 = 6.93 h.",
      objectiveIds: ["L1-LO2"],
    },
  ];

  const pausedState = {
    settings: baseSettings,
    questions: sampleQuestions,
    pending: { items: [], evidence: [] },
    recovery: {
      batchId: "b1",
      stage: "course-proposal" as const,
      objectiveId: "L1-LO1",
      requestedCount: 2,
      verifiedCount: 1,
      singleItem: false,
      outputLimitCount: 0,
      malformedCount: 0,
    },
    providerFailure: { kind: "provider-timeout" as const, attempts: 2, stage: "builder" },
    stalls: 2,
    issue: "Generated 2 of 5 questions from the selected course sources. Retry to search the sources again or keep the verified questions.",
    pause: { kind: "evidence" as const },
  };

  const now = Date.now();
  await pg.query(
    `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision, lease, lease_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    ["draft-1", scope.user, scope.course, "Anticoagulation Practice", "paused", JSON.stringify(pausedState), now - 5_000, 4, "tab1:tok", now + 60_000],
  );

  // 1. Rejects stale revision
  await assert.rejects(
    () => finalizeSavedPartial(scope, "draft-1", 3),
    (err: unknown) => Boolean(err && typeof err === "object" && "status" in err && err.status === 409),
    "stale revision must be rejected with 409",
  );

  // 2. Rejects active lease
  await assert.rejects(
    () => finalizeSavedPartial(scope, "draft-1", 4),
    (err: unknown) => Boolean(err && typeof err === "object" && "status" in err && err.status === 409),
    "active lease must block in-place finalization with 409",
  );

  // Expire lease so finalization can proceed
  await pg.query("UPDATE study.finals_custom_exams SET lease_until=$1 WHERE id=$2", [now - 1_000, "draft-1"]);

  // 3. Finalizes draft in place
  const finalized = await finalizeSavedPartial(scope, "draft-1", 4);
  assert.equal(finalized.id, "draft-1", "finalization preserves draft ID");
  assert.equal(finalized.title, "Anticoagulation Practice", "finalization preserves draft title");
  assert.equal(finalized.status, "ready", "status transitions to ready");
  assert.equal(finalized.revision, 5, "revision increments atomically");
  assert.equal(finalized.lease, null, "lease is cleared");
  assert.equal(finalized.lease_until, 0, "lease_until is reset to 0");
  assert.equal(finalized.state, undefined, "finalizeSavedPartial returns a compact summary row without state");

  const finalizedState = buildState(await findSaved(scope, "draft-1"));
  assert.equal(finalizedState.settings.total, 2, "settings.total matches verified question count");
  assert.equal(finalizedState.settings.calculations, 1, "settings.calculations matches verified calculation count");
  assert.equal(finalizedState.settings.multipleChoice, 1, "settings.multipleChoice matches verified MC count");
  assert.equal(finalizedState.issue, null, "issue is cleared");
  assert.equal(finalizedState.pause, undefined, "pause is cleared");
  assert.equal(finalizedState.pending, undefined, "pending is cleared");
  assert.equal(finalizedState.recovery, undefined, "recovery is cleared");
  assert.equal(finalizedState.providerFailure, undefined, "providerFailure is cleared");

  const summary = customSummary(finalized);
  assert.equal(summary.status, "ready");
  assert.equal(summary.readyCount, 2);
  assert.equal(summary.issue, null);
  assert.equal(summary.pause, undefined);

  assert.ok(finalized.summary_json, "summary_json is materialized on finalization");
  const listed = await listSaved(scope);
  assert.equal(listed.exams.length, 1, "listSaved returns single finalized exam");
  assert.equal(listed.exams[0]?.status, "ready");
  assert.equal(listed.exams[0]?.readyCount, 2);
  assert.equal(listed.exams[0]?.settings.total, 2);
  assert.equal(listed.exams[0]?.issue, null);
  assert.equal(listed.exams[0]?.pause, undefined);

  const rowCount = await pg.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM study.finals_custom_exams");
  assert.equal(Number(rowCount.rows[0]?.count), 1, "no duplicate exam row is created");

  const launchable = await readySet(scope, "draft-1");
  assert.equal(launchable.questions.length, 2, "finalized exam launches cleanly via readySet");

  // 4. Rejects already-ready exam
  await assert.rejects(
    () => finalizeSavedPartial(scope, "draft-1", 5),
    (err: unknown) => Boolean(err && typeof err === "object" && "status" in err && err.status === 409),
    "already-ready exam cannot be finalized again",
  );

  // 5. Rejects 0-question draft
  await pg.query(
    `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision, lease, lease_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    ["draft-empty", scope.user, scope.course, "Empty Draft", "paused", JSON.stringify({ ...pausedState, questions: [] }), now, 1, null, 0],
  );
  await assert.rejects(
    () => finalizeSavedPartial(scope, "draft-empty", 1),
    (err: unknown) => Boolean(err && typeof err === "object" && "status" in err && err.status === 409),
    "0-question draft cannot be finalized",
  );

  console.log("verify-exam-builder: ok");
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
}
