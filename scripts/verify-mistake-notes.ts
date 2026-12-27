import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ERROR_CATEGORIES,
  MISTAKE_FILTER_ALL,
  MISTAKE_FILTER_UNCATEGORIZED,
  buildMistakeNoteHref,
  countMistakeCategories,
  filterMistakeNotes,
  getActiveMistakeNotes,
  isActiveMistakeNote,
  parseMistakeNoteId,
  resolveMistakeNoteHref,
  sanitizeObjectiveIds,
  sanitizeStudyHref,
  sanitizeStudySources,
} from "../lib/finals/mistake-notes";
import { safeStudyLink, type StudyItem } from "../lib/finals/study-items";

const items: StudyItem[] = [
  {
    id: "confidence:q1",
    kind: "note",
    title: "Unsure",
    body: "Should never appear in mistake notes",
    category: "Knowledge gap",
    confidence: 1,
    updatedAt: 5000,
  },
  {
    id: "mistake:att-1:q1",
    kind: "note",
    title: "Calculate steady-state clearance",
    body: "Forgot to convert mL/min to L/hr",
    category: "Calculation",
    href: "/courses/pharmacokinetics?view=review&attempt=att-1&question=q1",
    sources: [{ label: "Lecture 4", href: "/api/finals/pharmacokinetics/file/doc-1#page=7" }],
    objectiveIds: ["pk-obj-1"],
    updatedAt: 2000,
  },
  {
    id: "mistake:att-2:q2",
    kind: "note",
    title: "Identify rate-limiting enzyme",
    body: "Read EXCEPT carefully",
    category: "Misread question",
    updatedAt: 4000,
  },
  {
    id: "mistake:att-3:q3:partA",
    kind: "note",
    title: "Legacy note without category",
    body: "Remember loading dose depends on Vd",
    updatedAt: 3000,
  },
  {
    id: "mistake:att-4:q4",
    kind: "note",
    title: "Category-only note",
    body: "   ",
    category: "Knowledge gap",
    updatedAt: 1000,
  },
  {
    id: "mistake:att-5:q5",
    kind: "note",
    title: "Empty note",
    body: "   ",
    category: "  ",
    updatedAt: 6000,
  },
  {
    id: "mistake:att-6:q6",
    kind: "note",
    title: "Deleted note",
    body: "Should be excluded",
    category: "Other",
    deleted: true,
    updatedAt: 7000,
  },
  {
    id: "card-1",
    kind: "card",
    title: "Flashcard",
    body: "Answer",
    updatedAt: 8000,
  },
];

// 1. Active mistake note filtering and descending updatedAt sorting
assert.equal(isActiveMistakeNote(items[0]), false, "confidence:* items must be excluded");
assert.equal(isActiveMistakeNote(items[5]), false, "whitespace-only mistake notes must be excluded");
assert.equal(isActiveMistakeNote(items[6]), false, "deleted mistake notes must be excluded");
assert.equal(isActiveMistakeNote(items[7]), false, "non-note items must be excluded");

const active = getActiveMistakeNotes(items);
assert.deepEqual(
  active.map((item) => item.id),
  ["mistake:att-2:q2", "mistake:att-3:q3:partA", "mistake:att-1:q1", "mistake:att-4:q4"],
  "active mistake notes must exclude confidence/deleted/empty items and sort by updatedAt desc",
);

// 2. Category counts and filtering
const counts = countMistakeCategories(active);
assert.equal(counts.all, 4);
assert.equal(counts.byCategory["Knowledge gap"], 1);
assert.equal(counts.byCategory["Misread question"], 1);
assert.equal(counts.byCategory.Calculation, 1);
assert.equal(counts.byCategory["Confused concepts"], 0);
assert.equal(counts.byCategory.Other, 0);
assert.equal(counts.uncategorized, 1);

assert.equal(filterMistakeNotes(active, MISTAKE_FILTER_ALL).length, 4);
assert.deepEqual(
  filterMistakeNotes(active, "Calculation").map((item) => item.id),
  ["mistake:att-1:q1"],
);
assert.deepEqual(
  filterMistakeNotes(active, MISTAKE_FILTER_UNCATEGORIZED).map((item) => item.id),
  ["mistake:att-3:q3:partA"],
);
assert.equal(filterMistakeNotes(active, "Confused concepts").length, 0);

