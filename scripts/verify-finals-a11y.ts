import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const root = process.cwd();
const read = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

const styleStubHook = module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/navigation") {
      return { url: "stub:next/navigation", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:next/navigation") {
      return {
        format: "module",
        source:
          "export const useRouter = () => ({ push() {}, replace() {}, prefetch() {}, back() {}, forward() {}, refresh() {} });",
        shortCircuit: true,
      };
    }
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source:
          "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const importFromRoot = (relPath: string) =>
  import(pathToFileURL(path.join(root, relPath)).href);

let ObjectivesMatrix: typeof import("../components/finals/ObjectivesMatrix").ObjectivesMatrix;
let StudyDesk: typeof import("../components/finals/StudyDesk").default;
let PremadePicker: typeof import("../components/finals/PremadePicker").PremadePicker;
let Bookshelf: typeof import("../components/finals/Bookshelf").Bookshelf;
let readCourseViewCookie: typeof import("../lib/finals/course-view").readCourseViewCookie;
let formatCourseViewCookie: typeof import("../lib/finals/course-view").formatCourseViewCookie;

let Materials: typeof import("../components/finals/Materials").Materials;
let StudyMenu: typeof import("../components/finals/Materials").StudyMenu;
let ExamBuilderControls: typeof import("../components/finals/ExamBuilderControls").ExamBuilderControls;
let QuickDrillsPanel: typeof import("../components/finals/QuickDrillsPanel").QuickDrillsPanel;
let QuestionReportAdmin: typeof import("../components/finals/QuestionReportAdmin").QuestionReportAdmin;
let formatFilterStatusMessage: typeof import("../components/ui/status-announcer").formatFilterStatusMessage;

let ScrollRegion: typeof import("../components/ui/scroll-region").ScrollRegion;
let NativeModalDialog: typeof import("../components/ui/native-modal-dialog").NativeModalDialog;
let CitationDrawer: typeof import("../components/finals/CitationDrawer").default;
let LabValuesDrawer: typeof import("../components/finals/LabValuesDrawer").LabValuesDrawer;
let ChatMarkdown: typeof import("../components/chat/ChatMarkdown").ChatMarkdown;
let SignInForm: typeof import("../components/auth/SignInForm").SignInForm;

try {
  const [
    objectivesMod,
    studyDeskMod,
    premadeMod,
    bookshelfMod,
    courseViewMod,

    materialsMod,
    examBuilderMod,
    quickDrillsMod,
    questionReportAdminMod,
    statusAnnouncerMod,

    scrollRegionMod,
    nativeModalMod,
    citationDrawerMod,
    labValuesDrawerMod,
    chatMarkdownMod,
    signInFormMod,
  ] = await Promise.all([
    importFromRoot("components/finals/ObjectivesMatrix.tsx"),
    importFromRoot("components/finals/StudyDesk.tsx"),
    importFromRoot("components/finals/PremadePicker.tsx"),
    importFromRoot("components/finals/Bookshelf.tsx"),
    importFromRoot("lib/finals/course-view.ts"),

    importFromRoot("components/finals/Materials.tsx"),
    importFromRoot("components/finals/ExamBuilderControls.tsx"),
    importFromRoot("components/finals/QuickDrillsPanel.tsx"),
    importFromRoot("components/finals/QuestionReportAdmin.tsx"),
    importFromRoot("components/ui/status-announcer.tsx"),

    importFromRoot("components/ui/scroll-region.tsx"),
    importFromRoot("components/ui/native-modal-dialog.tsx"),
    importFromRoot("components/finals/CitationDrawer.tsx"),
    importFromRoot("components/finals/LabValuesDrawer.tsx"),
    importFromRoot("components/chat/ChatMarkdown.tsx"),
    importFromRoot("components/auth/SignInForm.tsx"),
  ]);
  ObjectivesMatrix = objectivesMod.ObjectivesMatrix;
  StudyDesk = studyDeskMod.default;
  PremadePicker = premadeMod.PremadePicker;
  Bookshelf = bookshelfMod.Bookshelf;
  readCourseViewCookie = courseViewMod.readCourseViewCookie;
  formatCourseViewCookie = courseViewMod.formatCourseViewCookie;

  Materials = materialsMod.Materials;
  StudyMenu = materialsMod.StudyMenu;
  ExamBuilderControls = examBuilderMod.ExamBuilderControls;
  QuickDrillsPanel = quickDrillsMod.QuickDrillsPanel;
  QuestionReportAdmin = questionReportAdminMod.QuestionReportAdmin;
  formatFilterStatusMessage = statusAnnouncerMod.formatFilterStatusMessage;

  ScrollRegion = scrollRegionMod.ScrollRegion;
  NativeModalDialog = nativeModalMod.NativeModalDialog;
  CitationDrawer = citationDrawerMod.default;
  LabValuesDrawer = labValuesDrawerMod.LabValuesDrawer;
  ChatMarkdown = chatMarkdownMod.ChatMarkdown;
  SignInForm = signInFormMod.SignInForm;
} finally {
  styleStubHook.deregister();
}

function getAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return match ? match[1] : undefined;
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

// 1. ObjectivesMatrix: guarded aria-controls on collapsed topic accordions (WCAG 4.1.2)
const objectivesHtml = renderToStaticMarkup(
  React.createElement(ObjectivesMatrix, {
    course: "pharmacokinetics",
    canPracticeDrill: true,
    onPractice: () => {},
    items: [
      {
        id: "obj-1",
        title: "Calculate half-life from elimination rate constant",
        topic: "Clearance & Half-life",
        answered: 4,
        correct: 3,
        drillAvailable: true,
      },
      {
        id: "obj-2",
        title: "Determine loading dose from volume of distribution",
        topic: "Dosing Regimens",
        answered: 0,
        correct: 0,
        drillAvailable: true,
      },
    ],
  }),
);

const topicTriggers = Array.from(
  objectivesHtml.matchAll(/<button\b[^>]*class="topicTrigger"[^>]*>/g),
  (m) => m[0],
);
assert.equal(topicTriggers.length, 2, "expected two topic accordion buttons");

const openTrigger = topicTriggers[0];
const collapsedTrigger = topicTriggers[1];
assert.equal(getAttr(openTrigger, "aria-expanded"), "true", "first topic group should start expanded");
const openControlsId = getAttr(openTrigger, "aria-controls");
assert.ok(openControlsId, "expanded topic trigger must expose aria-controls");
assert.ok(
  objectivesHtml.includes(`<ul id="${openControlsId}"`),
  "expanded topic trigger aria-controls must reference a mounted <ul>",
);

assert.equal(getAttr(collapsedTrigger, "aria-expanded"), "false", "second topic group should start collapsed");
assert.equal(
  getAttr(collapsedTrigger, "aria-controls"),
  undefined,
  "collapsed topic trigger must omit aria-controls to avoid dangling IDREF",
);

// 2. StudyDesk: aria-expanded and guarded aria-controls on flashcard answer disclosure (WCAG 4.1.2)
const studyDeskHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    study: {
      items: [
        {
          id: "card-1",
          kind: "card",
          title: "What is first-order elimination?",
          body: "A constant fraction of drug is eliminated per unit time.",
          updatedAt: 1,
        },
      ],
      itemsById: new Map(),
      ready: true,
      retryableError: false,
      status: "",
      save: () => true,
      saveMany: () => true,
      patch: () => true,
      remove: () => true,
      retry: () => {},
      syncRevision: 0,
    },
  }),
);

const revealButtonMatch = /<button\b[^>]*>Reveal answer<\/button>/.exec(studyDeskHtml);
assert.ok(revealButtonMatch, "StudyDesk must render Reveal answer button for due card");
const revealButtonTag = revealButtonMatch[0];
assert.equal(
  getAttr(revealButtonTag, "aria-expanded"),
  "false",
  "unrevealed flashcard button must have aria-expanded=\"false\"",
);
assert.equal(
  getAttr(revealButtonTag, "aria-controls"),
  undefined,
  "unrevealed flashcard button must omit aria-controls when answer panel is unmounted",
);

