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
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE finals_custom_exams (
    id TEXT PRIMARY KEY NOT NULL,
    user_id TEXT NOT NULL,
    course TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    state TEXT NOT NULL,
    summary_json TEXT,
    updated_at INTEGER NOT NULL,
    revision INTEGER DEFAULT 0 NOT NULL,
    lease TEXT,
    lease_until INTEGER DEFAULT 0 NOT NULL
  );
  CREATE TABLE finals_attempts (
    id TEXT PRIMARY KEY NOT NULL,
    custom_exam_id TEXT,
    user_id TEXT NOT NULL,
    course TEXT NOT NULL,
    submitted_at INTEGER,
    deadline INTEGER,
    updated_at INTEGER NOT NULL
  );
`);

class StubStatement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new StubStatement(this.sql, args);
  }
  async all<T = Record<string, unknown>>() {
    const stmt = sqlite.prepare(this.sql);
    const params = this.values.map((v) => (v === undefined ? null : v)) as (string | number | bigint | Uint8Array | null)[];
    const returnsRows = /^\s*select\b|\breturning\b/i.test(this.sql);
    if (returnsRows) {
      const results = stmt.all(...params) as T[];
      return { results, meta: { changes: results.length }, success: true };
    }
    const info = stmt.run(...params);
    return { results: [] as T[], meta: { changes: Number(info.changes) }, success: true };
  }
  run<T = Record<string, unknown>>() {
    return this.all<T>();
  }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = (await this.all<T>()).results[0];
    return column ? ((row as Record<string, T>)?.[column] ?? null) : (row ?? null);
  }
}

const stubStudy = {
  prepare: (sql: string) => new StubStatement(sql),
  async batch<T = Record<string, unknown>>(items: StubStatement[]) {
    const out = [];
    for (const item of items) out.push(await item.all<T>());
    return out;
  },
};

(globalThis as unknown as { __verifyBuilderStudy?: typeof stubStudy }).__verifyBuilderStudy = stubStudy;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { shortCircuit: true, url: "stub:cloudflare-workers" };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:cloudflare-workers") {
      return { shortCircuit: true, format: "module", source: "export const env = {};" };
    }
    if (url.endsWith("/db/index.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const study = globalThis.__verifyBuilderStudy; export function database() { throw new Error('unused'); }",
      };
    }
    return nextLoad(url, context);
  },
});

const { buildState, customSummary, finalizeSavedPartial, readySet } = await import("../lib/finals/custom-store");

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
sqlite.prepare(
  `INSERT INTO finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision, lease, lease_until)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
).run("draft-1", scope.user, scope.course, "Anticoagulation Practice", "paused", JSON.stringify(pausedState), now - 5_000, 4, "tab1:tok", now + 60_000);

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
sqlite.prepare("UPDATE finals_custom_exams SET lease_until=? WHERE id=?").run(now - 1_000, "draft-1");

// 3. Finalizes draft in place
const finalized = await finalizeSavedPartial(scope, "draft-1", 4);
assert.equal(finalized.id, "draft-1", "finalization preserves draft ID");
assert.equal(finalized.title, "Anticoagulation Practice", "finalization preserves draft title");
assert.equal(finalized.status, "ready", "status transitions to ready");
assert.equal(finalized.revision, 5, "revision increments atomically");
assert.equal(finalized.lease, null, "lease is cleared");
assert.equal(finalized.lease_until, 0, "lease_until is reset to 0");

const finalizedState = buildState(finalized);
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

const storedSummaryRow = sqlite
  .prepare("SELECT summary_json FROM finals_custom_exams WHERE id=?")
  .get("draft-1") as { summary_json: string | null };
assert.ok(storedSummaryRow.summary_json, "finalization writes materialized summary_json for listSaved");
const storedSummary = JSON.parse(storedSummaryRow.summary_json) as {
  hasPending: boolean;
  settings: { total: number; calculations: number; multipleChoice: number };
  issue: string | null;
  pause?: unknown;
  readyCount: number;
  calculationsReady: number;
};
assert.equal(storedSummary.hasPending, false, "summary_json clears pending state");
assert.equal(storedSummary.settings.total, 2, "summary_json settings.total stays in sync");
assert.equal(storedSummary.settings.calculations, 1, "summary_json settings.calculations stays in sync");
assert.equal(storedSummary.settings.multipleChoice, 1, "summary_json settings.multipleChoice stays in sync");
assert.equal(storedSummary.issue, null, "summary_json clears issue");
assert.equal(storedSummary.pause, undefined, "summary_json clears pause");
assert.equal(storedSummary.readyCount, 2, "summary_json readyCount stays in sync");
assert.equal(storedSummary.calculationsReady, 1, "summary_json calculationsReady stays in sync");

const rowCount = sqlite.prepare("SELECT COUNT(*) AS count FROM finals_custom_exams").get() as { count: number };
assert.equal(rowCount.count, 1, "no duplicate exam row is created");

const launchable = await readySet(scope, "draft-1");
assert.equal(launchable.questions.length, 2, "finalized exam launches cleanly via readySet");

// 4. Rejects already-ready exam
await assert.rejects(
  () => finalizeSavedPartial(scope, "draft-1", 5),
  (err: unknown) => Boolean(err && typeof err === "object" && "status" in err && err.status === 409),
  "already-ready exam cannot be finalized again",
);

// 5. Rejects 0-question draft
sqlite.prepare(
  `INSERT INTO finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision, lease, lease_until)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
).run("draft-empty", scope.user, scope.course, "Empty Draft", "paused", JSON.stringify({ ...pausedState, questions: [] }), now, 1, null, 0);
await assert.rejects(
  () => finalizeSavedPartial(scope, "draft-empty", 1),
  (err: unknown) => Boolean(err && typeof err === "object" && "status" in err && err.status === 409),
  "0-question draft cannot be finalized",
);

console.log("verify-exam-builder: ok");