// Unknown non-empty legacy category maps into Other bucket
const customCategoryNotes: StudyItem[] = [
  {
    id: "mistake:att-9:q9",
    kind: "note",
    title: "Custom category note",
    body: "Review formula",
    category: "Timing pressure",
    updatedAt: 9000,
  },
];
assert.equal(countMistakeCategories(customCategoryNotes).byCategory.Other, 1);
assert.equal(countMistakeCategories(customCategoryNotes).uncategorized, 0);
assert.equal(filterMistakeNotes(customCategoryNotes, "Other").length, 1);

// 3. Parsing and fallback link derivation with safeStudyLink validation
assert.deepEqual(parseMistakeNoteId("mistake:att-3:q3:partA"), {
  attemptId: "att-3",
  questionId: "q3:partA",
  isLegacy: true,
  canonicalId: "mistake:q3:partA",
});
assert.equal(parseMistakeNoteId("confidence:q1"), null);
assert.deepEqual(parseMistakeNoteId("mistake:onlyone"), {
  questionId: "onlyone",
  isLegacy: false,
  canonicalId: "mistake:onlyone",
});
assert.equal(parseMistakeNoteId("mistake::q1"), null);
assert.equal(parseMistakeNoteId("mistake:att-1:"), null);

const builtHref = buildMistakeNoteHref("pharmacokinetics", "att-2", "q2");
assert.equal(builtHref, "/courses/pharmacokinetics?view=review&attempt=att-2&question=q2");
assert.ok(builtHref && safeStudyLink(builtHref));

const legacyResolvedHref = resolveMistakeNoteHref("pharmacokinetics", active[1]!);
assert.equal(
  legacyResolvedHref,
  "/courses/pharmacokinetics?view=review&attempt=att-3&question=q3%3ApartA",
);
assert.ok(legacyResolvedHref && safeStudyLink(legacyResolvedHref));

// Stored unsafe href falls back cleanly to derived safe link
const unsafeHrefResolved = resolveMistakeNoteHref("pharmacokinetics", {
  id: "mistake:att-2:q2",
  href: "javascript:alert(1)",
});
assert.equal(unsafeHrefResolved, "/courses/pharmacokinetics?view=review&attempt=att-2&question=q2");
assert.equal(sanitizeStudyHref("https://evil.example/phish"), undefined);
assert.equal(sanitizeStudyHref("/courses/pk\nnewline"), undefined);

// 4. Source and objectiveId sanitization for POST /api/finals/[course]/study compatibility
const sanitizedSources = sanitizeStudySources([
  { label: "Lecture 1", href: "/api/finals/pharmacokinetics/file/doc-1#page=2" },
  { label: "Duplicate", href: "/api/finals/pharmacokinetics/file/doc-1#page=2" },
  { label: "Evil", href: "https://evil.example/doc.pdf" },
  { label: " ", href: "/api/finals/pharmacokinetics/file/doc-2#page=5" },
]);
assert.deepEqual(sanitizedSources, [
  { label: "Lecture 1", href: "/api/finals/pharmacokinetics/file/doc-1#page=2" },
  { label: "Source", href: "/api/finals/pharmacokinetics/file/doc-2#page=5" },
]);
assert.equal(sanitizeStudySources([{ label: "Evil", href: "javascript:void(0)" }]), undefined);
assert.deepEqual(sanitizeObjectiveIds([" obj-1 ", "obj-1", "", "obj-2"]), ["obj-1", "obj-2"]);

// 5. Structural guardrails on ReviewQueuePanel & StudyDesk
const reviewQueueSource = readFileSync(
  path.join(process.cwd(), "components/finals/ReviewQueuePanel.tsx"),
  "utf8",
);
assert.match(
  reviewQueueSource,
  /const canNote = item\.missed \|\| item\.flagged \|\| Boolean\(item\.unsure\) \|\| hasNote;/,
  "ReviewQueuePanel must keep the note toggle visible whenever a row is unsure or has a saved note",
);

const studyDeskSource = readFileSync(
  path.join(process.cwd(), "components/finals/StudyDesk.tsx"),
  "utf8",
);
assert.match(
  studyDeskSource,
  /Mistake notes · \{mistakeNotes\.length\}/,
  "StudyDesk must display the Mistake notes disclosure header with active count",
);
assert.equal(ERROR_CATEGORIES.length, 5);

console.log("Mistake notes verification passed.");