const studyDeskSource = read("components/finals/StudyDesk.tsx");
assert.match(
  studyDeskSource,
  /aria-expanded=\{isRevealed\}[\s\S]*aria-controls=\{isRevealed \? answerId : undefined\}/,
  "StudyDesk Reveal answer button must toggle aria-expanded and guard aria-controls on isRevealed",
);
assert.match(
  studyDeskSource,
  /\{isRevealed && \(\s*<div id=\{answerId\}>/,
  "StudyDesk must wrap the revealed answer block in <div id={answerId}>",
);

// 3. QuestionReportAdmin: aria-expanded and guarded aria-controls on inspect toggle (WCAG 4.1.2)
const reportAdminSource = read("components/finals/QuestionReportAdmin.tsx");
assert.match(
  reportAdminSource,
  /\buseId\b/,
  "QuestionReportAdmin must import and use useId for stable detail panel IDs",
);
assert.match(
  reportAdminSource,
  /\{detail && <div id=\{detailId\}>/,
  "QuestionReportAdmin must attach id={detailId} to the conditional detail container",
);
assert.match(
  reportAdminSource,
  /aria-expanded=\{Boolean\(detail\)\}[\s\S]*aria-controls=\{detail \? detailId : undefined\}/,
  "QuestionReportAdmin Inspect question button must toggle aria-expanded and guard aria-controls on Boolean(detail)",
);

// 4. PremadePicker: contiguous visible label in radio accessible names (WCAG 2.5.3)
const premadeHtml = renderToStaticMarkup(
  React.createElement(PremadePicker, {
    course: "pharmacokinetics",
    name: "version",
    value: "V1",
    onSelect: () => {},
    documents: [],
    versions: ["V1", "V2", "V3", "V6", "V7", "V8"],
    details: {
      V1: { total: 50, written: 0 },
      V2: { total: 50, written: 0 },
      V3: { total: 50, written: 0 },
      V6: { total: 60, written: 5 },
      V7: { total: 60, written: 5 },
      V8: { total: 60, written: 5 },
    },
    activity: [
      { id: "a-v2", version: "V2", submittedAt: 1760000000000 },
      { id: "a-v3", version: "V3", submittedAt: null },
      { id: "a-v7", version: "V7", submittedAt: 1760000100000 },
      { id: "a-v8", version: "V8", submittedAt: null },
    ],
  }),
);

const versionCards = Array.from(
  premadeHtml.matchAll(/<label\b[^>]*class="version-card"[^>]*>([\s\S]*?)<\/label>/g),
);
assert.equal(versionCards.length, 6, "expected 6 rendered version cards (3 practice + 3 mock)");

const expectedCards = [
  {
    version: "V1",
    visible: "V1",
    ariaLabel: "Practice exam V1 · 50 questions",
    title: "50 questions",
  },
  {
    version: "V2",
    visible: "V2 Done",
    ariaLabel: "Practice exam V2 Done · 50 questions",
    title: "50 questions · Done",
  },
  {
    version: "V3",
    visible: "V3 Saved",
    ariaLabel: "Practice exam V3 Saved · 50 questions",
    title: "50 questions · Saved",
  },
  {
    version: "V6",
    visible: "V1",
    ariaLabel: "Mock exam V1 · 60 questions · 5 written",
    title: "60 questions · 5 written",
  },
  {
    version: "V7",
    visible: "V2 Done",
    ariaLabel: "Mock exam V2 Done · 60 questions · 5 written",
    title: "60 questions · 5 written · Done",
  },
  {
    version: "V8",
    visible: "V3 Saved",
    ariaLabel: "Mock exam V3 Saved · 60 questions · 5 written",
    title: "60 questions · 5 written · Saved",
  },
];

for (let i = 0; i < expectedCards.length; i += 1) {
  const [fullLabel, innerHtml] = versionCards[i];
  const expected = expectedCards[i];
  const labelOpenTag = fullLabel.slice(0, fullLabel.indexOf(">") + 1);
  const radioMatch = /<input\b[^>]*type="radio"[^>]*>/.exec(innerHtml);
  assert.ok(radioMatch, `expected radio input inside card ${expected.version}`);
  const radioTag = radioMatch[0];
  const ariaLabel = getAttr(radioTag, "aria-label");
  const title = getAttr(labelOpenTag, "title");
  const visibleText = stripTags(innerHtml);

  assert.equal(visibleText, expected.visible, `visible label mismatch for ${expected.version}`);
  assert.equal(ariaLabel, expected.ariaLabel, `aria-label mismatch for ${expected.version}`);
  assert.equal(title, expected.title, `title attribute must remain unchanged for ${expected.version}`);
  assert.ok(
    ariaLabel?.includes(visibleText),
    `aria-label "${ariaLabel}" must contain contiguous visible text "${visibleText}" (WCAG 2.5.3)`,
  );
  assert.ok(
    !ariaLabel?.includes("  "),
    `aria-label "${ariaLabel}" must not contain extra spaces`,
  );
  assert.ok(
    !innerHtml.includes("sr-only"),
    `version-card ${expected.version} must not add .sr-only spans`,
  );
}

// Also verify V1 Done and V1 Saved explicitly on practice V1
for (const [status, submittedAt] of [
  ["Done", 1760000000000],
  ["Saved", null],
] as const) {
  const singleHtml = renderToStaticMarkup(
    React.createElement(PremadePicker, {
      course: "pharmacokinetics",
      name: "version",
      value: "V1",
      onSelect: () => {},
      documents: [],
      versions: ["V1"],
      details: { V1: { total: 50, written: 0 } },
      activity: [{ id: "a-v1", version: "V1", submittedAt }],
    }),
  );
  const radioMatch = /<input\b[^>]*type="radio"[^>]*>/.exec(singleHtml);
  assert.ok(radioMatch, `expected radio for V1 ${status}`);
  const ariaLabel = getAttr(radioMatch[0], "aria-label");
  assert.equal(ariaLabel, `Practice exam V1 ${status} · 50 questions`);
  assert.ok(ariaLabel?.includes(`V1 ${status}`));
}

// 5. Bookshelf: clickable readiness links, reserved covers rows, no nested <a>, and SSR initialView
assert.equal(readCourseViewCookie("foo=bar; p2-finals-course-view=list; baz=1"), "list");
assert.equal(readCourseViewCookie("p2-finals-course-view=books"), "books");
assert.equal(readCourseViewCookie("p2-finals-course-view=invalid"), null);
assert.equal(readCourseViewCookie(null), null);
assert.equal(
  formatCourseViewCookie("list", true),
  "p2-finals-course-view=list; Path=/; Max-Age=31536000; SameSite=Lax; Secure",
);
assert.equal(
  formatCourseViewCookie("books", false),
  "p2-finals-course-view=books; Path=/; Max-Age=31536000; SameSite=Lax",
);

function assertNoNestedAnchors(html: string, label: string) {
  let depth = 0;
  for (const match of html.matchAll(/<(\/?)a\b/gi)) {
    if (match[1] === "/") {
      depth -= 1;
    } else {
      depth += 1;
      assert.equal(depth, 1, `${label} must not contain nested <a> elements`);
    }
  }
  assert.equal(depth, 0, `${label} must have balanced <a> elements`);
}

const sampleCourses = [
  { id: "pharmacy-practice-iii", title: "Pharmacy Practice III", code: "PHAR 7214", exams: 4, documents: 12, objectives: 20 },
  { id: "pharmacokinetics", title: "Pharmacokinetics", code: "PHAR 7834", exams: 3, documents: 9, objectives: 18 },
  { id: "pharmaceutical-biotechnology", title: "Pharmaceutical Biotechnology", exams: 2, documents: 8, objectives: 15 },
];
const sampleReadiness = {
  "pharmacy-practice-iii": { due: 6, latestPercent: 84, latestAttemptId: "att-1" },
  pharmacokinetics: { due: 0, latestPercent: 88, latestAttemptId: "att-2" },
};

const coversHtml = renderToStaticMarkup(
  React.createElement(Bookshelf, {
    courses: sampleCourses,
    signedIn: true,
    resume: null,
    recent: null,
    readiness: sampleReadiness,
    initialView: "books",
  }),
);
assert.ok(coversHtml.includes('class="book-shelf"'), "covers SSR must render .book-shelf");
assertNoNestedAnchors(coversHtml, "Bookshelf covers view");
assert.ok(
  coversHtml.includes('href="/courses/pharmacy-practice-iii?view=review"'),
  "due count in covers view must link to ?view=review",
);
assert.ok(
  coversHtml.includes('href="/courses/pharmacy-practice-iii?view=review&amp;section=history"'),
  "latest score in covers view must link to ?view=review&section=history",
);
assert.ok(
  coversHtml.includes('href="/courses/pharmacokinetics?view=review&amp;section=history"'),
  "score-only course must link to ?view=review&section=history",
);
assert.equal(
  Array.from(coversHtml.matchAll(/class="book-readiness"/g)).length,
  sampleCourses.length,
  "every course card in covers view must reserve a .book-readiness row",
);
assert.ok(
  coversHtml.includes("No reviews due"),
  "inactive course in covers view must display quiet No reviews due text",
);
assert.ok(
  coversHtml.includes('<p class="today-study-label">Today&#x27;s study</p>'),
  "Today's study label must use sentence case",
);
assert.ok(
  coversHtml.includes('class="button primary today-study-action"'),
  "Today's study CTA must stay primary when no unfinished attempt exists",
);

const guestSsrHtml = renderToStaticMarkup(
  React.createElement(Bookshelf, {
    courses: sampleCourses,
    signedIn: false,
    resume: null,
    recent: null,
    readiness: {},
    readinessKnown: false,
    initialView: "books",
  }),
);
assert.equal(
  guestSsrHtml.includes('class="book-readiness"'),
  false,
  "guest SSR with readinessKnown=false must not render empty .book-readiness rows",
);
assert.equal(
  guestSsrHtml.includes("—"),
  false,
  "guest SSR with readinessKnown=false must not render stray em-dash placeholders",
);

const resumeCoversHtml = renderToStaticMarkup(
  React.createElement(Bookshelf, {
    courses: sampleCourses,
    signedIn: true,
    resume: {
      course: "pharmacy-practice-iii",
      attempt: {
        id: "att-resume",
        version: null,
        kind: "drill",
        title: "Calculation drill",
        mode: "study",
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        deadline: null,
        submittedAt: null,
        score: null,
        answered: 1,
        total: 5,
      },
      serverTime: 1_700_000_000_000,
    },
    recent: null,
    readiness: sampleReadiness,
    initialView: "books",
  }),
);
assert.ok(
  resumeCoversHtml.includes('class="button primary resume-action"'),
  "Continue studying card must render the primary Resume CTA",
);
assert.ok(
  resumeCoversHtml.includes('class="button secondary today-study-action"'),
  "Today's study CTA must demote to .button.secondary when Continue studying is visible",
);

const listHtml = renderToStaticMarkup(
  React.createElement(Bookshelf, {
    courses: sampleCourses,
    signedIn: true,
    resume: null,
    recent: null,
    readiness: sampleReadiness,
    initialView: "list",
  }),
);
assert.ok(listHtml.includes('class="book-list"'), "list SSR with initialView='list' must render .book-list");
assert.ok(!listHtml.includes('class="book-shelf"'), "list SSR must not render .book-shelf");
assertNoNestedAnchors(listHtml, "Bookshelf list view");
assert.ok(
  listHtml.includes('href="/courses/pharmacy-practice-iii?view=review"'),
  "due count in list view must link to ?view=review",
);
assert.ok(
  listHtml.includes('href="/courses/pharmacy-practice-iii?view=review&amp;section=history"'),
  "latest score in list view must link to ?view=review&section=history",
);

// 5b. StudyDesk, MistakeNoteControls & Exam: align visible labels with native accessible names (WCAG 2.5.3 / G211)
const mistakeNoteControlsSource = read("components/finals/MistakeNoteControls.tsx");
const myNoteFieldMatches = [
  ...studyDeskSource.matchAll(
    /<label\b[^>]*className=\{(?:styles|noteStyles)\.noteField\}[^>]*>[\s\S]*?My note[\s\S]*?<textarea\b([\s\S]*?)\/>[\s\S]*?<\/label>/g,
  ),
  ...mistakeNoteControlsSource.matchAll(
    /<label\b[^>]*className=\{styles\.noteField\}[^>]*>[\s\S]*?My note[\s\S]*?<textarea\b([\s\S]*?)\/>[\s\S]*?<\/label>/g,
  ),
];
assert.ok(
  myNoteFieldMatches.length >= 2,
  `expected at least 2 "My note" textarea labels across StudyDesk.tsx and MistakeNoteControls.tsx, found ${myNoteFieldMatches.length}`,
);
for (const [, textareaAttrs] of myNoteFieldMatches) {
  assert.doesNotMatch(
    textareaAttrs,
    /\baria-label\s*=/,
    'StudyDesk/MistakeNoteControls "My note" <textarea> must omit aria-label so the wrapping <label> supplies its accessible name',
  );
}
for (const [label, src] of [
  ["StudyDesk.tsx", studyDeskSource],
  ["MistakeNoteControls.tsx", mistakeNoteControlsSource],
] as const) {
  assert.doesNotMatch(
    src,
    /aria-label=["']Edit mistake note["']/,
    `${label} must not override "My note" with aria-label="Edit mistake note"`,
  );
}

const examSource = read("components/finals/Exam.tsx");
const shortcutToggleMatch =
  /<button\b[^>]*className=\{styles\.shortcutToggle\}[\s\S]*?<\/button>/.exec(examSource);
assert.ok(shortcutToggleMatch, "Exam.tsx must render .shortcutToggle button");
const shortcutToggleMarkup = shortcutToggleMatch[0];
assert.match(
  shortcutToggleMarkup,
  /aria-pressed=\{shortcutsEnabled\}/,
  "Exam.tsx .shortcutToggle must preserve aria-pressed={shortcutsEnabled}",
);
assert.match(
  shortcutToggleMarkup,
  /\btitle=\{/,
  "Exam.tsx .shortcutToggle must preserve its descriptive title attribute",
);
assert.match(
  shortcutToggleMarkup,
  />Shortcuts</,
  'Exam.tsx .shortcutToggle must render visible "Shortcuts" label',
);
assert.doesNotMatch(
  shortcutToggleMarkup,
  /\baria-hidden\b/,
  "Exam.tsx .shortcutToggle must omit aria-hidden state text children",
);
assert.doesNotMatch(
  shortcutToggleMarkup,
  /shortcutsEnabled\s*\?\s*["']On["']\s*:\s*["']Off["']/,
  'Exam.tsx .shortcutToggle must not render duplicate "On"/"Off" text',
);
assert.match(
  examSource,
  /className=\{styles\.shortcutHint\}[\s\S]*?formatExamShortcutHint\(/,
  "Exam.tsx must keep the adjacent .shortcutHint guidance intact",
);

const examCssSource = read("components/finals/Exam.module.css");
assert.match(
  examCssSource,
  /\.shortcutToggle\s*\{[\s\S]*?min-height:\s*var\(--target-min,\s*2\.75rem\)/,
  "Exam.module.css .shortcutToggle must retain min-height: var(--target-min, 2.75rem)",
);
assert.match(
  examCssSource,
  /\.shortcutToggle\[aria-pressed="true"\]\s*\{[\s\S]*?background:\s*var\(--accent-tint\)/,
  'Exam.module.css .shortcutToggle[aria-pressed="true"] must apply pressed accent background token',
);

// 5. ScrollRegion primitive and retrofitted scrollable containers (WCAG 2.1.1 / 2.4.7 / 4.1.2)
{
  const divRegionHtml = renderToStaticMarkup(
    React.createElement(
      ScrollRegion,
      { role: "region", "aria-label": "Sample pane", className: "sample-pane" },
      "Scrollable content",
    ),
  );
  const divOpenTag = divRegionHtml.slice(0, divRegionHtml.indexOf(">") + 1);
  assert.ok(divOpenTag.startsWith("<div "), "ScrollRegion defaults to <div>");
  assert.equal(getAttr(divOpenTag, "tabindex"), "0", "ScrollRegion div must enforce tabIndex=0");
  assert.equal(getAttr(divOpenTag, "role"), "region");
  assert.equal(getAttr(divOpenTag, "aria-label"), "Sample pane");
  assert.ok(
    divOpenTag.includes("data-scroll-region"),
    "ScrollRegion div must expose data-scroll-region attribute",
  );

  const preRegionHtml = renderToStaticMarkup(
    React.createElement(
      ScrollRegion,
      { as: "pre", role: "group", "aria-label": "Sample code" },
      "const x = 1;",
    ),
  );
  const preOpenTag = preRegionHtml.slice(0, preRegionHtml.indexOf(">") + 1);
  assert.ok(preOpenTag.startsWith("<pre "), "ScrollRegion as=\"pre\" must render <pre>");
  assert.equal(getAttr(preOpenTag, "tabindex"), "0", "ScrollRegion pre must enforce tabIndex=0");
  assert.equal(getAttr(preOpenTag, "role"), "group");
  assert.equal(getAttr(preOpenTag, "aria-label"), "Sample code");
  assert.ok(
    preOpenTag.includes("data-scroll-region"),
    "ScrollRegion pre must expose data-scroll-region attribute",
  );

  // NativeModalDialog (app and chat variants)
  for (const [variant, bodyClass] of [
    ["app", "app-dialog-body"],
    ["chat", "chat-dialog-body"],
  ] as const) {
    const Modal = NativeModalDialog as React.ComponentType<
      Omit<React.ComponentProps<typeof NativeModalDialog>, "children">
    >;
    const dialogHtml = renderToStaticMarkup(
      React.createElement(
        Modal,
        {
          open: true,
          title: "Earlier conversation summary",
          variant,
          onClose: () => {},
        },
        React.createElement("p", null, "Long summary text"),
      ),
    );
    const titleMatch = /<h2\b[^>]*id="([^"]+)"[^>]*>/.exec(dialogHtml);
    assert.ok(titleMatch, `NativeModalDialog (${variant}) must render <h2 id="...">`);
    const titleId = titleMatch[1];
    const bodyMatch = new RegExp(`<div\\b[^>]*class="${bodyClass}"[^>]*>`).exec(dialogHtml);
    assert.ok(bodyMatch, `NativeModalDialog (${variant}) must render .${bodyClass}`);
    const bodyTag = bodyMatch[0];
    assert.equal(getAttr(bodyTag, "tabindex"), "0", `.${bodyClass} must have tabindex="0"`);
    assert.equal(getAttr(bodyTag, "role"), "region", `.${bodyClass} must have role="region"`);
    assert.equal(
      getAttr(bodyTag, "aria-labelledby"),
      titleId,
      `.${bodyClass} must be labelled by modal heading id`,
    );
    assert.ok(
      bodyTag.includes("data-scroll-region"),
      `.${bodyClass} must carry data-scroll-region`,
    );
  }

  // CitationDrawer .stage
  const drawerHtml = renderToStaticMarkup(
    React.createElement(CitationDrawer, {
      activeCitation: {
        course: "pharmacokinetics",
        documentId: "pk-lecture-1",
        page: 1,
        label: "Lecture 1 · p. 1",
      },
      currentPage: 1,
      openNonce: 1,
      isDesktop: false,
      drawerWidthPct: 45,
      onPageChange: () => {},
      onDrawerWidthChange: () => {},
      onClose: () => {},
    }),
  );
  const stageMatch = /<div\b[^>]*class="stage"[^>]*>/.exec(drawerHtml);
  assert.ok(stageMatch, "CitationDrawer must render .stage container");
  const stageTag = stageMatch[0];
  assert.equal(getAttr(stageTag, "tabindex"), "0", "CitationDrawer .stage must have tabindex=\"0\"");
  assert.equal(getAttr(stageTag, "role"), "region", "CitationDrawer .stage must have role=\"region\"");
  assert.equal(
    getAttr(stageTag, "aria-label"),
    "Document viewer",
    "CitationDrawer .stage must have aria-label=\"Document viewer\"",
  );
  assert.ok(
    stageTag.includes("data-scroll-region"),
    "CitationDrawer .stage must carry data-scroll-region",
  );

  // LabValuesDrawer .body
  const labDrawerHtml = renderToStaticMarkup(
    React.createElement(LabValuesDrawer, {
      open: true,
      drawerId: "lab-drawer-a11y",
      onClose: () => {},
    }),
  );
  const labBodyMatch = /<div\b[^>]*class="body"[^>]*>/.exec(labDrawerHtml);
  assert.ok(labBodyMatch, "LabValuesDrawer must render .body container");
  const labBodyTag = labBodyMatch[0];
  assert.equal(getAttr(labBodyTag, "tabindex"), "0", 'LabValuesDrawer .body must have tabindex="0"');
  assert.equal(getAttr(labBodyTag, "role"), "region", 'LabValuesDrawer .body must have role="region"');
  assert.equal(
    getAttr(labBodyTag, "aria-label"),
    "Lab reference values",
    'LabValuesDrawer .body must have aria-label="Lab reference values"',
  );
  assert.ok(
    labBodyTag.includes("data-scroll-region"),
    "LabValuesDrawer .body must carry data-scroll-region",
  );

  // ChatMarkdown: fenced code block (<pre>) and markdown table wrapper
  const markdownHtml = renderToStaticMarkup(
    React.createElement(ChatMarkdown, {
      text: [
        "```ts",
        "const clearance = dose / auc;",
        "```",
        "",
        "| Parameter | Formula | Units |",
        "| --- | --- | --- |",
        "| Clearance | Dose / AUC | L/h |",
      ].join("\n"),
      highlight: false,
      className: "chat-markdown",
    }),
  );
  const codePreMatch = /<div class="chat-code">[\s\S]*?(<pre\b[^>]*>)/.exec(markdownHtml);
  assert.ok(codePreMatch, "ChatMarkdown must render <pre> inside .chat-code");
  const codePreTag = codePreMatch[1];
  assert.equal(getAttr(codePreTag, "tabindex"), "0", "ChatMarkdown <pre> must have tabindex=\"0\"");
  assert.equal(getAttr(codePreTag, "role"), "group", "ChatMarkdown <pre> must have role=\"group\"");
  assert.ok(getAttr(codePreTag, "aria-label"), "ChatMarkdown <pre> must have an accessible label");
  assert.ok(
    codePreTag.includes("data-scroll-region"),
    "ChatMarkdown <pre> must carry data-scroll-region",
  );

  const tableWrapMatch = /(<div\b[^>]*class="chat-markdown-table"[^>]*>)\s*<table>/.exec(markdownHtml);
  assert.ok(tableWrapMatch, "ChatMarkdown must wrap <table> in .chat-markdown-table ScrollRegion");
  const tableWrapTag = tableWrapMatch[1];
  assert.equal(getAttr(tableWrapTag, "tabindex"), "0", "ChatMarkdown table wrapper must have tabindex=\"0\"");
  assert.equal(getAttr(tableWrapTag, "role"), "group", "ChatMarkdown table wrapper must have role=\"group\"");
  assert.ok(getAttr(tableWrapTag, "aria-label"), "ChatMarkdown table wrapper must have an accessible label");
  assert.ok(
    tableWrapTag.includes("data-scroll-region"),
    "ChatMarkdown table wrapper must carry data-scroll-region",
  );

  // CSS & source invariants for inset focus-visible, table semantics, ChatMessageList, and ChatDesk
  const globalsCss = read("app/globals.css");
  assert.match(
    globalsCss,
    /\[data-scroll-region\]:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/,
    "app/globals.css must apply inset focus-visible outline-offset: -2px to [data-scroll-region]",
  );

  const chatCss = read("components/chat/chat.css");
  assert.match(
    chatCss,
    /\.chat-markdown-table\s*\{[^}]*overflow-x:\s*auto;/,
    "components/chat/chat.css must set overflow-x: auto on .chat-markdown-table",
  );
  const tableRuleMatch = /\.chat-markdown table\s*\{([^}]*)\}/.exec(chatCss);
  assert.ok(tableRuleMatch, "components/chat/chat.css must define .chat-markdown table rule");
  assert.doesNotMatch(
    tableRuleMatch[1],
    /\bdisplay\s*:\s*block\b/,
    ".chat-markdown table must not set display: block (preserves Safari VoiceOver table semantics)",
  );

  const chatMessageListSource = read("components/chat/ChatMessageList.tsx");
  assert.match(
    chatMessageListSource,
    /<ScrollRegion[\s\S]*?className="chat-thinking-trace"[\s\S]*?role="group"[\s\S]*?aria-label="[^"]+"/,
    "ChatMessageList must render .chat-thinking-trace with ScrollRegion role=\"group\" and aria-label",
  );
  assert.match(
    chatMessageListSource,
    /<ScrollRegion[\s\S]*?className="chat-scroll-region"[\s\S]*?role="region"[\s\S]*?aria-label="[^"]+"/,
    "ChatMessageList must render .chat-scroll-region with ScrollRegion role=\"region\" and aria-label",
  );

  const chatDeskSource = read("components/chat/ChatDesk.tsx");
  assert.match(
    chatDeskSource,
    /<ScrollRegion[\s\S]*?className="chat-study-context"[\s\S]*?role="region"[\s\S]*?aria-label="[^"]+"/,
    "ChatDesk must render .chat-study-context with ScrollRegion role=\"region\" and aria-label",
  );
}

// 5. Chat lucide-react decorative icon guardrail (WCAG 1.1.1 / F38)
type IconViolation = {
  file: string;
  line: number;
  icon: string;
};

function getJsxAttribute(
  attributes: ts.JsxAttributes,
  name: string,
): ts.JsxAttribute | undefined {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop;
    }
  }
  return undefined;
}

function getStaticStringValue(attr: ts.JsxAttribute): string | undefined {
  if (!attr.initializer) return undefined;
  if (ts.isStringLiteral(attr.initializer)) {
    return attr.initializer.text;
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return expr.text;
    }
  }
  return undefined;
}

