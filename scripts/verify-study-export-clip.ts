import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MAX_STUDY_BODY_LENGTH,
  MAX_STUDY_ID_LENGTH,
  MAX_STUDY_TITLE_LENGTH,
  buildClippedFlashcardItem,
  buildClippedMistakeNoteItem,
  formatClippedExcerpt,
  quoteClippedExcerpt,
} from "../lib/finals/rationale-clip";
import {
  buildExportFilename,
  escapeCsvCell,
  escapeTsvCell,
  formatCardsAnkiTsv,
  formatCardsCsv,
  formatMistakeNotesCsv,
  formatMistakeNotesMarkdown,
  neutralizeFormulaCell,
} from "../lib/finals/study-export";
import { safeStudyLink, type StudyItem } from "../lib/finals/study-items";

// 1. Rationale clipping helpers
assert.equal(formatClippedExcerpt("  line   one \r\n\n  line\ttwo  "), "line one\nline two");
assert.equal(quoteClippedExcerpt("4 to 5 half-lives"), '"4 to 5 half-lives"');
assert.equal(quoteClippedExcerpt("   "), "");

const now = 1_760_000_000_000;
const firstClip = buildClippedMistakeNoteItem({
  questionId: "pk-v1-q4",
  stem: "  Steady-state trough concentration adjustment  ",
  excerpt: "Reaching steady state requires 4 to 5 half-lives.",
  href: "/courses/pharmacokinetics?view=review&attempt=att-1&question=pk-v1-q4",
  sources: [
    { label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
    { label: "Unsafe", href: "https://evil.example/x" },
  ],
  objectiveIds: ["pk-obj-1", "pk-obj-1", "pk-obj-2"],
  now,
});
assert.ok(firstClip, "expected clipped mistake note item");
assert.equal(firstClip.id, "mistake:pk-v1-q4");
assert.equal(firstClip.kind, "note");
assert.equal(firstClip.title, "Steady-state trough concentration adjustment");
assert.equal(firstClip.body, '"Reaching steady state requires 4 to 5 half-lives."');
assert.ok(firstClip.href && safeStudyLink(firstClip.href));
assert.deepEqual(firstClip.sources, [
  { label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
]);
assert.deepEqual(firstClip.objectiveIds, ["pk-obj-1", "pk-obj-2"]);

const appendedClip = buildClippedMistakeNoteItem({
  questionId: "pk-v1-q4",
  stem: "Steady-state trough concentration adjustment",
  excerpt: "Use a loading dose of 25-30 mg/kg.",
  existing: { ...firstClip, category: "Calculation" },
  href: "javascript:alert(1)",
  now: now + 1000,
});
assert.ok(appendedClip);
assert.equal(appendedClip.category, "Calculation");
assert.equal(
  appendedClip.body,
  '"Reaching steady state requires 4 to 5 half-lives."\n\n"Use a loading dose of 25-30 mg/kg."',
);
assert.equal(appendedClip.href, firstClip.href, "must preserve existing safe href if new href is unsafe");
assert.deepEqual(appendedClip.sources, firstClip.sources);
assert.deepEqual(appendedClip.objectiveIds, firstClip.objectiveIds);

// Field length caps on clipped notes and cards
const hugeStem = "S".repeat(MAX_STUDY_TITLE_LENGTH + 500);
const hugeExcerpt = "E".repeat(MAX_STUDY_BODY_LENGTH + 500);
const hugeQuestionId = "q".repeat(MAX_STUDY_ID_LENGTH + 50);

const cappedNote = buildClippedMistakeNoteItem({
  questionId: hugeQuestionId,
  stem: hugeStem,
  excerpt: hugeExcerpt,
  now,
});
assert.ok(cappedNote);
assert.equal(cappedNote.id.length, MAX_STUDY_ID_LENGTH);
assert.equal(cappedNote.title.length, MAX_STUDY_TITLE_LENGTH);
assert.equal(cappedNote.body.length, MAX_STUDY_BODY_LENGTH);

const clippedCard = buildClippedFlashcardItem({
  questionId: hugeQuestionId,
  stem: hugeStem,
  excerpt: hugeExcerpt,
  href: "/courses/pharmacokinetics?view=review&attempt=att-1&question=q4",
  sources: [{ label: "Lecture 4", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" }],
  objectiveIds: ["pk-obj-1"],
  now,
});
assert.ok(clippedCard);
assert.equal(clippedCard.kind, "card");
assert.equal(clippedCard.dueAt, now);
assert.equal(clippedCard.updatedAt, now);
assert.ok(clippedCard.id.length <= MAX_STUDY_ID_LENGTH);
assert.equal(clippedCard.title.length, MAX_STUDY_TITLE_LENGTH);
assert.equal(clippedCard.body.length, MAX_STUDY_BODY_LENGTH);
assert.deepEqual(clippedCard.sources, [
  { label: "Lecture 4", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
]);

// 2. Formula injection neutralization and CSV/TSV escaping
assert.equal(neutralizeFormulaCell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
assert.equal(neutralizeFormulaCell("+1+2"), "'+1+2");
assert.equal(neutralizeFormulaCell("-5 mg/kg"), "'-5 mg/kg");
assert.equal(neutralizeFormulaCell("@cmd"), "'@cmd");
assert.equal(neutralizeFormulaCell("  =HYPERLINK()"), "'  =HYPERLINK()");
assert.equal(neutralizeFormulaCell("Normal text"), "Normal text");

assert.equal(escapeCsvCell('Dose, "25 mg/kg"\nIV'), '"Dose, ""25 mg/kg""\nIV"');
assert.equal(escapeCsvCell("=1+1"), "'=1+1");
assert.equal(escapeTsvCell("=A\tB\nC\r\nD"), "'=A B<br>C<br>D");

// 3. Card exports (CSV & Anki TSV)
const sampleCards: StudyItem[] = [
  {
    id: "card-1",
    kind: "card",
    title: "What is vancomycin's loading dose, mg/kg?",
    body: '=25-30 mg/kg\tfor "severe" MRSA\nCheck trough',
    sources: [{ label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" }],
    objectiveIds: ["pk-obj-1", "pk-obj-2"],
    dueAt: now,
    updatedAt: now,
  },
  {
    id: "card-suspended",
    kind: "card",
    title: "Suspended card",
    body: "Should be omitted",
    suspended: true,
    updatedAt: now,
  },
  {
    id: "card-deleted",
    kind: "card",
    title: "Deleted card",
    body: "Should be omitted",
    deleted: true,
    updatedAt: now,
  },
];

const cardsCsv = formatCardsCsv(sampleCards);
assert.ok(cardsCsv.startsWith("Front,Back,Sources,Objectives\r\n"));
assert.ok(cardsCsv.includes(`"What is vancomycin's loading dose, mg/kg?"`));
assert.ok(cardsCsv.includes(`"'=25-30 mg/kg\tfor ""severe"" MRSA\nCheck trough"`));
assert.ok(cardsCsv.includes("PK Lecture 4 · p. 12"));
assert.ok(cardsCsv.includes("pk-obj-1; pk-obj-2"));
assert.equal(cardsCsv.includes("Suspended card"), false);
assert.equal(cardsCsv.includes("Deleted card"), false);

const cardsTsv = formatCardsAnkiTsv(sampleCards);
const tsvLines = cardsTsv.split("\n");
assert.equal(tsvLines.length, 2, "TSV must have 1 header line + 1 active card line");
assert.equal(tsvLines[0], "Front\tBack\tSources\tObjectives");
const tsvCols = tsvLines[1]!.split("\t");
assert.equal(tsvCols.length, 4, "TSV row must have exactly 4 tab-separated columns");
assert.equal(tsvCols[0], "What is vancomycin's loading dose, mg/kg?");
assert.equal(tsvCols[1], `'=25-30 mg/kg for "severe" MRSA<br>Check trough`);
assert.equal(tsvCols[2], "PK Lecture 4 · p. 12");
assert.equal(tsvCols[3], "pk-obj-1 pk-obj-2");

// 4. Mistake notes exports (CSV & Markdown)
const sampleNotes: StudyItem[] = [
  {
    id: "mistake:q4",
    kind: "note",
    title: "Steady-state trough concentration",
    category: "Calculation",
    body: '+Always verify t1/2 = 0.693 / ke, and use loading dose.',
    sources: [{ label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" }],
    objectiveIds: ["pk-obj-4"],
    updatedAt: Date.UTC(2026, 3, 15),
  },
  {
    id: "mistake:q5",
    kind: "note",
    title: "Deleted note",
    category: "Calculation",
    body: "Should not appear",
    deleted: true,
    updatedAt: Date.UTC(2026, 3, 16),
  },
  {
    id: "confidence:q4",
    kind: "note",
    title: "Confidence marker",
    body: "Unsure",
    confidence: 1,
    updatedAt: Date.UTC(2026, 3, 16),
  },
];

const notesCsv = formatMistakeNotesCsv(sampleNotes);
assert.ok(notesCsv.startsWith("Question,Category,Note,Sources,Objectives,Updated\r\n"));
assert.ok(notesCsv.includes('"\'+Always verify t1/2 = 0.693 / ke, and use loading dose."'));
assert.ok(notesCsv.includes("2026-04-15"));
assert.equal(notesCsv.includes("Deleted note"), false);
assert.equal(notesCsv.includes("Confidence marker"), false);

const notesMd = formatMistakeNotesMarkdown(sampleNotes, {
  course: "pharmacokinetics",
  filter: "Calculation",
});
assert.ok(notesMd.includes("# pharmacokinetics — Mistake Notes"));
assert.ok(notesMd.includes("_Filter: Calculation · 1 note_"));
assert.ok(notesMd.includes("## Steady-state trough concentration"));
assert.ok(notesMd.includes("- **Category:** Calculation"));
assert.ok(notesMd.includes("- **Sources:** PK Lecture 4 · p. 12"));
assert.ok(notesMd.includes("- **Objectives:** pk-obj-4"));
assert.equal(notesMd.includes("Deleted note"), false);
assert.equal(notesMd.includes("Confidence marker"), false);

assert.equal(buildExportFilename("pharmacokinetics", "cards", "tsv"), "pharmacokinetics-review-cards.tsv");
assert.equal(
  buildExportFilename("pharmacokinetics", "notes", "md", "Calculation"),
  "pharmacokinetics-mistake-notes-calculation.md",
);
assert.equal(
  buildExportFilename("pharmacokinetics", "notes", "csv", "All"),
  "pharmacokinetics-mistake-notes.csv",
);

// 5. SSR + Source guardrails for StudyDesk and Exam
const root = process.cwd();
const styleStubHook = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

let StudyDesk: typeof import("../components/finals/StudyDesk").default;
try {
  const mod = await import(pathToFileURL(path.join(root, "components/finals/StudyDesk.tsx")).href);
  StudyDesk = mod.default;
} finally {
  styleStubHook.deregister();
}

const futureCard: StudyItem = {
  id: "card-upcoming",
  kind: "card",
  title: "Vancomycin trough monitoring window",
  body: "Draw 30 minutes before the 4th dose at steady state.",
  dueAt: Date.now() + 2 * 24 * 60 * 60 * 1000,
  updatedAt: 1700000003000,
};

const suspendedCard: StudyItem = {
  id: "card-suspended",
  kind: "card",
  title: "Old warfarin protocol",
  body: "Superseded note.",
  suspended: true,
  updatedAt: 1700000004000,
};

const studyDeskHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    study: {
      items: [...sampleCards, futureCard, suspendedCard, ...sampleNotes],
      itemsById: new Map(),
      ready: true,
      status: "",
      syncRevision: 0,
      save: () => true,
      remove: () => {},
      retry: () => {},
    },
  }),
);

assert.ok(studyDeskHtml.includes("Export Anki (.tsv)"), "StudyDesk must render Export Anki (.tsv)");
assert.ok(studyDeskHtml.includes("Export CSV (.csv)"), "StudyDesk must render Export CSV (.csv)");
assert.ok(studyDeskHtml.includes("Export Markdown (.md)"), "StudyDesk must render Export Markdown (.md)");
assert.ok(studyDeskHtml.includes('role="status"'), "StudyDesk must render StatusAnnouncer");

const upcomingStart = studyDeskHtml.indexOf("Upcoming cards");
const suspendedStart = studyDeskHtml.indexOf("Suspended cards");
assert.ok(upcomingStart > 0 && suspendedStart > upcomingStart, "StudyDesk must render Upcoming and Suspended disclosures");
const upcomingSlice = studyDeskHtml.slice(upcomingStart, suspendedStart);
assert.ok(upcomingSlice.includes("Vancomycin trough monitoring window"), "Upcoming row renders card title");
assert.ok(upcomingSlice.includes(">Edit<"), "Upcoming row renders Edit button");
assert.ok(upcomingSlice.includes(">Suspend<"), "Upcoming row renders Suspend button");
assert.ok(upcomingSlice.includes(">Delete<"), "Upcoming row renders Delete button");

const suspendedSlice = studyDeskHtml.slice(suspendedStart, suspendedStart + 1200);
assert.ok(suspendedSlice.includes("Old warfarin protocol"), "Suspended row renders card title");
assert.ok(suspendedSlice.includes(">Edit<"), "Suspended row renders Edit button");
assert.ok(suspendedSlice.includes(">Resume<"), "Suspended row renders Resume button");
assert.ok(suspendedSlice.includes(">Delete<"), "Suspended row renders Delete button");

const studyDeskSource = fs.readFileSync(path.join(root, "components/finals/StudyDesk.tsx"), "utf8");
assert.match(
  studyDeskSource,
  /document\.querySelector\(['"]dialog\[open\]['"]\)/,
  "StudyDesk keydown handler must guard against open native <dialog open> modals",
);
assert.match(
  studyDeskSource,
  /kind:\s*'guide'\s*\|\s*'quiz'\s*\|\s*'card'/,
  "DeleteTarget must support kind: 'card'",
);
assert.match(
  studyDeskSource,
  /update\(card,\s*\{\s*title:\s*trimmedFront,\s*body:\s*trimmedBack\s*\}\)/,
  "StudyDesk saveEdit must save trimmed Front (title) and Back (body)",
);
assert.match(
  studyDeskSource,
  /disabled=\{!canSave\}/,
  "CardInlineEditor must disable Save card when Front or Back is blank",
);

const examSource = fs.readFileSync(path.join(root, "components/finals/Exam.tsx"), "utf8");
assert.ok(examSource.includes("Clip to Note"), "Exam.tsx must include Clip to Note action");
assert.ok(examSource.includes("Clip to Card"), "Exam.tsx must include Clip to Card action");
assert.ok(examSource.includes("Clip explanation"), "Exam.tsx must include keyboard fallback Clip explanation button");
assert.ok(examSource.includes("StatusAnnouncer"), "Exam.tsx must announce clip feedback via StatusAnnouncer");
assert.match(
  examSource,
  /aria-expanded=\{fallbackOpen\}[\s\S]*aria-controls=\{fallbackOpen \? clipMenuId : undefined\}/,
  "Exam.tsx Clip explanation fallback must guard aria-controls on fallbackOpen",
);

console.log("Study export & rationale clipping verification passed.");
