import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  filterLabValues,
  formatLabRange,
  LAB_CATEGORIES,
  LAB_VALUES,
  type LabCategoryId,
} from "../lib/finals/lab-values";
import {
  addHighlightRange,
  countQuestionHighlights,
  hasOverlappingHighlight,
  normalizeHighlightRanges,
  readHighlightStorage,
  removeHighlightRange,
  splitTextByHighlights,
  writeHighlightStorage,
} from "../lib/finals/stem-highlights";
import {
  EXAM_SHORTCUT_BLOCK_SELECTOR,
  isExamShortcutBlockedTarget,
} from "../lib/finals/exam-shortcuts";

const root = process.cwd();
const read = (relPath: string) => fs.readFileSync(path.join(root, relPath), "utf8");

// 1. Static clinical lab values dataset covers all 9 required panels.
const requiredCategories: LabCategoryId[] = [
  "electrolytes",
  "renal",
  "cbc",
  "coagulation",
  "hepatic",
  "lipids",
  "thyroid",
  "abg",
  "tdm",
];
for (const category of requiredCategories) {
  assert.ok(
    LAB_CATEGORIES.some((c) => c.id === category),
    `LAB_CATEGORIES must include "${category}"`,
  );
  const items = filterLabValues("", category);
  assert.ok(items.length >= 3, `category "${category}" must contain clinical reference entries`);
}

for (const entry of LAB_VALUES) {
  assert.ok(formatLabRange(entry, "conventional").trim().length > 0, `${entry.id} needs conventional range`);
  assert.ok(formatLabRange(entry, "si").trim().length > 0, `${entry.id} needs SI range`);
}

// Search by name, abbreviation, and alias.
assert.ok(
  filterLabValues("potassium", "all").some((e) => e.id === "potassium"),
  "search by analyte name finds Potassium",
);
assert.ok(
  filterLabValues("K+", "all").some((e) => e.id === "potassium"),
  "search by abbreviation finds Potassium (K+)",
);
assert.ok(
  filterLabValues("SCr", "all").some((e) => e.id === "scr"),
  "search by abbreviation finds Serum Creatinine",
);
assert.ok(
  filterLabValues("INR", "coagulation").some((e) => e.id === "inr"),
  "search within category finds INR",
);
assert.ok(
  filterLabValues("vanc", "tdm").some((e) => e.id === "vancomycin-trough"),
  "search by alias finds Vancomycin trough",
);
assert.equal(
  filterLabValues("potassium", "tdm").length,
  0,
  "category filter excludes non-matching panels",
);

// 2. Stem highlight range math and splitting.
assert.deepEqual(
  normalizeHighlightRanges([
    { start: 10, end: 15 },
    { start: 5, end: 12 },
    { start: 20, end: 20 },
    { start: -3, end: 2 },
  ], 14),
  [
    { start: 0, end: 2 },
    { start: 5, end: 14 },
  ],
  "normalizeHighlightRanges clamps, drops empty ranges, sorts, and merges overlaps",
);

const added = addHighlightRange([{ start: 2, end: 8 }], { start: 8, end: 14 }, 30);
assert.deepEqual(added, [{ start: 2, end: 14 }], "adjacent ranges merge cleanly");

const splitRemoved = removeHighlightRange([{ start: 2, end: 14 }], { start: 5, end: 9 });
assert.deepEqual(
  splitRemoved,
  [
    { start: 2, end: 5 },
    { start: 9, end: 14 },
  ],
  "removing an interior span splits the highlight into two ranges",
);

assert.equal(hasOverlappingHighlight(splitRemoved, { start: 4, end: 6 }), true);
assert.equal(hasOverlappingHighlight(splitRemoved, { start: 5, end: 9 }), false);

const sampleText = "Serum creatinine 2.1 mg/dL, potassium 5.6 mEq/L";
const parts = splitTextByHighlights(sampleText, [
  { start: 0, end: 26 },
  { start: 28, end: 47 },
]);
assert.equal(parts.map((p) => p.text).join(""), sampleText, "splitTextByHighlights preserves exact text");
assert.equal(parts.filter((p) => p.highlighted).length, 2, "two highlighted segments emitted");