function isAriaHiddenTrue(attributes: ts.JsxAttributes): boolean {
  const attr = getJsxAttribute(attributes, "aria-hidden");
  if (!attr) return false;
  if (!attr.initializer) return true;
  if (ts.isStringLiteral(attr.initializer)) {
    return attr.initializer.text === "true";
  }
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = attr.initializer.expression;
    if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return expr.text === "true";
    }
  }
  return false;
}

function hasNonEmptyAccessibleLabel(attributes: ts.JsxAttributes): boolean {
  for (const name of ["aria-label", "aria-labelledby"] as const) {
    const attr = getJsxAttribute(attributes, name);
    if (!attr || !attr.initializer) continue;
    if (ts.isStringLiteral(attr.initializer)) {
      if (attr.initializer.text.trim().length > 0) return true;
      continue;
    }
    if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      const expr = attr.initializer.expression;
      if (
        expr.kind === ts.SyntaxKind.UndefinedKeyword ||
        expr.kind === ts.SyntaxKind.NullKeyword ||
        expr.kind === ts.SyntaxKind.FalseKeyword
      ) {
        continue;
      }
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
        if (expr.text.trim().length > 0) return true;
        continue;
      }
      return true;
    }
  }
  return false;
}

function hasInformativeIconLabel(attributes: ts.JsxAttributes): boolean {
  const roleAttr = getJsxAttribute(attributes, "role");
  if (!roleAttr || getStaticStringValue(roleAttr) !== "img") {
    return false;
  }
  return hasNonEmptyAccessibleLabel(attributes);
}

