import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import module from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { attemptLink } from "../components/finals/client";
import {
  EXAM_TIMER_HIDDEN_CHANGE_EVENT,
  EXAM_TIMER_HIDDEN_STORAGE_KEY,
  TimeRemaining,
  getTimerMilestoneAnnouncements,
  getTimerPresentation,
  parseTimerHiddenPreference,
  readTimerHiddenPreference,
  resetTimerHiddenFallbackForTesting,
  writeTimerHiddenPreference,
} from "../components/finals/TimeRemaining";
import {
  buildMaterialTutorHref,
  deriveExamAttemptState,
  ensureReviewViewHref,
  examDocumentTitle,
  examFocusAfterAttemptState,
  resolveActiveCourseTab,
  resolveCourseWorkspaceKind,
  shouldOpenMaterialGroup,
  shouldRewriteReviewView,
} from "../lib/finals/course-navigation";
import {
  CAUTION_THRESHOLD,
  MASTERY_THRESHOLD,
  accuracyTone,
  summarizeAttemptObjectives,
} from "../lib/finals/objectives-mastery";
import {
  FOCUS_RING_CLEARANCE_PX,
  STICKY_CHROME_SKIP_SELECTOR,
  computeFocusClearanceDelta,
} from "../lib/finals/exam-focus-clearance";
import {
  formatActiveFilterClearedMessage,
  formatQuestionSubsetSuffix,
  resolveActiveFilterTargetIndex,
  resolveExamNavigation,
} from "../lib/finals/exam-navigation";
import { countStudyDeskBadge, type StudyItem } from "../lib/finals/study-items";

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

// 9. Post-exam objective summary: auto-expand when weak (<80%), collapse when all mastered (>=80%), sort lowest accuracy first.
const weakSummary = summarizeAttemptObjectives([
  { id: "o-steward", title: "Select targeted de-escalation therapy", topic: "Antibiotic Stewardship", correct: 4, total: 4 },
  { id: "o-beta-b", title: "Identify beta-lactamase inhibitor combinations", topic: "Beta-Lactam Pharmacology", correct: 2, total: 3 },
  { id: "o-beta-a", title: "Differentiate extended-spectrum penicillins", topic: "Beta-Lactam Pharmacology", correct: 2, total: 4 },
  { id: "o-beta-tie", title: "Apply carbapenem dosing intervals", topic: "Beta-Lactam Pharmacology", correct: 2, total: 4 },
  { id: "o-renal", title: "Adjust vancomycin loading and maintenance doses", topic: "Renal Dose Adjustments", correct: 1, total: 3 },
]);
assert.equal(weakSummary.hasWeakObjectives, true, "weak objectives below 80% expand Performance by objective");
assert.equal(weakSummary.weakCount, 4);
assert.equal(weakSummary.testedCount, 5);
assert.equal(weakSummary.summaryLabel, "4 need review · 5 tested");
assert.deepEqual(
  weakSummary.groups.map((g) => g.topic),
  ["Renal Dose Adjustments", "Beta-Lactam Pharmacology", "Antibiotic Stewardship"],
  "topic groups sort by accuracy ascending",
);
assert.deepEqual(
  weakSummary.groups[1].objectives.map((o) => o.id),
  ["o-beta-tie", "o-beta-a", "o-beta-b"],
  "objectives within a topic sort by accuracy ascending with title tie-breaker",
);

const singularWeak = summarizeAttemptObjectives([
  { id: "o-1", title: "Objective A", topic: "Topic A", correct: 1, total: 2 },
  { id: "o-2", title: "Objective B", topic: "Topic B", correct: 4, total: 5 },
]);
assert.equal(singularWeak.hasWeakObjectives, true);
assert.equal(singularWeak.summaryLabel, "1 needs review · 2 tested");

const masteredSummary = summarizeAttemptObjectives([
  { id: "o-b", title: "Beta objective", topic: "Topic B", correct: 4, total: 5 },
  { id: "o-a", title: "Alpha objective", topic: "Topic A", correct: 4, total: 5 },
  { id: "o-c", title: "Gamma objective", topic: "Topic C", correct: 3, total: 3 },
]);
assert.equal(masteredSummary.hasWeakObjectives, false, "all objectives >=80% keep Performance by objective collapsed");
assert.equal(masteredSummary.weakCount, 0);
assert.equal(masteredSummary.summaryLabel, "All 3 mastered");
assert.deepEqual(
  masteredSummary.groups.map((g) => g.topic),
  ["Topic A", "Topic B", "Topic C"],
  "equal topic accuracies tie-break alphabetically",
);

const singleMastered = summarizeAttemptObjectives([
  { id: "o-only", title: "Only objective", topic: "", correct: 5, total: 5 },
]);
assert.equal(singleMastered.hasWeakObjectives, false);
assert.equal(singleMastered.summaryLabel, "1 mastered");
assert.equal(singleMastered.groups[0].topic, "General");

