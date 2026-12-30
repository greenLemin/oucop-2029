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
  normalizeCardExportText,
} from "../lib/finals/study-export";
import { sanitizeStudySources } from "../lib/finals/mistake-notes";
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

// 3b. Markdown, citation marker, math, and formula-neutralization card export cleanup
assert.equal(
  normalizeCardExportText("What is **clearance** ($CL = k_e V_d$) [S1]?"),
  "What is clearance (CL = k_e V_d)?",
);
assert.equal(
  normalizeCardExportText(
    "## Loading Dose [S1, S2]\n- **Formula:** $D_L = C_{ss} \\times V_d$ [S1]\n- Half-life: $$t_{1/2} = \\frac{0.693}{k_e}$$\n- See [Lecture 4](/api/finals/pk/file/doc-1#page=4) and `k_e`",
  ),
  "Loading Dose\nFormula: D_L = C_ss × V_d\nHalf-life: t_1/2 = 0.693 / k_e\nSee Lecture 4 and k_e",
);

const richMarkdownCards: StudyItem[] = [
  {
    id: "card-rich-1",
    kind: "card",
    title: "Define **steady-state** ($C_{ss}$) [S1]?",
    body: "- **Formula:** $CL = k_e \\times V_d$ [S1, S2]\n- Use `t_1/2` = 4–5 half-lives",
    sources: [
      { id: "S1", label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
    ],
    dueAt: now,
    updatedAt: now,
  },
  {
    id: "card-rich-formula",
    kind: "card",
    title: "**=SUM(A1:A2)** [S1]",
    body: "_@HYPERLINK(\"x\")_ [S2]",
    dueAt: now,
    updatedAt: now,
  },
];

const richCsv = formatCardsCsv(richMarkdownCards);
assert.ok(richCsv.includes("Define steady-state (C_ss)?"), "CSV should strip markdown and [S1] while keeping math readable");
assert.ok(richCsv.includes("Formula: CL = k_e × V_d"), "CSV should clean markdown list/bold and LaTeX math");
assert.equal(richCsv.includes("[S1]"), false, "CSV should strip [S1] citation markers");
assert.equal(richCsv.includes("**"), false, "CSV should strip raw bold markers");
assert.ok(richCsv.includes("'=SUM(A1:A2)"), "CSV must preserve formula neutralization after markdown cleanup");
assert.ok(richCsv.includes("'@HYPERLINK"), "CSV must neutralize @ formula prefix after emphasis cleanup");

const richTsv = formatCardsAnkiTsv(richMarkdownCards);
const richTsvLines = richTsv.split("\n");
assert.equal(richTsvLines.length, 3);
assert.equal(richTsvLines[1]!.split("\t")[0], "Define steady-state (C_ss)?");
assert.equal(richTsvLines[1]!.split("\t")[1], "Formula: CL = k_e × V_d<br>Use t_1/2 = 4–5 half-lives");
assert.equal(richTsvLines[2]!.split("\t")[0], "'=SUM(A1:A2)");
assert.equal(richTsvLines[2]!.split("\t")[1], "'@HYPERLINK(\"x\")");

// 3c. Citation ID and excerpt round-trip through sanitizeStudySources
assert.deepEqual(
  sanitizeStudySources([
    {
      id: " S1 ",
      label: "PK Lecture 1",
      href: "/api/finals/pharmacokinetics/file/doc-1#page=2",
      excerpt: "  Clearance equals elimination rate divided by plasma concentration.  ",
    },
    {
      id: "S2",
      label: "PK Lecture 2",
      href: "/api/finals/pharmacokinetics/file/doc-1#page=2",
      excerpt: "   ",
    },
    {
      id: "S1",
      label: "Duplicate S1",
      href: "/api/finals/pharmacokinetics/file/doc-1#page=2",
      excerpt: "Should be deduplicated",
    },
    {
      label: "Legacy source",
      href: "/api/finals/pharmacokinetics/file/doc-2#page=3",
    },
    {
      id: "S3",
      label: "Bounded excerpt",
      href: "/api/finals/pharmacokinetics/file/doc-3#page=4",
      excerpt: "x".repeat(1200),
    },
  ]),
  [
    {
      id: "S1",
      label: "PK Lecture 1",
      href: "/api/finals/pharmacokinetics/file/doc-1#page=2",
      excerpt: "Clearance equals elimination rate divided by plasma concentration.",
    },
    { id: "S2", label: "PK Lecture 2", href: "/api/finals/pharmacokinetics/file/doc-1#page=2" },
    { label: "Legacy source", href: "/api/finals/pharmacokinetics/file/doc-2#page=3" },
    {
      id: "S3",
      label: "Bounded excerpt",
      href: "/api/finals/pharmacokinetics/file/doc-3#page=4",
      excerpt: "x".repeat(1000),
    },
  ],
  "sanitizeStudySources must preserve optional citation IDs and bounded excerpts while keeping legacy sources intact",
);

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
let preloadChatMarkdown: typeof import("../components/chat/LazyChatMarkdown").preloadChatMarkdown;
try {
  const [studyDeskMod, lazyMarkdownMod] = await Promise.all([
    import(pathToFileURL(path.join(root, "components/finals/StudyDesk.tsx")).href),
    import(pathToFileURL(path.join(root, "components/chat/LazyChatMarkdown.tsx")).href),
  ]);
  StudyDesk = studyDeskMod.default;
  preloadChatMarkdown = lazyMarkdownMod.preloadChatMarkdown;
  await preloadChatMarkdown();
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

const markdownStudyItems: StudyItem[] = [
  {
    id: "card-md-cited",
    kind: "card",
    title: "What is **loading dose** [S1]?",
    body: "Use `D_L = C_ss * V_d` [S1].",
    sources: [
      { id: "S1", label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
    ],
    dueAt: now,
    updatedAt: now + 200,
  },
  {
    id: "card-md-upcoming",
    kind: "card",
    title: "Upcoming **trough** timing [S1]",
    body: "Draw 30 min prior to 4th dose.",
    sources: [
      { id: "S1", label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
    ],
    dueAt: Date.now() + 86_400_000 * 7,
    updatedAt: now + 150,
  },
  {
    id: "guide-md-cited",
    kind: "guide",
    title: "Vancomycin Dosing Guide",
    body: "## Key Rules\n\n| Parameter | Target |\n| --- | --- |\n| Loading | **25–30 mg/kg** [S1] |\n\n```txt\nCL = ke * Vd\n```",
    sources: [
      { id: "S1", label: "PK Lecture 4 · p. 12", href: "/api/finals/pharmacokinetics/file/doc-1#page=12" },
    ],
    updatedAt: now + 100,
  },
  {
    id: "guide-md-legacy",
    kind: "guide",
    title: "Legacy Guide Without Source ID",
    body: "**Steady state** takes 4–5 half-lives [S1].",
    sources: [
      { label: "PK Lecture 2 · p. 5", href: "/api/finals/pharmacokinetics/file/doc-2#page=5" },
    ],
    updatedAt: now + 50,
  },
];

const studyFixture = {
  items: [...markdownStudyItems, ...sampleCards, futureCard, suspendedCard, ...sampleNotes],
  itemsById: new Map(),
  ready: true,
  retryableError: false,
  status: "",
  syncRevision: 0,
  save: () => true,
  saveMany: () => true,
  patch: () => true,
  remove: () => true,
  retry: () => {},
};

const closedStudyDeskHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    study: studyFixture,
  }),
);
assert.equal(closedStudyDeskHtml.includes("<strong>loading dose</strong>"), false, "Closed upcoming disclosure must not mount ChatMarkdown for future cards");
assert.equal(closedStudyDeskHtml.includes("<strong>trough</strong>"), false, "Closed upcoming disclosure must not mount ChatMarkdown");
assert.equal(closedStudyDeskHtml.includes("<h2>Key Rules</h2>"), false, "Closed saved guides disclosure must not mount ChatMarkdown");
assert.equal(closedStudyDeskHtml.includes("Old warfarin protocol"), false, "Closed suspended disclosure must not mount suspended card rows");

const studyDeskHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    initialOpenSections: { upcoming: true, suspended: true, saved: true },
    study: studyFixture,
  }),
);

