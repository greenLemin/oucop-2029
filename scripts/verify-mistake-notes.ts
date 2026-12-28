import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  MISTAKE_ERROR_CATEGORIES,
  MISTAKE_FILTER_UNCATEGORIZED,
  buildMistakeNoteHref,
  countMistakeCategories,
  isActiveMistakeNote,
  listMistakeNotes,
  parseMistakeNoteId,
  resolveMistakeCategoryBucket,
  resolveMistakeNoteHref,
  sanitizeObjectiveIds,
  sanitizeStudyHref,
  sanitizeStudySources,
} from "../lib/finals/mistake-notes";
import { countStudyDeskBadge, safeStudyLink, type StudyItem } from "../lib/finals/study-items";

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

const active = listMistakeNotes(items).map((entry) => entry.item);
assert.deepEqual(
  active.map((item) => item.id),
  ["mistake:att-2:q2", "mistake:att-3:q3:partA", "mistake:att-1:q1", "mistake:att-4:q4"],
  "active mistake notes must exclude confidence/deleted/empty items and sort by updatedAt desc",
);

// 2. Category counts and category bucket resolution
const counts = countMistakeCategories(active);
assert.equal(counts.all, 4);
assert.equal(counts.byCategory["Knowledge gap"], 1);
assert.equal(counts.byCategory["Misread question"], 1);
assert.equal(counts.byCategory.Calculation, 1);
assert.equal(counts.byCategory["Confused concepts"], 0);
assert.equal(counts.byCategory.Other, 0);
assert.equal(counts.uncategorized, 1);

assert.equal(resolveMistakeCategoryBucket("Calculation"), "Calculation");
assert.equal(resolveMistakeCategoryBucket("  "), MISTAKE_FILTER_UNCATEGORIZED);
assert.equal(resolveMistakeCategoryBucket(undefined), MISTAKE_FILTER_UNCATEGORIZED);
assert.deepEqual(
  active.filter((item) => resolveMistakeCategoryBucket(item.category) === "Calculation").map((item) => item.id),
  ["mistake:att-1:q1"],
);
assert.deepEqual(
  active
    .filter((item) => resolveMistakeCategoryBucket(item.category) === MISTAKE_FILTER_UNCATEGORIZED)
    .map((item) => item.id),
  ["mistake:att-3:q3:partA"],
);
assert.equal(
  active.filter((item) => resolveMistakeCategoryBucket(item.category) === "Confused concepts").length,
  0,
);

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
assert.equal(resolveMistakeCategoryBucket(customCategoryNotes[0]!.category), "Other");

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
assert.match(
  studyDeskSource,
  /type DisclosureSection = 'plan' \| 'cards' \| 'saved' \| 'notes';/,
  "StudyDesk DisclosureSection must include 'notes'",
);
assert.match(
  studyDeskSource,
  /data-study-desk-section="mistake-notes"\s+open=\{activeOpenSections\.notes\}/,
  "StudyDesk Mistake notes disclosure must bind open={activeOpenSections.notes}",
);
assert.match(
  studyDeskSource,
  /toggleSection\('notes'\)/,
  "StudyDesk Mistake notes summary must call toggleSection('notes')",
);
assert.match(
  studyDeskSource,
  /kind:\s*'mistake-note'/,
  "StudyDesk must route mistake note deletion through deleteTarget and ConfirmDialog",
);
assert.match(
  studyDeskSource,
  /for \(const id of deleteTarget\.ids\)[\s\S]*?remove\(id\)/,
  "StudyDesk ConfirmDialog must remove every ID in deleteTarget.ids for mistake notes",
);
assert.match(
  studyDeskSource,
  /editingNoteQuestionId === deleteTarget\.questionId/,
  "StudyDesk ConfirmDialog must clear editingNoteQuestionId when deleting the note being edited",
);
assert.match(
  studyDeskSource,
  /enabled:\s*activeOpenSections\.notes && mistakeNotes\.length > 0/,
  "StudyDesk must guard useFilterStatusAnnouncement when Mistake notes disclosure is collapsed",
);
assert.match(
  studyDeskSource,
  /<FilterStatusRegion message=\{mistakeFilterStatus\} \/>/,
  "StudyDesk must render FilterStatusRegion below mistake note filters",
);
assert.match(
  studyDeskSource,
  /<Empty title="No mistake notes match this filter">[\s\S]*Show all notes[\s\S]*<\/Empty>/,
  "StudyDesk must render Empty with a Show all notes reset button when a filter matches 0 notes",
);
assert.equal(MISTAKE_ERROR_CATEGORIES.length, 5);

// 6. Study desk badge count includes deduplicated active mistake notes
const badgeNow = 1_700_000_000_000;
const mistakeOnlyItems: StudyItem[] = [
  {
    id: "confidence:q1",
    kind: "note",
    title: "Confidence",
    body: "Should be excluded from desk badge",
    category: "Knowledge gap",
    confidence: 1,
    updatedAt: badgeNow,
  },
  {
    id: "mistake:q1",
    kind: "note",
    title: "Canonical note for q1",
    body: "Remember half-life formula",
    category: "Calculation",
    updatedAt: badgeNow + 200,
  },
  {
    id: "mistake:att-1:q1",
    kind: "note",
    title: "Legacy duplicate for q1",
    body: "Older legacy note for same question",
    category: "Knowledge gap",
    updatedAt: badgeNow + 100,
  },
  {
    id: "mistake:att-2:q2",
    kind: "note",
    title: "Legacy-only category note",
    body: "   ",
    category: "Misread question",
    updatedAt: badgeNow + 150,
  },
  {
    id: "mistake:q3",
    kind: "note",
    title: "Whitespace-only note",
    body: "  \n ",
    category: "   ",
    updatedAt: badgeNow + 300,
  },
  {
    id: "mistake:q4",
    kind: "note",
    title: "Deleted note",
    body: "Deleted content",
    category: "Other",
    deleted: true,
    updatedAt: badgeNow + 400,
  },
  {
    id: "mistake::q5",
    kind: "note",
    title: "Malformed id",
    body: "Should be ignored",
    updatedAt: badgeNow + 500,
  },
];
assert.equal(
  countStudyDeskBadge(mistakeOnlyItems, badgeNow),
  listMistakeNotes(mistakeOnlyItems).length,
  "countStudyDeskBadge must match listMistakeNotes.length when only mistake notes exist",
);
assert.equal(
  countStudyDeskBadge(mistakeOnlyItems, badgeNow),
  2,
  "countStudyDeskBadge must deduplicate canonical+legacy notes and exclude confidence/empty/deleted/malformed notes",
);
assert.equal(
  countStudyDeskBadge(
    [
      ...mistakeOnlyItems,
      { id: "card-due", kind: "card", title: "Due card", body: "Back", dueAt: badgeNow - 1, updatedAt: badgeNow },
      { id: "guide-1", kind: "guide", title: "Guide", body: "Text", updatedAt: badgeNow },
      { id: "quiz-1", kind: "quiz", title: "Quiz", body: "Text", updatedAt: badgeNow },
    ],
    badgeNow,
  ),
  5,
  "countStudyDeskBadge must sum due cards, saved guides/quizzes, and deduplicated active mistake notes",
);

console.log("Mistake notes verification passed.");