function findUnhiddenLucideIconsInSource(
  relPath: string,
  sourceText: string,
): IconViolation[] {
  const scriptKind = relPath.endsWith(".jsx") ? ts.ScriptKind.JSX : ts.ScriptKind.TSX;
  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  const namedIcons = new Set<string>();
  const namespaceImports = new Set<string>();

  for (const stmt of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      stmt.moduleSpecifier.text !== "lucide-react"
    ) {
      continue;
    }
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly || !clause.namedBindings) continue;
    if (ts.isNamedImports(clause.namedBindings)) {
      for (const spec of clause.namedBindings.elements) {
        if (!spec.isTypeOnly) {
          namedIcons.add(spec.name.text);
        }
      }
    } else if (ts.isNamespaceImport(clause.namedBindings)) {
      namespaceImports.add(clause.namedBindings.name.text);
    }
  }

  if (namedIcons.size === 0 && namespaceImports.size === 0) {
    return [];
  }

  const violations: IconViolation[] = [];

  function matchIconName(tagName: ts.JsxTagNameExpression): string | undefined {
    if (ts.isIdentifier(tagName) && namedIcons.has(tagName.text)) {
      return tagName.text;
    }
    if (
      ts.isPropertyAccessExpression(tagName) &&
      ts.isIdentifier(tagName.expression) &&
      namespaceImports.has(tagName.expression.text)
    ) {
      return tagName.getText(sourceFile);
    }
    return undefined;
  }

  function checkElement(
    element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
    hiddenByAncestor: boolean,
  ): void {
    const iconName = matchIconName(element.tagName);
    if (!iconName) return;
    if (
      hiddenByAncestor ||
      isAriaHiddenTrue(element.attributes) ||
      hasInformativeIconLabel(element.attributes)
    ) {
      return;
    }
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      element.getStart(sourceFile),
    );
    violations.push({
      file: relPath,
      line: line + 1,
      icon: iconName,
    });
  }

  function visit(node: ts.Node, hiddenByAncestor: boolean): void {
    if (ts.isJsxSelfClosingElement(node)) {
      checkElement(node, hiddenByAncestor);
      ts.forEachChild(node, (child) => visit(child, hiddenByAncestor));
      return;
    }
    if (ts.isJsxElement(node)) {
      checkElement(node.openingElement, hiddenByAncestor);
      const nextHidden =
        hiddenByAncestor || isAriaHiddenTrue(node.openingElement.attributes);
      ts.forEachChild(node.openingElement, (child) =>
        visit(child, hiddenByAncestor),
      );
      for (const child of node.children) {
        visit(child, nextHidden);
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, hiddenByAncestor));
  }

  visit(sourceFile, false);
  return violations;
}

function collectJsxFiles(relDir: string): string[] {
  const absDir = path.join(root, relDir);
  const files: string[] = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectJsxFiles(childRel));
    } else if (entry.name.endsWith(".tsx") || entry.name.endsWith(".jsx")) {
      files.push(childRel);
    }
  }
  return files.sort();
}

// Self-check the static guardrail against positive and negative fixtures
{
  const fixtureViolations = findUnhiddenLucideIconsInSource(
    "components/chat/__fixture__.tsx",
    [
      'import { Check, Image as ImageIcon, Pin, X } from "lucide-react";',
      "export function Fixture({ selected }: { selected: boolean }) {",
      "  return (",
      "    <div>",
      '      <X size={16} aria-hidden="true" />',
      '      <span aria-hidden="true">{selected ? <Check size={15} /> : null}</span>',
      '      <Pin size={13} role="img" aria-label="Pinned" />',
      "      <X size={16} />",
      '      <ImageIcon size={14} aria-hidden="false" />',
      "    </div>",
      "  );",
      "}",
    ].join("\n"),
  );
  assert.deepEqual(
    fixtureViolations,
    [
      { file: "components/chat/__fixture__.tsx", line: 8, icon: "X" },
      { file: "components/chat/__fixture__.tsx", line: 9, icon: "ImageIcon" },
    ],
    "static lucide-react guardrail must allow hidden/ancestor-hidden/informative icons and flag unhidden ones",
  );
}

const chatIconViolations = collectJsxFiles("components/chat").flatMap((relPath) =>
  findUnhiddenLucideIconsInSource(relPath, read(relPath)),
);

assert.equal(
  chatIconViolations.length,
  0,
  [
    "Found lucide-react icons in components/chat/ without aria-hidden=\"true\", a hidden ancestor, or role=\"img\" + aria-label (WCAG 1.1.1 / F38):",
    ...chatIconViolations.map((v) => `  - ${v.file}:${v.line} <${v.icon}>`),
  ].join("\n"),
);

// 5c. Anchored popover triggers expose aria-controls matching popoverTarget (WCAG 4.1.2)
const popoverConsumerFiles = [
  "components/finals/Shell.tsx",
  "components/finals/Materials.tsx",
  "components/finals/Appearance.tsx",
  "components/finals/Bookshelf.tsx",
  "components/finals/SavedExamActions.tsx",
  "components/chat/ComposerPlusMenu.tsx",
  "components/chat/ModelThinkingPicker.tsx",
  "components/chat/ChatComposer.tsx",
];

for (const relPath of popoverConsumerFiles) {
  const source = read(relPath);
  const targetMatches = Array.from(source.matchAll(/popoverTarget=\{([^}]+)\}/g));
  assert.ok(targetMatches.length > 0, `${relPath} should declare at least one popoverTarget`);
  for (const match of targetMatches) {
    const idExpr = match[1].trim();
    assert.ok(
      source.includes(`aria-controls={${idExpr}}`),
      `${relPath} trigger with popoverTarget={${idExpr}} must expose aria-controls={${idExpr}}`,
    );
  }
}
// 6. Home page heading order: <h1> inside <main> before GuestMerge and Bookshelf, no duplicate <h1> in Bookshelf (WCAG 1.3.1)
const homePageSource = read("app/page.tsx");
const homeMainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/.exec(homePageSource);
assert.ok(homeMainMatch, "app/page.tsx must render a <main> landmark");
const homeMainBody = homeMainMatch[1];
const homeH1Index = homeMainBody.indexOf('<h1 className="sr-only">Study library</h1>');
const authOutageIndex = homeMainBody.indexOf("<AuthOutageNotice");
const guestMergeIndex = homeMainBody.indexOf("<GuestMerge");
const bookshelfIndex = homeMainBody.indexOf("<Bookshelf");
assert.ok(homeH1Index >= 0, 'app/page.tsx must render <h1 className="sr-only">Study library</h1> inside <main>');
assert.ok(
  authOutageIndex > homeH1Index && guestMergeIndex > homeH1Index && bookshelfIndex > homeH1Index,
  "app/page.tsx must render <h1> before AuthOutageNotice, GuestMerge, and Bookshelf",
);

const bookshelfSource = read("components/finals/Bookshelf.tsx");
assert.doesNotMatch(
  bookshelfSource,
  /<h1\b/,
  "Bookshelf.tsx must not render a duplicate <h1>",
);

