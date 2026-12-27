import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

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
let Materials: typeof import("../components/finals/Materials").Materials;
let ExamBuilderControls: typeof import("../components/finals/ExamBuilderControls").ExamBuilderControls;
let formatFilterStatusMessage: typeof import("../components/ui/status-announcer").formatFilterStatusMessage;

try {
  const [objectivesMod, studyDeskMod, premadeMod, materialsMod, examBuilderMod, statusAnnouncerMod] = await Promise.all([
    importFromRoot("components/finals/ObjectivesMatrix.tsx"),
    importFromRoot("components/finals/StudyDesk.tsx"),
    importFromRoot("components/finals/PremadePicker.tsx"),
    importFromRoot("components/finals/Materials.tsx"),
    importFromRoot("components/finals/ExamBuilderControls.tsx"),
    importFromRoot("components/ui/status-announcer.tsx"),
  ]);
  ObjectivesMatrix = objectivesMod.ObjectivesMatrix;
  StudyDesk = studyDeskMod.default;
  PremadePicker = premadeMod.PremadePicker;
  Materials = materialsMod.Materials;
  ExamBuilderControls = examBuilderMod.ExamBuilderControls;
  formatFilterStatusMessage = statusAnnouncerMod.formatFilterStatusMessage;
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
      status: "",
      save: () => true,
      remove: () => {},
      retry: () => {},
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

// 5. Anchored popover triggers expose aria-controls matching popoverTarget (WCAG 4.1.2)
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

// 7. GuestMerge: flat live regions without nested aria-live/role="status" inside role="alert" (WCAG 4.1.2)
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
assert.match(
  importSectionBody,
  /:\s*status\s*\?\s*<p role="status">\{status\}<\/p>\s*:\s*<p role="status">/,
  'GuestMerge.tsx non-error branch must keep <p role="status"> for polite status updates',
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
const examSource = read("components/finals/Exam.tsx");
const focusModePillMatch = /<span\b[^>]*className="meta-pill focus-mode-pill"[^>]*>([\s\S]*?)<\/span>\s*\n\s*<\/>/.exec(
  examSource,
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
      status: "",
      save: () => true,
      remove: () => {},
      retry: () => {},
    },
  }),
);
const mistakeSectionStart = studyDeskWithNotesHtml.indexOf('data-study-desk-section="mistake-notes"');
assert.ok(mistakeSectionStart > 0, "StudyDesk renders Mistake notes section");
const mistakeSectionHtml = studyDeskWithNotesHtml.slice(mistakeSectionStart);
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

console.log("All finals disclosure ARIA, popover trigger, heading order, live region, and exam badge checks passed.");
