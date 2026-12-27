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
let ScrollRegion: typeof import("../components/ui/scroll-region").ScrollRegion;
let NativeModalDialog: typeof import("../components/ui/native-modal-dialog").NativeModalDialog;
let CitationDrawer: typeof import("../components/finals/CitationDrawer").default;
let ChatMarkdown: typeof import("../components/chat/ChatMarkdown").ChatMarkdown;

try {
  const [
    objectivesMod,
    studyDeskMod,
    premadeMod,
    scrollRegionMod,
    nativeModalMod,
    citationDrawerMod,
    chatMarkdownMod,
  ] = await Promise.all([
    importFromRoot("components/finals/ObjectivesMatrix.tsx"),
    importFromRoot("components/finals/StudyDesk.tsx"),
    importFromRoot("components/finals/PremadePicker.tsx"),
    importFromRoot("components/ui/scroll-region.tsx"),
    importFromRoot("components/ui/native-modal-dialog.tsx"),
    importFromRoot("components/finals/CitationDrawer.tsx"),
    importFromRoot("components/chat/ChatMarkdown.tsx"),
  ]);
  ObjectivesMatrix = objectivesMod.ObjectivesMatrix;
  StudyDesk = studyDeskMod.default;
  PremadePicker = premadeMod.PremadePicker;
  ScrollRegion = scrollRegionMod.ScrollRegion;
  NativeModalDialog = nativeModalMod.NativeModalDialog;
  CitationDrawer = citationDrawerMod.default;
  ChatMarkdown = chatMarkdownMod.ChatMarkdown;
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

// 6. ScrollRegion primitive and retrofitted scrollable containers (WCAG 2.1.1 / 2.4.7 / 4.1.2)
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

console.log("All finals disclosure ARIA, exam card label, popover, and ScrollRegion checks passed.");