assert.equal(
  countQuestionHighlights({ "p:0": [{ start: 0, end: 5 }], "t:1:r:0:1": [{ start: 1, end: 4 }] }),
  2,
);

// 3. Resilient sessionStorage persistence for highlights.
const memory = new Map<string, string>();
const mockStorage = {
  getItem: (k: string) => memory.get(k) ?? null,
  setItem: (k: string, v: string) => {
    memory.set(k, v);
  },
  removeItem: (k: string) => {
    memory.delete(k);
  },
};

writeHighlightStorage(
  "att-123",
  {
    q1: {
      "p:0": [{ start: 4, end: 12 }],
      "t:1:r:0:1": [{ start: 0, end: 6 }],
    },
  },
  mockStorage,
);
assert.deepEqual(readHighlightStorage("att-123", mockStorage), {
  q1: {
    "p:0": [{ start: 4, end: 12 }],
    "t:1:r:0:1": [{ start: 0, end: 6 }],
  },
});

writeHighlightStorage("att-123", {}, mockStorage);
assert.equal(memory.has("exam-highlights:att-123"), false, "empty highlights remove storage key");

memory.set("exam-highlights:corrupt", "{not valid json");
assert.deepEqual(readHighlightStorage("corrupt", mockStorage), {}, "corrupt JSON safely falls back to {}");

// 4. Exam shortcut blocking covers [data-lab-drawer] and [data-highlight-popover].
assert.ok(
  EXAM_SHORTCUT_BLOCK_SELECTOR.includes("[data-lab-drawer]"),
  "EXAM_SHORTCUT_BLOCK_SELECTOR must include [data-lab-drawer]",
);
assert.equal(
  isExamShortcutBlockedTarget({
    closest: (selector: string) => (selector.includes("[data-lab-drawer]") ? {} : null),
  }),
  true,
  "events inside [data-lab-drawer] must block single-key exam shortcuts",
);

// 5. SSR render check for LabValuesDrawer.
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

let LabValuesDrawer: typeof import("../components/finals/LabValuesDrawer").LabValuesDrawer;
try {
  const mod = await import(pathToFileURL(path.join(root, "components/finals/LabValuesDrawer.tsx")).href);
  LabValuesDrawer = mod.LabValuesDrawer;
} finally {
  styleStubHook.deregister();
}

const drawerHtml = renderToStaticMarkup(
  React.createElement(LabValuesDrawer, {
    open: true,
    drawerId: "lab-drawer-test",
    onClose: () => {},
  }),
);
assert.ok(drawerHtml.includes('data-lab-drawer="true"'), "LabValuesDrawer must set data-lab-drawer=\"true\"");
assert.ok(drawerHtml.includes("Lab values"), "LabValuesDrawer must render title");
assert.ok(drawerHtml.includes("Conventional") && drawerHtml.includes("SI"), "LabValuesDrawer must render unit toggles");
assert.ok(drawerHtml.includes("Potassium (K+)") && drawerHtml.includes("3.5–5.0 mEq/L"), "LabValuesDrawer must render lab entries");
assert.ok(drawerHtml.includes("Analyte") && drawerHtml.includes("Reference"), "LabValuesDrawer must render table headers");

const bodyMatch = /<div\b[^>]*class="body"[^>]*>/.exec(drawerHtml);
assert.ok(bodyMatch, "LabValuesDrawer must render .body scroll container");
const bodyTag = bodyMatch[0];
assert.ok(bodyTag.includes('tabindex="0"'), 'LabValuesDrawer .body must have tabindex="0"');
assert.ok(bodyTag.includes('role="region"'), 'LabValuesDrawer .body must have role="region"');
assert.ok(
  bodyTag.includes('aria-label="Lab reference values"'),
  'LabValuesDrawer .body must have aria-label="Lab reference values"',
);
assert.ok(
  bodyTag.includes("data-scroll-region"),
  "LabValuesDrawer .body must carry data-scroll-region",
);

