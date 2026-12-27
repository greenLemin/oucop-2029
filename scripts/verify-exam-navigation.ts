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
  summarizeAttemptObjectives,
} from "../lib/finals/objectives-mastery";
import {
  FOCUS_RING_CLEARANCE_PX,
  STICKY_CHROME_SKIP_SELECTOR,
  computeFocusClearanceDelta,
} from "../lib/finals/exam-focus-clearance";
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

// 10. Verify Exam, CourseWorkspace, and GuestPractice wire hasCatalogDrills and inline objective actions.
assert.match(examSource, /summarizeAttemptObjectives\(attempt\.objectives\)/);
assert.match(examSource, /hasCatalogDrills = false/);
assert.match(examSource, /\?tool=drills&objective=/);
assert.match(examSource, /\?tool=ai&objective=/);
assert.match(examSource, /`\$\{tutor\}&objective=\$\{encodedId\}`/);
assert.match(examSource, /action:\s*"start"[\s\S]*mode:\s*"study"[\s\S]*focus:\s*objectiveId/);
assert.match(workspaceSource, /hasCatalogDrills=\{capabilities\.hasCatalogDrills\}/);

const guestPracticeSource = source("../components/finals/GuestPractice.tsx");
assert.match(guestPracticeSource, /hasCatalogDrills=\{hasCatalogDrills\}/);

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

// 13. Verify Feedback promotes Confidence chips above Practice this concept & feedback-footer with toggle-to-clear.
assert.match(examSource, /const\s*\{\s*items,\s*save,\s*remove,\s*ready\s*\}\s*=\s*study;/);
assert.match(examSource, /if\s*\(activeConfidence === value\)\s*\{\s*remove\(confidenceId\);/);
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

console.log("Exam navigation, focus clearance, summary target, objective tone, weak-objective actions, CourseWorkspace, review handoff, and confidence bar checks passed.");
