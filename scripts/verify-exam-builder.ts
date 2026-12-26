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

console.log("verify-exam-builder: ok");