const statusMatches = Array.from(
  drawerHtml.matchAll(/<(?:span|div|p|small)\b[^>]*\brole="status"[^>]*>([\s\S]*?)<\/(?:span|div|p|small)>/g),
);
assert.equal(
  statusMatches.length,
  1,
  "LabValuesDrawer must pre-mount exactly one FilterStatusRegion on initial render",
);
const statusTag = statusMatches[0][0].slice(0, statusMatches[0][0].indexOf(">") + 1);
assert.ok(statusTag.includes('aria-live="polite"'), 'LabValuesDrawer FilterStatusRegion must set aria-live="polite"');
assert.ok(statusTag.includes('aria-atomic="true"'), 'LabValuesDrawer FilterStatusRegion must set aria-atomic="true"');
assert.ok(statusTag.includes('class="sr-only"'), "LabValuesDrawer FilterStatusRegion must render sr-only");
assert.equal(statusMatches[0][1].trim(), "", "LabValuesDrawer FilterStatusRegion must be empty on initial mount");

const labDrawerSource = read("components/finals/LabValuesDrawer.tsx");
assert.doesNotMatch(
  labDrawerSource,
  /className=\{styles\.emptyState\}[^>]*role="status"/,
  "LabValuesDrawer .emptyState must not duplicate role=\"status\"",
);

// 6. Exam.tsx integration checks.
const examSource = read("components/finals/Exam.tsx");
assert.ok(examSource.includes("LabValuesDrawer"), "Exam.tsx must mount LabValuesDrawer");
assert.ok(
  examSource.includes("aria-controls={labDrawerOpen ? labDrawerId : undefined}"),
  "Lab values trigger must guard aria-controls on labDrawerOpen",
);

const stripDeadlineGuard = (block: string) =>
  block.replace(/\{deadline\s*&&\s*\([\s\S]*?\)\}/g, "");

const renderToolbarControlsMatch = examSource.match(
  /const renderToolbarControls = \(([\s\S]*?)\n  \);/,
);
assert.ok(
  renderToolbarControlsMatch,
  "Exam.tsx must share active exam toolbar controls via renderToolbarControls",
);
const renderToolbarControlsBody = renderToolbarControlsMatch[1];
assert.ok(
  stripDeadlineGuard(renderToolbarControlsBody).includes("{labValuesTrigger}"),
  "Shared active exam toolbar controls must unconditionally render {labValuesTrigger}",
);
const clockIndex = renderToolbarControlsBody.indexOf("<ExamClock");
const labTriggerIndex = renderToolbarControlsBody.indexOf("{labValuesTrigger}");
assert.ok(
  clockIndex !== -1 && labTriggerIndex > clockIndex,
  "Shared active exam toolbar controls must render {labValuesTrigger} after ExamClock",
);

const unifiedPortalBlocks = examSource
  .split("{!submitted && hasUnifiedHeader && createPortal(")
  .slice(1);
const unifiedStatusPortal = unifiedPortalBlocks.find((block) => {
  const end = block.indexOf("statusSlot!,");
  if (end === -1) return false;
  const beforeEnd = block.slice(0, end);
  return !beforeEnd.includes("metaSlot!,") && !beforeEnd.includes("progressSlot!,");
});
assert.ok(
  unifiedStatusPortal,
  "Exam.tsx must render the unified focus header statusSlot portal",
);
const unifiedStatusPortalBody = unifiedStatusPortal.slice(
  0,
  unifiedStatusPortal.indexOf("statusSlot!,"),
);
assert.ok(
  unifiedStatusPortalBody.includes('renderToolbarControls("header"'),
  "Unified focus header statusSlot portal must render the shared active toolbar controls",
);

const fallbackStatusBarMatch = examSource.match(
  /<section className="exam-status-bar"[\s\S]*?<\/section>/,
);
assert.ok(
  fallbackStatusBarMatch,
  "Exam.tsx must render the fallback .exam-status-bar header",
);
assert.ok(
  fallbackStatusBarMatch[0].includes('renderToolbarControls("status-bar"'),
  "Fallback .exam-status-bar header must render the shared active toolbar controls",
);

