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
  load(url, context, nextLoad) {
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

try {
  const [objectivesMod, studyDeskMod, premadeMod] = await Promise.all([
    importFromRoot("components/finals/ObjectivesMatrix.tsx"),
    importFromRoot("components/finals/StudyDesk.tsx"),
    importFromRoot("components/finals/PremadePicker.tsx"),
  ]);
  ObjectivesMatrix = objectivesMod.ObjectivesMatrix;
  StudyDesk = studyDeskMod.default;
  PremadePicker = premadeMod.PremadePicker;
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

// 6. WCAG 2.2 SC 2.5.8 target sizing (44px / 2.75rem) on chat disclosures and /signin guest link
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
  /display:\s*inline-flex\b/,
  ".chat-quiz-rationale summary must use display: inline-flex",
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
const loginFormMatch = /function loginForm\([\s\S]*?\n\}/.exec(workerSource);
assert.ok(loginFormMatch, "worker/index.ts must define loginForm");
const loginFormBody = loginFormMatch[0];
const loginAnchorMatch = /\ba\{([^}]*)\}/.exec(loginFormBody);
assert.ok(loginAnchorMatch, "loginForm inline style must define an anchor rule");
const loginAnchorRule = loginAnchorMatch[1];
assert.match(
  loginAnchorRule,
  /color:\s*#782c37\b/i,
  "loginForm anchor must keep #782c37 link color",
);
assert.match(
  loginAnchorRule,
  /display:\s*inline-flex\b/,
  "loginForm anchor must use display: inline-flex",
);
assert.match(
  loginAnchorRule,
  /align-items:\s*center\b/,
  "loginForm anchor must align items center",
);
assert.match(
  loginAnchorRule,
  /min-height:\s*2\.75rem\b/,
  "loginForm anchor must enforce min-height: 2.75rem (44px)",
);
assert.ok(
  loginFormBody.includes('<a href="/">Continue as guest</a>'),
  "loginForm must preserve Continue as guest anchor markup",
);
assert.ok(
  loginFormBody.includes(
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  ),
  "loginForm must preserve Content-Security-Policy header",
);

console.log(
  "All finals disclosure ARIA, exam card label, popover aria-controls, and 44px target size checks passed.",
);
