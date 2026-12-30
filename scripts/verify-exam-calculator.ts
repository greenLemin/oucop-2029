import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Decimal from "decimal.js";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CALCULATOR_DOCK_CORNERS,
  appendFunctionToken,
  appendMemoryRecall,
  backspaceExpression,
  clampCalculatorPosition,
  clearLastEntry,
  evaluateCalculatorExpression,
  getCalculatorDockPosition,
  getNextCalculatorDockCorner,
  toggleExpressionSign,
} from "../lib/finals/calculator-engine";
import {
  EXAM_SHORTCUT_BLOCK_SELECTOR,
  isExamShortcutBlockedTarget,
} from "../lib/finals/exam-shortcuts";
import { STICKY_CHROME_SKIP_SELECTOR } from "../lib/finals/exam-focus-clearance";

const root = process.cwd();
const read = (relPath: string) => fs.readFileSync(path.join(root, relPath), "utf8");

// 1. Pharmacy calculation expressions with decimal.js precision
const pkElimination = evaluateCalculatorExpression("ln(35 / 16) / (7 - 2)");
assert.equal(pkElimination.ok, true, "ln(35 / 16) / (7 - 2) must evaluate");
if (pkElimination.ok) {
  const expected = new Decimal(35).div(16).ln().div(new Decimal(7).minus(2));
  assert.equal(
    pkElimination.decimal.toFixed(6, Decimal.ROUND_HALF_UP),
    expected.toFixed(6, Decimal.ROUND_HALF_UP),
    "first-order elimination rate matches decimal.js calculation-templates precision",
  );
  assert.equal(pkElimination.decimal.toFixed(3, Decimal.ROUND_HALF_UP), "0.157");
}

const exactCases: [string, string][] = [
  ["24 × 18.5", "444"],
  ["450 ÷ 1.5", "300"],
  ["35 * (1 + (-15) / 100)", "29.75"],
  ["(35 + 16) * (7 - 2) / 2", "127.5"],
  ["100 * 120 * 500 / (200 * 500)", "60"],
  ["500 * 15 / (4 + 15)", "394.736842105"],
  ["12 / (0.2 * 2.5 + 0.1)", "20"],
  ["0.5 * 4 * 2 * 14", "56"],
  ["0.1 + 0.2", "0.3"],
  ["log(1000)", "3"],
  ["pow10(3)", "1000"],
  ["10^(2)", "100"],
  ["2^3^2", "512"],
  ["2^-3", "0.125"],
  ["sqrt(144)", "12"],
  ["√81", "9"],
  ["inv(4)", "0.25"],
  ["50%", "0.5"],
  ["200 * 50%", "100"],
  ["2(3 + 4)", "14"],
  ["(2 + 3)(4 + 5)", "45"],
  ["exp(0)", "1"],
];

for (const [expr, expected] of exactCases) {
  const res = evaluateCalculatorExpression(expr);
  assert.equal(res.ok, true, `Expected "${expr}" to succeed, got ${res.ok ? res.value : res.error}`);
  if (res.ok) {
    assert.equal(res.value, expected, `Expression "${expr}" evaluated to ${res.value}, expected ${expected}`);
  }
}

const piRes = evaluateCalculatorExpression("2π");
assert.equal(piRes.ok, true, "2π must evaluate");
if (piRes.ok) {
  assert.equal(piRes.decimal.toFixed(5, Decimal.ROUND_HALF_UP), "6.28319");
}

// 2. Domain & syntax error handling
const errorCases = [
  "1 / 0",
  "ln(0)",
  "ln(-5)",
  "log(0)",
  "sqrt(-4)",
  "inv(0)",
  "((2 + 3)",
  "",
  "foo(5)",
];
for (const bad of errorCases) {
  const res = evaluateCalculatorExpression(bad);
  assert.equal(res.ok, false, `Expected "${bad}" to fail`);
}