// 7. GuestMerge: flat live regions without nested aria-live/role="status" inside role="alert" or role="status" banners (WCAG 4.1.2)
const guestMergeSource = read("components/finals/GuestMerge.tsx");
const importSectionMatch = /<section\b[^>]*className="import-status"[^>]*>([\s\S]*?)<\/section>/.exec(
  guestMergeSource,
);
assert.ok(importSectionMatch, 'GuestMerge.tsx must render <section className="import-status">');
const importSectionOpenTag = importSectionMatch[0].slice(0, importSectionMatch[0].indexOf(">") + 1);
assert.doesNotMatch(
  importSectionOpenTag,
  /\baria-live=/,
  'GuestMerge.tsx outer <section className="import-status"> must not set aria-live',
);
const importSectionBody = importSectionMatch[1];
const alertBannerMatch = /<div\b[^>]*className="import-error-banner"[^>]*>([\s\S]*?)<\/div>\s*\)/.exec(
  importSectionBody,
);
assert.ok(alertBannerMatch, "GuestMerge.tsx must render .import-error-banner in the error branch");
const alertBannerOpenTag = alertBannerMatch[0].slice(0, alertBannerMatch[0].indexOf(">") + 1);
assert.match(
  alertBannerOpenTag,
  /\brole="alert"/,
  'GuestMerge.tsx .import-error-banner must retain role="alert"',
);
assert.doesNotMatch(
  alertBannerMatch[1],
  /\b(?:role="(?:status|alert)"|aria-live=)/,
  'GuestMerge.tsx role="alert" error banner must not nest role="status", role="alert", or aria-live',
);
assert.match(
  alertBannerMatch[1],
  /<p className="import-partial-status">\{status\}<\/p>/,
  "GuestMerge.tsx partial status paragraph inside role=\"alert\" must omit role=\"status\"",
);
const noticeBannerMatch = /<div\b[^>]*className="import-error-banner import-notice-banner"[^>]*>([\s\S]*?)<\/div>\s*\)/.exec(
  importSectionBody,
);
assert.ok(noticeBannerMatch, "GuestMerge.tsx must render .import-notice-banner in the actionable notice branch");
const noticeBannerOpenTag = noticeBannerMatch[0].slice(0, noticeBannerMatch[0].indexOf(">") + 1);
assert.match(
  noticeBannerOpenTag,
  /\brole="status"/,
  'GuestMerge.tsx .import-notice-banner must expose role="status"',
);
assert.doesNotMatch(
  noticeBannerMatch[1],
  /\b(?:role="(?:status|alert)"|aria-live=)/,
  'GuestMerge.tsx role="status" notice banner must not nest role="status", role="alert", or aria-live',
);
assert.match(
  importSectionBody,
  /<p role="status">\{status\}<\/p>/,
  'GuestMerge.tsx plain status branch must keep <p role="status">{status}</p>',
);
assert.match(
  importSectionBody,
  /<p role="status">Syncing \{pending\} guest/,
  'GuestMerge.tsx syncing branch must keep <p role="status"> for polite syncing updates',
);

// 8. GuestAIExams: <h2> directly under course <h1> with no skipped heading level (WCAG 1.3.1)
const guestAiExamsSource = read("components/finals/GuestAIExams.tsx");
assert.match(
  guestAiExamsSource,
  /<h2 id="guest-ai-list-title">Saved AI exams &amp; drafts<\/h2>/,
  'GuestAIExams.tsx must render <h2 id="guest-ai-list-title">Saved AI exams &amp; drafts</h2>',
);
assert.doesNotMatch(
  guestAiExamsSource,
  /<h3\b[^>]*id="guest-ai-list-title"/,
  'GuestAIExams.tsx must not use <h3> for id="guest-ai-list-title"',
);

// 9. Exam: focus-mode pill uses .sr-only prefix instead of prohibited aria-label on generic <span> (WCAG 4.1.2)
const focusPillExamSource = read("components/finals/Exam.tsx");
const focusModePillMatch = /<span\b[^>]*className="meta-pill focus-mode-pill"[^>]*>([\s\S]*?)<\/span>\s*\n\s*<\/>/.exec(
  focusPillExamSource,
);
assert.ok(focusModePillMatch, 'Exam.tsx must render <span className="meta-pill focus-mode-pill"> in focus header');
const focusModePillOpenTag = focusModePillMatch[0].slice(0, focusModePillMatch[0].indexOf(">") + 1);
assert.doesNotMatch(
  focusModePillOpenTag,
  /\baria-label=/,
  'Exam.tsx generic <span className="meta-pill focus-mode-pill"> must not use prohibited aria-label',
);
assert.match(
  focusModePillMatch[1],
  /<span className="sr-only">\{FEEDBACK_FIELD_LABEL\}:\s*<\/span>\s*\{feedbackModeLabel\(attempt\.mode\)\}/,
  "Exam.tsx focus-mode pill must expose FEEDBACK_FIELD_LABEL in an .sr-only span before feedbackModeLabel(attempt.mode)",
);

// 10. WCAG 2.2 SC 2.5.8 target sizing (44px / 2.75rem) on chat disclosures and /signin guest link
const chatCss = read("components/chat/chat.css");

const quizRationaleSummaryMatch =
  /\.chat-quiz-rationale\s+summary\s*\{([^}]*)\}/.exec(chatCss);