assert.ok(studyDeskHtml.includes("Export Anki (.tsv)"), "StudyDesk must render Export Anki (.tsv)");
assert.ok(studyDeskHtml.includes("Export CSV (.csv)"), "StudyDesk must render Export CSV (.csv)");
assert.ok(studyDeskHtml.includes("Export Markdown (.md)"), "StudyDesk must render Export Markdown (.md)");
assert.ok(studyDeskHtml.includes('role="status"'), "StudyDesk must render StatusAnnouncer");
assert.ok(studyDeskHtml.includes("<strong>loading dose</strong>"), "Active card prompt must render Markdown inline");
assert.ok(studyDeskHtml.includes("<strong>trough</strong>"), "Upcoming card title must render Markdown inline");
assert.ok(studyDeskHtml.includes("<h2>Key Rules</h2>"), "Saved guide must render Markdown headings");
assert.ok(studyDeskHtml.includes("<table>"), "Saved guide must render Markdown tables");
assert.ok(studyDeskHtml.includes("class=\"chat-inline-cite\""), "Saved items with source.id must render interactive inline citations");
assert.ok(studyDeskHtml.includes("<strong>Steady state</strong>"), "Legacy saved guide without source.id must still render Markdown safely");
assert.ok(studyDeskHtml.includes("PK Lecture 2 · p. 5"), "Legacy saved guide must still render source pill below item");
assert.equal(studyDeskHtml.includes("class=\"pre\""), false, "Saved guides must not render inside raw pre-wrapped paragraphs");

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

// Separate Due practice questions section when 0 due flashcards and 12 due questions
const dueQuestionsDeskHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    dueQuestionCount: 12,
    onStartSpacedReview: () => {},
    study: {
      items: [futureCard],
      itemsById: new Map([[futureCard.id, futureCard]]),
      ready: true,
      retryableError: false,
      status: "",
      syncRevision: 0,
      save: () => true,
      saveMany: () => true,
      patch: () => true,
      remove: () => true,
      retry: () => {},
    },
  }),
);
const dueSectionStart = dueQuestionsDeskHtml.indexOf("Due practice questions");
const flashcardsSummaryStart = dueQuestionsDeskHtml.indexOf("Review flashcards · 0 due");
const cardWorkspaceStart = dueQuestionsDeskHtml.indexOf("cardWorkspace");
assert.ok(dueSectionStart > 0, "StudyDesk renders Due practice questions section when dueQuestionCount > 0");
assert.ok(flashcardsSummaryStart > dueSectionStart, "Due practice questions section renders outside Review flashcards disclosure");
assert.ok(
  dueQuestionsDeskHtml.includes("No flashcards due right now."),
  "Flashcard disclosure shows No flashcards due right now. when 0 flashcards are due",
);
assert.ok(
  dueQuestionsDeskHtml.includes("Start due questions (5 of 12)"),
  "Due practice questions section renders Start due questions button with batch size",
);
assert.ok(
  cardWorkspaceStart > 0 && !dueQuestionsDeskHtml.slice(cardWorkspaceStart).includes("Start due questions"),
  "cardWorkspace does not embed any due-question launcher",
);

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