// 10. Verify Exam, CourseWorkspace, Practice, GuestPractice, and QuickDrillsPanel wire per-objective drill availability and CTAs.
assert.match(examSource, /summarizeAttemptObjectives\(attempt\.objectives\)/);
assert.match(examSource, /hasCatalogDrills = false/);
assert.match(examSource, /drillableObjectiveIds = \[\]/);
assert.match(examSource, /hasCatalogDrills && drillableObjectiveIdSet\.has\(objective\.id\)/);
assert.match(examSource, /resolveZeroMissedExamCta\(course, \{ hasDrills, hasPremade \}\)/);
assert.match(examSource, /\?tool=drills&objective=/);
assert.match(examSource, /\?tool=ai&objective=/);
assert.match(examSource, /`\$\{tutor\}&objective=\$\{encodedId\}`/);
assert.match(examSource, /action:\s*"start"[\s\S]*mode:\s*"study"[\s\S]*focus:\s*objectiveId/);
assert.match(workspaceSource, /hasCatalogDrills=\{capabilities\.hasCatalogDrills\}/);
assert.match(workspaceSource, /hasDrills=\{capabilities\.hasDrills\}/);
assert.match(workspaceSource, /hasPremade=\{capabilities\.hasPremade\}/);
assert.match(workspaceSource, /drillableObjectiveIds=\{capabilities\.drillableObjectiveIds\}/);

const guestPracticeSource = source("../components/finals/GuestPractice.tsx");
assert.match(guestPracticeSource, /hasCatalogDrills=\{hasCatalogDrills\}/);
assert.match(guestPracticeSource, /drillableObjectiveIds=\{drillableObjectiveIds\}/);
assert.match(guestPracticeSource, /resolveDrillFocus\(id, objectives, drillableObjectiveIds\)/);

const practiceSource = source("../components/finals/Practice.tsx");
assert.match(practiceSource, /drillableObjectiveIds=\{drillableObjectiveIds\}/);
assert.match(practiceSource, /resolveDrillFocus\(id, objectives, drillableObjectiveIds\)/);

// 11. Study desk badge count includes due non-suspended cards plus saved guides/quizzes,
//     while excluding default plan records, notes, suspended/future cards, and deleted items.
const now = 1_700_000_000_000;
const planOnly: StudyItem[] = [
  { id: "study-plan", kind: "plan", title: "Study plan", body: "", minutes: 20, updatedAt: now },
];
assert.equal(countStudyDeskBadge(planOnly, now), 0, "default plan record does not increment Study desk badge");

const mixedDeskItems: StudyItem[] = [
  ...planOnly,
  { id: "card-due", kind: "card", title: "Due card", body: "Back", dueAt: now - 1000, updatedAt: now },
  { id: "card-no-due", kind: "card", title: "Immediate card", body: "Back", updatedAt: now },
  { id: "card-future", kind: "card", title: "Future card", body: "Back", dueAt: now + 60_000, updatedAt: now },
  { id: "card-suspended", kind: "card", title: "Suspended card", body: "Back", dueAt: now - 1000, suspended: true, updatedAt: now },
  { id: "guide-1", kind: "guide", title: "Saved guide", body: "Notes", updatedAt: now },
  { id: "quiz-1", kind: "quiz", title: "Saved quiz", body: "Questions", updatedAt: now },
  { id: "note-1", kind: "note", title: "Note", body: "Text", updatedAt: now },
  { id: "guide-deleted", kind: "guide", title: "Deleted guide", body: "Gone", deleted: true, updatedAt: now },
];
assert.equal(
  countStudyDeskBadge(mixedDeskItems, now),
  4,
  "badge counts due non-suspended cards (2) plus saved guide (1) and quiz (1)",
);
assert.equal(
  countStudyDeskBadge([{ id: "guide-only", kind: "guide", title: "Guide", body: "Body", updatedAt: now }], now),
  1,
  "saving a guide with 0 due flashcards produces badge count 1",
);

// 12. Verify aligned review handoffs, desk badge wiring, and labels across components.
const chatDeskSource = source("../components/chat/ChatDesk.tsx");
assert.match(chatDeskSource, /review:\s*courseHref \+ "\?view=review&section=desk"/);

const studyOptionsSource = source("../components/chat/StudyOptions.tsx");
assert.match(studyOptionsSource, /<a href=\{library\.review\}>Saved in Study desk<\/a>/);

const reviewNavSource = source("../components/finals/ReviewNavigation.tsx");
assert.match(reviewNavSource, /setSection\(s === "desk" \|\| s === "history" \|\| s === "objectives" \? s : "queue"\)/);

const reviewSource = source("../components/finals/Review.tsx");
assert.match(reviewSource, /countStudyDeskBadge\(study\.items,\s*reviewClock\)/);
assert.match(reviewSource, /onOpenStudyDesk=\{\(\) => navigate\("desk", filter, \{ desk: "plan" \}\)\}/);

