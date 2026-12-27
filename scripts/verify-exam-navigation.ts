import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { attemptLink } from "../components/finals/client";
import {
  deriveExamAttemptState,
  ensureReviewViewHref,
  examDocumentTitle,
  examFocusAfterAttemptState,
  resolveActiveCourseTab,
  resolveCourseWorkspaceKind,
  shouldRewriteReviewView,
} from "../lib/finals/course-navigation";
import {
  CAUTION_THRESHOLD,
  MASTERY_THRESHOLD,
  accuracyTone,
} from "../lib/finals/objectives-mastery";
import {
  FOCUS_RING_CLEARANCE_PX,
  STICKY_CHROME_SKIP_SELECTOR,
  computeFocusClearanceDelta,
} from "../lib/finals/exam-focus-clearance";

// 1. Post-submit lifecycle: exit exam focus, switch title/tab to Review, and
//    rewrite the URL to view=review while preserving review query context.
const submittedState = deriveExamAttemptState({ submittedAt: 1_700_000_000_000 });
assert.equal(submittedState, "submitted");
assert.equal(examFocusAfterAttemptState(submittedState), false, "submitted result exits exam focus");
assert.equal(examDocumentTitle("Pharmacokinetics", submittedState), "Pharmacokinetics · Review");
assert.equal(resolveActiveCourseTab("practice", submittedState), "review", "loaded submitted result activates Review tab");

const submittedHref =
  "https://oucop-2029.app/courses/pharmacokinetics?attempt=att-1&question=q2&section=history&filter=missed&result=missed";
assert.equal(shouldRewriteReviewView(submittedHref), true, "submitted attempt URL without view=review needs rewrite");
const rewrittenHref = ensureReviewViewHref(submittedHref);
const rewritten = new URL(rewrittenHref);
assert.equal(rewritten.searchParams.get("view"), "review");
assert.equal(rewritten.searchParams.get("attempt"), "att-1");
assert.equal(rewritten.searchParams.get("question"), "q2");
assert.equal(rewritten.searchParams.get("section"), "history");
assert.equal(rewritten.searchParams.get("filter"), "missed");
assert.equal(rewritten.searchParams.get("result"), "missed");
assert.equal(shouldRewriteReviewView(rewrittenHref), false, "review URL rewrite is idempotent");
assert.equal(ensureReviewViewHref(rewrittenHref), rewrittenHref);

// 2. Active and failed active-attempt lifecycle.
const activeState = deriveExamAttemptState({ submittedAt: null });
assert.equal(activeState, "active");
assert.equal(examFocusAfterAttemptState(activeState), true, "active attempt enters exam focus");
assert.equal(examDocumentTitle("Pharmacokinetics", activeState), "Pharmacokinetics · Exam focus");
assert.equal(resolveActiveCourseTab("practice", activeState), "practice");

const failedState = deriveExamAttemptState(undefined, "This practice session could not be loaded.");
assert.equal(failedState, "failed");
assert.equal(examFocusAfterAttemptState(failedState), false, "failed active attempt exits exam focus");
assert.equal(resolveActiveCourseTab("practice", failedState), "practice",
  "failed active practice attempt keeps Practice tab highlighted");
assert.equal(resolveActiveCourseTab("review", failedState), "review",
  "explicit review URL keeps Review tab when attempt load fails");
assert.equal(examDocumentTitle("Pharmacokinetics", failedState), undefined);

const idleState = deriveExamAttemptState(undefined);
assert.equal(idleState, "idle");
assert.equal(resolveActiveCourseTab("materials", idleState), "materials", "non-attempt tabs stay unchanged");

// 3. Navigation links route submitted results through the Review view.
assert.equal(attemptLink("pharmacokinetics", "att-1"), "/courses/pharmacokinetics?attempt=att-1");
assert.equal(
  attemptLink("pharmacokinetics", "att-1", { review: true }),
  "/courses/pharmacokinetics?view=review&attempt=att-1",
);
assert.equal(
  attemptLink("pharmacokinetics", "att/1", { review: true }),
  "/courses/pharmacokinetics?view=review&attempt=att%2F1",
);

// 4. Objective tone thresholds (good / caution / danger).
assert.equal(MASTERY_THRESHOLD, 80);
assert.equal(CAUTION_THRESHOLD, 60);
assert.equal(accuracyTone(null), "neutral");
assert.equal(accuracyTone(100), "good");
assert.equal(accuracyTone(80), "good", "80% is the good lower bound");
assert.equal(accuracyTone(79), "caution", "79% enters caution");
assert.equal(accuracyTone(60), "caution", "60% is the caution lower bound");
assert.equal(accuracyTone(59), "danger", "59% enters danger");
assert.equal(accuracyTone(0), "danger");

// 5. CourseWorkspace attempt-first review behavior.
assert.equal(resolveCourseWorkspaceKind("review", "att-1"), "exam",
  "review view with an attempt renders the attempt-first Exam surface");
assert.equal(resolveCourseWorkspaceKind("practice", "att-1"), "exam",
  "practice view with an attempt renders the Exam surface");
assert.equal(resolveCourseWorkspaceKind("materials", "att-1"), "materials",
  "materials view still wins over an attempt");
assert.equal(resolveCourseWorkspaceKind("review"), "review");
assert.equal(resolveCourseWorkspaceKind("practice"), "practice");
assert.equal(resolveCourseWorkspaceKind("tutor"), "practice");

// 6. Verify the shipped components wire these lifecycle helpers.
function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8");
}