// 3. Expression sign toggle & CE helpers
assert.equal(toggleExpressionSign("42"), "-42");
assert.equal(toggleExpressionSign("-42"), "42");
assert.equal(toggleExpressionSign("10 + 5"), "10 + (-5)");
assert.equal(toggleExpressionSign("10 + (-5)"), "10 + 5");
assert.equal(clearLastEntry("12 + 345"), "12 +");
assert.equal(clearLastEntry("ln("), "");
assert.equal(clearLastEntry("10^("), "");
assert.equal(clearLastEntry("1/("), "");
assert.equal(clearLastEntry("2 × 10^("), "2 ×");
assert.equal(clearLastEntry("2 × 1/("), "2 ×");
assert.equal(clearLastEntry("2 × (-1e-7)"), "2 ×");

assert.equal(backspaceExpression("10^("), "");
assert.equal(backspaceExpression("1/("), "");
assert.equal(backspaceExpression("2 × 10^("), "2 ×");
assert.equal(backspaceExpression("2 × 1/("), "2 ×");
assert.equal(backspaceExpression("5 + ln("), "5 +");
assert.equal(backspaceExpression("123"), "12");

// Implicit multiplication on 10^x, 1/x, and MR
const pow10AfterDigit = `${appendFunctionToken("2", "10^(")}-3)`;
assert.equal(pow10AfterDigit, "2 × 10^(-3)");
const pow10Res = evaluateCalculatorExpression(pow10AfterDigit);
assert.equal(pow10Res.ok, true);
if (pow10Res.ok) {
  assert.equal(pow10Res.value, "0.002");
}

const invAfterDigit = `${appendFunctionToken("2", "1/(")}4)`;
assert.equal(invAfterDigit, "2 × 1/(4)");
const invRes = evaluateCalculatorExpression(invAfterDigit);
assert.equal(invRes.ok, true);
if (invRes.ok) {
  assert.equal(invRes.value, "0.5");
}

assert.equal(appendFunctionToken("", "10^("), "10^(");
assert.equal(appendFunctionToken("0", "1/("), "1/(");
assert.equal(appendFunctionToken("5 + ", "10^("), "5 + 10^(");
assert.equal(appendFunctionToken("2.", "10^("), "2. × 10^(");
assert.equal(appendFunctionToken("(1 + 2)", "10^("), "(1 + 2) × 10^(");
assert.equal(appendFunctionToken("50%", "1/("), "50% × 1/(");
assert.equal(appendFunctionToken("π", "10^("), "π × 10^(");
assert.equal(appendFunctionToken("pi", "1/("), "pi × 1/(");
assert.equal(appendFunctionToken("e", "10^("), "e × 10^(");
assert.equal(appendFunctionToken("2", "ln("), "2ln(");

const mrPositive = appendMemoryRecall("2", "5");
assert.equal(mrPositive, "2 × 5");
const mrPositiveRes = evaluateCalculatorExpression(mrPositive);
assert.equal(mrPositiveRes.ok, true);
if (mrPositiveRes.ok) {
  assert.equal(mrPositiveRes.value, "10");
}

const mrDecimal = appendMemoryRecall("1.5", "2.5");
assert.equal(mrDecimal, "1.5 × 2.5");
const mrDecimalRes = evaluateCalculatorExpression(mrDecimal);
assert.equal(mrDecimalRes.ok, true);
if (mrDecimalRes.ok) {
  assert.equal(mrDecimalRes.value, "3.75");
}

const mrNegative = appendMemoryRecall("2", "-3");
assert.equal(mrNegative, "2 × (-3)");
const mrNegativeRes = evaluateCalculatorExpression(mrNegative);
assert.equal(mrNegativeRes.ok, true);
if (mrNegativeRes.ok) {
  assert.equal(mrNegativeRes.value, "-6");
}