assert.match(guestPracticeSource, /countStudyDeskBadge\(study\.items,\s*reviewClock\)/);
assert.match(guestPracticeSource, /onOpenStudyDesk=\{\(\) => navigate\("desk", filter, \{ desk: "plan" \}\)\}/);

assert.match(examSource, /href=\{tutor \+ "&focus=plan"\}[^>]*>Ask Tutor for study plan<\/a>/);

const chatSidebarSource = source("../components/chat/ChatSidebar.tsx");
assert.match(chatSidebarSource, /\{backHref \? "Back to course" : "Courses"\}/);

// 13. Timer visibility preference persistence and in-memory fallback.
function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
  };
}

const originalWindow = (globalThis as { window?: unknown }).window;
try {
  const dispatchedEvents: string[] = [];
  const localStorageMock = createMemoryStorage();
  const sessionStorageMock = createMemoryStorage();
  const mockWindow = {
    localStorage: localStorageMock,
    sessionStorage: sessionStorageMock,
    dispatchEvent: (event: Event) => {
      dispatchedEvents.push(event.type);
      return true;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as { window?: unknown }).window = mockWindow;
  resetTimerHiddenFallbackForTesting();

  assert.equal(parseTimerHiddenPreference(null), false);
  assert.equal(parseTimerHiddenPreference("hidden"), true);
  assert.equal(readTimerHiddenPreference(), false, "timer defaults to visible");

  writeTimerHiddenPreference(true);
  assert.equal(localStorageMock.getItem(EXAM_TIMER_HIDDEN_STORAGE_KEY), "hidden");
  assert.equal(readTimerHiddenPreference(), true, "timer hidden preference persists in localStorage");
  assert.equal(dispatchedEvents.at(-1), EXAM_TIMER_HIDDEN_CHANGE_EVENT);

  writeTimerHiddenPreference(false);
  assert.equal(localStorageMock.getItem(EXAM_TIMER_HIDDEN_STORAGE_KEY), null);
  assert.equal(readTimerHiddenPreference(), false, "showing timer clears hidden storage key");

  // Private browsing / quota error fallback stays in-memory without throwing.
  mockWindow.localStorage = {
    getItem: () => { throw new Error("Storage blocked"); },
    setItem: () => { throw new Error("Quota exceeded"); },
    removeItem: () => { throw new Error("Storage blocked"); },
    clear: () => {},
  };
  writeTimerHiddenPreference(true);
  assert.equal(readTimerHiddenPreference(), true, "in-memory fallback preserves hidden state when localStorage throws");
  writeTimerHiddenPreference(false);
  assert.equal(readTimerHiddenPreference(), false, "in-memory fallback toggles back to visible when localStorage throws");
  resetTimerHiddenFallbackForTesting();

  // 14. Five-minute urgent warning visibility, Label-in-Name alignment, and milestone live regions.
  const calmVisible = getTimerPresentation(300, false);
  assert.equal(calmVisible.isUrgent, false, "300 seconds is not yet urgent");
  assert.equal(calmVisible.visibleLabel, "5:00");
  assert.ok(
    calmVisible.ariaLabel.startsWith(calmVisible.visibleLabel),
    "calm visible ariaLabel must start with visibleLabel (WCAG 2.5.3)",
  );
  assert.match(calmVisible.ariaLabel, /does not pause the server clock/i);

  const urgentVisible = getTimerPresentation(299, false);
  assert.equal(urgentVisible.isUrgent, true);
  assert.equal(urgentVisible.visibleLabel, "4:59");
  assert.ok(
    urgentVisible.ariaLabel.startsWith(urgentVisible.visibleLabel),
    "urgent visible ariaLabel must start with visibleLabel (WCAG 2.5.3)",
  );

  const calmHidden = getTimerPresentation(300, true);
  assert.equal(calmHidden.isUrgent, false);
  assert.equal(calmHidden.visibleLabel, "Timer hidden");
  assert.ok(
    calmHidden.ariaLabel.startsWith(calmHidden.visibleLabel),
    "calm hidden ariaLabel must start with visibleLabel (WCAG 2.5.3)",
  );
  assert.match(calmHidden.ariaLabel, /does not pause the server clock/i);

  const urgentHidden = getTimerPresentation(299, true);
  assert.equal(urgentHidden.isUrgent, true, "seconds < 300 triggers urgent state even when hidden");
  assert.equal(urgentHidden.visibleLabel, "Timer hidden · <5 min");
  assert.ok(
    urgentHidden.ariaLabel.startsWith(urgentHidden.visibleLabel),
    "urgent hidden ariaLabel must start with exact visibleLabel (WCAG 2.5.3)",
  );
  assert.match(urgentHidden.ariaLabel, /under 5 minutes remaining/i);
  assert.match(urgentHidden.ariaLabel, /does not pause the server clock/i);

  const expiredHidden = getTimerPresentation(0, true);
  assert.equal(expiredHidden.isUrgent, true);
  assert.equal(expiredHidden.visibleLabel, "Timer hidden · 0:00");
  assert.ok(
    expiredHidden.ariaLabel.startsWith(expiredHidden.visibleLabel),
    "expired hidden ariaLabel must start with exact visibleLabel (WCAG 2.5.3)",
  );
  assert.match(expiredHidden.ariaLabel, /time ended/i);
  assert.match(expiredHidden.ariaLabel, /does not pause the server clock/i);

  assert.deepEqual(getTimerMilestoneAnnouncements(300), {
    warningMessage: "",
    expiredMessage: "",
  });
  assert.deepEqual(getTimerMilestoneAnnouncements(299), {
    warningMessage: "Under 5 minutes remaining.",
    expiredMessage: "",
  });
  assert.deepEqual(getTimerMilestoneAnnouncements(0), {
    warningMessage: "",
    expiredMessage: "Time ended.",
  });

  // TimeRemaining default (hideable=false) preserves Bookshelf plain span + pre-mounted live regions.
  const plainTimeHtml = renderToStaticMarkup(
    React.createElement(TimeRemaining, { deadline: 600_000, serverTime: 0 }),
  );
  assert.match(plainTimeHtml, /^<span>10:00 remaining<\/span>/);
  assert.match(plainTimeHtml, /<span[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*class="sr-only"><\/span>/);
  assert.match(plainTimeHtml, /<span[^>]*role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"[^>]*class="sr-only"><\/span>/);

  const hideableUrgentHtml = renderToStaticMarkup(
    React.createElement(TimeRemaining, { deadline: 240_000, serverTime: 0, hideable: true }),
  );
  assert.match(hideableUrgentHtml, /<button\b[^>]*class="timer timer-toggle urgent"/);
  assert.match(hideableUrgentHtml, /aria-pressed="false"/);
  assert.match(hideableUrgentHtml, /does not pause the server clock/i);
  assert.match(
    hideableUrgentHtml,
    /<span[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*class="sr-only">Under 5 minutes remaining\.<\/span>/,
  );
  assert.match(
    hideableUrgentHtml,
    /<span[^>]*role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"[^>]*class="sr-only"><\/span>/,
  );

  const hideableExpiredHtml = renderToStaticMarkup(
    React.createElement(TimeRemaining, { deadline: 0, serverTime: 0, hideable: true }),
  );
  assert.match(hideableExpiredHtml, /<span class="timer urgent">Time ended<\/span>/);
  assert.match(
    hideableExpiredHtml,
    /<span[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*class="sr-only"><\/span>/,
  );
  assert.match(
    hideableExpiredHtml,
    /<span[^>]*role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"[^>]*class="sr-only">Time ended\.<\/span>/,
  );

  // 15. Scratchpad sessionStorage round-trips and non-destructive MistakeNoteDrawer carry-over.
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
    const [examMod, mistakeNoteMod] = await Promise.all([
      import("../components/finals/Exam"),
      import("../components/finals/MistakeNoteControls"),
    ]);

    // Round-trip non-empty scratchpad notes under exam-scratchpad:<attemptId>
    examMod.writeScratchpadStorage("att-42", {
      q1: "Vd = Dose / C0 = 500 / 25 = 20 L",
      q2: "   ",
    });
    assert.ok(
      sessionStorageMock.getItem(`${examMod.SCRATCHPAD_STORAGE_PREFIX}att-42`),
      "non-empty scratchpad writes to sessionStorage under exam-scratchpad:<attemptId>",
    );
    assert.deepEqual(
      examMod.readScratchpadStorage("att-42"),
      { q1: "Vd = Dose / C0 = 500 / 25 = 20 L" },
      "scratchpad storage round-trips non-empty notes and strips whitespace-only entries",
    );

    examMod.writeScratchpadStorage("att-42", { q1: "  " });
    assert.equal(
      sessionStorageMock.getItem(`${examMod.SCRATCHPAD_STORAGE_PREFIX}att-42`),
      null,
      "clearing all scratchpad notes removes the sessionStorage key",
    );

    // Storage errors are swallowed cleanly without throwing.
    mockWindow.sessionStorage = {
      getItem: () => { throw new Error("Storage blocked"); },
      setItem: () => { throw new Error("Quota exceeded"); },
      removeItem: () => { throw new Error("Storage blocked"); },
      clear: () => {},
    };
    assert.doesNotThrow(() => examMod.writeScratchpadStorage("att-42", { q1: "note" }));
    assert.deepEqual(examMod.readScratchpadStorage("att-42"), {});

    // Non-destructive carry-over into MistakeNoteDrawer.
    assert.equal(
      mistakeNoteMod.mergeScratchpadIntoNote("", "  Check renal adjustment  "),
      "Check renal adjustment",
      "empty mistake note receives trimmed scratchpad content",
    );
    assert.equal(
      mistakeNoteMod.mergeScratchpadIntoNote("Forgot to convert mL/min", "Check renal adjustment"),
      "Forgot to convert mL/min\n\nCheck renal adjustment",
      "existing saved note is preserved when copying scratchpad content",
    );
    assert.equal(
      mistakeNoteMod.mergeScratchpadIntoNote(
        "Forgot to convert mL/min\n\nCheck renal adjustment",
        "Check renal adjustment",
      ),
      "Forgot to convert mL/min\n\nCheck renal adjustment",
      "copying scratchpad twice does not duplicate text",
    );
    assert.equal(
      mistakeNoteMod.mergeScratchpadIntoNote("Keep existing", "   "),
      "Keep existing",
      "whitespace-only scratchpad leaves existing note unchanged",
    );

    const drawerWithScratchpadHtml = renderToStaticMarkup(
      React.createElement(mistakeNoteMod.MistakeNoteDrawer, {
        questionId: "q1",
        stem: "Calculate loading dose",
        scratchpadText: "  LD = Cp * Vd\nCp = 10 mg/L  ",
        study: {
          items: [],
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
    assert.match(
      drawerWithScratchpadHtml,
      /Copy scratchpad to note/,
      "MistakeNoteDrawer renders explicit Copy scratchpad to note button when scratchpad text is provided",
    );
    assert.match(
      drawerWithScratchpadHtml,
      /noteScratchpadPreview[\s\S]*Session scratchpad[\s\S]*noteScratchpadText[^>]*>LD = Cp \* Vd\nCp = 10 mg\/L</,
      "MistakeNoteDrawer renders trimmed scratchpad preview when notes exist",
    );

    const drawerWithoutScratchpadHtml = renderToStaticMarkup(
      React.createElement(mistakeNoteMod.MistakeNoteDrawer, {
        questionId: "q1",
        stem: "Calculate loading dose",
        scratchpadText: "   ",
        study: {
          items: [],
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
    assert.doesNotMatch(
      drawerWithoutScratchpadHtml,
      /noteScratchpadPreview|noteScratchpadRow|Copy scratchpad to note/,
      "MistakeNoteDrawer omits scratchpad preview and copy button when scratchpad text is empty or whitespace",
    );
  } finally {
    styleStubHook.deregister();
  }
} finally {
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
}

// 16. Verify Exam.tsx, Bookshelf.tsx, and globals.css wiring for timer toggle & scratchpad.
assert.doesNotMatch(
  examSource,
  /<span className=\{seconds < 300 \? "timer urgent" : "timer"\}/,
  "Exam.tsx must replace static countdown spans with the accessible timer toggle button",
);
assert.match(examSource, /useSyncExternalStore\(\s*subscribeTimerHiddenPreference/);
assert.match(examSource, /SCRATCHPAD_STORAGE_PREFIX = "exam-scratchpad:"/);
assert.match(examSource, /aria-expanded=\{scratchpadOpen\}[\s\S]*aria-controls=\{scratchpadOpen \? scratchpadPanelId : undefined\}/);
assert.match(examSource, /scratchpadText=\{currentScratchpad\}/);
assert.match(
  examSource,
  /\{\(!submitted \|\| hasCurrentScratchpad\) && \([\s\S]*?className=\{`button secondary small \$\{styles\.scratchpadToggle\}[\s\S]*?disabled=\{!submitted && \(expired \|\| submitting\)\}/,
  "Exam.tsx renders an enabled Scratchpad toggle during submitted review when hasCurrentScratchpad is true",
);
assert.match(
  examSource,
  /\{scratchpadOpen && \(!submitted \|\| hasCurrentScratchpad\) && \([\s\S]*?submitted \? "Read-only · Saved for this session" : "Saved for this session"[\s\S]*?\{!submitted && hasCurrentScratchpad && \([\s\S]*?Clear[\s\S]*?\{submitted \? \([\s\S]*?className=\{styles\.scratchpadReadOnly\}/,
  "Exam.tsx renders a read-only scratchpad panel without Clear during submitted review when hasCurrentScratchpad is true",
);
assert.match(
  examCss,
  /\.scratchpadReadOnly\s*\{[\s\S]*?white-space:\s*pre-wrap;[\s\S]*?resize:\s*none;/,
  "Exam.module.css styles .scratchpadReadOnly with preserved line breaks and no resize handle",
);
const mistakeNoteControlsCss = source("../components/finals/MistakeNoteControls.module.css");
assert.match(
  mistakeNoteControlsCss,
  /\.noteScratchpadText\s*\{[\s\S]*?max-height:\s*[^;]+;[\s\S]*?overflow-y:\s*auto;[\s\S]*?white-space:\s*pre-wrap;/,
  "MistakeNoteControls.module.css styles .noteScratchpadText with preserved line breaks and bounded vertical scrolling",
);

const bookshelfSource = source("../components/finals/Bookshelf.tsx");
assert.match(
  bookshelfSource,
  /<TimeRemaining deadline=\{attempt\.deadline\} serverTime=\{current\.serverTime\} \/>/,
  "Bookshelf.tsx keeps default non-hideable TimeRemaining usage",
);

const globalsCss = source("../app/globals.css");
assert.match(
  globalsCss,
  /\.timer-toggle\s*\{[\s\S]*?min-height:\s*var\(--target-min,\s*2\.75rem\)/,
  "app/globals.css must enforce a 44px minimum touch target on .timer-toggle",
);

// 17. Verify Feedback promotes Confidence chips above Practice this concept & feedback-footer with toggle-to-clear.
assert.match(examSource, /const\s*\{\s*items,\s*save,\s*remove,\s*ready\s*\}\s*=\s*study;/);
assert.match(examSource, /if\s*\(activeConfidence === value\)\s*\{\s*if\s*\(!remove\(confidenceId\)\)/);
const confidenceIdx = examSource.indexOf("className={styles.confidenceBar}");
const reviewActionsIdx = examSource.indexOf('<details className="review-actions">');
const feedbackFooterIdx = examSource.indexOf('<div className="feedback-footer">');
assert.ok(confidenceIdx > 0, "Feedback renders promoted confidenceBar");
assert.ok(reviewActionsIdx > confidenceIdx, "Confidence bar renders above Practice this concept disclosure");
assert.ok(feedbackFooterIdx > reviewActionsIdx, "Practice this concept disclosure renders above feedback-footer");
const reviewActionsBlock = examSource.slice(reviewActionsIdx, feedbackFooterIdx);
assert.equal(
  /Confidence|filter-chip|confidenceChip/.test(reviewActionsBlock),
  false,
  "Practice this concept disclosure holds only Tutor links and no confidence controls",
);
assert.match(reviewActionsBlock, /Compare choices[\s\S]*Walk through it[\s\S]*Similar questions[\s\S]*Make flashcards/);
assert.match(examSource, /<StatusAnnouncer\s+message=\{noticeForQuestion\?\.announcement\}\s+srOnly\s*\/>/);
assert.match(
  examCss,
  /\.confidenceChip\s*\{[\s\S]*min-height:\s*var\(--target-min,\s*2\.75rem\);[\s\S]*border-radius:\s*var\(--radius-md,\s*10px\);/,
);

// 18. Active exam triage filters, auto-fallback, heading subset context, and footer CTA resolution.
// Scenario: Student on Q5 (index 4) of a 10-question exam flags Q2 (index 1) and selects Flagged 1.
assert.equal(
  resolveActiveFilterTargetIndex({ filter: "flagged", matchingIndices: [1], currentIndex: 4 }),
  1,
  "selecting a non-empty active filter outside current question jumps to first match",
);
assert.equal(
  resolveActiveFilterTargetIndex({ filter: "flagged", matchingIndices: [1, 4], currentIndex: 4 }),
  null,
  "selecting a non-empty active filter containing current question keeps current question active",
);
assert.equal(
  resolveActiveFilterTargetIndex({ filter: "all", matchingIndices: [0, 1, 2], currentIndex: 4 }),
  null,
  "resetting to all keeps current question active",
);
assert.equal(
  resolveActiveFilterTargetIndex({ filter: "partial", matchingIndices: [], currentIndex: 4 }),
  null,
  "empty active filter never jumps",
);

// Single-item active subset (Q2 of 10, Flagged 1): never swaps Next for Submit; shows Show all questions.
const singleFlaggedNav = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 1,
  activeFilter: "flagged",
  shownIndices: [1],
});
assert.equal(singleFlaggedNav.effectiveActiveFilter, "flagged");
assert.equal(singleFlaggedNav.didFallbackToAll, false);
assert.equal(singleFlaggedNav.activeIndex, 0);
assert.equal(singleFlaggedNav.canGoPrev, false);
assert.equal(singleFlaggedNav.canGoNext, false);
assert.equal(singleFlaggedNav.isLastInShown, true);
assert.equal(singleFlaggedNav.footerCta, "show-all", "single-item active filter renders Show all questions instead of Submit");
assert.equal(
  formatQuestionSubsetSuffix({
    submitted: false,
    resultFilter: "all",
    activeFilter: singleFlaggedNav.effectiveActiveFilter,
    activeIndex: singleFlaggedNav.activeIndex,
    shownCount: singleFlaggedNav.shownCount,
  }),
  " · flagged 1 of 1",
);

// Single-item active subset on the last question of the exam (Q10 of 10) still renders Show all questions, not Submit.
const lastQuestionFlaggedNav = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 9,
  activeFilter: "flagged",
  shownIndices: [9],
});
assert.equal(lastQuestionFlaggedNav.footerCta, "show-all", "active filtered subset never renders footer Submit even on Q10");

// Multi-item active subset (Q2, Q5 of 10): first item gets Next, last item gets Show all questions.
const multiFlaggedFirst = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 1,
  activeFilter: "flagged",
  shownIndices: [1, 4],
});
assert.equal(multiFlaggedFirst.canGoPrev, false);
assert.equal(multiFlaggedFirst.canGoNext, true);
assert.equal(multiFlaggedFirst.nextIndex, 4);
assert.equal(multiFlaggedFirst.footerCta, "next");
assert.equal(
  formatQuestionSubsetSuffix({
    submitted: false,
    resultFilter: "all",
    activeFilter: "flagged",
    activeIndex: multiFlaggedFirst.activeIndex,
    shownCount: multiFlaggedFirst.shownCount,
  }),
  " · flagged 1 of 2",
);

const multiFlaggedLast = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 4,
  activeFilter: "flagged",
  shownIndices: [1, 4],
});
assert.equal(multiFlaggedLast.canGoPrev, true);
assert.equal(multiFlaggedLast.prevIndex, 1);
assert.equal(multiFlaggedLast.canGoNext, false);
assert.equal(multiFlaggedLast.footerCta, "show-all");

// Empty active subset auto-fallback (draining the last flagged or unanswered item mid-exam on Q2 of 10).
const drainedMidExam = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 1,
  activeFilter: "flagged",
  shownIndices: [],
});
assert.equal(drainedMidExam.effectiveActiveFilter, "all", "empty active subset falls back to all");
assert.equal(drainedMidExam.didFallbackToAll, true);
assert.equal(drainedMidExam.canGoPrev, true);
assert.equal(drainedMidExam.prevIndex, 0);
assert.equal(drainedMidExam.canGoNext, true);
assert.equal(drainedMidExam.nextIndex, 2);
assert.equal(drainedMidExam.footerCta, "next", "auto-fallback mid-exam restores Next question instead of Submit");
assert.equal(
  formatActiveFilterClearedMessage("flagged", 10),
  "No flagged questions remaining. Showing all 10 questions.",
);
assert.equal(
  formatActiveFilterClearedMessage("unanswered", 1),
  "No unanswered questions remaining. Showing all 1 question.",
);

// Off-filter current question while other items remain in the active subset (answered Q2 while Q5 still unanswered).
const offFilterActive = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 1,
  activeFilter: "unanswered",
  shownIndices: [4],
});
assert.equal(offFilterActive.activeIndex, -1);
assert.equal(offFilterActive.canGoPrev, true);
assert.equal(offFilterActive.canGoNext, true);
assert.equal(offFilterActive.nextIndex, 4);
assert.equal(offFilterActive.footerCta, "next");
assert.equal(
  formatQuestionSubsetSuffix({
    submitted: false,
    resultFilter: "all",
    activeFilter: "unanswered",
    activeIndex: offFilterActive.activeIndex,
    shownCount: offFilterActive.shownCount,
  }),
  " · 1 unanswered left",
);

// Active All filter at Q2 and Q10 of 10: Q2 renders Next, Q10 renders Submit.
const allMidExam = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 1,
  activeFilter: "all",
  shownIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
});
assert.equal(allMidExam.canGoPrev, true);
assert.equal(allMidExam.canGoNext, true);
assert.equal(allMidExam.footerCta, "next");

const allFinalQuestion = resolveExamNavigation({
  submitted: false,
  totalQuestions: 10,
  currentIndex: 9,
  activeFilter: "all",
  shownIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
});
assert.equal(allFinalQuestion.canGoPrev, true);
assert.equal(allFinalQuestion.canGoNext, false);
assert.equal(allFinalQuestion.isLastInShown, true);
assert.equal(allFinalQuestion.footerCta, "submit", "All filter on final question renders Submit");

// Submitted review mode preserves Next / Finish review and heading suffix behavior.
const submittedLastMissed = resolveExamNavigation({
  submitted: true,
  totalQuestions: 10,
  currentIndex: 4,
  activeFilter: "all",
  shownIndices: [1, 4],
});
assert.equal(submittedLastMissed.canGoPrev, true);
assert.equal(submittedLastMissed.prevIndex, 1);
assert.equal(submittedLastMissed.canGoNext, false);
assert.equal(submittedLastMissed.isLastInShown, true);
assert.equal(submittedLastMissed.footerCta, "finish-review");
assert.equal(
  formatQuestionSubsetSuffix({
    submitted: true,
    resultFilter: "missed",
    activeFilter: "all",
    activeIndex: submittedLastMissed.activeIndex,
    shownCount: submittedLastMissed.shownCount,
  }),
  " · missed 2 of 2",
);

// Verify Exam.tsx and Exam.module.css wire active filter disabling, jump handler, subset heading, and footer Show all questions CTA.
assert.match(examSource, /resolveExamNavigation\(\{/);
assert.match(examSource, /disabled=\{key !== "all" && count === 0 && effectiveActiveFilter !== key\}/);
assert.match(examSource, /onClick=\{\(\) => selectActiveFilter\(key\)\}/);
assert.match(examSource, /formatQuestionSubsetSuffix\(\{/);
assert.match(examSource, /footerCta === "show-all"[\s\S]*Show all questions/);
assert.match(examSource, /footerCta === "submit"[\s\S]*Submit \{isExam \? "exam" : "drill"\}/);
assert.match(examSource, /<FilterStatusRegion message=\{activeFilterDrainNotice \|\| navFilterStatus\} \/>/);
assert.match(examCss, /\.navFilters button:disabled\s*\{/);

// 19. Material group disclosure helper and StudyMenu Tutor URL builder.
assert.equal(
  shouldOpenMaterialGroup({
    searchQuery: "",
    groupFilter: "all",
    pairExams: false,
    isFirstGroup: false,
  }),
  false,
  "non-first topic group stays collapsed when unfiltered and unsearched",
);
assert.equal(
  shouldOpenMaterialGroup({
    searchQuery: "",
    groupFilter: "Vancomycin",
    pairExams: false,
    isFirstGroup: false,
  }),
  true,
  "selecting a specific Material group auto-expands the group",
);
assert.equal(
  shouldOpenMaterialGroup({
    searchQuery: "vancomycin",
    groupFilter: "all",
    pairExams: false,
    isFirstGroup: false,
  }),
  true,
  "active search query auto-expands matching groups",
);
assert.equal(
  shouldOpenMaterialGroup({
    searchQuery: "   ",
    groupFilter: "all",
    pairExams: false,
    isFirstGroup: false,
  }),
  false,
  "whitespace-only search query does not auto-expand non-first groups",
);
assert.equal(
  shouldOpenMaterialGroup({
    searchQuery: "",
    groupFilter: "all",
    pairExams: true,
    isFirstGroup: false,
  }),
  true,
  "paired exam groups stay expanded",
);
assert.equal(
  shouldOpenMaterialGroup({
    searchQuery: "",
    groupFilter: "all",
    pairExams: false,
    isFirstGroup: true,
  }),
  true,
  "first group in catalog stays expanded",
);

assert.equal(
  buildMaterialTutorHref({
    course: "pharmacokinetics",
    documentId: "vanc-slides",
    mode: "quiz",
    page: "10",
    maxPages: 24,
  }),
  "/courses/pharmacokinetics?view=tutor&document=vanc-slides&mode=quiz&page=10",
  "valid page preserves mode and page in Tutor URL",
);
assert.equal(
  buildMaterialTutorHref({
    course: "pharmacokinetics",
    documentId: "vanc-slides",
    mode: "ask",
    page: "1",
    maxPages: 24,
  }),
  "/courses/pharmacokinetics?view=tutor&document=vanc-slides&mode=ask&page=1",
  "lower boundary page 1 is included",
);
assert.equal(
  buildMaterialTutorHref({
    course: "pharmacokinetics",
    documentId: "vanc-slides",
    mode: "cards",
    page: 24,
    maxPages: 24,
  }),
  "/courses/pharmacokinetics?view=tutor&document=vanc-slides&mode=cards&page=24",
  "upper boundary maxPages is included",
);
for (const invalidPage of ["", "   ", "0", "-5", "25", "10.5", "abc", "1e1", 0, -1, 25, Number.NaN]) {
  assert.equal(
    buildMaterialTutorHref({
      course: "pharmacokinetics",
      documentId: "vanc-slides",
      mode: "guide",
      page: invalidPage,
      maxPages: 24,
    }),
    "/courses/pharmacokinetics?view=tutor&document=vanc-slides&mode=guide",
    `invalid or out-of-range page (${String(invalidPage)}) is omitted`,
  );
}
assert.equal(
  buildMaterialTutorHref({
    course: "pharmacokinetics",
    documentId: "vanc-slides",
    mode: "quiz",
    page: "10",
    maxPages: 24,
    compareDocumentId: "renal-handout",
  }),
  "/courses/pharmacokinetics?view=tutor&document=vanc-slides&document=renal-handout&page=10",
  "compare document appends second document, omits single-doc mode, and preserves valid page",
);
assert.equal(
  buildMaterialTutorHref({
    course: "pharmacokinetics",
    documentId: "vanc-slides",
    mode: "ask",
    page: "99",
    maxPages: 24,
    compareDocumentId: "renal-handout",
  }),
  "/courses/pharmacokinetics?view=tutor&document=vanc-slides&document=renal-handout",
  "compare document omits out-of-range page",
);
assert.equal(
  buildMaterialTutorHref({
    course: "pk 101",
    documentId: "doc/a",
    mode: "teach",
  }),
  "/courses/pk%20101?view=tutor&document=doc%2Fa&mode=teach",
  "course path and document query parameters are URL-encoded",
);

const materialsSource = source("../components/finals/Materials.tsx");
assert.match(materialsSource, /shouldOpenMaterialGroup\(/);
assert.match(materialsSource, /buildMaterialTutorHref\(/);

console.log("Exam navigation, focus clearance, summary target, objective tone, weak-objective actions, CourseWorkspace, timer toggle, scratchpad, review handoff, active filter triage, confidence bar, and Materials StudyMenu checks passed.");