const submittedHeaderMatch = examSource.match(
  /\) : submitted \? \(([\s\S]*?)\) : null\}/,
);
assert.ok(
  submittedHeaderMatch,
  "Exam.tsx must render the submitted results header",
);
assert.ok(
  submittedHeaderMatch[1].includes("{labValuesTrigger}"),
  "Submitted results header must render {labValuesTrigger}",
);
assert.ok(examSource.includes("Clear highlights"), "Exam.tsx must render Clear highlights button");
assert.ok(examSource.includes("data-stem-segment="), "QuestionStem must tag highlightable segments");
assert.ok(examSource.includes('<caption className="sr-only">Question data</caption>'), "QuestionStem must preserve table caption");
assert.ok(examSource.includes('scope="col"') && examSource.includes('scope="row"'), "QuestionStem must preserve table header scopes");

// 7. LabValuesDrawer CSS contract checks (Clarity Desk Layer 3 + no horizontal clipping).
const labDrawerCss = read("components/finals/LabValuesDrawer.module.css");
assert.ok(
  labDrawerCss.includes("width: min(26rem, 38vw);"),
  "LabValuesDrawer desktopSheet must use widened min(26rem, 38vw) width",
);
assert.ok(
  labDrawerCss.includes("border: 1px solid var(--control-line);"),
  "LabValuesDrawer Layer 3 surface must use 1px solid var(--control-line)",
);
assert.ok(
  labDrawerCss.includes("table-layout: fixed;"),
  "LabValuesDrawer table must use table-layout: fixed to prevent horizontal overflow",
);
assert.match(
  labDrawerCss,
  /\.chip\s*\{[^}]*border-radius:\s*var\(--radius-md\);/,
  "LabValuesDrawer category filter chips must use var(--radius-md) (10px) radius",
);
assert.doesNotMatch(
  labDrawerCss,
  /\.rangeCell\s*\{[^}]*white-space:\s*nowrap;/,
  "LabValuesDrawer .rangeCell must allow wrapping for long sex-stratified ranges",
);

// 8. Keyboard accessibility for stem highlights and highlightPopover / clipFallbackMenu focus-exit dismissal (WCAG 2.1.1 / 2.4.11).
const markMatch = examSource.match(/<mark\b[\s\S]*?>[\s\S]*?<\/mark>/);
assert.ok(markMatch, "QuestionStem must render highlighted <mark> elements");
const markMarkup = markMatch[0];
assert.match(markMarkup, /\btabIndex=\{0\}/, "Highlighted <mark> must expose tabIndex={0}");
assert.match(markMarkup, /\brole="button"/, 'Highlighted <mark> must expose role="button"');
assert.match(
  markMarkup,
  /\baria-label=\{`[^`]*\$\{part\.text\}[^`]*`\}/,
  "Highlighted <mark> must include part.text in its aria-label",
);
assert.match(markMarkup, /\bonKeyDown=\{/, "Highlighted <mark> must handle onKeyDown for keyboard activation");

const examCssSource = read("components/finals/Exam.module.css");
assert.match(
  examCssSource,
  /\.stemHighlight:focus-visible\s*\{[\s\S]*?outline:\s*var\(--focus-ring-width,\s*2px\)\s+solid\s+var\(--focus\);[\s\S]*?outline-offset:\s*var\(--focus-ring-offset,\s*2px\);[\s\S]*?\}/,
  "Exam.module.css must define .stemHighlight:focus-visible using --focus-ring-width, --focus, and --focus-ring-offset",
);
assert.match(
  examSource,
  /import\s*\{[\s\S]*?\bresolvePopoverFocusExit\b[\s\S]*?\bshouldDismissDeferredFocusExit\b[\s\S]*?\}\s*from\s*"@\/hooks\/use-anchored-popover"/,
  "Exam.tsx must import resolvePopoverFocusExit and shouldDismissDeferredFocusExit",
);
assert.match(
  examSource,
  /ref=\{clipFallbackMenuRef\}[\s\S]*?className=\{styles\.clipFallbackMenu\}/,
  "Exam.tsx must attach clipFallbackMenuRef to clipFallbackMenu",
);

console.log("verify:lab-drawer-highlighter passed");