assert.equal(appendMemoryRecall("", "-3"), "-3");
assert.equal(appendMemoryRecall("0", "-3"), "-3");
assert.equal(appendMemoryRecall("5 + ", "-3"), "5 + (-3)");
assert.equal(appendMemoryRecall("2", "-1e-7"), "2 × (-1e-7)");
const mrSciRes = evaluateCalculatorExpression(appendMemoryRecall("2", "-1e-7"));
assert.equal(mrSciRes.ok, true);
if (mrSciRes.ok) {
  assert.equal(mrSciRes.value, "-2e-7");
}

// Scientific notation sign toggle & CE regression checks
const toggledSci = toggleExpressionSign("1.5e-3");
assert.equal(toggledSci, "-1.5e-3");
assert.equal(toggleExpressionSign(toggledSci), "1.5e-3");
assert.equal(toggleExpressionSign("-1.5e-3"), "1.5e-3");
const toggledSciEval = evaluateCalculatorExpression(toggledSci);
assert.equal(toggledSciEval.ok, true, 'evaluateCalculatorExpression("-1.5e-3") must succeed');
if (toggledSciEval.ok) {
  assert.equal(toggledSciEval.value, "-0.0015");
}

assert.equal(toggleExpressionSign("10 + 1.5e-3"), "10 + (-1.5e-3)");
assert.equal(toggleExpressionSign("10 + (-1.5e-3)"), "10 + 1.5e-3");
assert.equal(toggleExpressionSign("2.5E+4"), "-2.5E+4");
assert.equal(toggleExpressionSign("-2.5E+4"), "2.5E+4");
assert.equal(toggleExpressionSign("10 + 2.5E+4"), "10 + (-2.5E+4)");
assert.equal(toggleExpressionSign("10 + (-2.5E+4)"), "10 + 2.5E+4");
assert.equal(toggleExpressionSign("2e-3 + 1.5e-3"), "2e-3 + (-1.5e-3)");
assert.equal(toggleExpressionSign("2e-3 + (-1.5e-3)"), "2e-3 + 1.5e-3");

assert.equal(clearLastEntry("1.5e-3"), "");
assert.equal(clearLastEntry("-1.5e-3"), "-");
assert.equal(clearLastEntry("2.5E+4"), "");
assert.equal(clearLastEntry("10 + 1.5e-3"), "10 +");
assert.equal(clearLastEntry("10 + (-1.5e-3)"), "10 +");
assert.equal(clearLastEntry("10 + 2.5E+4"), "10 +");
assert.equal(clearLastEntry("2e-3 + 1.5e-3"), "2e-3 +");

// 4. Viewport drag clamping & corner docking presets
assert.deepEqual(
  clampCalculatorPosition({
    left: -100,
    top: -50,
    width: 360,
    height: 520,
    viewportWidth: 1280,
    viewportHeight: 800,
  }),
  { left: 8, top: 8 },
);
assert.deepEqual(
  clampCalculatorPosition({
    left: 2000,
    top: 1500,
    width: 360,
    height: 520,
    viewportWidth: 1280,
    viewportHeight: 800,
  }),
  { left: 912, top: 272 },
);

assert.deepEqual(CALCULATOR_DOCK_CORNERS, ["bottom-right", "bottom-left", "top-right", "top-left"]);
assert.equal(getNextCalculatorDockCorner("bottom-right"), "bottom-left");
assert.equal(getNextCalculatorDockCorner("bottom-left"), "top-right");
assert.equal(getNextCalculatorDockCorner("top-right"), "top-left");
assert.equal(getNextCalculatorDockCorner("top-left"), "bottom-right");

assert.deepEqual(
  getCalculatorDockPosition({
    corner: "bottom-right",
    width: 360,
    height: 520,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 16,
  }),
  { left: 904, top: 264 },
);
assert.deepEqual(
  getCalculatorDockPosition({
    corner: "bottom-left",
    width: 360,
    height: 520,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 16,
  }),
  { left: 16, top: 264 },
);
assert.deepEqual(
  getCalculatorDockPosition({
    corner: "top-right",
    width: 360,
    height: 520,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 16,
    topMargin: 72,
  }),
  { left: 904, top: 72 },
);
assert.deepEqual(
  getCalculatorDockPosition({
    corner: "top-left",
    width: 360,
    height: 520,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 16,
    topMargin: 72,
  }),
  { left: 16, top: 72 },
);
// Constrained viewport clamps corner dock coordinates safely within viewport bounds
assert.deepEqual(
  getCalculatorDockPosition({
    corner: "bottom-right",
    width: 360,
    height: 520,
    viewportWidth: 320,
    viewportHeight: 480,
    margin: 16,
  }),
  { left: 8, top: 8 },
);