const examSource = source("../components/finals/Exam.tsx");
assert.match(examSource, /deriveExamAttemptState\(attempt, loadError\)/);
assert.match(examSource, /examFocus\.setAttemptState\(nextState\)/);
assert.match(examSource, /examFocus\.setExamFocus\(examFocusAfterAttemptState\(nextState\)\)/);
assert.match(examSource, /shouldRewriteReviewView\(window\.location\.href\)/);
assert.match(
  examSource,
  /window\.history\.replaceState\(window\.history\.state, "", ensureReviewViewHref\(window\.location\.href\)\)/,
);
assert.match(examSource, /accuracyTone\(objPct\)/);
assert.match(
  examSource,
  /!submitted && hasUnifiedHeader && createPortal\([\s\S]*?focus-mode-pill[\s\S]*?FEEDBACK_FIELD_LABEL[\s\S]*?feedbackModeLabel\(attempt\.mode\)[\s\S]*?metaSlot!/,
  "unified focus metaSlot portal renders feedbackModeLabel(attempt.mode) with focus-mode-pill",
);

const shellSource = source("../components/finals/CourseShell.tsx");
assert.match(shellSource, /resolveActiveCourseTab\(initialTab, attemptState\)/);
assert.doesNotMatch(shellSource, /hasAttempt && !inExamFocus/,
  "CourseShell must not infer Review from any loaded attempt");

const workspaceSource = source("../components/finals/CourseWorkspace.tsx");
assert.match(workspaceSource, /resolveCourseWorkspaceKind\(view, attempt\)/);
assert.match(workspaceSource, /kind === "exam" && attempt/);

// 7. Mobile Exam Focus focusin scroll clearance math (WCAG 2.2 SC 2.4.11).
assert.equal(FOCUS_RING_CLEARANCE_PX >= 4, true, "clearance buffer covers 2px focus ring + 2px offset");
assert.match(STICKY_CHROME_SKIP_SELECTOR, /\.site-header/);
assert.match(STICKY_CHROME_SKIP_SELECTOR, /\.exam-status-bar/);
assert.match(STICKY_CHROME_SKIP_SELECTOR, /\.question-controls/);
assert.match(STICKY_CHROME_SKIP_SELECTOR, /dialog\[open\]/);

// Top obstruction: Flag button at y=4 under a 68px sticky focus-header.
const topDelta = computeFocusClearanceDelta({
  targetRect: { top: 4, bottom: 48, width: 84, height: 44 },
  viewportHeight: 844,
  topObstructionBottom: 68,
  bottomObstructionTop: 724,
});
assert.equal(topDelta, 4 - (68 + FOCUS_RING_CLEARANCE_PX), "scrolls up by minimal delta to clear top sticky header + focus ring");
assert.equal(4 - topDelta >= 68 + FOCUS_RING_CLEARANCE_PX, true);

// Bottom obstruction: Strike-through button at y=706..750 behind sticky .question-controls starting at y=720.
const bottomDelta = computeFocusClearanceDelta({
  targetRect: { top: 706, bottom: 750, width: 44, height: 44 },
  viewportHeight: 844,
  topObstructionBottom: 68,
  bottomObstructionTop: 720,
});
assert.equal(bottomDelta, 750 - (720 - FOCUS_RING_CLEARANCE_PX), "scrolls down by minimal delta to clear sticky footer + focus ring");
assert.equal(750 - bottomDelta <= 720 - FOCUS_RING_CLEARANCE_PX, true);

// Already unobstructed control inside safe band: zero scroll.
assert.equal(
  computeFocusClearanceDelta({
    targetRect: { top: 200, bottom: 260, width: 320, height: 60 },
    viewportHeight: 844,
    topObstructionBottom: 68,
    bottomObstructionTop: 720,
  }),
  0,
  "unobstructed control does not scroll",
);

// Tall control exceeding safe band: aligns top to safeTop without pushing top under header.
const tallDelta = computeFocusClearanceDelta({
  targetRect: { top: 150, bottom: 900, width: 350, height: 750 },
  viewportHeight: 844,
  topObstructionBottom: 68,
  bottomObstructionTop: 720,
});
assert.equal(tallDelta, 150 - (68 + FOCUS_RING_CLEARANCE_PX), "tall element clamps scroll so top stays below sticky header");

// Desktop non-sticky footer (bottomObstructionTop === viewportHeight): no false footer scroll.
assert.equal(
  computeFocusClearanceDelta({
    targetRect: { top: 760, bottom: 820, width: 600, height: 60 },
    viewportHeight: 900,
    topObstructionBottom: 56,
    bottomObstructionTop: 900,
  }),
  0,
  "desktop viewport without sticky footer does not scroll visible lower controls",
);

// 8. Verify Exam.tsx wires focusin clearance + ResizeObserver re-attachment and Exam.module.css sizes .review-actions summary.
assert.match(examSource, /document\.addEventListener\("focusin", handleFocusIn\)/);
assert.match(examSource, /window\.scrollBy\(\{ top: delta, behavior: "instant" \}\)/);
assert.match(examSource, /\[examFocusActive, attemptId, activeQuestionId, hasUnifiedHeader\]/);

const examCss = source("../components/finals/Exam.module.css");
assert.match(examCss, /\.review-actions summary[\s\S]*min-height:\s*var\(--target-min,\s*2\.75rem\)/);

console.log("Exam navigation, focus clearance, summary target, objective tone, and CourseWorkspace checks passed.");