assert.ok(
  quizRationaleSummaryMatch,
  "components/chat/chat.css must define a .chat-quiz-rationale summary rule",
);
const quizRationaleSummaryRule = quizRationaleSummaryMatch[1];
assert.match(
  quizRationaleSummaryRule,
  /min-height:\s*var\(--target-min,\s*2\.75rem\)/,
  ".chat-quiz-rationale summary must enforce min-height: var(--target-min, 2.75rem)",
);
assert.match(
  quizRationaleSummaryRule,
  /display:\s*flex\b/,
  ".chat-quiz-rationale summary must use block-level display: flex",
);
assert.doesNotMatch(
  quizRationaleSummaryRule,
  /display:\s*inline-flex\b/,
  ".chat-quiz-rationale summary must not use inline-flex",
);
assert.match(
  quizRationaleSummaryRule,
  /align-items:\s*center\b/,
  ".chat-quiz-rationale summary must align items center",
);
assert.match(
  quizRationaleSummaryRule,
  /cursor:\s*pointer\b/,
  ".chat-quiz-rationale summary must set cursor: pointer",
);
assert.match(
  chatCss,
  /\.chat-quiz-rationale\s+summary::before\s*\{[\s\S]*?\}/,
  ".chat-quiz-rationale summary must render a CSS disclosure chevron pseudo-element",
);
assert.match(
  chatCss,
  /\.chat-quiz-rationale\s+details\[open\]\s*>\s*summary::before\s*\{[\s\S]*?rotate\(/,
  ".chat-quiz-rationale open details must rotate the disclosure chevron",
);

const archiveTurnSummaryMatch =
  /\.chat-archive-turn\s+summary\s*\{([^}]*)\}/.exec(chatCss);
assert.ok(
  archiveTurnSummaryMatch,
  "components/chat/chat.css must define a .chat-archive-turn summary rule",
);
const archiveTurnSummaryRule = archiveTurnSummaryMatch[1];
assert.match(
  archiveTurnSummaryRule,
  /min-height:\s*var\(--target-min,\s*2\.75rem\)/,
  ".chat-archive-turn summary must enforce min-height: var(--target-min, 2.75rem)",
);
assert.match(
  archiveTurnSummaryRule,
  /display:\s*inline-flex\b/,
  ".chat-archive-turn summary must use display: inline-flex",
);
assert.match(
  archiveTurnSummaryRule,
  /align-items:\s*center\b/,
  ".chat-archive-turn summary must align items center",
);
assert.match(
  archiveTurnSummaryRule,
  /cursor:\s*pointer\b/,
  ".chat-archive-turn summary must set cursor: pointer",
);
assert.match(
  chatCss,
  /\.chat-archive-turn\s+details\s*\{[^}]*(?:margin|padding)/,
  ".chat-archive-turn details must add vertical spacing between consecutive citations",
);
assert.match(
  chatCss,
  /\.chat-archive-turn\s+summary::before\s*\{[\s\S]*?\}/,
  ".chat-archive-turn summary must render a CSS disclosure chevron pseudo-element",
);
assert.match(
  chatCss,
  /\.chat-archive-turn\s+details\[open\]\s*>\s*summary::before\s*\{[\s\S]*?rotate\(/,
  ".chat-archive-turn open details must rotate the disclosure chevron",
);

const workerSource = read("worker/index.ts");
assert.doesNotMatch(
  workerSource,
  /function loginForm\(/,
  "worker/index.ts must not render legacy inline loginForm HTML",
);
assert.doesNotMatch(
  workerSource,
  /#782c37\b/i,
  "worker/index.ts must not contain legacy #782c37 burgundy styling",
);

const signInPageSource = read("app/signin/page.tsx");
assert.match(
  signInPageSource,
  /safeRelativeReturnPath\(/,
  "app/signin/page.tsx must validate return_to with safeRelativeReturnPath",
);
assert.match(
  signInPageSource,
  /guestReturnPath\(/,
  "app/signin/page.tsx must filter guest escape links with guestReturnPath",
);

const signInFormSource = read("components/auth/SignInForm.tsx");
assert.match(
  signInFormSource,
  /role="alert"/,
  "SignInForm.tsx must render feedback inside a semantic role=\"alert\" region",
);
assert.match(
  signInFormSource,
  /<SiteHeader\s+signedIn=\{null\}\s*\/>/,
  "SignInForm.tsx must reuse SiteHeader with signedIn={null}",
);
assert.match(
  signInFormSource,
  /href=\{guestHref\}[^>]*className=\{styles\.guestLink\}/,
  "SignInForm.tsx must bind the guest return link to guestHref",
);
assert.doesNotMatch(
  signInFormSource,
  /role="tablist"|role="tab"|aria-selected=/,
  "SignInForm.tsx must not render incomplete tablist/tab ARIA roles on the mode switcher (WCAG 4.1.2)",
);
assert.match(
  signInFormSource,
  /pendingFocusHeadingRef[\s\S]*?headingRef\.current\?\.focus\(\)/,
  "SignInForm.tsx must transfer focus to the mode heading on unmounting mode transitions (WCAG 2.4.3)",
);

// SSR checks for SignInForm toggle semantics and heading tabindex (WCAG 4.1.2 / 2.4.3)
for (const mode of ["signin", "create", "reset", "recovery"] as const) {
  const signInHtml = renderToStaticMarkup(
    React.createElement(SignInForm, {
      initialMode: mode,
      initialEmail: "",
      initialError: null,
      initialStatus: null,
      initialTokenHash: "",
      returnTo: "/courses/phar3",
      guestHref: "/courses/phar3",
      guestLabel: "Continue as guest",
    }),
  );
  assert.doesNotMatch(
    signInHtml,
    /role="tablist"|role="tab"|aria-selected="/,
    `SignInForm (${mode}) SSR must not emit role="tablist", role="tab", or aria-selected`,
  );
  const headingMatch = /<h1\b[^>]*>/.exec(signInHtml);
  assert.ok(headingMatch, `SignInForm (${mode}) must render an <h1> heading`);
  assert.equal(
    getAttr(headingMatch[0], "tabindex"),
    "-1",
    `SignInForm (${mode}) <h1> must carry tabindex="-1" for programmatic focus`,
  );

  if (mode === "signin" || mode === "create") {
    const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/.exec(signInHtml);
    assert.ok(mainMatch, `SignInForm (${mode}) must render a <main> landmark`);
    const mainHtml = mainMatch[1];
    const groupMatch = /<div\b[^>]*role="group"[^>]*>/.exec(mainHtml);
    assert.ok(
      groupMatch,
      `SignInForm (${mode}) must render mode switcher with role="group"`,
    );
    assert.equal(
      getAttr(groupMatch[0], "aria-label"),
      "Authentication mode",
      `SignInForm (${mode}) mode switcher group must keep aria-label="Authentication mode"`,
    );
    const toggleButtons = Array.from(
      mainHtml.matchAll(/<button\b[^>]*aria-pressed="(true|false)"[^>]*>([^<]+)<\/button>/g),
    );
    assert.equal(
      toggleButtons.length,
      2,
      `SignInForm (${mode}) must render two native toggle buttons with aria-pressed`,
    );
    assert.equal(toggleButtons[0][2], "Sign in");
    assert.equal(toggleButtons[0][1], mode === "signin" ? "true" : "false");
    assert.equal(toggleButtons[1][2], "Create account");
    assert.equal(toggleButtons[1][1], mode === "create" ? "true" : "false");
  }
}

const signInCss = read("components/auth/SignInForm.module.css");
for (const selector of [
  ".segmentButton",
  ".inlineLink",
  ".input",
  ".submitButton",
  ".guestLink",
]) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ruleMatch = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(signInCss);
  assert.ok(ruleMatch, `SignInForm.module.css must define ${selector}`);
  assert.match(
    ruleMatch[1],
    /min-height:\s*var\(--target-min\)/,
    `SignInForm.module.css ${selector} must enforce min-height: var(--target-min) (44px)`,
  );
}

assert.match(
  signInCss,
  /\.segmentButton\[aria-pressed="true"\]\s*\{[^}]*border-color:\s*var\(--control-active-border\)/,
  'SignInForm.module.css must style .segmentButton[aria-pressed="true"] with border-color: var(--control-active-border) (WCAG 1.4.11)',
);
assert.match(
  signInCss,
  /\.heading:focus\s*\{[^}]*outline:\s*none/,
  "SignInForm.module.css must suppress default outline on programmatic .heading:focus",
);

console.log(
  "All finals disclosure ARIA, popover trigger, heading order, live region, exam badge, and 44px target size checks passed.",
);

// 10. WCAG 4.1.3: pre-mounted polite status live regions in Materials, ExamBuilderControls, and StudyDesk
const politeStatusSpanRe = /<span\b[^>]*role="status"[^>]*>([\s\S]*?)<\/span>/g;
function extractStatusRegions(html: string) {
  return Array.from(html.matchAll(politeStatusSpanRe), (match) => {
    const tag = match[0].slice(0, match[0].indexOf(">") + 1);
    return {
      tag,
      role: getAttr(tag, "role"),
      ariaLive: getAttr(tag, "aria-live"),
      ariaAtomic: getAttr(tag, "aria-atomic"),
      className: getAttr(tag, "class"),
      text: match[1].trim(),
    };
  });
}

// 10a. formatFilterStatusMessage produces polite singular, plural, and empty status messages
assert.equal(
  formatFilterStatusMessage({ count: 1, singular: "PDF", plural: "PDFs" }),
  "Showing 1 PDF.",
);
assert.equal(
  formatFilterStatusMessage({ count: 4, singular: "PDF", plural: "PDFs" }),
  "Showing 4 PDFs.",
);
assert.equal(
  formatFilterStatusMessage({
    count: 0,
    singular: "PDF",
    plural: "PDFs",
    emptyMessage: "No matching PDFs.",
  }),
  "No matching PDFs.",
);
assert.equal(
  formatFilterStatusMessage({
    count: 1,
    totalCount: 1,
    singular: "report",
    plural: "reports",
  }),
  "Showing 1 of 1 report.",
);
assert.equal(
  formatFilterStatusMessage({
    count: 2,
    totalCount: 5,
    singular: "report",
    plural: "reports",
  }),
  "Showing 2 of 5 reports.",
);
assert.equal(
  formatFilterStatusMessage({
    count: 0,
    totalCount: 0,
    singular: "report",
    plural: "reports",
    emptyMessage: "No question reports match the current filters.",
  }),
  "No question reports match the current filters.",
);

// 10b. Materials pre-mounts FilterStatusRegion (PDF filter) and persistent StatusAnnouncer (excerpts) empty on initial mount
const materialsHtml = renderToStaticMarkup(
  React.createElement(Materials, {
    course: "pharmacokinetics",
    documents: [
      {
        id: "doc-1",
        title: "Vancomycin Dosing Slides",
        group: "Lectures",
        kind: "slide",
        pages: 24,
      },
      {
        id: "doc-2",
        title: "Renal Clearance Handout",
        group: "Handouts",
        kind: "handout",
        pages: 8,
      },
    ],
  }),
);
const materialsStatusRegions = extractStatusRegions(materialsHtml);
assert.equal(
  materialsStatusRegions.length,
  2,
  "Materials must pre-mount both PDF FilterStatusRegion and course text StatusAnnouncer on initial render",
);
for (const region of materialsStatusRegions) {
  assert.equal(region.ariaLive, "polite");
  assert.equal(region.ariaAtomic, "true");
  assert.equal(region.className, "sr-only");
  assert.equal(region.text, "", "Materials live regions must be empty on initial mount");
}
const materialsSource = read("components/finals/Materials.tsx");
assert.doesNotMatch(
  materialsSource,
  /<p\s+className="sr-only"\s+role="status">/,
  "Materials must replace the conditional excerpt <p role=\"status\"> with a persistent StatusAnnouncer",
);

// 10b-ii. StudyMenu states: native mode anchors with live page sync, and Compare mode disabled links + note
{
  const studyDocs = [
    {
      id: "doc-1",
      title: "Vancomycin Dosing Slides",
      group: "Vancomycin",
      kind: "slide" as const,
      pages: 24,
    },
    {
      id: "doc-2",
      title: "Renal Clearance Handout",
      group: "Clearance",
      kind: "handout" as const,
      pages: 8,
    },
  ];

  const defaultMenuHtml = renderToStaticMarkup(
    React.createElement(StudyMenu, {
      course: "pharmacokinetics",
      doc: studyDocs[0],
      documents: studyDocs,
    }),
  );
  for (const mode of ["ask", "guide", "quiz", "cards", "teach"]) {
    assert.match(
      defaultMenuHtml,
      new RegExp(`href="/courses/pharmacokinetics\\?view=tutor&amp;document=doc-1&amp;mode=${mode}"`),
      `default StudyMenu must render native anchor href for mode=${mode}`,
    );
  }
  assert.doesNotMatch(
    defaultMenuHtml,
    /aria-disabled="true"/,
    "default StudyMenu must not disable mode links when compare is empty",
  );
  assert.match(defaultMenuHtml, />Open Tutor<\/button>/, "default StudyMenu submit button reads Open Tutor");
  assert.doesNotMatch(
    defaultMenuHtml,
    /Comparing two PDFs opens Compare mode\./,
    "default StudyMenu omits Compare mode note",
  );

  const pagedMenuHtml = renderToStaticMarkup(
    React.createElement(StudyMenu, {
      course: "pharmacokinetics",
      doc: studyDocs[0],
      documents: studyDocs,
      initialPage: "10",
    }),
  );
  for (const mode of ["ask", "guide", "quiz", "cards", "teach"]) {
    assert.match(
      pagedMenuHtml,
      new RegExp(`href="/courses/pharmacokinetics\\?view=tutor&amp;document=doc-1&amp;mode=${mode}&amp;page=10"`),
      `paged StudyMenu must sync valid page=10 into mode=${mode} href`,
    );
  }

  const outOfRangeMenuHtml = renderToStaticMarkup(
    React.createElement(StudyMenu, {
      course: "pharmacokinetics",
      doc: studyDocs[0],
      documents: studyDocs,
      initialPage: "999",
    }),
  );
  assert.doesNotMatch(
    outOfRangeMenuHtml,
    /&amp;page=999/,
    "StudyMenu must omit out-of-range page numbers from mode hrefs",
  );

  const compareMenuHtml = renderToStaticMarkup(
    React.createElement(StudyMenu, {
      course: "pharmacokinetics",
      doc: studyDocs[0],
      documents: studyDocs,
      initialCompare: "doc-2",
    }),
  );
  const disabledModeLinks = Array.from(
    compareMenuHtml.matchAll(/<a\b[^>]*aria-disabled="true"[^>]*>/g),
  );
  assert.equal(
    disabledModeLinks.length,
    5,
    "Compare mode StudyMenu must mark all five single-document mode links aria-disabled=\"true\"",
  );
  for (const [tag] of disabledModeLinks) {
    assert.equal(
      getAttr(tag, "href"),
      undefined,
      "disabled Compare mode links must omit href so they are non-interactive",
    );
    assert.equal(
      getAttr(tag, "role"),
      "link",
      "disabled Compare mode links must expose role=\"link\"",
    );
  }
  assert.match(
    compareMenuHtml,
    /Comparing two PDFs opens Compare mode\./,
    "Compare mode StudyMenu must render plain-language Compare mode note",
  );
  assert.match(
    compareMenuHtml,
    />Compare in Tutor<\/button>/,
    "Compare mode StudyMenu submit button must read Compare in Tutor",
  );

  const materialsCss = read("components/finals/Materials.module.css");
  assert.match(
    materialsCss,
    /\.studyNav\s*:global\(\.app-popover-item\)\s*\{[^}]*min-height:\s*var\(--target-min,\s*2\.75rem\)/,
    "StudyMenu mode items must preserve 2.75rem minimum touch target",
  );
  assert.match(
    materialsCss,
    /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.studyModeDisabled\s*\{[\s\S]*color:\s*GrayText/,
    "StudyMenu disabled mode links must define forced-colors GrayText styling",
  );
}

// 10c. ExamBuilderControls pre-mounts empty FilterStatusRegion nodes for focus search and teaching materials
const examBuilderHtml = renderToStaticMarkup(
  React.createElement(ExamBuilderControls, {
    course: "pharmacokinetics",
    objectives: [
      { id: "obj-1", topic: "Clearance", title: "Calculate vancomycin clearance" },
      { id: "obj-2", topic: "Dosing", title: "Determine loading dose" },
    ],
    documents: [
      {
        id: "doc-1",
        title: "Vancomycin Dosing Slides",
        group: "Lectures",
        kind: "slide",
        pages: 24,
      },
    ],
    scope: "all",
    ids: [],
    documentIds: [],
    total: 15,
    calculations: 3,
    difficulty: "mixed",
    limit: 50,
    showCalculations: true,
    onScopeChange: () => {},
    onToggleId: () => {},
    onToggleDocument: () => {},
    onClearFilters: () => {},
    onTotalChange: () => {},
    onCalculationsChange: () => {},
    onDifficultyChange: () => {},
  }),
);
const examBuilderStatusRegions = extractStatusRegions(examBuilderHtml);
assert.equal(
  examBuilderStatusRegions.length,
  2,
  "ExamBuilderControls must pre-mount both focus and teaching material FilterStatusRegion nodes",
);
for (const region of examBuilderStatusRegions) {
  assert.equal(region.ariaLive, "polite");
  assert.equal(region.ariaAtomic, "true");
  assert.equal(region.className, "sr-only");
  assert.equal(region.text, "", "ExamBuilderControls live regions must be empty on initial mount");
}

// 10d. StudyDesk pre-mounts an empty FilterStatusRegion in the Mistake notes section
const studyDeskWithNotesHtml = renderToStaticMarkup(
  React.createElement(StudyDesk, {
    course: "pharmacokinetics",
    coverage: [],
    misses: [],
    study: {
      items: [
        {
          id: "mistake:q-1",
          kind: "note",
          title: "Vancomycin trough timing",
          body: "Draw 30 minutes before fourth dose.",
          category: "Calculation",
          updatedAt: 1760000000000,
        },
        {
          id: "mistake:q-2",
          kind: "note",
          title: "Loading dose formula",
          body: "Depends on volume of distribution.",
          category: "Knowledge gap",
          updatedAt: 1760000001000,
        },
      ],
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
    },
  }),
);
const mistakeSectionStart = studyDeskWithNotesHtml.indexOf('data-study-desk-section="mistake-notes"');
assert.ok(mistakeSectionStart > 0, "StudyDesk renders Mistake notes section");
const mistakeSectionEnd = studyDeskWithNotesHtml.indexOf("</details>", mistakeSectionStart);
const mistakeSectionHtml = studyDeskWithNotesHtml.slice(
  mistakeSectionStart,
  mistakeSectionEnd > mistakeSectionStart ? mistakeSectionEnd + "</details>".length : undefined,
);
const mistakeStatusRegions = extractStatusRegions(mistakeSectionHtml);
assert.equal(
  mistakeStatusRegions.length,
  1,
  "StudyDesk Mistake notes section must pre-mount one FilterStatusRegion",
);
assert.equal(mistakeStatusRegions[0].ariaLive, "polite");
assert.equal(mistakeStatusRegions[0].ariaAtomic, "true");
assert.equal(mistakeStatusRegions[0].className, "sr-only");
assert.equal(
  mistakeStatusRegions[0].text,
  "",
  "StudyDesk Mistake notes FilterStatusRegion must be empty on initial mount",
);

// 10e. LabValuesDrawer pre-mounts an empty FilterStatusRegion and omits duplicate role="status" on .emptyState
const labValuesDrawerHtml = renderToStaticMarkup(
  React.createElement(LabValuesDrawer, {
    open: true,
    drawerId: "lab-drawer-status",
    onClose: () => {},
  }),
);
const labDrawerStatusRegions = extractStatusRegions(labValuesDrawerHtml);
assert.equal(
  labDrawerStatusRegions.length,
  1,
  "LabValuesDrawer must pre-mount one FilterStatusRegion",
);
assert.equal(labDrawerStatusRegions[0].ariaLive, "polite");
assert.equal(labDrawerStatusRegions[0].ariaAtomic, "true");
assert.equal(labDrawerStatusRegions[0].className, "sr-only");
assert.equal(
  labDrawerStatusRegions[0].text,
  "",
  "LabValuesDrawer FilterStatusRegion must be empty on initial mount",
);
const labValuesDrawerSource = read("components/finals/LabValuesDrawer.tsx");
assert.doesNotMatch(
  labValuesDrawerSource,
  /className=\{styles\.emptyState\}[^>]*role="status"/,
  'LabValuesDrawer .emptyState must not duplicate role="status"',
);
assert.match(
  labValuesDrawerSource,
  /filterKey:\s*category/,
  "LabValuesDrawer must bind useFilterStatusAnnouncement filterKey to category only",
);
assert.match(
  labValuesDrawerSource,
  /enabled:\s*open/,
  "LabValuesDrawer must pass enabled: open to useFilterStatusAnnouncement",
);

// 10f. QuickDrillsPanel: direct-child fieldset legends, pre-mounted polite status regions, and mobile reflow CSS
{
  const quickDrillsHtml = renderToStaticMarkup(
    React.createElement(QuickDrillsPanel, {
      hasCatalogDrills: true,
      objectives: [
        { id: "obj-1", topic: "Clearance", title: "Calculate vancomycin clearance" },
        { id: "obj-2", topic: "Dosing", title: "Determine loading dose" },
      ],
      drillableObjectiveIds: ["obj-1", "obj-2"],
      calculationTopics: ["Clearance"],
      drillItems: [
        { objectiveIds: ["obj-1"], answered: false, missed: false, flagged: false },
        { objectiveIds: ["obj-2"], answered: true, missed: true, flagged: true },
      ],
      drillPoolLoading: false,
      calculationFocus: "mixed",
      onCalculationFocusChange: () => {},
      busy: false,
      onStartQuickDrill: () => {},
      onStartCalculationDrill: () => {},
    }),
  );

  const drillFieldsets = Array.from(
    quickDrillsHtml.matchAll(/<fieldset\b[^>]*class="drill-section"[^>]*>([\s\S]*?)<\/fieldset>/g),
  );
  assert.equal(
    drillFieldsets.length,
    4,
    "QuickDrillsPanel must render 4 <fieldset class=\"drill-section\"> groups",
  );
  const legendTexts: string[] = [];
  for (const [, innerHtml] of drillFieldsets) {
    const trimmed = innerHtml.trimStart();
    const directLegendMatch = /^<legend\b[^>]*class="drill-section-label"[^>]*>([\s\S]*?)<\/legend>/.exec(trimmed);
    assert.ok(
      directLegendMatch,
      `Every <fieldset class="drill-section"> must start with a direct <legend class="drill-section-label"> child (WCAG 1.3.1), got: ${trimmed.slice(0, 80)}`,
    );
    legendTexts.push(stripTags(directLegendMatch[1]));
  }
  assert.deepEqual(
    legendTexts,
    ["Question pool", "Topics", "Question count", "Session mode"],
    "QuickDrillsPanel fieldset legends must expose expected accessible group names",
  );

  const quickDrillsStatusRegions = extractStatusRegions(quickDrillsHtml);
  assert.equal(
    quickDrillsStatusRegions.length,
    2,
    "QuickDrillsPanel must pre-mount two FilterStatusRegion nodes (topic search and question availability)",
  );
  for (const region of quickDrillsStatusRegions) {
    assert.equal(region.ariaLive, "polite");
    assert.equal(region.ariaAtomic, "true");
    assert.equal(region.className, "sr-only");
    assert.equal(region.text, "", "QuickDrillsPanel FilterStatusRegion nodes must be empty on initial mount");
  }

  const globalsCss = read("app/globals.css");
  const modeToggleRuleMatch = /\.segmented-control\.drill-mode-toggle\s*\{([^}]*)\}/.exec(globalsCss);
  assert.ok(
    modeToggleRuleMatch,
    "app/globals.css must define a scoped .segmented-control.drill-mode-toggle reflow rule",
  );
  assert.match(modeToggleRuleMatch[1], /display:\s*grid\b/, ".segmented-control.drill-mode-toggle must use display: grid");
  assert.match(
    modeToggleRuleMatch[1],
    /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    ".segmented-control.drill-mode-toggle must use repeat(2, minmax(0, 1fr))",
  );
  assert.match(modeToggleRuleMatch[1], /width:\s*100%/, ".segmented-control.drill-mode-toggle must set width: 100%");
  assert.match(modeToggleRuleMatch[1], /min-width:\s*0\b/, ".segmented-control.drill-mode-toggle must set min-width: 0");

  const modeToggleButtonMatch = /\.segmented-control\.drill-mode-toggle\s+button\s*\{([^}]*)\}/.exec(globalsCss);
  assert.ok(
    modeToggleButtonMatch,
    "app/globals.css must define a .segmented-control.drill-mode-toggle button rule",
  );
  assert.match(
    modeToggleButtonMatch[1],
    /white-space:\s*normal\b/,
    ".segmented-control.drill-mode-toggle button must allow wrapping with white-space: normal",
  );
  assert.match(
    modeToggleButtonMatch[1],
    /min-height:\s*var\(--target-min\)/,
    ".segmented-control.drill-mode-toggle button must enforce min-height: var(--target-min)",
  );

  assert.match(
    globalsCss,
    /@media\s*\(max-width:\s*24rem\)\s*\{\s*\.segmented-control\.drill-mode-toggle\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    "app/globals.css must collapse .segmented-control.drill-mode-toggle to minmax(0, 1fr) below 24rem",
  );
}

// 10g. QuestionReportAdmin pre-mounts an empty FilterStatusRegion and wires async loading/enabled/totalCount
{
  const questionReportAdminHtml = renderToStaticMarkup(
    React.createElement(QuestionReportAdmin),
  );
  const reportAdminStatusRegions = extractStatusRegions(questionReportAdminHtml);
  assert.equal(
    reportAdminStatusRegions.length,
    1,
    "QuestionReportAdmin must pre-mount one FilterStatusRegion",
  );
  assert.equal(reportAdminStatusRegions[0].role, "status");
  assert.equal(reportAdminStatusRegions[0].ariaLive, "polite");
  assert.equal(reportAdminStatusRegions[0].ariaAtomic, "true");
  assert.equal(reportAdminStatusRegions[0].className, "sr-only");
  assert.equal(
    reportAdminStatusRegions[0].text,
    "",
    "QuestionReportAdmin FilterStatusRegion must be empty on initial mount",
  );
  assert.match(
    reportAdminSource,
    /useFilterStatusAnnouncement\(\{[\s\S]*totalCount:\s*queue\?\.totalCount[\s\S]*loading:[\s\S]*enabled:\s*!error[\s\S]*\}\)/,
    "QuestionReportAdmin must wire useFilterStatusAnnouncement with totalCount, loading, and enabled guards",
  );
  assert.match(
    reportAdminSource,
    /<FilterStatusRegion\s+message=\{reportFilterStatus\}\s*\/>/,
    "QuestionReportAdmin must render a persistent FilterStatusRegion bound to reportFilterStatus",
  );
}

// 11. StudyDesk shortcuts toggle, shared persisted store, workspace scoping, and reveal/grade focus transfer (WCAG 2.1.4 / 2.4.3)
{
  const examShortcutsMod = await importFromRoot("lib/finals/exam-shortcuts.ts");
  const {
    EXAM_SHORTCUTS_CHANGE_EVENT,
    EXAM_SHORTCUTS_STORAGE_KEY,
    getDefaultShortcutPreference,
    readShortcutPreference,
    subscribeShortcutPreference,
    writeShortcutPreference,
  } = examShortcutsMod;

  assert.equal(getDefaultShortcutPreference(), true, "shortcut preference defaults to enabled");
  assert.equal(readShortcutPreference(), true, "SSR/node readShortcutPreference defaults to enabled");

  // Exercise shared store persistence, event subscription, and blocked-localStorage fallback
  const originalWindow = (globalThis as { window?: unknown }).window;
  try {
    const store = new Map<string, string>();
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const mockWindow = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (event: { type: string }) => {
        for (const fn of listeners.get(event.type) ?? []) fn(event);
        return true;
      },
    };
    (globalThis as { window?: unknown }).window = mockWindow;

    let notifications = 0;
    const unsubscribe = subscribeShortcutPreference(() => {
      notifications += 1;
    });

    writeShortcutPreference(false);
    assert.equal(store.get(EXAM_SHORTCUTS_STORAGE_KEY), "off", "disabling shortcuts persists 'off'");
    assert.equal(readShortcutPreference(), false, "readShortcutPreference reflects persisted 'off'");
    assert.equal(notifications, 1, "writeShortcutPreference dispatches change event");

    writeShortcutPreference(true);
    assert.equal(store.has(EXAM_SHORTCUTS_STORAGE_KEY), false, "enabling shortcuts clears storage key");
    assert.equal(readShortcutPreference(), true, "readShortcutPreference reflects enabled state");
    assert.equal(notifications, 2, "re-enabling shortcuts notifies subscribers");

    // Storage blocked (private browsing): falls back to in-memory preference
    mockWindow.localStorage.getItem = () => {
      throw new Error("storage blocked");
    };
    mockWindow.localStorage.setItem = () => {
      throw new Error("storage blocked");
    };
    mockWindow.localStorage.removeItem = () => {
      throw new Error("storage blocked");
    };

    writeShortcutPreference(false);
    assert.equal(
      readShortcutPreference(),
      false,
      "readShortcutPreference falls back to in-memory false when localStorage throws",
    );
    writeShortcutPreference(true);
    assert.equal(
      readShortcutPreference(),
      true,
      "readShortcutPreference falls back to in-memory true when localStorage throws",
    );

    unsubscribe();
    assert.equal(
      listeners.get(EXAM_SHORTCUTS_CHANGE_EVENT)?.size ?? 0,
      0,
      "unsubscribeShortcutPreference cleans up change listener",
    );
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }

  // SSR checks on StudyDesk rendered with a due card (studyDeskHtml from section 2)
  const studyDeskToggleMatch =
    /<button\b[^>]*class="shortcutToggle"[^>]*>[\s\S]*?<\/button>/.exec(studyDeskHtml);
  assert.ok(studyDeskToggleMatch, "StudyDesk must render .shortcutToggle button for due card");
  const studyDeskToggleHtml = studyDeskToggleMatch[0];
  assert.equal(
    getAttr(studyDeskToggleHtml, "aria-pressed"),
    "true",
    "StudyDesk .shortcutToggle must default to aria-pressed=\"true\"",
  );
  assert.ok(
    getAttr(studyDeskToggleHtml, "title"),
    "StudyDesk .shortcutToggle must expose a descriptive title attribute",
  );
  assert.equal(
    stripTags(studyDeskToggleHtml),
    "Shortcuts",
    'StudyDesk .shortcutToggle visible text must be "Shortcuts" without duplicate On/Off text',
  );
  assert.ok(
    !studyDeskToggleHtml.includes("aria-hidden"),
    "StudyDesk .shortcutToggle must omit aria-hidden state text children",
  );
  assert.ok(
    studyDeskHtml.includes("Space to flip · 1–4 to grade · Z to undo"),
    "StudyDesk must render active shortcut hint text when shortcuts are enabled",
  );

  // Source guardrails on StudyDesk.tsx, Exam.tsx, and StudyDesk.module.css
  assert.match(
    studyDeskSource,
    /useSyncExternalStore\(\s*subscribeShortcutPreference,\s*readShortcutPreference,\s*getDefaultShortcutPreference,?\s*\)/,
    "StudyDesk.tsx must subscribe to the shared shortcut preference store via useSyncExternalStore",
  );
  assert.match(
    examSource,
    /from\s+["']@\/lib\/finals\/exam-shortcuts["']/,
    "Exam.tsx must import the shared shortcut store from lib/finals/exam-shortcuts",
  );
  assert.doesNotMatch(
    examSource,
    /function\s+readShortcutPreference\s*\(/,
    "Exam.tsx must not duplicate readShortcutPreference locally",
  );
  assert.match(
    studyDeskSource,
    /<div\s+ref=\{cardWorkspaceRef\}\s+className=\{styles\.cardWorkspace\}>/,
    "StudyDesk.tsx must attach cardWorkspaceRef to .cardWorkspace",
  );
  assert.match(
    studyDeskSource,
    /if\s*\(!shortcutsEnabled\s*\|\|\s*event\.repeat\)\s*return;/,
    "StudyDesk.tsx keydown listener must exit early when !shortcutsEnabled or event.repeat",
  );
  assert.match(
    studyDeskSource,
    /workspace\.contains\(event\.target\)[\s\S]*workspace\.contains\(document\.activeElement\)/,
    "StudyDesk.tsx keydown listener must scope shortcuts to cardWorkspaceRef.current",
  );
  assert.match(
    studyDeskSource,
    /isEditableElement\(event\.target\)\s*\|\|\s*isEditableElement\(document\.activeElement\)/,
    "StudyDesk.tsx must retain isEditableElement guards",
  );
  assert.match(
    studyDeskSource,
    /event\.target\.closest\(['"]button, a, summary['"]\)/,
    "StudyDesk.tsx must retain native button/a/summary Space guard",
  );
  assert.match(
    studyDeskSource,
    /aria-keyshortcuts=\{shortcutsEnabled \? 'Space' : undefined\}/,
    "StudyDesk.tsx Reveal answer button must conditionally set aria-keyshortcuts",
  );
  assert.match(
    studyDeskSource,
    /aria-keyshortcuts=\{shortcutsEnabled \? 'z' : undefined\}/,
    "StudyDesk.tsx Undo button must conditionally set aria-keyshortcuts",
  );
  for (const key of ["1", "2", "3", "4"]) {
    assert.match(
      studyDeskSource,
      new RegExp(`aria-keyshortcuts=\\{shortcutsEnabled \\? '${key}' : undefined\\}`),
      `StudyDesk.tsx rating button ${key} must conditionally set aria-keyshortcuts`,
    );
    assert.match(
      studyDeskSource,
      new RegExp(`\\{shortcutsEnabled && <kbd className=\\{styles\\.ratingKey\\}[^>]*>${key}<\\/kbd>\\}`),
      `StudyDesk.tsx must hide <kbd> keycap ${key} when shortcutsEnabled is false`,
    );
  }
  assert.match(
    studyDeskSource,
    /Single-key shortcuts off/,
    "StudyDesk.tsx .shortcutHint must display 'Single-key shortcuts off' when disabled",
  );
  assert.match(
    studyDeskSource,
    /ref=\{revealButtonRef\}/,
    "StudyDesk.tsx must attach revealButtonRef to Reveal answer button",
  );
  assert.match(
    studyDeskSource,
    /ref=\{firstRatingButtonRef\}/,
    "StudyDesk.tsx must attach firstRatingButtonRef to Again button",
  );
  assert.match(
    studyDeskSource,
    /firstRatingButtonRef\.current\?\.focus\(\)/,
    "StudyDesk.tsx must transfer focus to firstRatingButtonRef on card reveal",
  );
  assert.match(
    studyDeskSource,
    /revealButtonRef\.current[\s\S]*undoButtonRef\.current\?\.focus\(\)/,
    "StudyDesk.tsx must transfer focus to revealButtonRef or undoButtonRef after grading",
  );

  const studyDeskCssSource = read("components/finals/StudyDesk.module.css");
  assert.match(
    studyDeskCssSource,
    /\.shortcutToggle\s*\{[\s\S]*?min-height:\s*var\(--target-min,\s*2\.75rem\)/,
    "StudyDesk.module.css .shortcutToggle must enforce min-height: var(--target-min, 2.75rem)",
  );
  assert.match(
    studyDeskCssSource,
    /\.shortcutToggle\[aria-pressed="true"\]\s*\{[\s\S]*?background:\s*var\(--accent-tint\)/,
    'StudyDesk.module.css .shortcutToggle[aria-pressed="true"] must apply pressed accent background token',
  );
}

// 12. Exam QuestionStem keyboard highlight controls & clipFallbackMenu / highlightPopover focus-exit dismissal (WCAG 2.1.1 / 2.4.11)
{
  const markMatch = examSource.match(/<mark\b[\s\S]*?>[\s\S]*?<\/mark>/);
  assert.ok(markMatch, "Exam.tsx QuestionStem must render highlighted <mark> elements");
  const markMarkup = markMatch[0];
  assert.match(markMarkup, /\btabIndex=\{0\}/, "Highlighted <mark> must be keyboard focusable via tabIndex={0}");
  assert.match(markMarkup, /\brole="button"/, 'Highlighted <mark> must expose role="button"');
  assert.match(
    markMarkup,
    /\baria-label=\{`[^`]*\$\{part\.text\}[^`]*`\}/,
    "Highlighted <mark> must include part.text in its accessible name",
  );
  assert.match(markMarkup, /\bonKeyDown=\{/, "Highlighted <mark> must handle onKeyDown for Enter/Space activation");
  assert.match(
    examCssSource,
    /\.stemHighlight:focus-visible\s*\{[\s\S]*?outline:\s*var\(--focus-ring-width,\s*2px\)\s+solid\s+var\(--focus\);[\s\S]*?outline-offset:\s*var\(--focus-ring-offset,\s*2px\);[\s\S]*?\}/,
    "Exam.module.css must style .stemHighlight:focus-visible with focus ring tokens",
  );
  assert.match(
    examSource,
    /import\s*\{[\s\S]*?\bresolvePopoverFocusExit\b[\s\S]*?\bshouldDismissDeferredFocusExit\b[\s\S]*?\}\s*from\s*"@\/hooks\/use-anchored-popover"/,
    "Exam.tsx must import shared popover focus-exit helpers",
  );
  assert.match(
    examSource,
    /ref=\{clipFallbackMenuRef\}[\s\S]*?className=\{styles\.clipFallbackMenu\}/,
    "Exam.tsx must attach clipFallbackMenuRef to the clipFallbackMenu toolbar",
  );
  assert.match(
    examSource,
    /const handleFallbackFocusOut = \(event: FocusEvent\) => \{[\s\S]*?resolvePopoverFocusExit\([\s\S]*?shouldDismissDeferredFocusExit\([\s\S]*?setClipFallbackQuestion\(null\)/,
    "Exam.tsx must wire resolvePopoverFocusExit and shouldDismissDeferredFocusExit to clipFallbackMenu focusout dismissal",
  );
  assert.match(
    examSource,
    /ref=\{highlightPopoverRef\}[\s\S]*?className=\{styles\.highlightPopover\}/,
    "Exam.tsx must attach highlightPopoverRef to highlightPopover",
  );
  assert.match(
    examSource,
    /const handleFocusOut = \(event: FocusEvent\) => \{[\s\S]*?resolvePopoverFocusExit\([\s\S]*?shouldDismissDeferredFocusExit\(/,
    "Exam.tsx must wire resolvePopoverFocusExit and shouldDismissDeferredFocusExit to highlightPopover focusout dismissal",
  );
}

console.log("All finals disclosure ARIA, popover trigger, heading order, live region, and exam badge checks passed.");