// 5. CSP safety: zero eval() or new Function()
for (const file of ["lib/finals/calculator-engine.ts", "components/finals/ExamCalculator.tsx"]) {
  const src = read(file);
  assert.doesNotMatch(src, /\beval\s*\(/, `${file} must not call eval()`);
  assert.doesNotMatch(src, /\bnew\s+Function\b/, `${file} must not call new Function()`);
}

// 6. Shortcut and focus-clearance blocking
assert.ok(
  EXAM_SHORTCUT_BLOCK_SELECTOR.includes("[data-exam-calculator]"),
  "EXAM_SHORTCUT_BLOCK_SELECTOR must include [data-exam-calculator]",
);
assert.ok(
  STICKY_CHROME_SKIP_SELECTOR.includes("[data-exam-calculator]"),
  "STICKY_CHROME_SKIP_SELECTOR must include [data-exam-calculator]",
);
assert.equal(
  isExamShortcutBlockedTarget({
    closest: (selector: string) => selector.includes("[data-exam-calculator]") ? {} : null,
  }),
  true,
  "isExamShortcutBlockedTarget must block targets inside [data-exam-calculator]",
);

// 7. Exam.tsx integration checks
const examSrc = read("components/finals/Exam.tsx");
assert.match(
  examSrc,
  /data-exam-calculator-trigger=\{calculatorTrigger\}/,
  "Toolbar helper must forward data-exam-calculator-trigger",
);
assert.match(
  examSrc,
  /renderToolbarControls\("header",\s*"citation-pill focus-formula-link"\)/,
  "Unified focus header must render Calculator trigger via toolbar helper",
);
assert.match(
  examSrc,
  /renderToolbarControls\("status-bar",\s*"citation-pill"\)/,
  "Fallback status bar must render Calculator trigger via toolbar helper",
);
assert.match(examSrc, /data-exam-calculator-trigger="written"/, "Written-answer fieldset must render inline Calculator trigger");
assert.match(examSrc, /lazy\(\(\) => import\("\.\/ExamCalculator"\)\)/, "ExamCalculator must be lazy-loaded to keep Exam initial chunk lean");
assert.match(
  examSrc,
  /document\.querySelector<HTMLElement>\('\[data-exam-calculator="true"\]'\)/,
  "Exam.tsx handleFocusIn must account for an open non-modal desktop calculator",
);

const calcSrc = read("components/finals/ExamCalculator.tsx");
assert.match(calcSrc, /\buseSyncExternalStore\b/, "ExamCalculator must subscribe to mobile viewport with useSyncExternalStore");
assert.match(calcSrc, /\buseNativeDialog\b/, "ExamCalculator must use useNativeDialog for mobile modal sheet");
assert.match(calcSrc, /\bwrapModalTabFocus\b/, "ExamCalculator must trap Tab focus in mobile modal sheet");
assert.match(calcSrc, /aria-modal="true"/, "Mobile calculator dialog must set aria-modal=\"true\"");
assert.match(calcSrc, /closedby="any"/, "Mobile calculator dialog must set closedby=\"any\"");

const calcCss = read("components/finals/ExamCalculator.module.css");
assert.match(calcCss, /\.mobileDialog\s*\{/, "ExamCalculator.module.css must style .mobileDialog");
assert.match(calcCss, /\.mobileDialog::backdrop\s*\{/, "ExamCalculator.module.css must style .mobileDialog::backdrop");
assert.match(
  calcCss,
  /@media\s*\(max-width:\s*54rem\)[\s\S]*\.dockBtn\s*\{[\s\S]*display:\s*none/,
  "ExamCalculator.module.css must hide .dockBtn on mobile viewports",
);

// 8. SSR smoke test of ExamCalculator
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

try {
  const calcMod = await import(pathToFileURL(path.join(root, "components/finals/ExamCalculator.tsx")).href);
  const ExamCalculator = calcMod.default;

  const closedHtml = renderToStaticMarkup(
    React.createElement(ExamCalculator, { open: false, onClose: () => {} }),
  );
  assert.equal(closedHtml, "", "Closed ExamCalculator should render empty markup");

  const openHtml = renderToStaticMarkup(
    React.createElement(ExamCalculator, { open: true, onClose: () => {} }),
  );
  assert.ok(openHtml.includes('data-exam-calculator="true"'), "Root must carry data-exam-calculator");
  assert.ok(openHtml.includes("5-function"), "Must render 5-function mode button");
  assert.ok(openHtml.includes("Scientific"), "Must render Scientific mode button");
  assert.ok(openHtml.includes("History (0)"), "Must render collapsible History toggle");
  assert.ok(!openHtml.includes("aria-controls="), "Collapsed History button must omit aria-controls");
  for (const label of ["MC", "MR", "M+", "M-", "CE", "ln", "log", "1/x", "π"]) {
    assert.ok(openHtml.includes(label), `Expected calculator key "${label}" in rendered markup`);
  }
  // WCAG 2.2 SC 2.5.3 Label in Name: all nine scientific & memory keys start with their visible text
  const expectedAccessibleLabels = [
    "ex, e to the power of x",
    "10x, 10 to the power of x",
    "xy, x to the power of y",
    "1/x, reciprocal",
    "MC, memory clear",
    "MR, memory recall",
    "M+, memory add",
    "M-, memory subtract",
    "CE, clear entry",
  ];
  for (const ariaLabel of expectedAccessibleLabels) {
    assert.ok(
      openHtml.includes(`aria-label="${ariaLabel}"`),
      `Expected WCAG 2.5.3 aria-label="${ariaLabel}" in rendered markup`,
    );
  }
  assert.ok(
    openHtml.includes('aria-label="Dock calculator to bottom left"'),
    "Desktop calculator header must render single-pointer corner dock button",
  );
  assert.ok(
    openHtml.includes('role="status" aria-live="polite"'),
    "Calculator must render live status region for dock announcements",
  );

  const dockedHtml = renderToStaticMarkup(
    React.createElement(ExamCalculator, {
      open: true,
      onClose: () => {},
      dockRightOffset: "calc(min(26rem, 38vw) + 0.75rem + 12px)",
    }),
  );
  assert.ok(
    dockedHtml.includes("--calc-dock-right:calc(min(26rem, 38vw) + 0.75rem + 12px)"),
    "Undragged ExamCalculator must forward dockRightOffset to --calc-dock-right",
  );
} finally {
  styleStubHook.deregister();
}

// 9. Mobile sheet height/radius/backdrop and desktop docking CSS/Exam wiring checks
assert.ok(
  calcCss.includes("max-height: min(90dvh, 42rem);"),
  "Mobile ExamCalculator sheet must raise max-height above scientific keypad height",
);
assert.ok(
  calcCss.includes("border-radius: var(--radius-xl) var(--radius-xl) 0 0;"),
  "Mobile ExamCalculator sheet must use var(--radius-xl) (18px) top corners",
);
assert.ok(
  calcCss.includes("background: var(--backdrop);"),
  "Mobile ExamCalculator backdrop must use var(--backdrop)",
);
assert.ok(
  examSrc.includes("dockRightOffset={"),
  "Exam.tsx must coordinate ExamCalculator desktop dockRightOffset with active drawers",
);

console.log("All exam calculator engine, CSP, shortcut-blocking, and SSR checks passed.");
