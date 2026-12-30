import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import * as realAnswers from "../lib/finals/answers";
import { courses, drillPool, findCourse, objectiveScores, publicQuestion, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill, calculationDrillCapabilities } from "../lib/finals/calculation-templates";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  filterDrillableObjectives,
  resolveDrillFocus,
  resolveDrillFocusStatus,
  resolvePracticeCapabilities,
  resolvePracticeTool,
  resolveZeroMissedExamCta,
} from "../lib/finals/practice-capabilities";
import { QuickDrillsPanel } from "../components/finals/QuickDrillsPanel";
import { calculationObjectives } from "../lib/finals/custom-capabilities";
import { finalObjectives } from "../lib/finals/final-scope";
import { guestDrillPool, guestDrillPoolItems, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import { GuestReportSourceError, guestReportSourceSchema, resolveGuestReportSource } from "../lib/finals/guest-report-source";
import {
  acknowledgeGuestAIImports,
  acknowledgeGuestAIArtifact,
  acknowledgeUnchangedGuestAttempts,
  acknowledgeUnchangedGuestDrills,
  clearGuestBrowserData,
  computeGuestCourseReadiness,
  computeGuestReviewItems,
  countUnimportableGuestAIRecords,
  exportGuestBrowserData,
  exportGuestMergeSnapshot,
  getGuestAI,
  getGuestAttempt,
  guestCourseReadiness,
  guestDashboard,
  guestQuestionReportSource,
  guestReadinessProjection,
  latestExpiredGuestAttempt,
  latestStaleExpiredGuestAttempt,
  listGuestStudyEntries,
  listGuestTutorAttemptContexts,
  putGuestAI,
  reconcileGuestDrill,
  reconcileGuestPreset,
  renameGuestAI,
  reviewItems,
  saveGuestAIResponse,
  startGuestAIExam,
  startGuestAttempt,
  startGuestDrill,
  startGuestReview,
  summarizeGuestAIAttempts,
  updateGuestAttempt,
  verifyGuestAttempt,
} from "../lib/finals/guest-store";
import type { GuestAttemptSummary, GuestReadinessProjection, GuestRecord, GuestReviewFlagRecord, GuestReviewItem } from "../lib/finals/guest-store";
import type { Answer, Objective, Question } from "../lib/finals/types";
import { computeObjectiveCoverage } from "../lib/finals/objective-coverage";
import type { StudyItem } from "../lib/finals/study-items";
import { dueDrillTitle } from "../lib/finals/review-constants";
import { maxReviewSourcesPerWave, planRetryDrillWaves } from "../components/finals/GuestMerge";
import { readData, type RetryableRequestError } from "../components/finals/client";
import { importStudy, syncStudyCourse } from "../components/finals/useStudy";

const course = findCourse("pharmacokinetics");
assert.ok(course, "PK course exists");
const all = Object.values(course.data.exams).flat();
const first = all[0];
assert.ok(first, "premade questions exist");
const duplicate = { ...first, id: "guest-practice-duplicate", number: 0 };
const miss: GuestReviewItem = { question: duplicate, review: reviewQuestion(duplicate, { questionIds: [duplicate.id], answers: {}, flags: [], checked: [], cursor: 0 }),
  attemptId: "test-attempt", flagged: false, missed: true, updatedAt: Date.now() };
const selected = selectGuestDrillQuestions({ V1: [first] }, [duplicate], course.data.objectives, "mixed", [miss]);
assert.equal(selected.length, 1, "duplicate stems are collapsed");
assert.equal(selected[0].id, duplicate.id, "a missed duplicate is preferred");

const focus = first.objectiveIds[0];
const focused = selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, focus, []);
assert.ok(focused.length <= 10, "quick drills are capped at ten questions");
assert.ok(focused.length > 0 && focused.every((question) => question.objectiveIds.includes(focus)), "objective drill is filtered to its objective");
assert.equal(new Set(focused.map((question) => question.stem.toLowerCase().replace(/\s+/g, " ").trim())).size, focused.length, "quick drill avoids repeated stems");

const calculations = calculationDrill(course.id, { documents: course.data.documents, objectives: course.data.objectives }, "mixed", []);
assert.equal(calculations.length, 3, "calculation drill has three generated questions");
assert.ok(calculations.every((question) => question.fields?.length === 1 && question.fields[0].expected), "calculation questions have graded written answers");
assert.equal(new Set(calculations.map(({ id }) => id)).size, calculations.length, "generated calculation IDs are unique");

const archived = (course.data.drills ?? []).filter(({ archived: value }) => value);
assert.equal(archived.length, 33, "PK archived question snapshots exist");
const legacy = reconcileGuestPreset({
  id: "legacy-attempt", course: course.id, version: "V1", kind: "premade", mode: "exam",
  createdAt: 1, updatedAt: 1, deadline: null, submittedAt: 1, answers: {}, flags: [], checked: [], cursor: 0,
  questions: archived,
}, course.data.exams);
assert.equal(legacy?.kind, "drill");
assert.equal(legacy?.version, null);
assert.equal(legacy?.questions.length, 33);

for (const summary of courses) {
  const entry = findCourse(summary.id);
  assert.ok(entry, `course ${summary.id} exists`);
  const allowedIds = new Set(drillPool(entry.data).map(({ id }) => id));
  const guestPool = guestDrillPool(entry.data, Object.keys(entry.data.exams));
  const outOfScope = guestPool.filter(({ id }) => !allowedIds.has(id)).map(({ id }) => id);
  assert.deepEqual(outOfScope, [], `${summary.id} guestDrillPool matches drillPool scope`);
  const drillsOnly = guestDrillPool(entry.data, []);
  const drillsOnlyOutOfScope = drillsOnly.filter(({ id }) => !allowedIds.has(id)).map(({ id }) => id);
  assert.deepEqual(drillsOnlyOutOfScope, [], `${summary.id} guestDrillPool with empty versions matches drillPool scope`);
}

const biotech = findCourse("pharmaceutical-biotechnology");
assert.ok(biotech, "Pharmaceutical Biotechnology course exists");
const excludedBiotechObjectives = new Set([
  "L26-LO1", "L26-LO2", "L26-LO3",
  "L27-LO1", "L27-LO2", "L27-LO3",
]);
for (const versions of [Object.keys(biotech.data.exams), []]) {
  const biotechPool = guestDrillPool(biotech.data, versions);
  const leaked = biotechPool.filter((question) =>
    question.objectiveIds.some((id) => excludedBiotechObjectives.has(id)),
  );
  assert.deepEqual(leaked.map(({ id }) => id), [], "Pharmaceutical Biotechnology omits excluded L26/L27 objectives from guestDrillPool");
}

const pp3 = findCourse("pharmacy-practice-iii");
assert.ok(pp3, "Pharmacy Practice III course exists");
const pp3Capabilities = calculationDrillCapabilities(pp3.id, finalObjectives(pp3.data));
assert.equal(pp3Capabilities.supported, true, "Pharmacy Practice III supports calculation drills");
assert.ok(pp3Capabilities.topics.length > 0, "Pharmacy Practice III exposes calculation drill topics");

const biotechCapabilities = calculationDrillCapabilities(biotech.id, finalObjectives(biotech.data));
assert.equal(biotechCapabilities.supported, false, "courses without calculation templates report unsupported");
assert.deepEqual(biotechCapabilities.topics, [], "courses without calculation templates return empty topics");

// Shared practice capability resolver & tool fallback rules
const pda2 = findCourse("principles-of-drug-action-ii");
assert.ok(pda2, "Principles of Drug Action II course exists");
const health = findCourse("pharmaceutical-care-i-health-module");
assert.ok(health, "Pharmaceutical Care I - Health Module course exists");

// Drill-only/offline bank case: health PDFs unavailable hides premade exams,
// but the active drill bank still keeps Quick drills available.
const healthObjectives = finalObjectives(health.data);
const healthOfflinePool = guestDrillPool(health.data, []);
assert.ok(healthOfflinePool.length > 0, "Health Module retains active drills when exam versions are unavailable");
assert.ok(healthOfflinePool.some(({ id }) => id.startsWith("hm-drill-")), "Health Module offline drill pool includes authored drills");
const healthOffline = resolvePracticeCapabilities({
  course: health.id,
  objectives: healthObjectives,
  hasPremade: false,
  hasDrills: healthOfflinePool.length > 0,
  requestedTool: "drills",
});
assert.equal(healthOffline.hasPremade, false, "Health Module offline sets hasPremade=false");
assert.equal(healthOffline.hasCatalogDrills, true, "Health Module offline exposes catalog Quick drills from its drill pool");
assert.equal(healthOffline.hasDrills, true, "Health Module offline keeps Quick drills available from its drill pool");
assert.equal(healthOffline.initialTool, "drills", "Health Module offline honors ?tool=drills");
assert.equal(resolvePracticeTool("premade", healthOffline), "drills", "Health Module offline falls back from premade to drills");
const healthFromDrills = resolvePracticeCapabilities({
  course: health.id,
  objectives: healthObjectives,
  hasPremade: false,
  drills: health.data.drills,
});
assert.equal(healthFromDrills.hasCatalogDrills, true, "Health Module derives catalog Quick drills from active authored drill data");
assert.equal(healthFromDrills.hasDrills, true, "Health Module derives Quick drills from active authored drill data");
assert.equal(healthFromDrills.initialTool, "drills", "drill-only courses default to Quick drills instead of AI");

// Signed-in customOnly drill-only courses expose Quick drills without premade exams.
for (const customCourse of [biotech, pda2]) {
  const pool = guestDrillPool(customCourse.data, []);
  assert.ok(pool.length > 0, `${customCourse.id} has an active drill pool`);
  const caps = resolvePracticeCapabilities({
    course: customCourse.id,
    objectives: finalObjectives(customCourse.data),
    hasPremade: false,
    hasDrills: pool.length > 0,
    requestedTool: "drills",
  });
  assert.equal(caps.hasPremade, false, `${customCourse.id} without premade sets hasPremade=false`);
  assert.equal(caps.hasCatalogDrills, true, `${customCourse.id} exposes catalog Quick drills from its drill pool`);
  assert.equal(caps.hasDrills, true, `${customCourse.id} exposes Quick drills from its drill pool`);
  assert.deepEqual(caps.calculationTopics, [], `${customCourse.id} has no calculation topics`);
  assert.equal(caps.initialTool, "drills", `${customCourse.id} honors ?tool=drills without premade exams`);
  assert.equal(resolvePracticeTool("premade", caps), "drills", `${customCourse.id} falls back from ?tool=premade to drills`);
}

// Courses with no drill pool, no calculation templates, and no premade exams still fall back to AI.
const noPool = resolvePracticeCapabilities({
  course: biotech.id,
  objectives: finalObjectives(biotech.data),
  hasPremade: false,
  hasDrills: false,
  requestedTool: "drills",
});
assert.equal(noPool.hasDrills, false, "course without drills, calculations, or premade hides Quick drills");
assert.equal(noPool.initialTool, "ai", "course without drills falls back from ?tool=drills to ai");
assert.equal(resolvePracticeTool("premade", noPool), "ai", "course without drills falls back from ?tool=premade to ai");
const archivedOnly = resolvePracticeCapabilities({
  course: biotech.id,
  objectives: finalObjectives(biotech.data),
  hasPremade: false,
  drills: [{ archived: true, objectiveIds: [finalObjectives(biotech.data)[0]!.id] }],
  requestedTool: "drills",
});
assert.equal(archivedOnly.hasDrills, false, "archived-only drill rows do not enable Quick drills");
assert.equal(archivedOnly.initialTool, "ai", "archived-only drill rows fall back to ai");

// Premade courses keep their existing behavior when premade exams exist.
const premadePreservesDrills = resolvePracticeCapabilities({
  course: biotech.id,
  objectives: finalObjectives(biotech.data),
  hasPremade: true,
  hasDrills: false,
});
assert.equal(premadePreservesDrills.hasDrills, true, "premade exams preserve Quick drills availability");
assert.equal(premadePreservesDrills.initialTool, "premade", "premade exams remain the default tool");

const pp3Practice = resolvePracticeCapabilities({
  course: pp3.id,
  objectives: finalObjectives(pp3.data),
  hasPremade: true,
  requestedTool: "drills",
});
assert.equal(pp3Practice.hasPremade, true, "Pharmacy Practice III exposes premade exams");
assert.equal(pp3Practice.hasDrills, true, "Pharmacy Practice III exposes Quick drills");
assert.ok(pp3Practice.calculationTopics.length > 0, "Pharmacy Practice III exposes calculation topics");
assert.equal(pp3Practice.initialTool, "drills", "Pharmacy Practice III honors ?tool=drills");
assert.equal(
  resolvePracticeCapabilities({
    course: pp3.id,
    objectives: finalObjectives(pp3.data),
    hasPremade: false,
    requestedTool: "drills",
  }).hasDrills,
  true,
  "courses with calculation templates keep Quick drills even without premade exams",
);
const pp3CalculationsOnly = resolvePracticeCapabilities({
  course: pp3.id,
  objectives: finalObjectives(pp3.data),
  hasPremade: false,
  hasDrills: false,
  requestedTool: "drills",
});
assert.equal(pp3CalculationsOnly.hasDrills, true, "calculation templates alone keep the Quick drills tool available");
assert.equal(pp3CalculationsOnly.hasCatalogDrills, false, "calculation templates alone do not expose catalog Quick drills");
assert.equal(
  resolvePracticeTool("drills", { hasPremade: true, hasDrills: false }),
  "premade",
  "?tool=drills falls back to premade when premade exists and drills are unavailable",
);

// Per-objective drill availability: capabilities, QuickDrillsPanel filtering, focus fallback, and 100% score CTA
{
  const biotechObjectives = finalObjectives(biotech.data);
  const biotechPool = guestDrillPool(biotech.data, Object.keys(biotech.data.exams));
  const biotechDrillableIds = [...new Set(biotechPool.flatMap((q) => q.objectiveIds))];
  const biotechCaps = resolvePracticeCapabilities({
    course: biotech.id,
    objectives: biotechObjectives,
    hasPremade: false,
    drillableObjectiveIds: biotechDrillableIds,
    requestedTool: "drills",
  });
  assert.equal(biotechCaps.hasCatalogDrills, true);
  assert.equal(biotechCaps.hasDrills, true);
  assert.equal(biotechCaps.drillableObjectiveIds.length, 26, "biotech exposes all 26 active drillable objectives");

  const newlyCoveredBiotechIds = ["L28-LO4", "L28-LO5", "L28-LO6", "L28-LO7", "L31-LO4"];
  for (const id of newlyCoveredBiotechIds) {
    assert.ok(biotechCaps.drillableObjectiveIds.includes(id), `capabilities include covered objective ${id}`);
    assert.equal(
      resolveDrillFocus(id, biotechObjectives, biotechCaps.drillableObjectiveIds),
      id,
      `?objective=${id} is preserved once covered`,
    );
  }
  assert.equal(
    resolveDrillFocus("L28-LO1", biotechObjectives, biotechCaps.drillableObjectiveIds),
    "L28-LO1",
    "covered objective query param is preserved",
  );
  assert.equal(
    resolveDrillFocus("DOES-NOT-EXIST", biotechObjectives, biotechCaps.drillableObjectiveIds),
    "mixed",
    "invalid objective query param falls back to mixed",
  );

  // QuickDrillsPanel renders focused banners for covered biotech objectives and ignores uncovered objectives.
  const biotechUncoveredHtml = renderToStaticMarkup(
    createElement(QuickDrillsPanel, {
      hasCatalogDrills: true,
      objectives: biotechObjectives,
      drillableObjectiveIds: biotechCaps.drillableObjectiveIds.filter((id) => id !== "L28-LO4"),
      calculationTopics: [],
      initialObjectiveId: "L28-LO4",
      calculationFocus: "mixed",
      onCalculationFocusChange: () => {},
      busy: false,
      onStartQuickDrill: () => {},
      onStartCalculationDrill: () => {},
    }),
  );
  assert.ok(
    !biotechUncoveredHtml.includes("Focused objective:"),
    "QuickDrillsPanel ignores uncovered initialObjectiveId",
  );
  const biotechCoveredHtml = renderToStaticMarkup(
    createElement(QuickDrillsPanel, {
      hasCatalogDrills: true,
      objectives: biotechObjectives,
      drillableObjectiveIds: biotechCaps.drillableObjectiveIds,
      calculationTopics: [],
      initialObjectiveId: "L28-LO4",
      calculationFocus: "mixed",
      onCalculationFocusChange: () => {},
      busy: false,
      onStartQuickDrill: () => {},
      onStartCalculationDrill: () => {},
    }),
  );
  assert.ok(
    biotechCoveredHtml.includes("Focused objective:") && biotechCoveredHtml.includes("L28-LO4"),
    "QuickDrillsPanel renders focused banner for drillable objective L28-LO4",
  );

  const syntheticObjectives: Objective[] = [
    { id: "A-1", title: "Covered A", topic: "Topic A" },
    { id: "A-2", title: "Uncovered A", topic: "Topic A" },
    { id: "B-1", title: "Uncovered B", topic: "Empty Topic B" },
  ];
  assert.deepEqual(
    filterDrillableObjectives(syntheticObjectives, ["A-1"]).map((o) => o.id),
    ["A-1"],
  );
  const syntheticHtml = renderToStaticMarkup(
    createElement(QuickDrillsPanel, {
      hasCatalogDrills: true,
      objectives: syntheticObjectives,
      drillableObjectiveIds: ["A-1"],
      calculationTopics: [],
      initialObjectiveId: "B-1",
      calculationFocus: "mixed",
      onCalculationFocusChange: () => {},
      busy: false,
      onStartQuickDrill: () => {},
      onStartCalculationDrill: () => {},
    }),
  );
  assert.ok(syntheticHtml.includes("Topic A"), "QuickDrillsPanel keeps topic with drillable objectives");
  assert.ok(!syntheticHtml.includes("Empty Topic B"), "QuickDrillsPanel omits topic with zero drillable objectives");
  assert.ok(!syntheticHtml.includes("Focused objective:"), "QuickDrillsPanel ignores uncovered objective B-1");

  // Drill fallback status helper & QuickDrillsPanel inline fallback notice
  assert.deepEqual(
    resolveDrillFocusStatus(null, syntheticObjectives, ["A-1"]),
    { kind: "mixed" },
    "resolveDrillFocusStatus returns mixed when no objective is requested",
  );
  assert.deepEqual(
    resolveDrillFocusStatus("DOES-NOT-EXIST", syntheticObjectives, ["A-1"]),
    { kind: "mixed" },
    "resolveDrillFocusStatus returns mixed for unknown objective IDs",
  );
  assert.deepEqual(
    resolveDrillFocusStatus("A-1", syntheticObjectives, ["A-1"]),
    { kind: "focused", objective: syntheticObjectives[0] },
    "resolveDrillFocusStatus returns focused when objective is drillable",
  );
  assert.deepEqual(
    resolveDrillFocusStatus("B-1", syntheticObjectives, ["A-1"]),
    { kind: "unavailable", objective: syntheticObjectives[2] },
    "resolveDrillFocusStatus flags valid uncovered objective as unavailable",
  );
  const fallbackNoticeHtml = renderToStaticMarkup(
    createElement(QuickDrillsPanel, {
      hasCatalogDrills: true,
      objectives: syntheticObjectives,
      drillableObjectiveIds: ["A-1"],
      calculationTopics: [],
      unavailableObjective: syntheticObjectives[2],
      onOpenAiForObjective: () => {},
      onDismissUnavailableObjective: () => {},
      calculationFocus: "mixed",
      onCalculationFocusChange: () => {},
      busy: false,
      onStartQuickDrill: () => {},
      onStartCalculationDrill: () => {},
    }),
  );
  assert.ok(
    fallbackNoticeHtml.includes('role="status"') &&
      fallbackNoticeHtml.includes("B-1") &&
      fallbackNoticeHtml.includes("Uncovered B"),
    "QuickDrillsPanel renders a polite status notice naming the uncovered objective",
  );
  assert.ok(
    fallbackNoticeHtml.includes('href="?tool=ai&amp;objective=B-1"') &&
      fallbackNoticeHtml.includes("Practice with AI"),
    "QuickDrillsPanel fallback notice offers a direct switch to AI practice for the objective",
  );
  assert.ok(
    fallbackNoticeHtml.includes("Dismiss") && fallbackNoticeHtml.includes("Start study drill"),
    "QuickDrillsPanel fallback notice is dismissible and keeps mixed drill launches available",
  );
  for (const relPath of ["../components/finals/Practice.tsx", "../components/finals/GuestPractice.tsx"]) {
    const src = readFileSync(new URL(relPath, import.meta.url), "utf8");
    assert.match(src, /resolveDrillFocusStatus\(id, objectives, drillableObjectiveIds\)/);
    assert.match(src, /unavailableObjective=\{unavailableObjective\}/);
    assert.match(src, /onOpenAiForObjective=\{openAiForObjective\}/);
  }

  // Zero-missed (100%) exam score summary CTA gating
  assert.deepEqual(
    resolveZeroMissedExamCta(biotech.id, { hasDrills: true, hasPremade: false }),
    { label: "Start a new drill", href: `/courses/${biotech.id}?tool=drills` },
    "100% score CTA links to drills when course drills are available",
  );
  assert.deepEqual(
    resolveZeroMissedExamCta(biotech.id, { hasDrills: false, hasPremade: true }),
    { label: "Choose another exam", href: `/courses/${biotech.id}?tool=premade` },
    "100% score CTA falls back to premade exams when drills are unavailable",
  );
  assert.deepEqual(
    resolveZeroMissedExamCta(biotech.id, { hasDrills: false, hasPremade: false }),
    { label: "Build an AI exam", href: `/courses/${biotech.id}?tool=ai` },
    "100% score CTA falls back to AI exam builder when neither drills nor premade exams exist",
  );
}

const pkCalculationObjectives = calculationObjectives("pharmacokinetics");
assert.ok(!pkCalculationObjectives.includes("L2-LO3"), "disabled warfarin objective L2-LO3 is excluded from calculationObjectives");
assert.ok(pkCalculationObjectives.includes("L1-LO5"), "supported pharmacokinetics calculation objectives remain included");
assert.ok(calculationObjectives("pharmacy-practice-iii").includes("L2-LO4"), "Pharmacy Practice III calculation objective L2-LO4 is included");

// Guest spaced repetition scheduling parity with server rules
{
  const day = 86_400_000;
  const q = all.find((item) => Boolean(item.answer))!;
  const wrong = q.answer === "A" ? "B" : "A";
  const t0 = 1_700_000_000_000;
  const makeRecord = (id: string, submittedAt: number, correct: boolean, flags: string[] = [], title = "Quick drill", dueDrill = false): GuestRecord => ({
    id, course: course.id, version: null, kind: "drill", title, ...(dueDrill ? { dueDrill: true } : {}), mode: "study",
    createdAt: submittedAt - 1000, updatedAt: submittedAt, deadline: null, submittedAt,
    answers: { [q.id]: correct ? q.answer! : wrong }, flags, checked: [q.id], cursor: 0, questions: [q],
  });

  // Never-missed unflagged correct stays unscheduled
  assert.deepEqual(computeGuestReviewItems([makeRecord("g1", t0, true)], new Set(), t0 + 1000), [],
    "never-missed unflagged guest question stays unscheduled");

  // Unflagged correct answer marked Unsure appears in queue without auto-scheduling a dueAt
  const unsureOnly = computeGuestReviewItems([makeRecord("g1", t0, true)], new Set(), t0 + 1000, undefined, new Set([q.id]));
  assert.equal(unsureOnly.length, 1, "unflagged correct answer rated Unsure enters guest review queue");
  assert.equal(unsureOnly[0].unsure, true);
  assert.equal(unsureOnly[0].missed, false);
  assert.equal(unsureOnly[0].flagged, false);
  assert.equal(unsureOnly[0].dueAt, undefined, "Unsure-only guest item is not auto-scheduled for spaced review");
  assert.deepEqual(
    computeGuestReviewItems([makeRecord("g1", t0, true)], new Set(), t0 + 1000, undefined, new Set()),
    [],
    "clearing Unsure removes unflagged correct answer from guest review queue",
  );

  // Missed + Unsure produces a single row without duplication
  const missedAndUnsure = computeGuestReviewItems([makeRecord("g-miss-unsure", t0, false)], new Set(), t0 + 1000, undefined, new Set([q.id]));
  assert.equal(missedAndUnsure.length, 1, "missed + Unsure produces one guest review row");
  assert.equal(missedAndUnsure[0].missed, true);
  assert.equal(missedAndUnsure[0].unsure, true);

  // Miss -> due immediately; correct retry -> +3d (not due immediately, due at +3d)
  const missed = makeRecord("g-miss", t0, false);
  const retry1 = makeRecord("g-retry1", t0 + 3600_000, true, [], "Review drill");
  const afterMiss = computeGuestReviewItems([missed], new Set(), t0 + 1000);
  assert.equal(afterMiss.length, 1);
  assert.equal(afterMiss[0].missed, true);
  assert.equal(afterMiss[0].dueAt, t0);

  assert.deepEqual(computeGuestReviewItems([missed, retry1], new Set(), retry1.submittedAt! + 1000), [],
    "correct retry clears missed and schedules 3 days out");
  const dueAt3d = computeGuestReviewItems([missed, retry1], new Set(), retry1.submittedAt! + 3 * day);
  assert.equal(dueAt3d.length, 1);
  assert.equal(dueAt3d[0].dueAt, retry1.submittedAt! + 3 * day);

  // Same-day repeat correct before 3-day due date preserves 3-day schedule (does not skip to 7d)
  const sameDay = makeRecord("g-same-day", retry1.submittedAt! + 3600_000, true);
  const afterSameDay = computeGuestReviewItems([missed, retry1, sameDay], new Set(), retry1.submittedAt! + 3 * day);
  assert.equal(afterSameDay.length, 1);
  assert.equal(afterSameDay[0].dueAt, retry1.submittedAt! + 3 * day,
    "same-day repeat correct does not skip 3-day interval");

  // Second correct after 3-day due time passes advances to +7d
  const retry2 = makeRecord("g-retry2", retry1.submittedAt! + 3 * day + 1000, true);
  assert.deepEqual(computeGuestReviewItems([missed, retry1, sameDay, retry2], new Set(), retry2.submittedAt! + 6 * day), [],
    "second correct after 3d schedules 7 days out");
  const dueAt7d = computeGuestReviewItems([missed, retry1, sameDay, retry2], new Set(), retry2.submittedAt! + 7 * day);
  assert.equal(dueAt7d.length, 1);
  assert.equal(dueAt7d[0].dueAt, retry2.submittedAt! + 7 * day);

  // Third correct after 7-day due time passes advances to +14d
  const retry3 = makeRecord("g-retry3", retry2.submittedAt! + 7 * day + 1000, true);
  assert.deepEqual(computeGuestReviewItems([missed, retry1, sameDay, retry2, retry3], new Set(), retry3.submittedAt! + 13 * day), [],
    "third correct after 7d schedules 14 days out");
  const dueAt14d = computeGuestReviewItems([missed, retry1, sameDay, retry2, retry3], new Set(), retry3.submittedAt! + 14 * day);
  assert.equal(dueAt14d.length, 1);
  assert.equal(dueAt14d[0].dueAt, retry3.submittedAt! + 14 * day);

  // Fourth correct after 14-day due time passes advances to +30d
  const retry4 = makeRecord("g-retry4", retry3.submittedAt! + 14 * day + 1000, true);
  assert.deepEqual(computeGuestReviewItems([missed, retry1, sameDay, retry2, retry3, retry4], new Set(), retry4.submittedAt! + 29 * day), [],
    "fourth correct after 14d schedules 30 days out");
  const dueAt30d = computeGuestReviewItems([missed, retry1, sameDay, retry2, retry3, retry4], new Set(), retry4.submittedAt! + 30 * day);
  assert.equal(dueAt30d.length, 1);
  assert.equal(dueAt30d[0].dueAt, retry4.submittedAt! + 30 * day);

  // Fifth correct after 30-day due time stays capped at +30d
  const retry5 = makeRecord("g-retry5", retry4.submittedAt! + 30 * day + 1000, true);
  const dueAtCap30d = computeGuestReviewItems([missed, retry1, sameDay, retry2, retry3, retry4, retry5], new Set(), retry5.submittedAt! + 30 * day);
  assert.equal(dueAtCap30d.length, 1);
  assert.equal(dueAtCap30d[0].dueAt, retry5.submittedAt! + 30 * day);

  // Flag-only never-missed question keeps flag-only dueAt, does not inflate streak, and clears on unflag
  const flaggedCorrect1 = makeRecord("g-flag1", t0, true, [q.id]);
  const flaggedCorrect2 = makeRecord("g-flag2", t0 + 3600_000, true, [q.id]);
  const flaggedItems = computeGuestReviewItems([flaggedCorrect1, flaggedCorrect2], new Set([q.id]), t0 + 2 * 3600_000);
  assert.equal(flaggedItems.length, 1);
  assert.equal(flaggedItems[0].flagged, true);
  assert.equal(flaggedItems[0].dueAt, t0, "flag-only correct retry preserves flag-only dueAt without advancing");
  assert.deepEqual(computeGuestReviewItems([flaggedCorrect1, flaggedCorrect2], new Set(), t0 + 2 * 3600_000), [],
    "unflagging flag-only question clears its due time");

  // Guest/server parity: due-drill answers use correct +1d wrong / +3d correct transitions.
  // Both the persisted marker and the legacy title identify due drills.
  const dueWrong = makeRecord("g-due-wrong", t0, false, [], dueDrillTitle, true);
  const dueWrongItem = computeGuestReviewItems([dueWrong], new Set(), t0 + 1000);
  assert.equal(dueWrongItem.length, 1);
  assert.equal(dueWrongItem[0].missed, true);
  assert.equal(dueWrongItem[0].dueAt, t0 + day, "due drill wrong answer schedules +1d instead of staying immediately due");
  assert.equal(computeGuestReviewItems([makeRecord("g-due-legacy", t0, false, [], dueDrillTitle)], new Set(), t0 + 1000)[0].dueAt,
    t0 + day, "legacy 'Due review drill' title schedules wrong answer +1d");
  assert.equal(computeGuestReviewItems([makeRecord("g-due-marker", t0, false, [], "Review drill", true)], new Set(), t0 + 1000)[0].dueAt,
    t0 + day, "explicit dueDrill marker schedules wrong answer +1d without title");

  // First correct answer in a due drill schedules +3d; correct retry of a miss clears it and schedules +3d.
  const freshDueCorrect = makeRecord("g-due-fresh", t0, true, [], dueDrillTitle, true);
  assert.deepEqual(computeGuestReviewItems([freshDueCorrect], new Set(), t0 + 1000), [],
    "first due-drill correct is not immediately due");
  assert.equal(computeGuestReviewItems([freshDueCorrect], new Set(), t0 + 3 * day)[0].dueAt, t0 + 3 * day,
    "first due-drill correct schedules +3d");

  const dueMiss = makeRecord("g-due-miss", t0, false);
  const dueRetry = makeRecord("g-due-retry", t0 + 3600_000, true, [], dueDrillTitle, true);
  assert.deepEqual(computeGuestReviewItems([dueMiss, dueRetry], new Set(), dueRetry.submittedAt! + 1000), [],
    "due-drill correct retry clears missed and is not immediately due");
  const dueRetry3d = computeGuestReviewItems([dueMiss, dueRetry], new Set(), dueRetry.submittedAt! + 3 * day);
  assert.equal(dueRetry3d.length, 1);
  assert.equal(dueRetry3d[0].missed, false);
  assert.equal(dueRetry3d[0].dueAt, dueRetry.submittedAt! + 3 * day,
    "due-drill correct retry schedules +3d");

  // Same-day repeat correct in a due drill before the 3-day due date preserves the schedule.
  const dueSameDay = makeRecord("g-due-same-day", dueRetry.submittedAt! + 3600_000, true, [], dueDrillTitle, true);
  const dueSameDayItems = computeGuestReviewItems([dueMiss, dueRetry, dueSameDay], new Set(), dueRetry.submittedAt! + 3 * day);
  assert.equal(dueSameDayItems.length, 1);
  assert.equal(dueSameDayItems[0].dueAt, dueRetry.submittedAt! + 3 * day,
    "same-day repeat due-drill correct does not skip the 3-day interval");

  // Correct flag-only due item advances +3d; unflagging after the advance still keeps the schedule.
  const flagSeed = makeRecord("g-flag-seed", t0, true, [q.id]);
  const dueFlagCorrect = makeRecord("g-due-flag-correct", t0 + 3600_000, true, [], dueDrillTitle, true);
  const afterFlagDue = computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set([q.id]), dueFlagCorrect.submittedAt! + 1000);
  assert.equal(afterFlagDue.length, 1);
  assert.equal(afterFlagDue[0].flagged, true);
  assert.equal(afterFlagDue[0].missed, false);
  assert.equal(afterFlagDue[0].dueAt, dueFlagCorrect.submittedAt! + 3 * day,
    "correct flag-only due item advances +3d");
  assert.deepEqual(computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set(), dueFlagCorrect.submittedAt! + 1000), [],
    "unflagging an advanced flag-only item clears it until its scheduled due time");
  const afterFlagDue3d = computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set(), dueFlagCorrect.submittedAt! + 3 * day);
  assert.equal(afterFlagDue3d.length, 1);
  assert.equal(afterFlagDue3d[0].dueAt, dueFlagCorrect.submittedAt! + 3 * day,
    "unflagging does not change the advanced due time");

  // Readiness due count aligns with server launcherSummary: only due_at <= now.
  const projection = guestReadinessProjection;
  const assertDueParity = (records: GuestRecord[], flags: Set<string>, now: number) => {
    const reviewDue = computeGuestReviewItems(records, flags, now)
      .filter((item) => item.dueAt !== undefined && item.dueAt <= now).length;
    const readiness = computeGuestCourseReadiness(records.map(projection), now);
    assert.equal(readiness?.due ?? 0, reviewDue,
      "guest readiness due count matches dueAt <= now review semantics");
  };
  assert.deepEqual(computeGuestCourseReadiness([projection(missed)], t0 + 1000), { due: 1, latestPercent: 0 });
  assert.deepEqual(computeGuestCourseReadiness([projection(missed), projection(retry1)], retry1.submittedAt! + 1000),
    { due: 0, latestPercent: 100 }, "latest percent remains while due count is zero");
  assert.deepEqual(computeGuestCourseReadiness([projection(missed), projection(retry1)], retry1.submittedAt! + 3 * day),
    { due: 1, latestPercent: 100 });
  assert.deepEqual(computeGuestCourseReadiness([projection(dueWrong)], t0 + 1000),
    { due: 0, latestPercent: 0 }, "future missed due-drill is not due yet");
  assert.deepEqual(computeGuestCourseReadiness([projection(dueWrong)], t0 + day),
    { due: 1, latestPercent: 0 }, "missed due-drill becomes due at +1d");
  const flaggedFutureNow = dueFlagCorrect.submittedAt! + 1000;
  assert.equal(computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set([q.id]), flaggedFutureNow).length, 1,
    "future flagged item still appears in the review queue");
  assert.deepEqual(
    computeGuestCourseReadiness([projection(flagSeed), projection(dueFlagCorrect)], flaggedFutureNow),
    { due: 0, latestPercent: 100 },
    "flagged item with a future dueAt is not counted as due",
  );
  assert.deepEqual(
    computeGuestCourseReadiness([projection(flagSeed), projection(dueFlagCorrect)], dueFlagCorrect.submittedAt! + 3 * day),
    { due: 1, latestPercent: 100 },
    "flagged item becomes due once its dueAt passes",
  );
  assertDueParity([missed], new Set(), t0 + 1000);
  assertDueParity([missed, retry1], new Set(), retry1.submittedAt! + 1000);
  assertDueParity([missed, retry1], new Set(), retry1.submittedAt! + 3 * day);
  assertDueParity([dueWrong], new Set(), t0 + 1000);
  assertDueParity([dueWrong], new Set(), t0 + day);
  assertDueParity([flagSeed, dueFlagCorrect], new Set([q.id]), flaggedFutureNow);
  assertDueParity([flagSeed, dueFlagCorrect], new Set([q.id]), dueFlagCorrect.submittedAt! + 3 * day);

  // Server latest-percent tie breaker is submitted_at DESC, id DESC.
  const tieA = makeRecord("g-tie-a", t0 + 10, true);
  const tieB = makeRecord("g-tie-b", t0 + 10, false);
  assert.equal(computeGuestCourseReadiness([projection(tieA), projection(tieB)], t0 + 20)?.latestPercent, 0,
    "latest attempts with equal submittedAt break ties by descending id");

  // Written-question grading flows through production field/correctness logic.
  const writtenQuestion: Question = {
    id: "g-written", number: 1, stem: "Dose?", options: [],
    fields: [{ id: "dose", label: "Dose", unit: "mg", expected: "50", decimals: 0 }],
    answerText: "50", rationale: "Written dose.", objectiveIds: [], sources: [],
  };
  const makeWritten = (id: string, dose: string): GuestRecord => ({
    id, course: course.id, version: null, kind: "drill", title: "Quick drill", mode: "study",
    createdAt: t0 - 1000, updatedAt: t0, deadline: null, submittedAt: t0,
    answers: { [writtenQuestion.id]: { dose } }, flags: [], checked: [writtenQuestion.id], cursor: 0,
    questions: [writtenQuestion],
  });
  const writtenCorrect = makeWritten("g-written-correct", "50");
  const writtenWrong = makeWritten("g-written-wrong", "40");
  assert.equal(guestReadinessProjection(writtenCorrect).questions[0].correct, true,
    "readiness projection uses production written field grading for correct answers");
  assert.equal(guestReadinessProjection(writtenWrong).questions[0].correct, false,
    "readiness projection uses production written field grading for wrong answers");
  assert.deepEqual(computeGuestCourseReadiness([projection(writtenCorrect)], t0 + 1000), { due: 0, latestPercent: 100 });
  assert.deepEqual(computeGuestCourseReadiness([projection(writtenWrong)], t0 + 1000), { due: 1, latestPercent: 0 });
  assertDueParity([writtenCorrect], new Set(), t0 + 1000);
  assertDueParity([writtenWrong], new Set(), t0 + 1000);

  // reviewItems export parity, unsubmitted draft exclusion, duplicate question IDs in one attempt, and sort order
  const draftRecord: GuestRecord = {
    ...makeRecord("g-draft", t0 + 5000, false),
    submittedAt: null,
  };
  assert.deepEqual(
    reviewItems([missed, draftRecord], new Set(), t0 + 1000),
    computeGuestReviewItems([missed], new Set(), t0 + 1000),
    "reviewItems matches computeGuestReviewItems and ignores unsubmitted drafts",
  );

  // Duplicate question IDs within one attempt are deduplicated per attempt
  const duplicateInAttempt: GuestRecord = {
    ...makeRecord("g-dup-in-attempt", t0 + 3600_000, true),
    questions: [q, q],
  };
  const afterDupRetry = reviewItems([missed, duplicateInAttempt], new Set(), duplicateInAttempt.submittedAt! + 3 * day);
  assert.equal(afterDupRetry.length, 1, "duplicate question IDs in one attempt produce a single review item");
  assert.equal(afterDupRetry[0].dueAt, duplicateInAttempt.submittedAt! + 3 * day,
    "duplicate question IDs in one attempt do not double-advance the streak");
  assertDueParity([missed, duplicateInAttempt], new Set(), duplicateInAttempt.submittedAt! + 3 * day);

  // Flag-first, then descending updatedAt sort order
  const mcQuestions = all.filter((item) => Boolean(item.answer)).slice(0, 4);
  assert.equal(mcQuestions.length, 4, "at least four multiple-choice questions exist for sort-order check");
  const [qOldFlag, qNewFlag, qOldMiss, qNewMiss] = mcQuestions;
  const wrongOf = (item: Question) => (item.answer === "A" ? "B" : "A");
  const makeMulti = (id: string, submittedAt: number, question: Question, correct: boolean, flags: string[] = []): GuestRecord => ({
    id, course: course.id, version: null, kind: "drill", title: "Quick drill", mode: "study",
    createdAt: submittedAt - 1000, updatedAt: submittedAt, deadline: null, submittedAt,
    answers: { [question.id]: correct ? question.answer! : wrongOf(question) },
    flags, checked: [question.id], cursor: 0, questions: [question],
  });
  const sortedItems = reviewItems(
    [
      makeMulti("s-old-flag", t0 + 1000, qOldFlag, true, [qOldFlag.id]),
      makeMulti("s-new-miss", t0 + 4000, qNewMiss, false),
      makeMulti("s-new-flag", t0 + 3000, qNewFlag, true, [qNewFlag.id]),
      makeMulti("s-old-miss", t0 + 2000, qOldMiss, false),
    ],
    new Set([qOldFlag.id, qNewFlag.id]),
    t0 + 5000,
  );
  assert.deepEqual(
    sortedItems.map(({ question }) => question.id),
    [qNewFlag.id, qOldFlag.id, qNewMiss.id, qOldMiss.id],
    "reviewItems sorts flagged items first, then by descending updatedAt",
  );

  // Scaling regression benchmark: 40 submitted attempts from pharmaceutical-care-i-health-module.json
  const careModule = JSON.parse(
    readFileSync(new URL("../data/pharmaceutical-care-i-health-module.json", import.meta.url), "utf8"),
  ) as { exams: Record<string, Question[]> };
  const careVersions = Object.keys(careModule.exams);
  assert.ok(careVersions.length > 0, "pharmaceutical-care-i-health-module exams exist");
  const buildCareAttempts = (count: number): GuestRecord[] =>
    Array.from({ length: count }, (_, index) => {
      const version = careVersions[index % careVersions.length]!;
      const questions = careModule.exams[version]!;
      const answers: Record<string, Answer> = {};
      for (let qIndex = 0; qIndex < questions.length; qIndex++) {
        const item = questions[qIndex]!;
        if (!item.answer) continue;
        answers[item.id] = (index + qIndex) % 3 === 0 ? wrongOf(item) : item.answer;
      }
      const submittedAt = t0 + index * day;
      return {
        id: `care-attempt-${index}`,
        course: "pharmaceutical-care-i-health-module",
        version,
        kind: "premade",
        mode: "exam",
        createdAt: submittedAt - 1000,
        updatedAt: submittedAt,
        deadline: null,
        submittedAt,
        answers,
        flags: index % 4 === 0 ? [questions[0]!.id] : [],
        checked: [],
        cursor: 0,
        questions,
      };
    });
  const care40 = buildCareAttempts(40);
  const care40Flags = new Set(care40.flatMap(({ flags }) => flags));
  const careNow = t0 + 40 * day + 1000;
  const careResult = reviewItems(care40, care40Flags, careNow);
  assert.ok(careResult.length > 0, "40-attempt fixture produces review items");
  const seenCareIds = new Set<string>();
  for (let i = 0; i < careResult.length; i++) {
    const curr = careResult[i]!;
    assert.equal(seenCareIds.has(curr.question.id), false, "40-attempt output deduplicates review items by question ID");
    seenCareIds.add(curr.question.id);
    if (i === 0) continue;
    const prev = careResult[i - 1]!;
    assert.ok(
      Number(prev.flagged) > Number(curr.flagged)
        || (prev.flagged === curr.flagged && prev.updatedAt >= curr.updatedAt),
      "40-attempt output maintains flag-first descending updatedAt order",
    );
  }
}

// Schema-versioned IndexedDB test double with cursor/error injection for readiness tests.
type FakeEvent = { preventDefault: () => void; stopPropagation: () => void };
const fakeEvent = (): FakeEvent => ({ preventDefault() {}, stopPropagation() {} });
type FakeHandler = ((event: FakeEvent) => void) | null;

class FakeRequest<T = unknown> {
  result!: T;
  error: Error | null = null;
  onsuccess: FakeHandler = null;
  onerror: FakeHandler = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
  transaction: FakeTransaction | null = null;
}

type FakeControls = {
  openCursorErrors: number;
  openCursorRequestErrors: number;
  getAllErrors: number;
};
type FakeKeyPath = string | string[];

function fakeKeys(row: Record<string, unknown>, keyPath: FakeKeyPath): unknown {
  return Array.isArray(keyPath) ? keyPath.map((key) => row[key]) : row[keyPath];
}
function fakeKeyString(row: Record<string, unknown>, keyPath: FakeKeyPath): string {
  const value = fakeKeys(row, keyPath);
  return Array.isArray(value) ? value.map(String).join("\u0000") : String(value);
}
function fakeCompareKeys(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

class FakeStore {
  readonly data = new Map<string, Record<string, unknown>>();
  readonly indexes = new Map<string, FakeKeyPath>();
  readonly indexNames: { contains: (name: string) => boolean };
  readonly keyPath: string;
  constructor(keyPath = "id") {
    this.keyPath = keyPath;
    this.indexNames = { contains: (name: string) => this.indexes.has(name) };
  }
  createIndex(name: string, keyPath: FakeKeyPath) {
    this.indexes.set(name, keyPath);
  }
}

class FakeTransaction {
  error: Error | null = null;
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private pending = 0;
  private scheduled = false;
  private completed = false;
  constructor(
    private readonly stores: Map<string, FakeStore>,
    private readonly controls: FakeControls,
  ) {}

  objectStore(name: string) {
    const store = this.stores.get(name);
    if (!store) throw new Error(`Missing store ${name}`);
    return new FakeObjectStoreView(store, this, this.controls);
  }
  begin() {
    this.pending += 1;
    this.scheduled = false;
  }
  finish() {
    this.pending -= 1;
    if (this.pending <= 0) this.scheduleComplete();
  }
  private scheduleComplete() {
    if (this.pending > 0 || this.scheduled || this.completed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      if (this.pending > 0) {
        this.scheduled = false;
        return;
      }
      this.completed = true;
      if (!this.error) this.oncomplete?.();
    });
  }
  arm() {
    this.scheduleComplete();
  }
  enqueue<T>(fn: () => T): FakeRequest<T> {
    const req = new FakeRequest<T>();
    this.begin();
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.(fakeEvent());
      } catch (err) {
        req.error = err instanceof Error ? err : new Error(String(err));
        this.error = req.error;
        req.onerror?.(fakeEvent());
      } finally {
        this.finish();
      }
    });
    return req;
  }
  failedRequest<T>(error: Error): FakeRequest<T> {
    const req = new FakeRequest<T>();
    this.begin();
    queueMicrotask(() => {
      req.error = error;
      req.onerror?.(fakeEvent());
      this.finish();
    });
    return req;
  }
}

class FakeObjectStoreView {
  constructor(
    private readonly store: FakeStore,
    private readonly tx: FakeTransaction,
    private readonly controls: FakeControls,
  ) {}
  get indexNames() { return this.store.indexNames; }
  createIndex(name: string, keyPath: FakeKeyPath) { this.store.createIndex(name, keyPath); }
  get(key: string | number) {
    return this.tx.enqueue(() => {
      const value = this.store.data.get(String(key));
      return value === undefined ? undefined : structuredClone(value);
    });
  }
  getAll() {
    if (this.controls.getAllErrors > 0) {
      this.controls.getAllErrors -= 1;
      return this.tx.failedRequest<Record<string, unknown>[]>(new DOMException("getAll failed", "UnknownError"));
    }
    return this.tx.enqueue(() => [...this.store.data.values()].map((value) => structuredClone(value)));
  }
  add(value: Record<string, unknown>) {
    return this.tx.enqueue(() => {
      const key = fakeKeyString(value, this.store.keyPath);
      if (this.store.data.has(key)) throw new Error(`Key ${key} already exists`);
      this.store.data.set(key, structuredClone(value));
      return key;
    });
  }
  put(value: Record<string, unknown>) {
    return this.tx.enqueue(() => {
      const key = fakeKeyString(value, this.store.keyPath);
      this.store.data.set(key, structuredClone(value));
      return key;
    });
  }
  delete(key: string | number) {
    return this.tx.enqueue(() => {
      this.store.data.delete(String(key));
      return undefined;
    });
  }
  clear() {
    return this.tx.enqueue(() => {
      this.store.data.clear();
      return undefined;
    });
  }
  openCursor(query?: unknown, direction: "next" | "prev" = "next") {
    if (this.controls.openCursorErrors > 0) {
      this.controls.openCursorErrors -= 1;
      throw new DOMException("Cursor failed", "UnknownError");
    }
    if (this.controls.openCursorRequestErrors > 0) {
      this.controls.openCursorRequestErrors -= 1;
      return this.tx.failedRequest<FakeCursor | null>(new DOMException("Cursor request failed", "UnknownError"));
    }
    const entries = [...this.store.data.entries()]
      .filter(([, value]) => query === undefined || query === null || fakeKeyString(value, this.store.keyPath) === String(query))
      .sort(([, a], [, b]) => fakeCompareKeys(fakeKeys(a, this.store.keyPath), fakeKeys(b, this.store.keyPath)));
    return this.cursorRequest(entries.map(([key, value]) => ({ key, value })), direction);
  }
  cursorRequest(entries: Array<{ key: unknown; value: Record<string, unknown> }>, direction: "next" | "prev") {
    const req = new FakeRequest<FakeCursor | null>();
    this.tx.begin();
    let index = direction === "prev" ? entries.length - 1 : 0;
    const step = () => {
      try {
        if (index < 0 || index >= entries.length) {
          req.result = null;
          req.onsuccess?.(fakeEvent());
          this.tx.finish();
          return;
        }
        const entry = entries[index]!;
        let continued = false;
        const cursor: FakeCursor = {
          key: entry.key,
          value: structuredClone(entry.value),
          continue: () => {
            if (continued) return;
            continued = true;
            index += direction === "prev" ? -1 : 1;
            queueMicrotask(step);
          },
        };
        req.result = cursor;
        req.onsuccess?.(fakeEvent());
        if (!continued) this.tx.finish();
      } catch (error) {
        req.error = error instanceof Error ? error : new Error(String(error));
        req.onerror?.(fakeEvent());
        this.tx.finish();
      }
    };
    queueMicrotask(step);
    return req;
  }
  index(name: string) {
    const keyPath = this.store.indexes.get(name);
    if (!keyPath) throw new Error(`Missing index ${name}`);
    const rows = () => [...this.store.data.values()];
    return {
      getAll: (query?: unknown) =>
        this.tx.enqueue(() =>
          rows()
            .filter((row) => {
              if (query === undefined || query === null) return true;
              const value = fakeKeys(row, keyPath);
              if (Array.isArray(value)) {
                const expected = Array.isArray(query) ? query.map(String).join("\u0000") : String(query);
                return value.map(String).join("\u0000") === expected;
              }
              return value === query;
            })
            .map((row) => structuredClone(row)),
        ),
      openCursor: (query?: unknown, direction: "next" | "prev" = "next") => {
        if (this.controls.openCursorErrors > 0) {
          this.controls.openCursorErrors -= 1;
          throw new DOMException("Cursor failed", "UnknownError");
        }
        if (this.controls.openCursorRequestErrors > 0) {
          this.controls.openCursorRequestErrors -= 1;
          return this.tx.failedRequest<FakeCursor | null>(new DOMException("Cursor request failed", "UnknownError"));
        }
        const entries = rows()
          .filter((row) => {
            if (query === undefined || query === null) return true;
            const value = fakeKeys(row, keyPath);
            if (Array.isArray(value)) {
              const expected = Array.isArray(query) ? query.map(String).join("\u0000") : String(query);
              return value.map(String).join("\u0000") === expected;
            }
            return value === query;
          })
          .map((row) => ({ key: Array.isArray(fakeKeys(row, keyPath)) ? fakeKeyString(row, keyPath) : fakeKeys(row, keyPath), value: row }))
          .sort((a, b) => fakeCompareKeys(a.key, b.key));
        return this.cursorRequest(entries, direction);
      },
    };
  }
}

type FakeCursor = {
  key: unknown;
  value: Record<string, unknown>;
  continue: () => void;
};

class FakeDatabase {
  version = 0;
  readonly stores = new Map<string, FakeStore>();
  readonly objectStoreNames: { contains: (name: string) => boolean };
  constructor(private readonly controls: FakeControls) {
    this.objectStoreNames = { contains: (name: string) => this.stores.has(name) };
  }
  createObjectStore(name: string, options: { keyPath?: string } = {}) {
    const store = new FakeStore(options.keyPath ?? "id");
    this.stores.set(name, store);
    return store;
  }
  transaction() {
    return new FakeTransaction(this.stores, this.controls);
  }
  close() {}
}

function createFakeIndexedDB() {
  const databases = new Map<string, FakeDatabase>();
  const controls: FakeControls = { openCursorErrors: 0, openCursorRequestErrors: 0, getAllErrors: 0 };
  const opensByDb = new Map<string, number>();
  let totalOpens = 0;
  const resetOpenCounts = () => {
    totalOpens = 0;
    opensByDb.clear();
  };
  const getOpenCounts = () => ({ total: totalOpens, byDb: Object.fromEntries(opensByDb.entries()) });
  const indexedDB = {
    open(name: string, requestedVersion = 1) {
      totalOpens += 1;
      opensByDb.set(name, (opensByDb.get(name) ?? 0) + 1);
      const req = new FakeRequest<FakeDatabase>();
      queueMicrotask(() => {
        let db = databases.get(name);
        const version = requestedVersion;
        if (db && version < db.version) {
          req.error = new Error(`Version ${version} is lower than existing ${db.version}`);
          req.onerror?.(fakeEvent());
          return;
        }
        const isNew = !db;
        if (!db) {
          db = new FakeDatabase(controls);
          databases.set(name, db);
        }
        const needsUpgrade = isNew || version > db.version;
        req.result = db;
        if (!needsUpgrade) {
          req.onsuccess?.(fakeEvent());
          return;
        }
        db.version = version;
        const tx = new FakeTransaction(db.stores, controls);
        req.transaction = tx;
        try {
          req.onupgradeneeded?.();
        } catch (error) {
          req.error = error instanceof Error ? error : new Error(String(error));
          req.onerror?.(fakeEvent());
          return;
        }
        tx.oncomplete = () => req.onsuccess?.(fakeEvent());
        tx.onerror = () => {
          req.error = tx.error ?? new Error("Upgrade failed");
          req.onerror?.(fakeEvent());
        };
        tx.onabort = tx.onerror;
        tx.arm();
      });
      return req;
    },
  };
  return { indexedDB, databases, controls, resetOpenCounts, getOpenCounts };
}

const previousIndexedDB = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
function installFakeIndexedDB(fake: ReturnType<typeof createFakeIndexedDB>) {
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = fake.indexedDB;
  return fake;
}
function restoreIndexedDB() {
  (globalThis as unknown as { indexedDB?: unknown }).indexedDB = previousIndexedDB;
}

function prepareV4Database(fake: ReturnType<typeof createFakeIndexedDB>): Promise<FakeDatabase> {
  return new Promise((resolve, reject) => {
    const req = fake.indexedDB.open("p2-finals-guest-v1", 4);
    req.onupgradeneeded = () => {
      const db = req.result;
      const attempts = db.createObjectStore("attempts", { keyPath: "id" });
      attempts.createIndex("course", "course");
      attempts.createIndex("updatedAt", "updatedAt");
      attempts.createIndex("guestAIId", "guestAIId");
      for (const name of ["guest-ai", "guest-tutor"]) {
        const store = db.createObjectStore(name, { keyPath: "id" });
        store.createIndex("course", "course");
        store.createIndex("updatedAt", "updatedAt");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function prepareV5Database(fake: ReturnType<typeof createFakeIndexedDB>): Promise<FakeDatabase> {
  return new Promise((resolve, reject) => {
    const req = fake.indexedDB.open("p2-finals-guest-v1", 5);
    req.onupgradeneeded = () => {
      const db = req.result;
      const attempts = db.createObjectStore("attempts", { keyPath: "id" });
      attempts.createIndex("course", "course");
      attempts.createIndex("updatedAt", "updatedAt");
      attempts.createIndex("guestAIId", "guestAIId");
      for (const name of ["guest-ai", "guest-tutor"]) {
        const store = db.createObjectStore(name, { keyPath: "id" });
        store.createIndex("course", "course");
        store.createIndex("updatedAt", "updatedAt");
      }
      const readiness = db.createObjectStore("guest-readiness", { keyPath: "id" });
      readiness.createIndex("course", "course");
      db.createObjectStore("guest-readiness-meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function putRaw(fake: ReturnType<typeof createFakeIndexedDB>, storeName: string, values: Record<string, unknown>[]) {
  return new Promise<void>((resolve, reject) => {
    const db = fake.databases.get("p2-finals-guest-v1");
    if (!db) return reject(new Error("missing fake database"));
    const tx = db.transaction();
    const store = tx.objectStore(storeName);
    for (const value of values) store.put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.arm();
  });
}
function pause() {
  return new Promise<void>((resolve) => queueMicrotask(resolve));
}

// 1. Real v4 -> v5 upgrade backfills legacy projections including written grading, idempotently.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    await prepareV4Database(fake);
    const choiceQuestion = all.find((item) => Boolean(item.answer))!;
    const wrongChoice = choiceQuestion.answer === "A" ? "B" : "A";
    const writtenQuestion: Question = {
      id: "legacy-written", number: 2, stem: "Dose?", options: [],
      fields: [{ id: "dose", label: "Dose", unit: "mg", expected: "50", decimals: 0 }],
      answerText: "50", rationale: "Written dose.", objectiveIds: [], sources: [],
    };
    const legacySubmitted: GuestRecord = {
      id: "v4-submitted", course: course.id, version: null, kind: "drill", title: "Legacy drill", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: { [choiceQuestion.id]: wrongChoice, [writtenQuestion.id]: { dose: "50" } },
      flags: [], checked: [choiceQuestion.id, writtenQuestion.id], cursor: 0,
      questions: [choiceQuestion, writtenQuestion],
    };
    const legacyDraft: GuestRecord = {
      id: "v4-draft", course: course.id, version: null, kind: "drill", title: "Draft", mode: "study",
      createdAt: 500, updatedAt: 500, deadline: null, submittedAt: null,
      answers: {}, flags: [], checked: [], cursor: 0, questions: [choiceQuestion],
    };
    await putRaw(fake, "attempts", [legacySubmitted as unknown as Record<string, unknown>, legacyDraft as unknown as Record<string, unknown>]);
    const expected = { due: 1, latestPercent: 50 };
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: expected },
      "v4 to v5 upgrade backfills readiness from legacy attempts");
    const upgraded = fake.databases.get("p2-finals-guest-v1")!;
    assert.equal(upgraded.version, 6, "readiness migration upgrades to schema v6");
    assert.ok(upgraded.stores.has("guest-review-flags"), "migration creates guest-review-flags store");
    const readinessStore = upgraded.stores.get("guest-readiness")!;
    assert.equal(readinessStore.data.size, 1, "only submitted legacy attempts are projected");
    const saved = [...readinessStore.data.values()][0] as unknown as GuestReadinessProjection;
    assert.deepEqual(saved.questions.map(({ correct }) => correct), [false, true],
      "legacy backfill uses production written-question grading");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: expected },
      "repeated readiness reads are idempotent");
    assert.equal(readinessStore.data.size, 1, "backfill does not duplicate projections");
    assert.equal(upgraded.stores.get("guest-readiness-meta")!.data.get("backfill")?.complete, true,
      "successful backfill records completion marker");
  } finally {
    restoreIndexedDB();
  }
}

// 2. Submitted review flag overrides stay separate from attempts and readiness projections.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const wrong = q.answer === "A" ? "B" : "A";
    const emptyBanks = { revisions: null, load: async () => { throw new Error("unused"); } };
    const a = await startGuestDrill(course.id, "Flag A", [q]);
    await updateGuestAttempt(course.id, a.id, { qid: q.id, answer: q.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, a.id, { submit: true }, course.data.objectives);
    const b = await startGuestDrill(course.id, "Flag B", [q]);
    await updateGuestAttempt(course.id, b.id, { qid: q.id, answer: wrong }, course.data.objectives);
    await updateGuestAttempt(course.id, b.id, { submit: true }, course.data.objectives);

    const db = fake.databases.get("p2-finals-guest-v1")!;
    const attemptsStore = db.stores.get("attempts")!;
    const readinessStore = db.stores.get("guest-readiness")!;
    const flagStore = db.stores.get("guest-review-flags")!;
    const attemptOf = (id: string) => attemptsStore.data.get(id) as unknown as GuestRecord;
    const projectionFlagsOf = (id: string) => (readinessStore.data.get(id) as unknown as GuestReadinessProjection).flags;
    const originalUpdatedA = attemptOf(a.id).updatedAt;
    const originalUpdatedB = attemptOf(b.id).updatedAt;
    assert.deepEqual(projectionFlagsOf(a.id), []);
    assert.deepEqual(projectionFlagsOf(b.id), []);

    const flaggedA = await updateGuestAttempt(course.id, a.id, { qid: q.id, flagged: true }, course.data.objectives);
    assert.deepEqual(flaggedA?.flags, [q.id], "updateGuestAttempt overlays the flag override onto the returned attempt");
    assert.deepEqual(attemptOf(a.id).flags, [], "flagging a submitted attempt does not mutate attempts.flags");
    assert.deepEqual(attemptOf(b.id).flags, [], "flagging a submitted attempt does not mutate other attempts.flags");
    assert.equal(attemptOf(a.id).updatedAt, originalUpdatedA, "flagging does not mutate source updatedAt");
    assert.equal(attemptOf(b.id).updatedAt, originalUpdatedB, "flagging does not mutate other attempt updatedAt");
    assert.deepEqual(projectionFlagsOf(a.id), [], "flagging does not rewrite guest-readiness source projection");
    assert.deepEqual(projectionFlagsOf(b.id), [], "flagging does not rewrite other guest-readiness projections");
    assert.equal(flagStore.data.size, 1, "flag override is stored in guest-review-flags");
    const savedFlag = [...flagStore.data.values()][0] as unknown as GuestReviewFlagRecord;
    assert.equal(savedFlag.course, course.id);
    assert.equal(savedFlag.questionId, q.id);
    assert.equal(savedFlag.flagged, true);
    assert.deepEqual((await getGuestAttempt(course.id, a.id, course.data.objectives, emptyBanks))?.flags, [q.id],
      "getGuestAttempt overlays flag override on source submitted attempt");
    assert.deepEqual((await getGuestAttempt(course.id, b.id, course.data.objectives, emptyBanks))?.flags, [q.id],
      "getGuestAttempt overlays flag override on other submitted attempts containing the question");

    const unflaggedA = await updateGuestAttempt(course.id, a.id, { qid: q.id, flagged: false }, course.data.objectives);
    assert.deepEqual(unflaggedA?.flags, [], "unflagging overlays false on updateGuestAttempt");
    assert.deepEqual((await getGuestAttempt(course.id, b.id, course.data.objectives, emptyBanks))?.flags, [],
      "unflagging overlays false on other submitted attempts");
    assert.equal(attemptOf(a.id).updatedAt, originalUpdatedA);
    assert.equal(attemptOf(b.id).updatedAt, originalUpdatedB);
  } finally {
    restoreIndexedDB();
  }
}

// 2b. Preserved updatedAt ordering, Date.now() dueAt scheduling, unflag/re-flag, draft isolation, and export authenticity.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const [q1, q2] = all.filter((item) => Boolean(item.answer));
    assert.ok(q1 && q2 && q1.id !== q2.id, "two choice questions exist");
    const emptyBanks = { revisions: null, load: async () => { throw new Error("unused"); } };
    const oldTime = Date.now() - 14 * 86_400_000;
    const newerTime = Date.now() - 2 * 86_400_000;

    // Seed two historical submitted drills (older with q1 correct, newer with q2 correct & flagged at submission).
    await prepareV5Database(fake);
    const olderAttempt: GuestRecord = {
      id: "older-attempt", course: course.id, version: null, kind: "drill", title: "Older drill", mode: "study",
      createdAt: oldTime - 1000, updatedAt: oldTime, deadline: null, submittedAt: oldTime,
      answers: { [q1.id]: q1.answer! }, flags: [], checked: [q1.id], cursor: 0, questions: [q1],
    };
    const newerAttempt: GuestRecord = {
      id: "newer-attempt", course: course.id, version: null, kind: "drill", title: "Newer drill", mode: "study",
      createdAt: newerTime - 1000, updatedAt: newerTime, deadline: null, submittedAt: newerTime,
      answers: { [q2.id]: q2.answer! }, flags: [q2.id], checked: [q2.id], cursor: 0, questions: [q2],
    };
    await putRaw(fake, "attempts", [
      olderAttempt as unknown as Record<string, unknown>,
      newerAttempt as unknown as Record<string, unknown>,
    ]);
    await putRaw(fake, "guest-readiness", [
      guestReadinessProjection(olderAttempt) as unknown as Record<string, unknown>,
      guestReadinessProjection(newerAttempt) as unknown as Record<string, unknown>,
    ]);
    await putRaw(fake, "guest-readiness-meta", [{ key: "backfill", complete: true }]);

    // v5 -> v6 upgrade preserves legacy submission-time flags with an empty guest-review-flags store.
    const initialDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    const db = fake.databases.get("p2-finals-guest-v1")!;
    assert.equal(db.version, 6, "v5 database upgrades to v6");
    assert.equal(db.stores.get("guest-review-flags")!.data.size, 0, "v5 -> v6 starts with empty guest-review-flags");
    assert.deepEqual(initialDash.attempts.map(({ id }) => id), ["newer-attempt", "older-attempt"],
      "Recent Attempts starts sorted newest first");
    assert.deepEqual(initialDash.review.map(({ question }) => question.id), [q2.id],
      "legacy submission-time flag remains active after v5 -> v6 upgrade");
    assert.equal(initialDash.review[0]!.dueAt, newerTime, "legacy submission-time flag keeps its submission dueAt");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 1, latestPercent: 100 } });

    // Post-submission flagging on the older attempt must preserve Recent Attempts order and set dueAt ~ Date.now().
    const beforeFlag = Date.now();
    await updateGuestAttempt(course.id, olderAttempt.id, { qid: q1.id, flagged: true }, course.data.objectives);
    const afterFlag = Date.now();
    const afterFlagDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.deepEqual(afterFlagDash.attempts.map(({ id }) => id), ["newer-attempt", "older-attempt"],
      "flagging an older submitted attempt preserves Recent Attempts updatedAt ordering");
    const q1Review = afterFlagDash.review.find(({ question }) => question.id === q1.id);
    assert.ok(q1Review && q1Review.flagged, "post-submission flag appears in guestDashboard review");
    assert.ok(q1Review.dueAt !== undefined && q1Review.dueAt >= beforeFlag && q1Review.dueAt <= afterFlag,
      "post-submission flagging schedules dueAt at Date.now() instead of backdating to historical submittedAt");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 2, latestPercent: 100 } },
      "guestCourseReadiness reflects post-submission flag override");

    // Unflagging a legacy submission-time flag clears its dueAt; re-flagging uses the new flaggedAt, not older submittedAt.
    await updateGuestAttempt(course.id, newerAttempt.id, { qid: q2.id, flagged: false }, course.data.objectives);
    const afterUnflagDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.equal(afterUnflagDash.review.some(({ question }) => question.id === q2.id), false,
      "unflagging a submission-flagged flag-only question clears it from review");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 1, latestPercent: 100 } },
      "unflagging a submission-flagged flag-only question decrements readiness due count");

    const beforeReflag = Date.now();
    await updateGuestAttempt(course.id, newerAttempt.id, { qid: q2.id, flagged: true }, course.data.objectives);
    const afterReflag = Date.now();
    const afterReflagDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    const q2Review = afterReflagDash.review.find(({ question }) => question.id === q2.id);
    assert.ok(q2Review && q2Review.flagged, "re-flagging restores question to review");
    assert.ok(q2Review.dueAt !== undefined && q2Review.dueAt >= beforeReflag && q2Review.dueAt <= afterReflag,
      "re-flagging prefers override.flaggedAt over older submission timestamp when dueFromFlag is true");

    // In-progress draft flag toggles stay scoped to the draft and never leak into submitted attempts, review, or exports.
    await updateGuestAttempt(course.id, olderAttempt.id, { qid: q1.id, flagged: false }, course.data.objectives);
    const draft = await startGuestDrill(course.id, "Draft drill", [q1]);
    await updateGuestAttempt(course.id, draft.id, { qid: q1.id, flagged: true }, course.data.objectives);
    const dashWithDraft = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.equal(dashWithDraft.review.some(({ question }) => question.id === q1.id), false,
      "in-progress draft flag does not leak into guestDashboard review");
    assert.deepEqual((await getGuestAttempt(course.id, draft.id, course.data.objectives, emptyBanks))?.flags, [q1.id],
      "in-progress draft keeps its own flag");
    assert.deepEqual((await getGuestAttempt(course.id, olderAttempt.id, course.data.objectives, emptyBanks))?.flags, [],
      "in-progress draft flag does not affect submitted attempts");

    // Exports carry authentic historical updatedAt and resolved flag overrides.
    const exportedDrills = (await exportGuestMergeSnapshot()).drills;
    const exportedOlder = exportedDrills.find(({ id }) => id === olderAttempt.id)!;
    const exportedNewer = exportedDrills.find(({ id }) => id === newerAttempt.id)!;
    assert.equal(exportedOlder.updatedAt, oldTime, "exported older attempt preserves original updatedAt");
    assert.deepEqual(exportedOlder.flags, [], "exported older attempt reflects its unflag override");
    assert.equal(exportedNewer.updatedAt, newerTime, "exported newer attempt preserves original updatedAt");
    assert.deepEqual(exportedNewer.flags, [q2.id], "exported newer attempt reflects its reflag override");

    await updateGuestAttempt(course.id, newerAttempt.id, { qid: q2.id, flagged: false }, course.data.objectives);
    const unflagExport = (await exportGuestMergeSnapshot()).drills.find(({ id }) => id === newerAttempt.id)!;
    assert.deepEqual(unflagExport.flags, [], "unflag override removes a legacy submission-time flag from exports");
    assert.deepEqual((await guestDashboard(course.id, course.data.objectives, emptyBanks)).review.some(({ question }) => question.id === q2.id), false,
      "unflag override removes a legacy submission-time flag from guestDashboard review");

    await updateGuestAttempt(course.id, olderAttempt.id, { qid: q1.id, flagged: true }, course.data.objectives);
    const draftExport = (await exportGuestMergeSnapshot()).drills.find(({ id }) => id === draft.id)!;
    assert.deepEqual(draftExport.flags, [q1.id], "unsubmitted draft export keeps its own draft flag isolated from submitted overrides");
  } finally {
    restoreIndexedDB();
  }
}

// 2c. Exports, AI imports, browser backup, and gradingDeferred honor resolved flag overrides.
{
  installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const submit = async (id: string) => {
      await updateGuestAttempt(course.id, id, { qid: q.id, answer: q.answer! }, course.data.objectives);
      await updateGuestAttempt(course.id, id, { submit: true }, course.data.objectives);
    };
    const exam = await startGuestAttempt(course.id, "V1", [q], "exam");
    await submit(exam.id);
    const drill = await startGuestDrill(course.id, "Overlay drill", [q]);
    await submit(drill.id);
    const aiId = crypto.randomUUID();
    await putGuestAI({
      id: aiId, course: course.id, title: "Overlay AI", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact: "overlay.artifact",
    });
    const aiAttempt = await startGuestAIExam(course.id, "Overlay AI", [q], "exam", 30, aiId);
    await submit(aiAttempt.id);
    const draft = await startGuestDrill(course.id, "Overlay draft", [q]);
    await updateGuestAttempt(course.id, draft.id, { qid: q.id, flagged: false }, course.data.objectives);

    const deferred = await updateGuestAttempt(course.id, exam.id, { qid: q.id, flagged: true }, course.data.objectives, true);
    assert.equal(deferred?.gradingDeferred, true, "post-submission flag updates preserve gradingDeferred");
    assert.deepEqual(deferred?.flags, [q.id], "post-submission flag updates overlay flags while grading is deferred");

    const backup = await exportGuestBrowserData();
    const backupFlag = backup.reviewFlags.find(({ course: flagCourse, questionId }) => flagCourse === course.id && questionId === q.id);
    assert.equal(backupFlag?.flagged, true, "exportGuestBrowserData includes review flag overrides in the backup");
    assert.deepEqual((backup.attempts as GuestRecord[]).find(({ id }) => id === drill.id)?.flags, [q.id],
      "exportGuestBrowserData overlays resolved flags on exported attempts");
    assert.deepEqual((backup.attempts as GuestRecord[]).find(({ id }) => id === draft.id)?.flags, [],
      "exportGuestBrowserData keeps unsubmitted draft flags isolated");
    const mergeSnapshot = await exportGuestMergeSnapshot();
    assert.deepEqual(mergeSnapshot.attempts.find(({ id }) => id === exam.id)?.flags, [q.id],
      "exportGuestMergeSnapshot overlays resolved flags on exam exports");
    assert.deepEqual(mergeSnapshot.drills.find(({ id }) => id === drill.id)?.flags, [q.id],
      "exportGuestMergeSnapshot overlays resolved flags on drill exports");
    assert.deepEqual(mergeSnapshot.drills.find(({ id }) => id === draft.id)?.flags, [],
      "exportGuestMergeSnapshot keeps unsubmitted draft flags isolated");
    assert.deepEqual(mergeSnapshot.aiBatches.find(({ id }) => id === aiId)?.attempts.find(({ id }) => id === aiAttempt.id)?.flags, [q.id],
      "exportGuestMergeSnapshot overlays resolved flags on AI exports");

    await updateGuestAttempt(course.id, exam.id, { qid: q.id, flagged: false }, course.data.objectives, true);
    const unflaggedSnapshot = await exportGuestMergeSnapshot();
    assert.deepEqual(unflaggedSnapshot.attempts.find(({ id }) => id === exam.id)?.flags, [],
      "unflag override removes the question from exported exams");
    assert.deepEqual(unflaggedSnapshot.aiBatches.find(({ id }) => id === aiId)?.attempts.find(({ id }) => id === aiAttempt.id)?.flags, [],
      "unflag override removes the question from exported AI attempts");
    const unflaggedBackup = await exportGuestBrowserData();
    assert.equal(unflaggedBackup.reviewFlags.find(({ course: flagCourse, questionId }) => flagCourse === course.id && questionId === q.id)?.flagged, false,
      "browser backup includes false review flag overrides");
  } finally {
    restoreIndexedDB();
  }
}

// 2d. Submitting an active guest attempt clears stale flagged: false overrides for re-flagged questions.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const choiceQuestions = all.filter((item) => Boolean(item.answer));
    const [qExamReflag, qDrillReflag, qAutoReflag, qStayUnflagged, qKeepPositive] = choiceQuestions;
    assert.ok(
      qExamReflag && qDrillReflag && qAutoReflag && qStayUnflagged && qKeepPositive,
      "five choice questions exist for live re-flagging checks",
    );
    const allFive = [qExamReflag, qDrillReflag, qAutoReflag, qStayUnflagged, qKeepPositive];
    const flagStore = () => fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-review-flags")!;
    const attemptsStore = () => fake.databases.get("p2-finals-guest-v1")!.stores.get("attempts")!;

    // Seed a submitted baseline attempt where all five questions are answered correctly,
    // four are unflagged (writing flagged: false overrides), and one has an explicit flagged: true override.
    const baseline = await startGuestAttempt(course.id, "V1", allFive, "exam", undefined, "rev-auto");
    for (const item of allFive) {
      await updateGuestAttempt(course.id, baseline.id, { qid: item.id, answer: item.answer!, flagged: true }, course.data.objectives);
    }
    await updateGuestAttempt(course.id, baseline.id, { submit: true }, course.data.objectives);
    for (const item of [qExamReflag, qDrillReflag, qAutoReflag, qStayUnflagged]) {
      await updateGuestAttempt(course.id, baseline.id, { qid: item.id, flagged: false }, course.data.objectives);
    }
    await updateGuestAttempt(course.id, baseline.id, { qid: qKeepPositive.id, flagged: true }, course.data.objectives);
    const originalPositiveFlaggedAt = (
      flagStore().data.get(`${course.id}\u0000${qKeepPositive.id}`) as unknown as GuestReviewFlagRecord
    ).flaggedAt;
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 1, latestPercent: 100 } },
      "only the explicitly flagged question is initially due after unflagging the others");

    // 1) Live exam submission: re-flag qExamReflag, keep qKeepPositive flagged, leave qStayUnflagged unflagged.
    //    Also verify gradingDeferred prevents clearing overrides and an invalid qid in next.flags does not clear qStayUnflagged.
    const liveExam = await startGuestAttempt(course.id, "V1", [qExamReflag, qStayUnflagged, qKeepPositive], "exam", undefined, "rev-auto");
    await updateGuestAttempt(course.id, liveExam.id, { qid: qExamReflag.id, answer: qExamReflag.answer!, flagged: true }, course.data.objectives);
    await updateGuestAttempt(course.id, liveExam.id, { qid: qStayUnflagged.id, answer: qStayUnflagged.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, liveExam.id, { qid: qKeepPositive.id, answer: qKeepPositive.answer!, flagged: true }, course.data.objectives);
    // Inject a stale/unrelated qid (qDrillReflag, not in liveExam.questions) into liveExam.flags.
    await updateGuestAttempt(course.id, liveExam.id, { qid: qDrillReflag.id, flagged: true }, course.data.objectives);

    // Deferred grading must not submit or clear the flagged: false override.
    const deferredExam = await updateGuestAttempt(course.id, liveExam.id, { submit: true }, course.data.objectives, true);
    assert.equal(deferredExam?.submittedAt, null, "gradingDeferred keeps active exam unsubmitted");
    assert.equal(
      (flagStore().data.get(`${course.id}\u0000${qExamReflag.id}`) as unknown as GuestReviewFlagRecord | undefined)?.flagged,
      false,
      "gradingDeferred does not clear stale flagged: false override before submission succeeds",
    );

    const submittedExam = await updateGuestAttempt(course.id, liveExam.id, { submit: true }, course.data.objectives);
    assert.ok(submittedExam?.submittedAt !== null, "live exam submits when grading is available");
    assert.ok(submittedExam?.flags.includes(qExamReflag.id), "submitted live exam retains re-flagged question");
    assert.ok(submittedExam?.flags.includes(qKeepPositive.id), "submitted live exam retains positively overridden question");
    assert.equal(submittedExam?.flags.includes(qStayUnflagged.id), false, "unflagged question not re-flagged stays unflagged");
    assert.equal(flagStore().data.has(`${course.id}\u0000${qExamReflag.id}`), false,
      "stale flagged: false override is deleted for re-flagged exam question");
    assert.equal(
      (flagStore().data.get(`${course.id}\u0000${qDrillReflag.id}`) as unknown as GuestReviewFlagRecord | undefined)?.flagged,
      false,
      "out-of-attempt qid in next.flags does not delete an unrelated flagged: false override",
    );
    assert.equal(
      (flagStore().data.get(`${course.id}\u0000${qStayUnflagged.id}`) as unknown as GuestReviewFlagRecord | undefined)?.flagged,
      false,
      "untouched flagged: false override remains for non-reflagged question",
    );
    assert.equal(
      (flagStore().data.get(`${course.id}\u0000${qKeepPositive.id}`) as unknown as GuestReviewFlagRecord | undefined)?.flaggedAt,
      originalPositiveFlaggedAt,
      "existing flagged: true override preserves its flaggedAt timestamp",
    );

    // 2) Drill submission: re-flag qDrillReflag while leaving qStayUnflagged unflagged.
    const liveDrill = await startGuestDrill(course.id, "Reflag drill", [qDrillReflag, qStayUnflagged]);
    await updateGuestAttempt(course.id, liveDrill.id, { qid: qDrillReflag.id, answer: qDrillReflag.answer!, flagged: true }, course.data.objectives);
    await updateGuestAttempt(course.id, liveDrill.id, { qid: qStayUnflagged.id, answer: qStayUnflagged.answer! }, course.data.objectives);
    const submittedDrill = await updateGuestAttempt(course.id, liveDrill.id, { submit: true }, course.data.objectives);
    assert.deepEqual(submittedDrill?.flags, [qDrillReflag.id], "submitted drill retains re-flagged question");
    assert.equal(flagStore().data.has(`${course.id}\u0000${qDrillReflag.id}`), false,
      "stale flagged: false override is deleted on drill submission");

    // 3) Deadline auto-submission via getGuestAttempt: re-flag qAutoReflag and expire its deadline.
    const timedExam = await startGuestAttempt(course.id, "V1", [qAutoReflag, qStayUnflagged], "exam", 5, "rev-auto");
    await updateGuestAttempt(course.id, timedExam.id, { qid: qAutoReflag.id, answer: qAutoReflag.answer!, flagged: true }, course.data.objectives);
    await updateGuestAttempt(course.id, timedExam.id, { qid: qStayUnflagged.id, answer: qStayUnflagged.answer! }, course.data.objectives);
    const rawTimed = attemptsStore().data.get(timedExam.id) as unknown as GuestRecord;
    attemptsStore().data.set(timedExam.id, { ...rawTimed, deadline: Date.now() - 1_000 } as unknown as Record<string, unknown>);
    const withinGrace = await getGuestAttempt(course.id, timedExam.id, course.data.objectives, {
      revisions: { V1: "rev-auto" },
      load: async () => { throw new Error("matching revision should not reload bank"); },
    });
    assert.equal(withinGrace?.submittedAt, null, "timed exam 1s past deadline stays unsubmitted during 2s grace window");
    attemptsStore().data.set(timedExam.id, { ...rawTimed, deadline: Date.now() - 3_000 } as unknown as Record<string, unknown>);
    const autoSubmitted = await getGuestAttempt(course.id, timedExam.id, course.data.objectives, {
      revisions: { V1: "rev-auto" },
      load: async () => { throw new Error("matching revision should not reload bank"); },
    });
    assert.ok(autoSubmitted?.submittedAt !== null, "expired timed exam auto-submits through getGuestAttempt after 2s grace window");
    assert.deepEqual(autoSubmitted?.flags, [qAutoReflag.id], "auto-submitted attempt retains re-flagged question");
    assert.equal(flagStore().data.has(`${course.id}\u0000${qAutoReflag.id}`), false,
      "stale flagged: false override is deleted on deadline auto-submission");

    // Verify guestDashboard review items, guestCourseReadiness due counts, exportGuestMergeSnapshot, and exportGuestBrowserData.
    const dash = await guestDashboard(course.id, course.data.objectives, {
      revisions: { V1: "rev-auto" },
      load: async () => ({ version: "V1", revision: "rev-auto", questions: allFive }),
    });
    const reviewFlaggedIds = new Set(dash.review.filter(({ flagged }) => flagged).map(({ question }) => question.id));
    assert.equal(reviewFlaggedIds.has(qExamReflag.id), true, "guestDashboard review includes re-flagged exam question");
    assert.equal(reviewFlaggedIds.has(qDrillReflag.id), true, "guestDashboard review includes re-flagged drill question");
    assert.equal(reviewFlaggedIds.has(qAutoReflag.id), true, "guestDashboard review includes auto-submitted re-flagged question");
    assert.equal(reviewFlaggedIds.has(qKeepPositive.id), true, "guestDashboard review keeps existing positive override");
    assert.equal(reviewFlaggedIds.has(qStayUnflagged.id), false, "guestDashboard review keeps non-reflagged question unflagged");

    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 4, latestPercent: 100 } },
      "guestCourseReadiness counts all three re-flagged questions plus the existing positive override");

    const mergeSnapshot = await exportGuestMergeSnapshot();
    assert.ok(
      mergeSnapshot.attempts.find(({ id }) => id === liveExam.id)?.flags.includes(qExamReflag.id),
      "exportGuestMergeSnapshot includes re-flagged exam question",
    );
    assert.equal(
      mergeSnapshot.attempts.find(({ id }) => id === liveExam.id)?.flags.includes(qStayUnflagged.id),
      false,
      "exportGuestMergeSnapshot keeps non-reflagged exam question unflagged",
    );
    assert.deepEqual(
      mergeSnapshot.drills.find(({ id }) => id === liveDrill.id)?.flags,
      [qDrillReflag.id],
      "exportGuestMergeSnapshot includes re-flagged drill question",
    );
    assert.deepEqual(
      mergeSnapshot.attempts.find(({ id }) => id === timedExam.id)?.flags,
      [qAutoReflag.id],
      "exportGuestMergeSnapshot includes auto-submitted re-flagged question",
    );

    const browserBackup = await exportGuestBrowserData();
    const exportedAttempts = browserBackup.attempts as GuestRecord[];
    assert.ok(
      exportedAttempts.find(({ id }) => id === liveExam.id)?.flags.includes(qExamReflag.id),
      "exportGuestBrowserData includes re-flagged exam question",
    );
    assert.deepEqual(
      exportedAttempts.find(({ id }) => id === liveDrill.id)?.flags,
      [qDrillReflag.id],
      "exportGuestBrowserData includes re-flagged drill question",
    );
    assert.deepEqual(
      exportedAttempts.find(({ id }) => id === timedExam.id)?.flags,
      [qAutoReflag.id],
      "exportGuestBrowserData includes auto-submitted re-flagged question",
    );
    assert.equal(
      exportedAttempts.find(({ id }) => id === baseline.id)?.flags.includes(qStayUnflagged.id),
      false,
      "exportGuestBrowserData keeps non-reflagged question unflagged",
    );
    assert.deepEqual(
      browserBackup.reviewFlags.map(({ questionId, flagged }) => [questionId, flagged]).sort(([a], [b]) => String(a).localeCompare(String(b))),
      [[qKeepPositive.id, true], [qStayUnflagged.id, false]].sort(([a], [b]) => String(a).localeCompare(String(b))),
      "exportGuestBrowserData retains only the untouched positive and negative overrides",
    );
  } finally {
    restoreIndexedDB();
  }
}

// 3. persistBank reconciliation refreshes the readiness projection.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const bankQuestion = all.find((item) => Boolean(item.answer))!;
    const newAnswer = bankQuestion.answer === "A" ? "B" : "A";
    const attempt = await startGuestAttempt(course.id, "V1", [bankQuestion], "exam");
    await updateGuestAttempt(course.id, attempt.id, { qid: bankQuestion.id, answer: bankQuestion.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, attempt.id, { submit: true }, course.data.objectives);
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 0, latestPercent: 100 } });
    await guestDashboard(course.id, course.data.objectives, {
      revisions: { V1: "bank-revision-new" },
      load: async () => ({
        version: "V1",
        revision: "bank-revision-new",
        questions: [{ ...bankQuestion, answer: newAnswer }],
      }),
    });
    const readinessStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!;
    const projection = readinessStore.data.get(attempt.id) as unknown as GuestReadinessProjection;
    assert.equal(projection.questions[0]!.correct, false, "persistBank refreshes projection correctness");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 1, latestPercent: 0 } },
      "readiness reflects reconciled answer bank after persistBank");
  } finally {
    restoreIndexedDB();
  }
}

// 4. Acknowledge/delete and merge/import deletion paths remove projections.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const readinessStore = () => fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!;
    const submitDrill = async (title: string) => {
      const item = await startGuestDrill(course.id, title, [q]);
      await updateGuestAttempt(course.id, item.id, { submit: true }, course.data.objectives);
      return item.id;
    };

    const premadeId = (await startGuestAttempt(course.id, "V1", [q], "exam")).id;
    await updateGuestAttempt(course.id, premadeId, { submit: true }, course.data.objectives);
    const exportedAttempt = (await exportGuestMergeSnapshot()).attempts.find(({ id }) => id === premadeId)!;
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([{ ...exportedAttempt, updatedAt: exportedAttempt.updatedAt + 1 }]), [],
      "stale merge acknowledgement must not delete the projection");
    assert.ok(readinessStore().data.has(premadeId));
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([exportedAttempt]), [premadeId]);
    assert.equal(readinessStore().data.has(premadeId), false, "merge acknowledge removes exam projection");

    const drillId = await submitDrill("Exported drill");
    const exportedDrill = (await exportGuestMergeSnapshot()).drills.find(({ id }) => id === drillId)!;
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([{ ...exportedDrill, title: "Stale title" }]), [],
      "stale drill merge acknowledgement must not delete the projection");
    assert.ok(readinessStore().data.has(drillId));
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedDrill]), [drillId]);
    assert.equal(readinessStore().data.has(drillId), false, "merge acknowledge removes drill projection");

    const aiId = crypto.randomUUID();
    const artifact = "signed.artifact.token";
    await putGuestAI({
      id: aiId, course: course.id, title: "AI exam", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact,
    });
    const aiAttempt = await startGuestAIExam(course.id, "AI exam", [q], "exam", 30, aiId);
    await updateGuestAttempt(course.id, aiAttempt.id, { submit: true }, course.data.objectives);
    assert.ok(readinessStore().data.has(aiAttempt.id));
    const batches = (await exportGuestMergeSnapshot()).aiBatches;
    assert.deepEqual(await acknowledgeGuestAIImports(batches[0]!.attempts), [aiAttempt.id]);
    assert.equal(readinessStore().data.has(aiAttempt.id), false, "AI import acknowledge removes projection");
    assert.equal(await acknowledgeGuestAIArtifact(aiId, artifact), true);

    const clearId = await submitDrill("Clear all");
    await updateGuestAttempt(course.id, clearId, { qid: q.id, flagged: true }, course.data.objectives);
    const flagStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-review-flags")!;
    assert.ok(readinessStore().data.has(clearId));
    assert.equal(flagStore.data.size, 1, "review flag override exists before clearGuestBrowserData");
    await clearGuestBrowserData();
    assert.equal(readinessStore().data.size, 0, "clearGuestBrowserData clears projections");
    assert.equal(flagStore.data.size, 0, "clearGuestBrowserData clears guest-review-flags");
  } finally {
    restoreIndexedDB();
  }
}

// 4b. Deleting the last submitted attempt containing a question prunes orphan review flag overrides.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const [qShared, qExam, qDrill, qAI] = all.filter((item) => Boolean(item.answer));
    assert.ok(qShared && qExam && qDrill && qAI, "four choice questions exist for orphan cleanup checks");
    const flagStore = () => fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-review-flags")!;
    const flagKeys = () => [...flagStore().data.values()].map((row) => `${row.course}\u0000${row.questionId}`);
    const submitDrill = async (title: string, question: Question) => {
      const item = await startGuestDrill(course.id, title, [question]);
      await updateGuestAttempt(course.id, item.id, { qid: question.id, answer: question.answer! }, course.data.objectives);
      await updateGuestAttempt(course.id, item.id, { submit: true }, course.data.objectives);
      return item.id;
    };

    const sharedA = await submitDrill("Shared A", qShared);
    const sharedB = await submitDrill("Shared B", qShared);
    const sharedDraft = (await startGuestDrill(course.id, "Shared draft", [qShared])).id;
    await updateGuestAttempt(course.id, sharedDraft, { qid: qShared.id, flagged: true }, course.data.objectives);
    await updateGuestAttempt(course.id, sharedA, { qid: qShared.id, flagged: true }, course.data.objectives);
    assert.deepEqual(flagKeys(), [`${course.id}\u0000${qShared.id}`], "flag override exists while submitted attempts contain the question");
    const sharedExports = (await exportGuestMergeSnapshot()).drills;
    const exportedSharedA = sharedExports.find(({ id }) => id === sharedA)!;
    const exportedSharedB = sharedExports.find(({ id }) => id === sharedB)!;
    assert.deepEqual(exportedSharedA.flags, [qShared.id], "shared attempt export includes the resolved override");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedSharedA]), [sharedA]);
    assert.deepEqual(flagKeys(), [`${course.id}\u0000${qShared.id}`],
      "acknowledging one attempt keeps override while another submitted attempt contains the question");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedSharedB]), [sharedB]);
    assert.deepEqual(flagKeys(), [], "acknowledging the last submitted attempt prunes its orphan override");
    assert.ok(fake.databases.get("p2-finals-guest-v1")!.stores.get("attempts")!.data.has(sharedDraft),
      "draft containing the question does not keep an orphan override alive");

    const exam = await startGuestAttempt(course.id, "V1", [qExam], "exam");
    await updateGuestAttempt(course.id, exam.id, { qid: qExam.id, answer: qExam.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, exam.id, { submit: true }, course.data.objectives);
    await updateGuestAttempt(course.id, exam.id, { qid: qExam.id, flagged: true }, course.data.objectives);
    const exportedExam = (await exportGuestMergeSnapshot()).attempts.find(({ id }) => id === exam.id)!;
    assert.deepEqual(exportedExam.flags, [qExam.id], "exported exam includes the resolved flag override");
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([{ ...exportedExam, flags: [] }]), [],
      "stale exam acknowledgement must not delete the attempt or override");
    assert.ok(flagStore().data.has(`${course.id}\u0000${qExam.id}`), "stale exam acknowledgement preserves the override");
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([exportedExam]), [exam.id]);
    assert.deepEqual(flagKeys(), [], "unchanged exam acknowledgement prunes its orphan override");

    const drill = await submitDrill("Orphan drill", qDrill);
    await updateGuestAttempt(course.id, drill, { qid: qDrill.id, flagged: true }, course.data.objectives);
    const exportedDrill = (await exportGuestMergeSnapshot()).drills.find(({ id }) => id === drill)!;
    assert.deepEqual(exportedDrill.flags, [qDrill.id], "exported drill includes the resolved flag override");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([{ ...exportedDrill, flags: [] }]), [],
      "stale drill acknowledgement must not delete the attempt or override");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedDrill]), [drill]);
    assert.deepEqual(flagKeys(), [], "unchanged drill acknowledgement prunes its orphan override");

    const aiId = crypto.randomUUID();
    const artifact = "orphan.artifact.token";
    await putGuestAI({
      id: aiId, course: course.id, title: "Orphan AI", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact,
    });
    const aiAttempt = await startGuestAIExam(course.id, "Orphan AI", [qAI], "exam", 30, aiId);
    await updateGuestAttempt(course.id, aiAttempt.id, { qid: qAI.id, answer: qAI.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, aiAttempt.id, { submit: true }, course.data.objectives);
    await updateGuestAttempt(course.id, aiAttempt.id, { qid: qAI.id, flagged: true }, course.data.objectives);
    const exportedAI = (await exportGuestMergeSnapshot()).aiBatches.find(({ id }) => id === aiId)!.attempts.find(({ id }) => id === aiAttempt.id)!;
    assert.deepEqual(exportedAI.flags, [qAI.id], "exported AI attempt includes the resolved flag override");
    assert.deepEqual(await acknowledgeGuestAIImports([{ ...exportedAI, flags: [] }]), [],
      "stale AI acknowledgement must not delete the attempt or override");
    assert.deepEqual(await acknowledgeGuestAIImports([exportedAI]), [aiAttempt.id]);
    assert.deepEqual(flagKeys(), [], "AI import acknowledgement prunes its orphan override");
    assert.equal(await acknowledgeGuestAIArtifact(aiId, artifact), true);
  } finally {
    restoreIndexedDB();
  }
}

// 5. Cursor/getAll failures during v5 upgrade and lazy rebuild degrade safely and retry.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    await prepareV4Database(fake);
    const q = all.find((item) => Boolean(item.answer))!;
    const wrong = q.answer === "A" ? "B" : "A";
    const valid: GuestRecord = {
      id: "fallback-valid", course: course.id, version: null, kind: "drill", title: "Fallback", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: { [q.id]: wrong }, flags: [], checked: [q.id], cursor: 0, questions: [q],
    };
    const malformed = {
      id: "fallback-malformed", course: course.id, version: null, kind: "drill", title: "Bad", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: {}, flags: [], checked: [], cursor: 0,
    };
    await putRaw(fake, "attempts", [
      valid as unknown as Record<string, unknown>,
      malformed as unknown as Record<string, unknown>,
    ]);
    const expected = { due: 1, latestPercent: 0 };
    // Fail the upgrade cursor and its getAll fallback, plus the first lazy rebuild
    // cursor/getAll pass; readiness must stay safe and then retry successfully.
    fake.controls.openCursorErrors = 2;
    fake.controls.getAllErrors = 2;
    assert.deepEqual(await guestCourseReadiness([course.id]), {},
      "failed migration and rebuild return an empty fallback without rejecting");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: expected },
      "later readiness call retries incomplete backfill and skips malformed records");
    const readinessStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!;
    assert.equal(readinessStore.data.size, 1, "only valid submitted legacy rows are projected");
    assert.equal(fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness-meta")!.data.get("backfill")?.complete, true,
      "retry completion marks backfill complete");
  } finally {
    restoreIndexedDB();
  }
}

// 6. Cursor request DOMException during upgrade falls back to getAll without aborting open.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    await prepareV4Database(fake);
    const q = all.find((item) => Boolean(item.answer))!;
    const valid: GuestRecord = {
      id: "request-error-valid", course: course.id, version: null, kind: "drill", title: "Fallback", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: { [q.id]: q.answer! }, flags: [], checked: [q.id], cursor: 0, questions: [q],
    };
    await putRaw(fake, "attempts", [valid as unknown as Record<string, unknown>]);
    fake.controls.openCursorRequestErrors = 1;
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 0, latestPercent: 100 } },
      "cursor request error falls back to getAll during upgrade");
    await pause();
    assert.equal(fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness-meta")!.data.get("backfill")?.complete, true,
      "fallback backfill still completes the marker");
  } finally {
    restoreIndexedDB();
  }
}

// 7. guestQuestionReportSource resolves calculation drills, single/chained review drills, deleted origins, and cyclic/dangling reviewSources.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const premadeQ = course.data.exams.V1.find((item) => Boolean(item.answer))!;
    const catalogQ = drillPool(course.data).find((item) => Boolean(item.answer) && item.id !== premadeQ.id)!;
    const aiQ: Question = {
      id: "ai-report-q1", number: 1, stem: "AI generated question", options: ["A", "B", "C", "D"],
      answer: "A", rationale: "Grounded rationale.", objectiveIds: [premadeQ.objectiveIds[0]], sources: [],
    };
    const calcQ = calculations[0]!;
    assert.ok(calcQ.calculationSource, "generated calculation question carries calculationSource");

    const premadeAttempt = await startGuestAttempt(course.id, "V1", [premadeQ], "study", undefined, "rev-1");
    await updateGuestAttempt(course.id, premadeAttempt.id, { qid: premadeQ.id, answer: premadeQ.answer === "A" ? "B" : "A" }, course.data.objectives);
    await updateGuestAttempt(course.id, premadeAttempt.id, { submit: true }, course.data.objectives);

    const catalogAttempt = await startGuestDrill(course.id, "Catalog drill", [catalogQ], "catalog");
    await updateGuestAttempt(course.id, catalogAttempt.id, { qid: catalogQ.id, answer: catalogQ.answer === "A" ? "B" : "A" }, course.data.objectives);
    await updateGuestAttempt(course.id, catalogAttempt.id, { submit: true }, course.data.objectives);

    const calcAttempt = await startGuestDrill(course.id, "Calculation drill", [calcQ], "calculation");
    await updateGuestAttempt(course.id, calcAttempt.id, { qid: calcQ.id, answer: { result: "0" } }, course.data.objectives);
    await updateGuestAttempt(course.id, calcAttempt.id, { submit: true }, course.data.objectives);

    const aiId = crypto.randomUUID();
    const aiArtifact = "signed.report.artifact.token";
    await putGuestAI({
      id: aiId, course: course.id, title: "AI Exam", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact: aiArtifact,
    });
    const aiAttempt = await startGuestAIExam(course.id, "AI Exam", [aiQ], "study", undefined, aiId);
    await updateGuestAttempt(course.id, aiAttempt.id, { qid: aiQ.id, answer: "B" }, course.data.objectives);
    await updateGuestAttempt(course.id, aiAttempt.id, { submit: true }, course.data.objectives);

    const aiCalcQ: Question = { ...calcQ, id: "ai-calc-report-q1", number: 1, stem: "AI generated calculation question" };
    const aiCalcId = crypto.randomUUID();
    const aiCalcArtifact = "signed.ai.calc.artifact.token";
    await putGuestAI({
      id: aiCalcId, course: course.id, title: "AI Calculation Exam", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact: aiCalcArtifact,
    });
    const aiCalcAttempt = await startGuestAIExam(course.id, "AI Calculation Exam", [aiCalcQ], "study", undefined, aiCalcId);
    await updateGuestAttempt(course.id, aiCalcAttempt.id, { qid: aiCalcQ.id, answer: { result: "0" } }, course.data.objectives);
    await updateGuestAttempt(course.id, aiCalcAttempt.id, { submit: true }, course.data.objectives);

    const expectedCalcSource = {
      kind: "calculation" as const,
      calculation: {
        id: calcQ.id,
        templateId: calcQ.calculationSource.templateId,
        inputs: calcQ.calculationSource.inputs,
        objectiveIds: calcQ.objectiveIds,
      },
    };
    const directCalcSource = await guestQuestionReportSource(course.id, calcAttempt.id, calcQ.id);
    assert.deepEqual(directCalcSource, expectedCalcSource, "direct calculation drill resolves to kind 'calculation'");
    assert.equal(guestReportSourceSchema.safeParse(directCalcSource).success, true, "calculation report source matches schema");
    assert.deepEqual(await guestQuestionReportSource(course.id, premadeAttempt.id, premadeQ.id),
      { kind: "premade", version: "V1", qid: premadeQ.id }, "direct premade attempt resolves to kind 'premade'");
    assert.deepEqual(await guestQuestionReportSource(course.id, aiAttempt.id, aiQ.id),
      { kind: "ai", artifact: aiArtifact, artifactId: aiId, qid: aiQ.id }, "direct AI attempt resolves to kind 'ai'");
    assert.deepEqual(await guestQuestionReportSource(course.id, aiCalcAttempt.id, aiCalcQ.id),
      { kind: "ai", artifact: aiCalcArtifact, artifactId: aiCalcId, qid: aiCalcQ.id },
      "direct AI calculation attempt resolves AI artifact provenance");
    assert.deepEqual(await guestQuestionReportSource(course.id, catalogAttempt.id, catalogQ.id),
      { kind: "drill", qid: catalogQ.id }, "direct catalog drill resolves to kind 'drill'");

    const banks = {
      revisions: { V1: "rev-1" },
      load: async () => ({ version: "V1", revision: "rev-1", questions: course.data.exams.V1 }),
    };
    const aiCalcReview = await startGuestReview(course.id, [{ attemptId: aiCalcAttempt.id, qid: aiCalcQ.id }], banks);
    assert.deepEqual(await guestQuestionReportSource(course.id, aiCalcReview.id, aiCalcQ.id),
      { kind: "ai", artifact: aiCalcArtifact, artifactId: aiCalcId, qid: aiCalcQ.id },
      "review drill wrapping AI calculation question resolves AI artifact provenance");
    const review1 = await startGuestReview(course.id, [
      { attemptId: premadeAttempt.id, qid: premadeQ.id },
      { attemptId: aiAttempt.id, qid: aiQ.id },
      { attemptId: calcAttempt.id, qid: calcQ.id },
      { attemptId: catalogAttempt.id, qid: catalogQ.id },
    ], banks);
    assert.deepEqual(await guestQuestionReportSource(course.id, review1.id, premadeQ.id),
      { kind: "premade", version: "V1", qid: premadeQ.id }, "review drill resolves premade origin");
    assert.deepEqual(await guestQuestionReportSource(course.id, review1.id, aiQ.id),
      { kind: "ai", artifact: aiArtifact, artifactId: aiId, qid: aiQ.id }, "review drill resolves AI origin");
    assert.deepEqual(await guestQuestionReportSource(course.id, review1.id, calcQ.id),
      expectedCalcSource, "review drill resolves calculation origin");
    assert.deepEqual(await guestQuestionReportSource(course.id, review1.id, catalogQ.id),
      { kind: "drill", qid: catalogQ.id }, "review drill resolves catalog drill origin");

    // Submit review1 with misses so we can chain review2 -> review1 -> origin.
    await updateGuestAttempt(course.id, review1.id, { submit: true }, course.data.objectives);
    const review2 = await startGuestReview(course.id, [{ attemptId: review1.id }], banks);
    assert.deepEqual(await guestQuestionReportSource(course.id, review2.id, premadeQ.id),
      { kind: "premade", version: "V1", qid: premadeQ.id }, "chained review drill resolves premade origin");
    assert.deepEqual(await guestQuestionReportSource(course.id, review2.id, aiQ.id),
      { kind: "ai", artifact: aiArtifact, artifactId: aiId, qid: aiQ.id }, "chained review drill resolves AI origin");
    assert.deepEqual(await guestQuestionReportSource(course.id, review2.id, calcQ.id),
      expectedCalcSource, "chained review drill resolves calculation origin");
    assert.deepEqual(await guestQuestionReportSource(course.id, review2.id, catalogQ.id),
      { kind: "drill", qid: catalogQ.id }, "chained review drill resolves catalog drill origin");

    // Deleted origin calculation attempt still resolves from question.calculationSource.
    fake.databases.get("p2-finals-guest-v1")!.stores.get("attempts")!.data.delete(calcAttempt.id);
    fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!.data.delete(calcAttempt.id);
    assert.deepEqual(await guestQuestionReportSource(course.id, review2.id, calcQ.id),
      expectedCalcSource, "calculation question in review drill resolves even after original calculation attempt is deleted");

    // Deleted AI artifact returns undefined so GuestPractice shows an unavailable message.
    fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-ai")!.data.delete(aiId);
    assert.equal(await guestQuestionReportSource(course.id, review2.id, aiQ.id), undefined,
      "review drill wrapping deleted AI artifact returns undefined");

    // Cyclic and dangling reviewSources terminate cleanly and fall back to kind 'drill'.
    const cycleA: GuestRecord = {
      id: "cycle-a", course: course.id, version: null, kind: "drill", title: "Cycle A", mode: "study",
      createdAt: 100, updatedAt: 100, deadline: null, submittedAt: 100,
      answers: {}, flags: [], checked: [], cursor: 0, questions: [catalogQ], reviewSources: ["cycle-b"],
    };
    const cycleB: GuestRecord = {
      id: "cycle-b", course: course.id, version: null, kind: "drill", title: "Cycle B", mode: "study",
      createdAt: 100, updatedAt: 100, deadline: null, submittedAt: 100,
      answers: {}, flags: [], checked: [], cursor: 0, questions: [catalogQ], reviewSources: ["cycle-a"],
    };
    const dangling: GuestRecord = {
      id: "dangling-review", course: course.id, version: null, kind: "drill", title: "Dangling", mode: "study",
      createdAt: 100, updatedAt: 100, deadline: null, submittedAt: 100,
      answers: {}, flags: [], checked: [], cursor: 0, questions: [catalogQ], reviewSources: ["missing-attempt-id"],
    };
    await putRaw(fake, "attempts", [
      cycleA as unknown as Record<string, unknown>,
      cycleB as unknown as Record<string, unknown>,
      dangling as unknown as Record<string, unknown>,
    ]);
    assert.deepEqual(await guestQuestionReportSource(course.id, "cycle-a", catalogQ.id),
      { kind: "drill", qid: catalogQ.id }, "cyclic reviewSources terminates and falls back to drill");
    assert.deepEqual(await guestQuestionReportSource(course.id, "dangling-review", catalogQ.id),
      { kind: "drill", qid: catalogQ.id }, "dangling reviewSources falls back to drill");
  } finally {
    restoreIndexedDB();
  }
}

// 8. Offline unverified submitted guest attempts render immutably and verify on retry.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const bankQuestion = all.find((item) => Boolean(item.answer))!;
    const newAnswer = bankQuestion.answer === "A" ? ("B" as const) : ("A" as const);
    const attempt = await startGuestAttempt(course.id, "V1", [bankQuestion], "exam", undefined, "rev-original");
    await updateGuestAttempt(course.id, attempt.id, { qid: bankQuestion.id, answer: bankQuestion.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, attempt.id, { submit: true }, course.data.objectives);

    const attemptsStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("attempts")!;
    const beforeSnapshot = structuredClone(attemptsStore.data.get(attempt.id));

    let loadCalls = 0;
    const offlineBanks = {
      revisions: null,
      load: async () => {
        loadCalls++;
        throw new Error("Supabase unavailable");
      },
    };
    const opened = await getGuestAttempt(course.id, attempt.id, course.data.objectives, offlineBanks);
    assert.ok(opened, "getGuestAttempt returns locally saved submitted attempt when revisions is null");
    assert.equal(opened.gradingDeferred, true, "unverified submitted attempt sets gradingDeferred: true");
    assert.equal(opened.score, 1, "unverified submitted attempt preserves saved score");
    assert.equal(opened.feedback[bankQuestion.id]?.correct, true, "unverified submitted attempt renders saved feedback");
    assert.equal(loadCalls, 0, "offline getGuestAttempt does not issue network load when revisions is null");
    assert.deepEqual(attemptsStore.data.get(attempt.id), beforeSnapshot,
      "opening an unverified submitted attempt never mutates the saved IndexedDB snapshot");

    const flagged = await updateGuestAttempt(
      course.id,
      attempt.id,
      { qid: bankQuestion.id, flagged: true },
      course.data.objectives,
      true,
    );
    assert.equal(flagged?.gradingDeferred, true, "toggling a flag on an unverified submitted attempt preserves gradingDeferred");
    assert.deepEqual(flagged?.flags, [bankQuestion.id]);

    let verifiedLoads = 0;
    const recoveredBanks = {
      revisions: null,
      load: async (version: string) => {
        verifiedLoads++;
        assert.equal(version, "V1");
        return {
          version: "V1",
          revision: "rev-updated",
          questions: [{ ...bankQuestion, answer: newAnswer }],
        };
      },
    };
    const verified = await verifyGuestAttempt(course.id, attempt.id, course.data.objectives, recoveredBanks);
    assert.equal(verifiedLoads, 1, "verifyGuestAttempt loads only the attempt's version");
    assert.equal(verified?.gradingDeferred, undefined, "verifyGuestAttempt clears gradingDeferred on success");
    assert.equal(verified?.score, 0, "verifyGuestAttempt applies reconciled answer key");
    assert.equal(verified?.feedback[bankQuestion.id]?.correct, false);
  } finally {
    restoreIndexedDB();
  }
}

// 9. report-question route source resolver: calculation reconstruction, 422 tampering, bank fallback, and snapshot shape.
{
  const calcQ = calculations[0]!;
  assert.ok(calcQ.calculationSource);
  const validCalcSource = guestReportSourceSchema.parse({
    kind: "calculation",
    calculation: {
      id: calcQ.id,
      templateId: calcQ.calculationSource.templateId,
      inputs: calcQ.calculationSource.inputs,
      objectiveIds: calcQ.objectiveIds,
    },
  });
  const noopVerify = async () => { throw new Error("should not verify AI artifact"); };
  const resolvedCalc = await resolveGuestReportSource({
    course: course.id, data: course.data, source: validCalcSource, verifyArtifact: noopVerify,
  });
  assert.equal(resolvedCalc.identity, "calc:" + calcQ.id, "calculation report assigns private calc: subject");
  assert.equal(resolvedCalc.question.id, calcQ.id);
  assert.equal(resolvedCalc.question.fields?.[0]?.expected, calcQ.fields?.[0]?.expected);
  const snapshot = {
    question: publicQuestion(resolvedCalc.question),
    feedback: reviewQuestion(resolvedCalc.question, { questionIds: [resolvedCalc.question.id], answers: {}, checked: [], flags: [], cursor: 0 }),
  };
  assert.equal(snapshot.question.fields?.length, 1, "calculation snapshot preserves field metadata");
  assert.equal(snapshot.feedback.fieldResults?.[0]?.expected, calcQ.fields?.[0]?.expected, "calculation snapshot preserves expected answer");

  // Tampered calculation inputs (out-of-range value) fail with HTTP 422.
  const firstInputKey = Object.keys(calcQ.calculationSource.inputs)[0]!;
  await assert.rejects(
    () => resolveGuestReportSource({
      course: course.id,
      data: course.data,
      source: {
        kind: "calculation",
        calculation: {
          id: calcQ.id,
          templateId: calcQ.calculationSource!.templateId,
          inputs: { ...calcQ.calculationSource!.inputs, [firstInputKey]: 999_999 },
          objectiveIds: calcQ.objectiveIds,
        },
      },
      verifyArtifact: noopVerify,
    }),
    (error: unknown) => error instanceof GuestReportSourceError && error.status === 422,
    "tampered calculation inputs are rejected with HTTP 422",
  );

  // Archived PK question (absent from drillPool, present in questionBank) resolves with shared identity "".
  const archivedQ = archived[0]!;
  assert.equal(drillPool(course.data).some(({ id }) => id === archivedQ.id), false, "archived question is absent from drillPool");
  const resolvedArchived = await resolveGuestReportSource({
    course: course.id, data: course.data, source: { kind: "drill", qid: archivedQ.id }, verifyArtifact: noopVerify,
  });
  assert.equal(resolvedArchived.identity, "", "archived static question resolves with shared empty identity");
  assert.equal(resolvedArchived.question.id, archivedQ.id, "archived static question resolves via loadQuestionBank fallback");

  // Out-of-scope Biotech question (absent from finalScope drillPool, present in questionBank) resolves via loadQuestionBank fallback.
  const biotechPoolIds = new Set(drillPool(biotech.data).map(({ id }) => id));
  const outOfScopeBiotech = [...Object.values(biotech.data.exams).flat(), ...(biotech.data.drills ?? [])]
    .find((q) => !biotechPoolIds.has(q.id));
  assert.ok(outOfScopeBiotech, "out-of-scope Biotech question exists");
  const resolvedBiotech = await resolveGuestReportSource({
    course: biotech.id, data: biotech.data, source: { kind: "drill", qid: outOfScopeBiotech.id }, verifyArtifact: noopVerify,
  });
  assert.equal(resolvedBiotech.identity, "", "out-of-scope static question resolves with shared empty identity");
  assert.equal(resolvedBiotech.question.id, outOfScopeBiotech.id);

  // Unknown drill question ID still rejects with HTTP 404.
  await assert.rejects(
    () => resolveGuestReportSource({
      course: course.id, data: course.data, source: { kind: "drill", qid: "does-not-exist" }, verifyArtifact: noopVerify,
    }),
    (error: unknown) => error instanceof GuestReportSourceError && error.status === 404,
    "unknown drill question ID rejects with HTTP 404",
  );
}

// 10. In-progress attempts resumed from history stay resumable when the bank is loaded.
{
  installFakeIndexedDB(createFakeIndexedDB());
  try {
    const bankQuestion = all.find((item) => Boolean(item.answer))!;
    const attempt = await startGuestAttempt(course.id, "V1", [bankQuestion], "exam", undefined, "rev-current");
    const liveBanks = {
      revisions: { V1: "rev-current" },
      load: async () => {
        throw new Error("matching revision should not need a network bank load");
      },
    };
    const resumed = await getGuestAttempt(course.id, attempt.id, course.data.objectives, liveBanks);
    assert.ok(resumed, "getGuestAttempt returns the saved in-progress attempt from section=history");
    assert.equal(resumed.submittedAt, null, "in-progress attempt remains unsubmitted");
    assert.equal(resumed.gradingDeferred, undefined,
      "in-progress history attempt with a current bank revision is not deferred");
    const saved = await updateGuestAttempt(
      course.id,
      attempt.id,
      { qid: bankQuestion.id, answer: bankQuestion.answer! },
      course.data.objectives,
      Boolean(resumed.gradingDeferred),
    );
    assert.equal(saved?.answers[bankQuestion.id], bankQuestion.answer, "resumed attempt saves answers");
    const submitted = await updateGuestAttempt(
      course.id,
      attempt.id,
      { submit: true },
      course.data.objectives,
      Boolean(resumed.gradingDeferred),
    );
    assert.ok(submitted?.submittedAt, "resumed attempt can still submit");
    assert.equal(submitted?.gradingDeferred, undefined, "submitted resumed attempt grades with the verified bank");
  } finally {
    restoreIndexedDB();
  }
}

// 9. Single-snapshot guest merge export contents and 2-open IndexedDB cap.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const now = 1_750_000_000_000;
    const premade = await startGuestAttempt(course.id, "V1", [q], "exam");
    await updateGuestAttempt(course.id, premade.id, { submit: true }, course.data.objectives);
    const drill = await startGuestDrill(course.id, "Snapshot drill", [q]);
    await updateGuestAttempt(course.id, drill.id, { submit: true }, course.data.objectives);

    const encodePayload = (payload: Record<string, unknown>) =>
      `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
    const aiId = crypto.randomUUID();
    await putGuestAI({
      id: aiId, course: course.id, title: "AI snapshot exam", createdAt: now - 3000,
      updatedAt: now - 2000, status: "ready", artifact: "artifact.token",
    });
    const aiAttempt = await startGuestAIExam(course.id, "AI snapshot exam", [q], "exam", 30, aiId);
    await putGuestAI({
      id: "draft-active", course: course.id, title: "Active draft", createdAt: now - 2000,
      updatedAt: now - 1000, status: "building", continuation: encodePayload({ expiresAt: now + 60_000 }),
    });
    await putGuestAI({
      id: "draft-expired", course: course.id, title: "Expired draft", createdAt: now - 5000,
      updatedAt: now - 4000, status: "building", continuation: encodePayload({ expiresAt: now - 1_000 }),
    });
    await putRaw(fake, "guest-tutor", [{
      id: "chat-1", course: course.id, title: "PK question", createdAt: now - 1500, updatedAt: now - 500, messages: [],
    }]);
    // Add an unimportable legacy attempt (no version, not drill/ai)
    await putRaw(fake, "attempts", [{
      id: "unimportable-legacy", course: course.id, version: null, mode: "exam",
      createdAt: now - 6000, updatedAt: now - 6000, deadline: null, submittedAt: null,
      answers: {}, flags: [], checked: [], cursor: 0, questions: [q],
    }]);
    // Seed a guest study item in finals-study-v1
    await new Promise<void>((resolve, reject) => {
      const openReq = fake.indexedDB.open("finals-study-v1", 1);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains("items")) {
          db.createObjectStore("items", { keyPath: "key" }).createIndex("scope", ["owner", "course"]);
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction();
        tx.objectStore("items").put({
          key: JSON.stringify(["guest", course.id, "study-snap-1"]),
          owner: "guest",
          course: course.id,
          pending: true,
          item: { id: "study-snap-1", kind: "note", title: "Note", body: "Body", updatedAt: now - 100 },
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.arm();
      };
      openReq.onerror = () => reject(openReq.error);
    });

    // Single-snapshot export opens each IndexedDB database at most once.
    fake.resetOpenCounts();
    const snapshot = await exportGuestMergeSnapshot(now);
    const snapshotOpens = fake.getOpenCounts();
    assert.equal(snapshotOpens.total, 2, "exportGuestMergeSnapshot opens IndexedDB only 2 times");
    assert.deepEqual(snapshotOpens.byDb, { "p2-finals-guest-v1": 1, "finals-study-v1": 1 },
      "exportGuestMergeSnapshot opens each database once");
    assert.deepEqual(snapshot.attempts.map(({ id }) => id), [premade.id], "snapshot exports premade exam attempts");
    assert.deepEqual(snapshot.drills.map(({ id }) => id), [drill.id], "snapshot exports drill attempts");
    assert.equal(snapshot.aiBatches.length, 1, "snapshot exports ready AI batch");
    assert.equal(snapshot.aiBatches[0]!.id, aiId, "snapshot AI batch matches seeded AI exam");
    assert.deepEqual(snapshot.aiBatches[0]!.attempts.map(({ id }) => id), [aiAttempt.id], "snapshot AI batch links AI attempt");
    assert.deepEqual(snapshot.aiDrafts.map(({ id }) => id), ["draft-active"], "snapshot exports non-expired AI drafts");
    assert.deepEqual(snapshot.tutorChats.map(({ id }) => id), ["chat-1"], "snapshot exports tutor chats");
    assert.deepEqual(snapshot.studyEntries.map(({ item }) => item.id), ["study-snap-1"], "snapshot exports guest study entries");
    assert.equal(snapshot.unimportableAttempts, 1, "snapshot counts unimportable legacy attempts");
    assert.equal(snapshot.unimportableAIRecords, 1, "snapshot counts expired unimportable AI records");
    assert.deepEqual(snapshot.studyEntries, (await listGuestStudyEntries()).sort((a, b) => b.item.updatedAt - a.item.updatedAt),
      "snapshot study entries match listGuestStudyEntries");
    assert.equal(snapshot.unimportableAIRecords, await countUnimportableGuestAIRecords(now),
      "snapshot unimportableAIRecords matches countUnimportableGuestAIRecords");
  } finally {
    restoreIndexedDB();
  }
}

// 10. Batched useStudy sync: 40-item batching, 409 bisection, >500KB isolation, conflicts, concurrent edits, and multi-course concurrency.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  const previousFetch = globalThis.fetch;
  const seedStudyEntries = async (entries: Array<{ owner: string; course: string; item: StudyItem; pending: boolean }>) => {
    await new Promise<void>((resolve, reject) => {
      const openReq = fake.indexedDB.open("finals-study-v1", 1);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains("items")) {
          db.createObjectStore("items", { keyPath: "key" }).createIndex("scope", ["owner", "course"]);
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction();
        const store = tx.objectStore("items");
        for (const entry of entries) {
          store.put({
            key: JSON.stringify([entry.owner, entry.course, entry.item.id]),
            ...entry,
          });
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.arm();
      };
      openReq.onerror = () => reject(openReq.error);
    });
  };
  const readAllStudyEntries = () =>
    [...(fake.databases.get("finals-study-v1")?.stores.get("items")?.data.values() ?? [])] as Array<{
      key: string; owner: string; course: string; item: StudyItem; pending: boolean;
    }>;

  try {
    // 8a. 40 pending guest study items -> 2 POSTs of 20 items each (was 40 POSTs, 80+ IDB opens).
    const now = Date.now();
    await seedStudyEntries(Array.from({ length: 40 }, (_, index) => ({
      owner: "guest",
      course: "pharmacokinetics",
      pending: true,
      item: {
        id: `batch-item-${String(index).padStart(2, "0")}`,
        kind: "note",
        title: `Note ${index}`,
        body: `Body ${index}`,
        updatedAt: now - 10_000 + index,
      },
    })));
    const postSizes: number[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      postSizes.push(body.items.length);
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    fake.resetOpenCounts();
    let removedCount = 0;
    const batchResult = await importStudy((removed) => { removedCount += removed; });
    const batchOpens = fake.getOpenCounts().total;
    assert.equal(batchResult.imported, 40, "all 40 guest study items imported");
    assert.equal(batchResult.rejected, 0);
    assert.equal(batchResult.errors.length, 0);
    assert.equal(removedCount, 40, "onGuestItemRemoved reported all 40 removed guest entries");
    assert.deepEqual(postSizes, [20, 20], "40 pending study items sent in 2 batches of 20");
    assert.ok(batchOpens <= 5, `batched 40-item study sync opens IndexedDB <= 5 times (got ${batchOpens})`);
    const remainingAfterBatch = readAllStudyEntries();
    assert.equal(remainingAfterBatch.filter((e) => e.owner === "guest").length, 0, "all guest entries removed");
    assert.equal(remainingAfterBatch.filter((e) => e.owner === "user-1" && !e.pending).length, 40, "all 40 owner entries saved");
    console.log(`Benchmark [40 pending study items]: HTTP POSTs 40 -> ${postSizes.length}, IndexedDB opens 84 -> ${batchOpens}.`);

    // 8b. Permanent 409 on one clock-skewed item bisects batch without dropping valid siblings.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    const skewedAt = Date.now() + 600_000;
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-1", kind: "note", title: "OK 1", body: "a", updatedAt: now - 500 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-2", kind: "note", title: "OK 2", body: "b", updatedAt: now - 400 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "skewed", kind: "note", title: "Skewed", body: "c", updatedAt: skewedAt } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-3", kind: "note", title: "OK 3", body: "d", updatedAt: now - 300 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-4", kind: "note", title: "OK 4", body: "e", updatedAt: now - 200 } },
    ]);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      if (body.items.some((item) => item.updatedAt > Date.now() + 300_000)) {
        return new Response(JSON.stringify({ error: "Refresh to sync these study items." }), { status: 409 });
      }
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    const skewResult = await importStudy();
    assert.equal(skewResult.imported, 4, "bisection saves all 4 valid sibling items");
    assert.equal(skewResult.rejected, 1, "only the clock-skewed item is rejected");
    assert.equal(readAllStudyEntries().filter((e) => e.owner === "guest").map((e) => e.item.id).join(","), "skewed",
      "only the clock-skewed guest item remains in IndexedDB");

    // 8c. Single item > 500,000 bytes fails alone without blocking valid siblings or posting >500KB.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "small-1", kind: "note", title: "S1", body: "ok", updatedAt: now - 300 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "huge-1", kind: "note", title: "Huge", body: "x".repeat(505_000), updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "small-2", kind: "note", title: "S2", body: "ok", updatedAt: now - 100 } },
    ]);
    let maxPostBytes = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const raw = String(init.body);
      maxPostBytes = Math.max(maxPostBytes, new TextEncoder().encode(raw).byteLength);
      const body = JSON.parse(raw) as { account: string; items: StudyItem[] };
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    const hugeResult = await importStudy();
    assert.equal(hugeResult.imported, 2, "valid siblings before and after oversized item still import");
    assert.equal(hugeResult.rejected, 1, "oversized single item is rejected");
    assert.ok(maxPostBytes <= 500_000, `no HTTP POST exceeds 500,000 bytes (max=${maxPostBytes})`);
    assert.equal(readAllStudyEntries().filter((e) => e.owner === "guest").map((e) => e.item.id).join(","), "huge-1",
      "oversized item remains locally");

    // 8d. Conflict (saved === 0) + concurrent local guest edit during sync preserves edited guest entry.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "edited-concurrently", kind: "note", title: "V1", body: "v1", updatedAt: now - 300 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "conflict-item", kind: "note", title: "C1", body: "c1", updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "clean-item", kind: "note", title: "Clean", body: "clean", updatedAt: now - 100 } },
    ]);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      // Simulate concurrent edit to "edited-concurrently" while POST is in flight
      const itemsStore = fake.databases.get("finals-study-v1")!.stores.get("items")!;
      const concurrentKey = JSON.stringify(["guest", "pharmacokinetics", "edited-concurrently"]);
      const existing = itemsStore.data.get(concurrentKey) as { item: StudyItem };
      itemsStore.data.set(concurrentKey, { ...existing, item: { ...existing.item, title: "V2", updatedAt: now + 10 } });
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      return new Response(JSON.stringify({
        saved: body.items.map((item) => (item.id === "conflict-item" ? 0 : 1)),
      }), { status: 200 });
    }) as typeof fetch;

    let concurrentRemoved = 0;
    const conflictResult = await syncStudyCourse("pharmacokinetics", (count) => { concurrentRemoved += count; });
    assert.equal(conflictResult.conflicts, 1, "saved === 0 increments conflict count");
    assert.equal(conflictResult.rejected, 1, "saved === 0 increments rejected count");
    assert.equal(concurrentRemoved, 1, "only unchanged clean-item guest entry is deleted");
    const guestIdsLeft = readAllStudyEntries().filter((e) => e.owner === "guest").map((e) => e.item.id).sort();
    assert.deepEqual(guestIdsLeft, ["conflict-item", "edited-concurrently"],
      "concurrently edited and conflicted guest entries remain in IndexedDB");

    // 8e. payload.saved length mismatch is rejected as a transient error without deleting guest entries.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "len-1", kind: "note", title: "L1", body: "a", updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "len-2", kind: "note", title: "L2", body: "b", updatedAt: now - 100 } },
    ]);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ saved: [1] }), { status: 200 });
    }) as typeof fetch;

    const mismatchResult = await importStudy();
    assert.equal(mismatchResult.imported, 0, "saved length mismatch does not mark items imported");
    assert.equal(mismatchResult.transientErrors.length, 1, "saved length mismatch records transient error");
    assert.equal(readAllStudyEntries().filter((e) => e.owner === "guest").length, 2, "guest items preserved on saved length mismatch");

    // 8f. Multi-course importStudy runs independent courses concurrently.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "c1-item", kind: "note", title: "C1", body: "a", updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacy-practice-iii", pending: true, item: { id: "c2-item", kind: "note", title: "C2", body: "b", updatedAt: now - 100 } },
    ]);
    let inFlightGets = 0;
    let maxInFlightGets = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        inFlightGets += 1;
        maxInFlightGets = Math.max(maxInFlightGets, inFlightGets);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlightGets -= 1;
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    const multiCourseResult = await importStudy();
    assert.equal(multiCourseResult.imported, 2, "both courses imported");
    assert.equal(maxInFlightGets, 2, "importStudy syncs independent courses concurrently");
  } finally {
    globalThis.fetch = previousFetch;
    restoreIndexedDB();
  }
}

// 11. Retry-drill wave batching: 20 independent drills -> 1 batch, DAG waves, and cyclic dependency detection.
{
  const independent20 = Array.from({ length: 20 }, (_, i) => ({ id: `r-${i}`, reviewSources: ["external-attempt"] }));
  const planned20 = planRetryDrillWaves(independent20, 20);
  assert.equal(planned20.hasCycle, false);
  assert.equal(planned20.waves.length, 1, "20 independent retry drills batch into 1 wave");
  assert.equal(planned20.waves[0]!.length, 20, "wave contains all 20 independent retry drills");
  console.log(`Benchmark [20 independent retry drills]: HTTP POSTs 20 -> ${planned20.waves.length}, IndexedDB ack opens 20 -> ${planned20.waves.length}.`);

  const independent25 = Array.from({ length: 25 }, (_, i) => ({ id: `r-${i}`, reviewSources: ["external-attempt"] }));
  const planned25 = planRetryDrillWaves(independent25, 20);
  assert.equal(planned25.hasCycle, false);
  assert.deepEqual(planned25.waves.map((w) => w.length), [20, 5], "25 independent retry drills chunk into 20 + 5");

  const dag = [
    { id: "e", reviewSources: ["c"] },
    { id: "c", reviewSources: ["a"] },
    { id: "d", reviewSources: ["a", "b"] },
    { id: "a", reviewSources: ["base-1"] },
    { id: "b", reviewSources: ["base-2"] },
  ];
  const plannedDag = planRetryDrillWaves(dag, 20);
  assert.equal(plannedDag.hasCycle, false);
  assert.deepEqual(
    plannedDag.waves.map((wave) => wave.map((row) => row.id).sort()),
    [["a", "b"], ["c", "d"], ["e"]],
    "retry-drill DAG resolves parents in earlier waves than children",
  );

  const cyclic = [
    { id: "ok", reviewSources: ["base-1"] },
    { id: "cyc-1", reviewSources: ["cyc-2"] },
    { id: "cyc-2", reviewSources: ["cyc-1"] },
  ];
  const plannedCycle = planRetryDrillWaves(cyclic, 20);
  assert.equal(plannedCycle.hasCycle, true, "cyclic retry-drill dependencies break loop and signal hasCycle");
  assert.deepEqual(plannedCycle.waves.map((wave) => wave.map((row) => row.id)), [["ok"]],
    "non-cyclic waves before a cycle are still emitted");

  for (const invalidBatchSize of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => planRetryDrillWaves(independent20, invalidBatchSize), RangeError,
      `non-positive/invalid maxBatchSize ${invalidBatchSize} is rejected instead of looping`);
    assert.throws(() => planRetryDrillWaves(independent20, 20, invalidBatchSize), RangeError,
      `non-positive/invalid maxUniqueSources ${invalidBatchSize} is rejected instead of looping`);
  }

  // Unique review source capping: disjoint sources pack into bounded waves, shared/duplicate sources deduplicate.
  assert.equal(maxReviewSourcesPerWave, 15, "default maxReviewSourcesPerWave keeps waves below subrequest cap");
  const disjoint20 = Array.from({ length: 20 }, (_, i) => ({
    id: `disjoint-${i}`,
    course: "pharmacokinetics",
    reviewSources: [`src-${i}`, `src-${i}`],
  }));
  const plannedDisjoint = planRetryDrillWaves(disjoint20, 20, maxReviewSourcesPerWave);
  assert.equal(plannedDisjoint.hasCycle, false);
  assert.deepEqual(plannedDisjoint.waves.map((w) => w.length), [15, 5],
    "20 drills with 20 distinct sources (even with internal duplicates) split into 15 + 5 waves");

  // Overlapping sources share budget across records in the same wave.
  const overlapping = [
    { id: "o1", course: "pharmacokinetics", reviewSources: ["s1", "s2", "s3"] },
    { id: "o2", course: "pharmacokinetics", reviewSources: ["s2", "s3", "s4"] },
    { id: "o3", course: "pharmacokinetics", reviewSources: ["s4", "s5"] },
    { id: "o4", course: "pharmacokinetics", reviewSources: ["s6"] },
  ];
  const plannedOverlap = planRetryDrillWaves(overlapping, 20, 5);
  assert.deepEqual(
    plannedOverlap.waves.map((w) => w.map((r) => r.id)),
    [["o1", "o2", "o3"], ["o4"]],
    "shared review sources across records count once toward the per-wave unique source cap",
  );

  // Course-scoped uniqueness: same sourceId in different courses counts separately.
  const crossCourse = [
    { id: "c1", course: "pharmacokinetics", reviewSources: ["shared-id"] },
    { id: "c2", course: "pharmacy-practice-iii", reviewSources: ["shared-id"] },
  ];
  assert.deepEqual(
    planRetryDrillWaves(crossCourse, 20, 1).waves.map((w) => w.map((r) => r.id)),
    [["c1"], ["c2"]],
    "unique source counting scopes by course when present",
  );

  // A single record exceeding maxUniqueSources is isolated in its own 1-record wave without dropping or combining.
  const oversizedSingle = [
    { id: "big", reviewSources: ["a", "b", "c", "d"] },
    { id: "small", reviewSources: ["a"] },
  ];
  assert.deepEqual(
    planRetryDrillWaves(oversizedSingle, 20, 2).waves.map((w) => w.map((r) => r.id)),
    [["big"], ["small"]],
    "single record exceeding maxUniqueSources still emits in its own 1-record wave",
  );

  // Dependency ordering is preserved when a ready tier splits across multiple source-capped waves.
  const sourceCappedDag = [
    { id: "child", reviewSources: ["p1", "p2", "p3"] },
    { id: "p1", reviewSources: ["u1", "u2"] },
    { id: "p2", reviewSources: ["u3", "u4"] },
    { id: "p3", reviewSources: ["u5"] },
  ];
  const plannedSourceDag = planRetryDrillWaves(sourceCappedDag, 20, 3);
  assert.equal(plannedSourceDag.hasCycle, false);
  assert.deepEqual(
    plannedSourceDag.waves.map((w) => w.map((r) => r.id)),
    [["p1"], ["p2", "p3"], ["child"]],
    "dependency ordering is preserved when ready parents split by unique source cap",
  );
}

// 12. Equivalence regression tests & 50x50x40 before-and-after microbenchmark for guestDashboard, toAttempt, computeGuestReviewItems, and tutorContexts.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  const emptyBanks = {
    revisions: {} as Record<string, string>,
    load: async () => { throw new Error("unexpected bank load"); },
  };
  const seedAttemptRows = async (rows: GuestRecord[]) => {
    await new Promise<void>((resolve, reject) => {
      const openReq = fake.indexedDB.open("p2-finals-guest-v1", 6);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains("attempts")) {
          const store = db.createObjectStore("attempts", { keyPath: "id" });
          store.createIndex("course", "course");
          store.createIndex("updatedAt", "updatedAt");
          store.createIndex("guestAIId", "guestAIId");
        }
        if (!db.objectStoreNames.contains("guest-readiness")) {
          db.createObjectStore("guest-readiness", { keyPath: "id" }).createIndex("course", "course");
        }
        if (!db.objectStoreNames.contains("guest-readiness-meta")) {
          db.createObjectStore("guest-readiness-meta", { keyPath: "key" });
        }
        if (!db.objectStoreNames.contains("guest-review-flags")) {
          db.createObjectStore("guest-review-flags", { keyPath: "key" }).createIndex("course", "course");
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction();
        const store = tx.objectStore("attempts");
        for (const row of rows) store.put(row as unknown as Record<string, unknown>);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.arm();
      };
      openReq.onerror = () => reject(openReq.error);
    });
  };

  try {
    // 12a. Equivalence across submitted exams, study-mode checked questions, multi-field calculation questions,
    // flagged items, duplicate objective IDs, and stale preset records.
    const eqCourse = "guest-equivalence-course";
    const eqObjectives: Objective[] = [
      { id: "EQ-OBJ-1", topic: "Topic A", title: "Objective 1" },
      { id: "EQ-OBJ-2", topic: "Topic A", title: "Objective 2" },
      { id: "EQ-OBJ-3", topic: "Topic B", title: "Objective 3" },
    ];
    const eqMc1: Question = {
      id: "eq-mc-1", number: 1, stem: "MC 1?", options: ["A", "B", "C", "D"], answer: "A",
      rationale: "R1", objectiveIds: ["EQ-OBJ-1", "EQ-OBJ-1", "EQ-OBJ-2"], sources: [],
    };
    const eqMc2: Question = {
      id: "eq-mc-2", number: 2, stem: "MC 2?", options: ["A", "B", "C", "D"], answer: "B",
      rationale: "R2", objectiveIds: ["EQ-OBJ-2", "EQ-OBJ-UNKNOWN"], sources: [],
    };
    const eqCalc: Question = {
      id: "eq-calc-1", number: 3, stem: "Multi-field calc?", options: [],
      fields: [
        { id: "cl", label: "Clearance", unit: "L/h", expected: "4.5", decimals: 1 },
        { id: "vd", label: "Volume", unit: "L", expected: "30", decimals: 0 },
      ],
      answerText: "4.5 L/h; 30 L", rationale: "R3", objectiveIds: ["EQ-OBJ-1", "EQ-OBJ-3"], sources: [],
    };
    const eqNow = 1_750_000_000_000;
    const submittedExam: GuestRecord = {
      id: "eq-submitted", course: eqCourse, version: "V1", kind: "premade", title: "Practice Exam V1", mode: "exam",
      createdAt: eqNow - 20_000, updatedAt: eqNow - 10_000, deadline: null, submittedAt: eqNow - 10_000,
      answers: {
        [eqMc1.id]: "A", // correct
        [eqMc2.id]: "C", // missed
        [eqCalc.id]: { cl: "4.5", vd: "25" }, // partially wrong -> overall incorrect
      },
      flags: [eqMc1.id], checked: [], cursor: 0,
      questions: [eqMc1, eqMc2, eqCalc], bankRevision: "rev-eq-v1",
    };
    const studyDraft: GuestRecord = {
      id: "eq-study-draft", course: eqCourse, version: null, kind: "drill", title: "Study drill", mode: "study",
      createdAt: eqNow - 5_000, updatedAt: eqNow - 2_000, deadline: null, submittedAt: null,
      answers: {
        [eqMc1.id]: "A", // checked + correct
        [eqMc2.id]: "B", // answered but UNCHECKED -> counts in summary.answered, hidden from tutorContexts & toAttempt.feedback
        [eqCalc.id]: { cl: "4.5", vd: "30" }, // checked + correct
      },
      flags: [eqMc2.id], checked: [eqMc1.id, eqCalc.id], cursor: 1,
      questions: [eqMc1, eqMc2, eqCalc],
    };
    const stalePreset: GuestRecord = {
      id: "eq-stale", course: eqCourse, version: "V-STALE", kind: "premade", title: "Stale Exam", mode: "exam",
      createdAt: eqNow - 30_000, updatedAt: eqNow - 25_000, deadline: null, submittedAt: eqNow - 25_000,
      answers: { [eqMc1.id]: "A" }, flags: [], checked: [], cursor: 0,
      questions: [eqMc1], bankRevision: "rev-missing",
    };

    await seedAttemptRows([submittedExam, studyDraft, stalePreset]);
    const eqBanks = {
      revisions: { V1: "rev-eq-v1" },
      load: async () => { throw new Error("stale preset bank unavailable"); },
    };

    // Apply a post-submission flag override on eqCalc to exercise flag overrides too.
    const flaggedAttempt = await updateGuestAttempt(eqCourse, submittedExam.id, { qid: eqCalc.id, flagged: true }, eqObjectives);
    assert.ok(flaggedAttempt, "updateGuestAttempt returns Attempt for submitted exam");
    assert.equal(flaggedAttempt.score, 1, "submitted exam score counts 1 of 3 correct");
    assert.equal(flaggedAttempt.answered, 3, "submitted exam counts all 3 answered");
    assert.deepEqual(
      flaggedAttempt.feedback[eqCalc.id]?.fieldResults?.map(({ id, correct }) => ({ id, correct })),
      [{ id: "cl", correct: true }, { id: "vd", correct: false }],
      "toAttempt preserves multi-field fieldResults grading",
    );
    assert.deepEqual(
      flaggedAttempt.objectives,
      objectiveScores(eqObjectives, Object.values(flaggedAttempt.feedback)),
      "toAttempt indexed objectiveScores matches catalog.ts objectiveScores and deduplicates repeated objective IDs",
    );
    assert.deepEqual(
      flaggedAttempt.objectives.map(({ id, total, correct }) => ({ id, total, correct })),
      [
        { id: "EQ-OBJ-1", total: 2, correct: 1 },
        { id: "EQ-OBJ-2", total: 2, correct: 1 },
        { id: "EQ-OBJ-3", total: 1, correct: 0 },
      ],
      "duplicate EQ-OBJ-1 on eqMc1 is counted once in toAttempt",
    );

    const draftAttempt = await getGuestAttempt(eqCourse, studyDraft.id, eqObjectives, eqBanks);
    assert.ok(draftAttempt, "getGuestAttempt returns study draft");
    assert.equal(draftAttempt.score, null, "unsubmitted study draft has score: null");
    assert.equal(draftAttempt.answered, 3, "unsubmitted study draft counts all answered questions including unchecked");
    assert.deepEqual(Object.keys(draftAttempt.feedback).sort(), [eqCalc.id, eqMc1.id],
      "unsubmitted study draft exposes feedback only for checked questions");
    assert.deepEqual(draftAttempt.objectives, [], "unsubmitted study draft has empty objective scores");

    const dash = await guestDashboard(eqCourse, eqObjectives, eqBanks);
    assert.equal(dash.staleCount, 1, "stale submitted preset increments staleCount");
    const staleSummary = dash.attempts.find(({ id }) => id === stalePreset.id);
    assert.equal(staleSummary?.needsRefresh, true, "stale preset summary preserves needsRefresh: true");
    const draftSummary = dash.attempts.find(({ id }) => id === studyDraft.id);
    assert.equal(draftSummary?.score, null, "guestDashboard study draft summary preserves score: null");
    assert.equal(draftSummary?.answered, 3, "guestDashboard study draft summary counts all answered questions");
    const submittedSummary = dash.attempts.find(({ id }) => id === submittedExam.id);
    assert.equal(submittedSummary?.score, 1, "guestDashboard submitted exam summary matches toAttempt score");

    // Verify guestDashboard contexts match standalone listGuestTutorAttemptContexts for reconciled records.
    const standaloneContexts = await listGuestTutorAttemptContexts(eqCourse, eqObjectives, { V1: [eqMc1, eqMc2, eqCalc] });
    assert.deepEqual(dash.contexts, standaloneContexts, "guestDashboard contexts match standalone listGuestTutorAttemptContexts");
    const draftContext = dash.contexts.find(({ id }) => id === studyDraft.id);
    assert.deepEqual(
      draftContext?.questions.map(({ id, correct }) => ({ id, correct })),
      [{ id: eqMc1.id, correct: true }, { id: eqCalc.id, correct: true }],
      "tutorContexts includes only checked questions on unsubmitted study-mode attempt",
    );
    const submittedContext = dash.contexts.find(({ id }) => id === submittedExam.id);
    assert.ok(!submittedContext?.objectives.some(({ id }) => id === "EQ-OBJ-UNKNOWN"),
      "tutorContexts filters out objectives not in the course objective set");
    assert.deepEqual(
      submittedContext?.questions.map(({ id, correct }) => ({ id, correct })),
      [{ id: eqMc1.id, correct: true }, { id: eqMc2.id, correct: false }, { id: eqCalc.id, correct: false }],
      "tutorContexts preserves multi-field calculation and MC correctness",
    );

    // Verify guestDashboard review items match standalone computeGuestReviewItems (including fieldResults).
    const dashCalcReview = dash.review.find(({ question }) => question.id === eqCalc.id);
    assert.ok(dashCalcReview?.flagged && dashCalcReview.missed, "flagged missed calculation question appears in guestDashboard review");
    assert.deepEqual(
      dashCalcReview?.review.fieldResults?.map(({ id, correct }) => ({ id, correct })),
      [{ id: "cl", correct: true }, { id: "vd", correct: false }],
      "guestDashboard review preserves multi-field fieldResults",
    );
    const standaloneReview = computeGuestReviewItems(
      [submittedExam, studyDraft],
      new Set([eqMc1.id, eqCalc.id]),
      Date.now(),
      new Map([[eqCalc.id, { flagged: true, flaggedAt: dashCalcReview!.dueAt ?? eqNow }]]),
    );
    assert.deepEqual(
      dash.review.map(({ question, review: r, attemptId, flagged, missed }) => ({ qid: question.id, review: r, attemptId, flagged, missed })),
      standaloneReview.map(({ question, review: r, attemptId, flagged, missed }) => ({ qid: question.id, review: r, attemptId, flagged, missed })),
      "guestDashboard review matches standalone computeGuestReviewItems",
    );

    // 12b. Before-and-after benchmark on 50 submitted attempts x 50 questions x 40 objectives
    // verifying wall-clock runtime and that gradeAnswer runs once per question per dashboard load.
    const benchCourse = "guest-dashboard-bench-50x50x40";
    const benchObjectives: Objective[] = Array.from({ length: 40 }, (_, i) => ({
      id: `BENCH-OBJ-${i}`, topic: `Topic ${i % 8}`, title: `Benchmark objective ${i}`,
    }));
    const benchQuestions: Question[] = Array.from({ length: 50 }, (_, i) => {
      if (i % 5 === 0) {
        return {
          id: `bench-q-${i}`, number: i + 1, stem: `Calc question ${i}`, options: [],
          fields: [
            { id: "a", label: "Dose", unit: "mg", expected: String(100 + i), decimals: 0 },
            { id: "b", label: "Rate", unit: "mg/h", expected: String(10 + (i % 7)), decimals: 1 },
          ],
          answerText: `${100 + i} mg; ${10 + (i % 7)} mg/h`, rationale: "Calc rationale.",
          objectiveIds: [`BENCH-OBJ-${i % 40}`, `BENCH-OBJ-${(i + 13) % 40}`], sources: [],
        };
      }
      const choicesList = ["A", "B", "C", "D"] as const;
      return {
        id: `bench-q-${i}`, number: i + 1, stem: `MC question ${i}`, options: ["A", "B", "C", "D"],
        answer: choicesList[i % 4], rationale: "MC rationale.",
        objectiveIds: [`BENCH-OBJ-${i % 40}`, `BENCH-OBJ-${(i + 11) % 40}`], sources: [],
      };
    });
    const benchT0 = 1_760_000_000_000;
    const benchDay = 86_400_000;
    const benchAttempts: GuestRecord[] = Array.from({ length: 50 }, (_, a) => {
      const answers: Record<string, Answer> = {};
      for (let q = 0; q < benchQuestions.length; q++) {
        const question = benchQuestions[q]!;
        const shouldMiss = (a + q) % 4 === 0;
        if (question.fields?.length) {
          answers[question.id] = {
            a: shouldMiss ? "9999" : question.fields[0]!.expected,
            b: question.fields[1]!.expected,
          };
        } else {
          answers[question.id] = shouldMiss ? (question.answer === "A" ? "B" : "A") : question.answer!;
        }
      }
      const submittedAt = benchT0 + a * benchDay;
      return {
        id: `bench-att-${a}`, course: benchCourse, version: null, kind: "drill", title: "Benchmark drill", mode: "exam",
        createdAt: submittedAt - 1000, updatedAt: submittedAt, deadline: null, submittedAt,
        answers, flags: a % 5 === 0 ? [benchQuestions[0]!.id] : [], checked: [], cursor: 0, questions: benchQuestions,
      };
    });
    await seedAttemptRows(benchAttempts);

    // Inline "before" reference: 3 separate grading passes (summary + reviewItems + tutorContexts with objectives.some)
    let baselineGradeCalls = 0;
    const baselineGradeAnswer = (q: Question, ans: Answer | undefined) => {
      baselineGradeCalls++;
      return realAnswers.gradeAnswer(q, ans);
    };
    const runBaselinePass = () => {
      const summaries = benchAttempts.map((item) => ({
        id: item.id,
        score: item.questions.filter((q) => baselineGradeAnswer(q, item.answers[q.id])).length,
        answered: item.questions.filter((q) => realAnswers.answerComplete(q, item.answers[q.id])).length,
      }));
      const latest = new Map<string, { q: Question; item: GuestRecord }>();
      for (const item of benchAttempts) {
        for (const q of item.questions) {
          latest.set(q.id, { q, item });
          baselineGradeAnswer(q, item.answers[q.id]);
        }
      }
      for (const { q, item } of latest.values()) {
        if (!q.fields?.length) baselineGradeAnswer(q, item.answers[q.id]);
        else q.fields.forEach((f) => realAnswers.fieldCorrect(f, (item.answers[q.id] as Record<string, string>)?.[f.id] ?? ""));
      }
      const contexts = benchAttempts.map((item) => {
        const objectiveTotals = new Map<string, { correct: number; total: number }>();
        for (const q of item.questions) {
          const ok = q.fields?.length
            ? q.fields.every((f) => realAnswers.fieldCorrect(f, (item.answers[q.id] as Record<string, string>)?.[f.id] ?? ""))
            : baselineGradeAnswer(q, item.answers[q.id]);
          for (const oid of q.objectiveIds) {
            const cur = objectiveTotals.get(oid) ?? { correct: 0, total: 0 };
            cur.total++;
            if (ok) cur.correct++;
            objectiveTotals.set(oid, cur);
          }
        }
        return {
          id: item.id,
          objectives: [...objectiveTotals].flatMap(([id, s]) => benchObjectives.some((o) => o.id === id) ? [{ id, ...s }] : []),
        };
      });
      return { summaries, contexts };
    };
    // Warm up baseline
    runBaselinePass();
    baselineGradeCalls = 0;
    const baselineStart = performance.now();
    runBaselinePass();
    const baselineElapsedMs = performance.now() - baselineStart;

    // Instrumented "after" measurement using registerHooks on a query-tagged import of guest-store.ts
    let optimizedGradeCalls = 0;
    const globalCounters = globalThis as unknown as {
      __verifyGuestGradeAnswers?: typeof realAnswers;
    };
    globalCounters.__verifyGuestGradeAnswers = {
      ...realAnswers,
      gradeAnswer: (question: Question, answer: Answer | undefined) => {
        optimizedGradeCalls++;
        return realAnswers.gradeAnswer(question, answer);
      },
    };
    const gradeHook = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL?.includes("instrument=grade-count") && specifier === "@/lib/finals/answers") {
          return { shortCircuit: true, url: "stub:verify-guest-grade-answers" };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === "stub:verify-guest-grade-answers") {
          return {
            shortCircuit: true,
            format: "module",
            source: `
              const answers = globalThis.__verifyGuestGradeAnswers;
              export const answerComplete = answers.answerComplete;
              export const fieldCorrect = answers.fieldCorrect;
              export const gradeAnswer = answers.gradeAnswer;
              export const sanitizeAnswer = answers.sanitizeAnswer;
              export const writtenValues = answers.writtenValues;
            `,
          };
        }
        return nextLoad(url, context);
      },
    });
    try {
      const instrumentedStore = await import("../lib/finals/guest-store.ts?instrument=grade-count" as string) as {
        guestDashboard: typeof guestDashboard;
      };
      // Warm up JIT
      for (let i = 0; i < 2; i++) await instrumentedStore.guestDashboard(benchCourse, benchObjectives, emptyBanks);
      optimizedGradeCalls = 0;
      const optStart = performance.now();
      const benchResult = await instrumentedStore.guestDashboard(benchCourse, benchObjectives, emptyBanks);
      const optElapsedMs = performance.now() - optStart;

      const totalQuestions = benchAttempts.length * benchQuestions.length;
      assert.equal(benchResult.attempts.length, 50, "50x50x40 benchmark returns all 50 attempts");
      assert.equal(benchResult.contexts.length, 50, "50x50x40 benchmark returns all 50 tutor contexts");
      assert.equal(
        optimizedGradeCalls,
        totalQuestions,
        `guestDashboard grades each question once per dashboard load (expected ${totalQuestions}, got ${optimizedGradeCalls})`,
      );
      assert.ok(
        baselineGradeCalls > optimizedGradeCalls * 2,
        `baseline performed >2x as many gradeAnswer calls (${baselineGradeCalls} vs ${optimizedGradeCalls})`,
      );
      console.log(
        `Benchmark [50x50x40 guestDashboard]: gradeAnswer calls ${baselineGradeCalls} -> ${optimizedGradeCalls}, ` +
        `runtime ${baselineElapsedMs.toFixed(2)}ms -> ${optElapsedMs.toFixed(2)}ms.`,
      );
    } finally {
      gradeHook.deregister();
      delete globalCounters.__verifyGuestGradeAnswers;
    }
  } finally {
    restoreIndexedDB();
  }
}

// 13. Guest AI attempt summary guestAIId, lifecycle state derivation, and local rename.
{
  const now = Date.now();
  const baseSummary = (overrides: Partial<GuestAttemptSummary>): GuestAttemptSummary => ({
    id: "att-1",
    version: null,
    kind: "ai",
    guestAIId: "ai-1",
    title: "PK Practice",
    mode: "study",
    createdAt: now - 5_000,
    updatedAt: now - 4_000,
    deadline: null,
    submittedAt: null,
    score: null,
    total: 5,
    answered: 1,
    ...overrides,
  });

  assert.deepEqual(
    summarizeGuestAIAttempts([], "ai-1", now),
    { hasAttempts: false },
    "summarizeGuestAIAttempts reports no attempts when empty",
  );
  assert.deepEqual(
    summarizeGuestAIAttempts([
      baseSummary({ id: "expired", deadline: now - 1, submittedAt: null }),
      baseSummary({ id: "expired-exact", deadline: now, submittedAt: null }),
    ], "ai-1", now),
    { hasAttempts: true },
    "expired timed attempts (deadline <= now) are non-resumable",
  );
  assert.deepEqual(
    summarizeGuestAIAttempts([
      baseSummary({ id: "sub-old", submittedAt: now - 2_000, updatedAt: now - 2_000 }),
      baseSummary({ id: "sub-new", submittedAt: now - 1_000, updatedAt: now - 1_000 }),
      baseSummary({ id: "open-older", submittedAt: null, updatedAt: now - 3_000, deadline: now + 60_000 }),
      baseSummary({ id: "open-newer", submittedAt: null, updatedAt: now - 500, deadline: null }),
      baseSummary({ id: "other-exam", guestAIId: "ai-2", submittedAt: null, updatedAt: now }),
    ], "ai-1", now),
    { openAttemptId: "open-newer", latestSubmittedAttemptId: "sub-new", hasAttempts: true },
    "summarizeGuestAIAttempts selects latest open unexpired attempt and latest submitted attempt for matching guestAIId",
  );

  installFakeIndexedDB(createFakeIndexedDB());
  try {
    const aiId = "guest-ai-rename-1";
    const otherAiId = "guest-ai-rename-2";
    const artifact = "signed-token-payload.signature";
    await putGuestAI({
      id: aiId,
      course: course.id,
      title: "Original AI Exam",
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
      status: "ready",
      artifact,
      build: {
        title: "Original AI Exam",
        status: "ready",
        readyCount: 1,
        calculationsReady: 0,
        multipleChoiceReady: 1,
        issue: null,
        settings: { total: 1, multipleChoice: 1, calculations: 0, focus: { kind: "all" }, mode: "study" },
      },
    });
    await putGuestAI({
      id: otherAiId,
      course: course.id,
      title: "Other AI Exam",
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
      status: "ready",
      artifact: "other-token.sig",
    });

    const started = await startGuestAIExam(course.id, "Original AI Exam", [first], "study", undefined, aiId);
    assert.equal(started.guestAIId, aiId, "startGuestAIExam summary includes guestAIId");
    const otherStarted = await startGuestAIExam(course.id, "Other AI Exam", [first], "study", undefined, otherAiId);
    const drill = await startGuestDrill(course.id, "Quick drill", [first], "catalog");

    await assert.rejects(() => renameGuestAI(aiId, "   "), /1 and 80 characters/, "blank title rejected");
    await assert.rejects(() => renameGuestAI(aiId, "x".repeat(81)), /1 and 80 characters/, "overlong title rejected");
    await assert.rejects(() => renameGuestAI("missing-id", "Valid Title"), /could not be found/, "missing record rejected");

    const renamed = await renameGuestAI(aiId, "  Clearance & Half-Life Practice  ");
    assert.equal(renamed.title, "Clearance & Half-Life Practice", "renameGuestAI trims and updates record title");
    assert.equal((renamed.build as { title: string }).title, "Clearance & Half-Life Practice", "renameGuestAI updates build.title");
    assert.equal(renamed.artifact, artifact, "renameGuestAI preserves signed artifact untouched");

    const persistedAI = await getGuestAI(aiId);
    assert.equal(persistedAI?.title, "Clearance & Half-Life Practice");
    assert.equal((persistedAI?.build as { title: string }).title, "Clearance & Half-Life Practice");
    const renamedSnapshot = await exportGuestMergeSnapshot();
    assert.equal(
      renamedSnapshot.aiBatches.find(({ id }) => id === aiId)?.title,
      "Clearance & Half-Life Practice",
      "guest merge snapshot carries the local renamed AI exam title",
    );

    const dashboard = await guestDashboard(course.id, course.data.objectives, { revisions: {}, load: async () => { throw new Error("unused"); } });
    const linkedSummary = dashboard.attempts.find((a) => a.id === started.id);
    const otherSummary = dashboard.attempts.find((a) => a.id === otherStarted.id);
    const drillSummary = dashboard.attempts.find((a) => a.id === drill.id);
    assert.equal(drillSummary?.guestAIId, undefined, "non-AI attempts omit guestAIId");
    assert.equal(linkedSummary?.guestAIId, aiId, "guestDashboard includes guestAIId on AI attempt summaries");
    assert.equal(linkedSummary?.title, "Clearance & Half-Life Practice", "renameGuestAI updates linked attempt title in IndexedDB");
    assert.equal(linkedSummary?.updatedAt, started.updatedAt, "renameGuestAI preserves linked attempt updatedAt");
    assert.equal(otherSummary?.title, "Other AI Exam", "renameGuestAI leaves unrelated attempts untouched");

    // saveGuestAIResponse preserves a concurrent local rename.
    const draftId = "guest-ai-draft-rename";
    const draftRecord = {
      id: draftId,
      course: course.id,
      title: "Draft Before Rename",
      createdAt: now,
      updatedAt: now,
      status: "building",
      continuation: "cont-1",
      build: { title: "Draft Before Rename", status: "building" },
    };
    await putGuestAI(draftRecord);
    await renameGuestAI(draftId, "Draft After Rename");
    const savedStep = await saveGuestAIResponse(draftRecord, {
      ...draftRecord,
      continuation: "cont-2",
      build: { title: "Draft Before Rename", status: "building" },
      updatedAt: now + 100,
    });
    assert.equal(savedStep?.title, "Draft After Rename", "saveGuestAIResponse preserves concurrent local rename");
    assert.equal((savedStep?.build as { title: string }).title, "Draft After Rename", "saveGuestAIResponse preserves renamed build.title");

    // A rename made before the next server-signed step also survives a stale server build.title.
    const renamedBeforeStep = await saveGuestAIResponse(
      { ...savedStep!, updatedAt: savedStep!.updatedAt },
      {
        ...savedStep!,
        continuation: "cont-3",
        build: { title: "Draft Before Rename", status: "building" },
        updatedAt: now + 200,
      },
    );
    assert.equal(renamedBeforeStep?.title, "Draft After Rename", "renamed draft keeps its top-level title across advance");
    assert.equal(
      (renamedBeforeStep?.build as { title: string }).title,
      "Draft After Rename",
      "renamed draft keeps its build.title when the server response has the old signed title",
    );
  } finally {
    restoreIndexedDB();
  }
}

// 13. readData guards non-JSON/malformed responses and supports custom guest fallback copy.
{
  const guestMessages = {
    unreadable: "The AI service returned an unreadable response. Try again.",
    nonJsonError: "Could not connect to the AI service. Reload and try again.",
    fallback: "AI exam generation is unavailable.",
  };

  // Valid 200 JSON response passes through unchanged.
  const okData = await readData<{ available: boolean }>(
    new Response(JSON.stringify({ available: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
    guestMessages,
  );
  assert.deepEqual(okData, { available: true }, "readData returns parsed JSON for valid 200 responses");

  // Non-JSON 502 HTML response uses default copy when messages omitted, and guest copy when provided.
  await assert.rejects(
    () => readData(new Response("<html><body>502 Bad Gateway</body></html>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    })),
    (err: unknown) => {
      const reqErr = err as RetryableRequestError;
      assert.ok(reqErr instanceof Error);
      assert.equal(reqErr.message, "Sign in or reload the page to continue.");
      assert.equal(reqErr.status, 502);
      assert.equal(reqErr.retryable, true);
      return true;
    },
    "readData uses default non-JSON error message for 502 HTML when messages omitted",
  );

  await assert.rejects(
    () => readData(new Response("<html><body>502 Bad Gateway</body></html>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    }), guestMessages),
    (err: unknown) => {
      const reqErr = err as RetryableRequestError;
      assert.ok(reqErr instanceof Error);
      assert.equal(reqErr.message, guestMessages.nonJsonError);
      assert.equal(reqErr.status, 502);
      assert.equal(reqErr.retryable, true);
      return true;
    },
    "readData uses custom guest nonJsonError message for 502 HTML",
  );

  // Malformed 200 JSON response uses unreadable fallback instead of throwing SyntaxError.
  await assert.rejects(
    () => readData(new Response('{"available": true', {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })),
    (err: unknown) => {
      const reqErr = err as RetryableRequestError;
      assert.ok(reqErr instanceof Error);
      assert.notEqual(reqErr.name, "SyntaxError");
      assert.equal(reqErr.message, "The app returned an unreadable response. Try again.");
      assert.equal(reqErr.status, 200);
      assert.equal(reqErr.retryable, false);
      return true;
    },
    "readData uses default unreadable message for malformed 200 JSON",
  );

  await assert.rejects(
    () => readData(new Response('{"available": true', {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }), guestMessages),
    (err: unknown) => {
      const reqErr = err as RetryableRequestError;
      assert.ok(reqErr instanceof Error);
      assert.notEqual(reqErr.name, "SyntaxError");
      assert.equal(reqErr.message, guestMessages.unreadable);
      assert.equal(reqErr.status, 200);
      assert.equal(reqErr.retryable, false);
      return true;
    },
    "readData uses custom guest unreadable message for malformed 200 JSON",
  );

  // Structured JSON { error } preserves the server-provided message even with custom fallbacks.
  await assert.rejects(
    () => readData(new Response(JSON.stringify({ error: "AI quota reached for today." }), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    }), guestMessages),
    (err: unknown) => {
      const reqErr = err as RetryableRequestError;
      assert.ok(reqErr instanceof Error);
      assert.equal(reqErr.message, "AI quota reached for today.");
      assert.equal(reqErr.status, 429);
      assert.equal(reqErr.retryable, true);
      return true;
    },
    "readData preserves structured JSON error message from server",
  );

  // Structured JSON error body without an error string uses default or custom fallback copy.
  await assert.rejects(
    () => readData(new Response(JSON.stringify({ ok: false }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    })),
    (err: unknown) => {
      const reqErr = err as RetryableRequestError;
      assert.ok(reqErr instanceof Error);
      assert.equal(reqErr.message, "This request couldn’t be completed. Try again.");
      assert.equal(reqErr.status, 400);
      assert.equal(reqErr.retryable, false);
      return true;
    },
    "readData uses default fallback for structured JSON error without error string",
  );

  await assert.rejects(
    () => readData(new Response(JSON.stringify({ error: "" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    }), guestMessages),
    (err: unknown) => {
      const reqErr = err as RetryableRequestError;
      assert.ok(reqErr instanceof Error);
      assert.equal(reqErr.message, guestMessages.fallback);
      assert.equal(reqErr.status, 503);
      assert.equal(reqErr.retryable, true);
      return true;
    },
    "readData uses custom guest fallback for structured JSON error with empty error string",
  );
}

// 14. Shared objective coverage: deduplication, newest-first override, blank answers, unsubmitted study checks, duplicate objectiveIds, and stale exclusion.
{
  const fake = createFakeIndexedDB();
  installFakeIndexedDB(fake);
  try {
    const objA = course.data.objectives[0]!;
    const objB = course.data.objectives[1]!;
    const qBase = all.find((item) => Boolean(item.answer) && item.options.length >= 2)!;
    const correctChoice = qBase.answer!;
    const wrongChoice = (["A", "B", "C", "D"] as const).find((c) => c !== correctChoice)!;

    const qRepeated: Question = { ...qBase, id: "cov-q-repeated", objectiveIds: [objA.id, objA.id] };
    const qBlankOnly: Question = { ...qBase, id: "cov-q-blank", objectiveIds: [objA.id] };
    const qStudyChecked: Question = { ...qBase, id: "cov-q-study-checked", objectiveIds: [objB.id] };
    const qTieBreak: Question = { ...qBase, id: "cov-q-tie", objectiveIds: [objB.id] };
    const qStale: Question = { ...qBase, id: "cov-q-stale", objectiveIds: [objB.id] };

    const t1 = Date.now() - 60_000;
    const t2 = Date.now() - 30_000;
    const t3 = Date.now() - 10_000;

    // Older attempt misses qRepeated and leaves qBlankOnly blank.
    const olderMiss: GuestRecord = {
      id: "cov-attempt-1", course: course.id, version: null, kind: "drill", title: "Older drill", mode: "exam",
      createdAt: t1 - 1000, updatedAt: t1, deadline: null, submittedAt: t1,
      answers: { [qRepeated.id]: wrongChoice }, flags: [], checked: [], cursor: 0,
      questions: [qRepeated, qBlankOnly],
    };
    // Newer attempt answers qRepeated correctly (overrides older miss) and still leaves qBlankOnly blank.
    const newerHit: GuestRecord = {
      id: "cov-attempt-2", course: course.id, version: null, kind: "drill", title: "Newer drill", mode: "exam",
      createdAt: t2 - 1000, updatedAt: t2, deadline: null, submittedAt: t2,
      answers: { [qRepeated.id]: correctChoice }, flags: [], checked: [], cursor: 0,
      questions: [qRepeated, qBlankOnly],
    };
    // Even newer attempt includes qRepeated again but leaves it blank: must NOT erase newerHit's complete answer.
    const newestBlank: GuestRecord = {
      id: "cov-attempt-3", course: course.id, version: null, kind: "drill", title: "Newest blank drill", mode: "exam",
      createdAt: t3 - 1000, updatedAt: t3, deadline: null, submittedAt: t3,
      answers: {}, flags: [], checked: [], cursor: 0,
      questions: [qRepeated],
    };
    // Same-timestamp tie-breaking: id DESC ("cov-tie-b" wins over "cov-tie-a"), matching SQL ORDER BY submitted_at DESC, id DESC.
    const tieOlderId: GuestRecord = {
      id: "cov-tie-a", course: course.id, version: null, kind: "drill", title: "Tie A", mode: "exam",
      createdAt: t2 - 500, updatedAt: t2, deadline: null, submittedAt: t2,
      answers: { [qTieBreak.id]: wrongChoice }, flags: [], checked: [], cursor: 0,
      questions: [qTieBreak],
    };
    const tieNewerId: GuestRecord = {
      id: "cov-tie-b", course: course.id, version: null, kind: "drill", title: "Tie B", mode: "exam",
      createdAt: t2 - 500, updatedAt: t2, deadline: null, submittedAt: t2,
      answers: { [qTieBreak.id]: correctChoice }, flags: [], checked: [], cursor: 0,
      questions: [qTieBreak],
    };
    // Unsubmitted study draft with a checked item: must NOT affect coverage, MUST remain in tutor contexts.
    const unsubmittedStudy: GuestRecord = {
      id: "cov-study-draft", course: course.id, version: null, kind: "drill", title: "Study draft", mode: "study",
      createdAt: t3, updatedAt: t3, deadline: null, submittedAt: null,
      answers: { [qStudyChecked.id]: wrongChoice }, flags: [], checked: [qStudyChecked.id], cursor: 0,
      questions: [qStudyChecked],
    };
    // Stale premade attempt whose bank cannot be verified against current revisions: must remain excluded from coverage.
    const stalePremade: GuestRecord = {
      id: "cov-stale-premade", course: course.id, version: "V1", kind: "premade", title: "Stale V1", mode: "exam",
      createdAt: t2, updatedAt: t2, deadline: null, submittedAt: t2,
      answers: { [qStale.id]: correctChoice }, flags: [], checked: [], cursor: 0,
      questions: [qStale], bankRevision: "stale-rev",
    };

    const emptyBanks = { revisions: null, load: async () => { throw new Error("unavailable"); } };
    await guestDashboard(course.id, course.data.objectives, emptyBanks);
    await putRaw(fake, "attempts", [
      olderMiss, newerHit, newestBlank, tieOlderId, tieNewerId, unsubmittedStudy, stalePremade,
    ] as unknown as Record<string, unknown>[]);

    const dash = await guestDashboard(course.id, course.data.objectives, emptyBanks);

    const covA = dash.coverage.find((entry) => entry.id === objA.id);
    const covB = dash.coverage.find((entry) => entry.id === objB.id);
    assert.ok(covA && covB, "guestDashboard returns coverage for all course objectives");
    assert.equal(dash.coverage.length, course.data.objectives.length, "coverage length matches course objectives");
    assert.equal(dash.staleCount, 1, "stale premade attempt is counted as stale");

    // objA: qRepeated counted once (deduplicated across 3 attempts and duplicate objectiveIds) as correct; qBlankOnly excluded.
    assert.equal(covA.answered, 1, "repeated question counts once and blank submitted question is excluded");
    assert.equal(covA.correct, 1, "newer hit overrides older miss and newer blank does not erase it");

    // objB: qTieBreak counted once as correct (id DESC tie-breaker); unsubmitted checked qStudyChecked and stale qStale excluded.
    assert.equal(covB.answered, 1, "unsubmitted checked study item and stale premade attempt are excluded from coverage");
    assert.equal(covB.correct, 1, "same-timestamp tie-breaker uses attempt id DESC matching signed-in SQL");

    // Tutor contexts still see the unsubmitted checked study item.
    const studyCtx = dash.contexts.find((ctx) => ctx.id === unsubmittedStudy.id);
    assert.ok(studyCtx && studyCtx.questions.some((q) => q.id === qStudyChecked.id),
      "tutorContexts preserves unsubmitted checked study items for Tutor");

    // Order-independence and direct parity with shared pure helper.
    const directForward = computeObjectiveCoverage(course.data.objectives, [
      olderMiss, newerHit, newestBlank, tieOlderId, tieNewerId, unsubmittedStudy,
    ]);
    const directReversed = computeObjectiveCoverage(course.data.objectives, [
      unsubmittedStudy, tieNewerId, tieOlderId, newestBlank, newerHit, olderMiss,
    ]);
    assert.deepEqual(directForward, dash.coverage, "guestDashboard coverage matches computeObjectiveCoverage");
    assert.deepEqual(directReversed, directForward, "computeObjectiveCoverage is independent of input array order");
  } finally {
    restoreIndexedDB();
  }
}
// 15. Due review filter across URL state, ReviewQueuePanel, GuestPractice, Exam return links, and course page focusContext.
{
  const day = 86_400_000;
  const qs = all.filter((item) => Boolean(item.answer)).slice(0, 4);
  assert.equal(qs.length, 4, "four MC questions available for due-filter verification");
  const wrong = (q: Question) => (q.answer === "A" ? "B" : "A");
  const t0 = 1_700_000_000_000;
  const now = t0 + 4 * day;

  const historyRecords: GuestRecord[] = [
    // Initial miss on qs[0], qs[1], qs[2]; correct on qs[3]
    {
      id: "due-filter-attempt-1",
      course: course.id,
      version: null,
      kind: "drill",
      title: "Quick drill",
      mode: "study",
      createdAt: t0,
      updatedAt: t0,
      deadline: null,
      submittedAt: t0,
      answers: {
        [qs[0].id]: wrong(qs[0]), // missed at t0 -> due at t0 + 1d (<= now, due)
        [qs[1].id]: wrong(qs[1]), // missed at t0, then answered correctly at t0 + 1d -> due at t0 + 4d (<= now, due-only!)
        [qs[2].id]: wrong(qs[2]), // missed at t0, then answered correctly & flagged at t0 + 2d -> due at t0 + 5d (> now, flagged + not due)
      },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [qs[0], qs[1], qs[2]],
    },
    // Second attempt: qs[1] answered correctly at t0 + 1d -> streak 1 -> due at t0 + 4d (due-only at now!)
    {
      id: "due-filter-attempt-2",
      course: course.id,
      version: null,
      kind: "drill",
      title: "Review drill",
      mode: "study",
      createdAt: t0 + day,
      updatedAt: t0 + day,
      deadline: null,
      submittedAt: t0 + day,
      answers: {
        [qs[1].id]: qs[1].answer!,
      },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [qs[1]],
    },
    // Third attempt: qs[2] answered correctly & flagged at t0 + 2d -> streak 1 -> due at t0 + 5d (> now, flagged + not due)
    {
      id: "due-filter-attempt-3",
      course: course.id,
      version: null,
      kind: "drill",
      title: "Quick drill",
      mode: "study",
      createdAt: t0 + 2 * day,
      updatedAt: t0 + 2 * day,
      deadline: null,
      submittedAt: t0 + 2 * day,
      answers: {
        [qs[2].id]: qs[2].answer!,
      },
      flags: [qs[2].id],
      checked: [],
      cursor: 0,
      questions: [qs[2]],
    },
  ];
  const computed = computeGuestReviewItems(historyRecords, new Set([qs[2].id]), now);
  const dueOnly = computed.find((item) => item.question.id === qs[1].id);
  assert.ok(dueOnly, "guest review queue includes due-only spaced-repetition question");
  assert.equal(dueOnly.missed, false, "due-only item is not missed");
  assert.equal(dueOnly.flagged, false, "due-only item is not flagged");
  assert.ok(dueOnly.dueAt !== undefined && dueOnly.dueAt <= now, "due-only item is due at reviewClock");

  const flaggedNotDue = computed.find((item) => item.question.id === qs[2].id);
  assert.ok(flaggedNotDue, "guest review queue includes flagged question not yet due");
  assert.equal(flaggedNotDue.flagged, true, "flagged item is marked flagged");
  assert.ok(flaggedNotDue.dueAt === undefined || flaggedNotDue.dueAt > now, "recently flagged correct item is not yet due");

  const dueFiltered = computed.filter((item) => item.dueAt !== undefined && item.dueAt <= now);
  const dueIds = new Set(dueFiltered.map((item) => item.question.id));
  assert.ok(dueIds.has(qs[0].id), "due filter includes missed+due item");
  assert.ok(dueIds.has(qs[1].id), "due filter includes due-only item");
  assert.ok(!dueIds.has(qs[2].id), "due filter excludes flagged item whose dueAt is in the future");

  const reviewNavSource = readFileSync("components/finals/ReviewNavigation.tsx", "utf8");
  assert.match(reviewNavSource, /export type ReviewFilter = "all" \| "missed" \| "flagged" \| "due" \| "unsure";/, "ReviewFilter includes 'due' and 'unsure'");
  assert.match(reviewNavSource, /f === "missed" \|\| f === "flagged" \|\| f === "due" \|\| f === "unsure" \? f : "all"/, "useReviewNavigation preserves ?filter=due and ?filter=unsure");

  const reviewPanelSource = readFileSync("components/finals/ReviewQueuePanel.tsx", "utf8");
  assert.equal((reviewPanelSource.match(/\["due", "Due"\]/g) ?? []).length, 2, "ReviewQueuePanel renders Due chip in both loading and loaded states");
  assert.match(reviewPanelSource, /filter === "due" && item\.dueAt !== undefined && item\.dueAt <= reviewClock/, "ReviewQueuePanel filters due items using reviewClock");
  assert.doesNotMatch(reviewPanelSource, /reviewClock === 0\s*\?\s*dueCount/, "ReviewQueuePanel Due chip count uses the same predicate as the filtered list");
  assert.equal((reviewPanelSource.match(/item\.dueAt !== undefined && item\.dueAt <= reviewClock/g) ?? []).length, 3, "ReviewQueuePanel uses the same due predicate for filtering, chip counts, and row badges");

  const guestPracticeSource = readFileSync("components/finals/GuestPractice.tsx", "utf8");
  assert.ok(
    guestPracticeSource.indexOf("const [reviewClock, setReviewClock] = useState(0);") <
      guestPracticeSource.indexOf("const filteredReview ="),
    "GuestPractice declares reviewClock before filteredReview",
  );
  assert.match(guestPracticeSource, /filter === "due" && dueAt !== undefined && dueAt <= reviewClock/, "GuestPractice filters queued review drills when filter === 'due'");

  const examSource = readFileSync("components/finals/Exam.tsx", "utf8");
  assert.match(examSource, /\["all", "missed", "flagged", "due", "unsure"\]\.includes\(params\.get\("filter"\) \|\| ""\)/, "Exam returnFilter preserves filter=due and filter=unsure");

  const coursePageSource = readFileSync("app/courses/[course]/page.tsx", "utf8");
  assert.match(coursePageSource, /\["missed", "flagged", "due", "unsure"\]\.includes\(get\("filter"\) \?\? ""\)/, "Course page focusContext.href preserves filter=due and filter=unsure");
}

// 16. End-to-end guestDashboard unsureIds from finals-study-v1 confidence entries,
//     including deleted filtering and owner course scoping.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const emptyBanks = { revisions: null, load: async () => { throw new Error("unavailable"); } };
    const qBase = all.find((item) => Boolean(item.answer) && !item.fields?.length)!;
    const t0 = Date.now() - 30_000;
    const record: GuestRecord = {
      id: "guest-unsure-dashboard",
      course: course.id,
      version: null,
      kind: "drill",
      title: "Quick drill",
      mode: "study",
      createdAt: t0 - 1000,
      updatedAt: t0,
      deadline: null,
      submittedAt: t0,
      answers: { [qBase.id]: qBase.answer! },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [qBase],
    };
    // Create the guest database and stores via the production open path.
    await guestDashboard(course.id, course.data.objectives, emptyBanks);
    await putRaw(fake, "attempts", [record as unknown as Record<string, unknown>]);

    const openStudyDb = () =>
      new Promise<FakeDatabase>((resolve, reject) => {
        const req = fake.indexedDB.open("finals-study-v1", 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("items")) {
            db.createObjectStore("items", { keyPath: "key" }).createIndex("scope", ["owner", "course"]);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const putConfidence = (input: {
      key: string;
      owner: string;
      course: string;
      questionId: string;
      confidence: number;
      deleted?: boolean;
    }) =>
      new Promise<void>((resolve, reject) => {
        void openStudyDb().then((db) => {
          const tx = db.transaction();
          tx.objectStore("items").put({
            key: input.key,
            owner: input.owner,
            course: input.course,
            pending: true,
            item: {
              id: "confidence:" + input.questionId,
              kind: "note",
              title: "Dashboard confidence question",
              body: "Unsure",
              confidence: input.confidence,
              objectiveIds: qBase.objectiveIds,
              updatedAt: Date.now(),
              ...(input.deleted ? { deleted: true } : {}),
            },
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.arm();
        }, reject);
      });

    // Another course/owner confidence rows must not leak into this course's queue.
    await putConfidence({
      key: JSON.stringify(["guest", "pharmacy-practice-iii", "confidence:" + qBase.id]),
      owner: "guest",
      course: "pharmacy-practice-iii",
      questionId: qBase.id,
      confidence: 1,
    });
    await putConfidence({
      key: JSON.stringify(["user-1", course.id, "confidence:" + qBase.id]),
      owner: "user-1",
      course: course.id,
      questionId: qBase.id,
      confidence: 1,
    });
    const before = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.equal(
      before.review.some((row) => row.question.id === qBase.id && row.unsure),
      false,
      "confidence rows from another course or owner do not enter guest review queue",
    );

    await putConfidence({
      key: JSON.stringify(["guest", course.id, "confidence:" + qBase.id]),
      owner: "guest",
      course: course.id,
      questionId: qBase.id,
      confidence: 1,
    });
    const unsureDashboard = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    const unsureRow = unsureDashboard.review.find((row) => row.question.id === qBase.id);
    assert.ok(unsureRow, "guestDashboard includes a clean question rated Unsure from finals-study-v1");
    assert.equal(unsureRow.unsure, true);
    assert.equal(unsureRow.missed, false);
    assert.equal(unsureRow.flagged, false);

    await putConfidence({
      key: JSON.stringify(["guest", course.id, "confidence:" + qBase.id]),
      owner: "guest",
      course: course.id,
      questionId: qBase.id,
      confidence: 1,
      deleted: true,
    });
    const afterDelete = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.equal(
      afterDelete.review.some((row) => row.question.id === qBase.id && row.unsure),
      false,
      "deleted guest confidence entries are excluded from guestDashboard unsureIds",
    );

    // Qbank pool filters, multi-topic selection, count presets, and timed mode parity for guests
    const pkTopics = [...new Set(course.data.objectives.map(({ topic }) => topic))].filter(
      (topic) => selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, topic, []).length > 0,
    );
    assert.ok(pkTopics.length >= 2, "PK has at least two drillable topics");
    const [pkTopicA, pkTopicB] = pkTopics;
    const pkTopicObjIds = new Set(
      course.data.objectives.filter(({ topic }) => topic === pkTopicA || topic === pkTopicB).map(({ id }) => id),
    );
    const guestMulti = selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, "mixed", [], {
      pool: "all",
      topics: [pkTopicA, pkTopicB],
      count: 20,
    });
    assert.ok(guestMulti.length > 0 && guestMulti.length <= 20, "guest multi-topic drill honors count");
    assert.ok(
      guestMulti.every((q) => q.objectiveIds.some((id) => pkTopicObjIds.has(id))),
      "guest multi-topic drill returns questions exclusively from selected topics",
    );

    const [qUnseen, qMissed, qFlagged] = all.slice(0, 3);
    const guestProgress = new Map([
      [qMissed.id, { answered: true, missed: true, flagged: false }],
      [qFlagged.id, { answered: true, missed: false, flagged: true }],
    ]);
    assert.deepEqual(
      selectGuestDrillQuestions({}, [qUnseen, qMissed, qFlagged], course.data.objectives, "mixed", [], {
        pool: "unused",
        progress: guestProgress,
      }).map(({ id }) => id),
      [qUnseen.id],
      "guest Unused pool excludes answered items",
    );
    assert.deepEqual(
      selectGuestDrillQuestions({}, [qUnseen, qMissed, qFlagged], course.data.objectives, "mixed", [], {
        pool: "incorrect",
        progress: guestProgress,
      }).map(({ id }) => id),
      [qMissed.id],
      "guest Incorrect pool matches missed items",
    );
    assert.deepEqual(
      selectGuestDrillQuestions({}, [qUnseen, qMissed, qFlagged], course.data.objectives, "mixed", [], {
        pool: "flagged",
        progress: guestProgress,
      }).map(({ id }) => id),
      [qFlagged.id],
      "guest Flagged pool matches flagged items",
    );
    assert.deepEqual(
      selectGuestDrillQuestions({}, [qFlagged, qMissed, qUnseen], course.data.objectives, "mixed", [], {
        pool: "all",
        progress: guestProgress,
      }).map(({ id }) => id),
      [qUnseen.id, qMissed.id, qFlagged.id],
      "guest drill ranking orders unanswered before missed before correct, matching signed-in ranking",
    );
    const guestPoolItems = guestDrillPoolItems([qUnseen, qMissed, qFlagged], [], guestProgress);
    assert.equal(guestPoolItems.length, 3);
    assert.equal(guestPoolItems.filter((item) => !item.answered).length, 1);

    const timedGuestDrill = await startGuestDrill(
      course.id,
      "Incorrect drill · 2 topics",
      [qMissed],
      "catalog",
      { mode: "exam", minutes: 30 },
    );
    assert.equal(timedGuestDrill.mode, "exam", "timed guest drill stores exam mode");
    assert.ok(
      timedGuestDrill.deadline !== null && timedGuestDrill.deadline > Date.now(),
      "timed guest drill sets a non-null future deadline",
    );
  } finally {
    restoreIndexedDB();
  }
}

// 17. Guest catalog and review drill reconciliation via drill-pool bank revisions.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const php = findCourse("public-health-policy");
    assert.ok(php, "Public Health Policy course exists");
    const phpQ11 = php.data.exams.V1?.find((q) => q.id === "php-v1-q11");
    assert.ok(phpQ11, "php-v1-q11 exists in Public Health Policy");
    assert.equal(phpQ11.answer, "C", "php-v1-q11 repaired answer is C");

    // Stale cached snapshot before repair (e.g. old answer "B", renumbered to 2 inside a drill)
    const stalePhpQ11: Question = { ...phpQ11, number: 2, answer: "B", rationale: "Old rationale" };
    const repairedPhpQ11: Question = { ...phpQ11, number: 11, answer: "C", rationale: "Repaired rationale" };
    const calcQ: Question = {
      ...calculations[0]!,
      id: "calc-mixed-1",
      number: 1,
      calculationSource: { templateId: "pk-half-life", inputs: { ke: 0.1 } },
    };
    const aiQ: Question = {
      id: "ai-custom-99",
      number: 3,
      stem: "AI generated question",
      options: ["A", "B", "C", "D"],
      answer: "A",
      rationale: "AI rationale",
      objectiveIds: phpQ11.objectiveIds,
      sources: [],
    };

    // Pure unit check on reconcileGuestDrill: preserves question.number, leaves calculationSource & AI untouched.
    const mixedDraft: GuestRecord = {
      id: "unit-mixed-review",
      course: php.id,
      version: null,
      kind: "drill",
      title: "Review drill",
      mode: "study",
      createdAt: 1000,
      updatedAt: 2000,
      deadline: null,
      submittedAt: 2000,
      answers: { [calcQ.id]: { [calcQ.fields![0]!.id]: calcQ.fields![0]!.expected }, [stalePhpQ11.id]: "C", [aiQ.id]: "A" },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [calcQ, stalePhpQ11, aiQ],
      bankRevision: "old-drill-rev",
    };
    // Even if pool hypothetically contained a colliding calc ID, calculationSource is never overwritten.
    const reconciledMixed = reconcileGuestDrill(mixedDraft, [repairedPhpQ11, { ...calcQ, stem: "SHOULD NOT OVERWRITE" }]);
    assert.equal(reconciledMixed.questions[0]!.stem, calcQ.stem, "calculationSource item in mixed review drill is untouched");
    assert.equal(reconciledMixed.questions[1]!.answer, "C", "catalog item in mixed review drill is updated to repaired answer C");
    assert.equal(reconciledMixed.questions[1]!.number, 2, "reconcileGuestDrill preserves the drill question's number");
    assert.equal(reconciledMixed.questions[2]!.stem, aiQ.stem, "unmatched AI question in mixed review drill is untouched");

    // Pure calculation drill is untouched by reconcileGuestDrill.
    const pureCalc: GuestRecord = {
      id: "pure-calc-drill",
      course: php.id,
      version: null,
      kind: "drill",
      drillType: "calculation",
      title: "Calculation drill",
      mode: "study",
      createdAt: 1000,
      updatedAt: 2000,
      deadline: null,
      submittedAt: 2000,
      answers: { [stalePhpQ11.id]: "B" },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [stalePhpQ11],
    };
    assert.equal(reconcileGuestDrill(pureCalc, [repairedPhpQ11]), pureCalc, "pure calculation drill is excluded from reconciliation");

    // End-to-end IndexedDB test: guestDashboard, getGuestAttempt, verifyGuestAttempt, guestCourseReadiness, steady-state 0 fetches.
    const catalogDrill: GuestRecord = {
      id: "stale-catalog-drill",
      course: php.id,
      version: null,
      kind: "drill",
      drillType: "catalog",
      title: "Quick drill · Mixed practice",
      mode: "study",
      createdAt: 1000,
      updatedAt: 3000,
      deadline: null,
      submittedAt: 3000,
      answers: { [stalePhpQ11.id]: "C" },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [{ ...stalePhpQ11, number: 1 }],
      bankRevision: "old-drill-rev",
    };
    const reviewDrillForGet: GuestRecord = {
      ...mixedDraft,
      id: "stale-review-for-get",
      updatedAt: 2500,
      submittedAt: 2500,
    };
    const drillForVerify: GuestRecord = {
      ...catalogDrill,
      id: "stale-drill-for-verify",
      updatedAt: 2100,
      submittedAt: 2100,
    };

    const seedBanks = { revisions: null, load: async () => { throw new Error("unused"); } };
    await guestDashboard(php.id, php.data.objectives, seedBanks);
    await putRaw(fake, "attempts", [catalogDrill, reviewDrillForGet, drillForVerify, pureCalc] as unknown as Record<string, unknown>[]);

    let drillLoads = 0;
    const liveBanks = {
      revisions: { drills: "repaired-drill-rev" },
      load: async () => { throw new Error("preset load not expected for drills"); },
      loadDrills: async () => {
        drillLoads += 1;
        return { revision: "repaired-drill-rev", questions: [repairedPhpQ11] };
      },
    };

    // 1) verifyGuestAttempt reconciles stale drill directly.
    const verified = await verifyGuestAttempt(php.id, drillForVerify.id, php.data.objectives, liveBanks);
    assert.ok(verified, "verifyGuestAttempt returns reconciled drill");
    assert.equal(verified.score, 1, "verifyGuestAttempt grades repaired php-v1-q11 answer C as correct (1/1)");
    assert.equal(verified.feedback["php-v1-q11"]?.correct, true);
    assert.equal(verified.feedback["php-v1-q11"]?.answer, "C");
    assert.equal(drillLoads, 1, "verifyGuestAttempt loaded drill pool once");

    // 2) verifyGuestAttempt skips pure calculation drill without calling loadDrills.
    const verifiedCalc = await verifyGuestAttempt(php.id, pureCalc.id, php.data.objectives, liveBanks);
    assert.ok(verifiedCalc, "verifyGuestAttempt returns pure calculation drill unchanged");
    assert.equal(drillLoads, 1, "pure calculation drill does not trigger loadDrills");

    // 3) getGuestAttempt reconciles stale mixed review drill and preserves calc + AI + question numbering.
    const loadedReview = await getGuestAttempt(php.id, reviewDrillForGet.id, php.data.objectives, liveBanks);
    assert.ok(loadedReview, "getGuestAttempt returns reconciled mixed review drill");
    assert.equal(loadedReview.score, 3, "reconciled mixed review drill grades all 3 items (calc + repaired php-v1-q11 + AI) as correct");
    assert.equal(loadedReview.questions[1]!.number, 2, "reconciled review drill preserves question number");
    assert.equal(loadedReview.feedback["php-v1-q11"]?.correct, true);
    assert.equal(drillLoads, 2, "getGuestAttempt loaded drill pool once for stale review drill");

    // 4) guestDashboard reconciles remaining stale catalog drill and updates readiness projection immediately.
    const dash = await guestDashboard(php.id, php.data.objectives, liveBanks);
    assert.equal(dash.staleCount, 0, "reconciled drills have 0 staleCount");
    const catSummary = dash.attempts.find((a) => a.id === catalogDrill.id);
    assert.equal(catSummary?.score, 1, "guestDashboard grades reconciled catalog drill php-v1-q11 as 1/1");
    assert.equal(drillLoads, 3, "guestDashboard only loaded drill pool for the remaining stale catalog drill");

    // Readiness projection was synced by persistBank so latestPercent reflects repaired 100% score immediately.
    const readiness = await guestCourseReadiness([php.id]);
    assert.equal(readiness[php.id]?.latestPercent, 100, "syncReadiness updated local readiness projection to 100% immediately");

    // 5) Steady-state guestDashboard load makes ZERO loadDrills calls when bankRevision matches.
    const steadyDash = await guestDashboard(php.id, php.data.objectives, liveBanks);
    assert.equal(steadyDash.staleCount, 0);
    assert.equal(drillLoads, 3, "steady-state guestDashboard performs zero ?pool=drills fetches when bankRevision matches");

    // 6) startGuestDrill stores bankRevision for catalog drills and omits it for calculation drills.
    const startedCatalog = await startGuestDrill(php.id, "Fresh catalog drill", [repairedPhpQ11], "catalog", { bankRevision: "repaired-drill-rev" });
    const startedCalc = await startGuestDrill(php.id, "Fresh calc drill", [calcQ], "calculation", { bankRevision: "repaired-drill-rev" });
    const postStartDash = await guestDashboard(php.id, php.data.objectives, liveBanks);
    assert.ok(postStartDash.attempts.some((a) => a.id === startedCatalog.id));
    assert.ok(postStartDash.attempts.some((a) => a.id === startedCalc.id));
    assert.equal(drillLoads, 3, "newly started catalog drill with current bankRevision triggers zero ?pool=drills fetches");
  } finally {
    restoreIndexedDB();
  }
}

// 18. Auto-finalize expired guest attempts on guestDashboard load (premade + AI),
//     grace window, single-transaction batching, concurrent tab safety, stale premade deferral,
//     and Time ended / stale expired UI helpers.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const premadeQuestions = course.data.exams.V1!;
    assert.ok(premadeQuestions.length >= 2, "PK V1 exam has questions");
    const premadeQ1 = premadeQuestions.find((item) => Boolean(item.answer) && item.objectiveIds.length > 0)!;
    const premadeWrong = premadeQ1.answer === "A" ? "B" : "A";
    const aiQ1 = all.find((item) => Boolean(item.answer) && item.id !== premadeQ1.id && item.objectiveIds.length > 0)!;
    const aiWrong = aiQ1.answer === "A" ? "B" : "A";
    const otherQ = all.find((item) => Boolean(item.answer) && item.id !== premadeQ1.id && item.id !== aiQ1.id)!;

    const now = Date.now();
    const expiredDeadline = now - 10_000;
    const withinGraceDeadline = now - 500;
    const v1Revision = "rev-v1-current";
    const validBanks = {
      revisions: { V1: v1Revision },
      load: async () => ({ version: "V1", revision: v1Revision, questions: premadeQuestions }),
    };

    // Seed a prior submitted attempt + unflagged review overrides so we verify override cleanup.
    await guestDashboard(course.id, course.data.objectives, validBanks);
    const priorRecord: GuestRecord = {
      id: "prior-submitted-for-flags",
      course: course.id,
      version: null,
      kind: "drill",
      title: "Prior drill",
      mode: "study",
      createdAt: now - 120_000,
      updatedAt: now - 100_000,
      deadline: null,
      submittedAt: now - 100_000,
      answers: { [premadeQ1.id]: premadeQ1.answer!, [otherQ.id]: otherQ.answer! },
      flags: [premadeQ1.id, otherQ.id],
      checked: [premadeQ1.id, otherQ.id],
      cursor: 0,
      questions: [premadeQ1, otherQ],
    };
    await putRaw(fake, "attempts", [priorRecord as unknown as Record<string, unknown>]);
    await updateGuestAttempt(course.id, priorRecord.id, { qid: premadeQ1.id, flagged: false }, course.data.objectives);
    await updateGuestAttempt(course.id, priorRecord.id, { qid: otherQ.id, flagged: false }, course.data.objectives);

    const expiredPremade: GuestRecord = {
      id: "expired-premade-attempt",
      course: course.id,
      version: "V1",
      kind: "premade",
      title: "Practice exam V1",
      mode: "exam",
      createdAt: now - 60_000,
      updatedAt: now - 20_000,
      deadline: expiredDeadline,
      submittedAt: null,
      answers: { [premadeQ1.id]: premadeWrong },
      flags: [premadeQ1.id],
      checked: [],
      cursor: 0,
      questions: premadeQuestions,
      bankRevision: v1Revision,
    };
    const expiredAI: GuestRecord = {
      id: "expired-ai-attempt",
      course: course.id,
      version: null,
      kind: "ai",
      guestAIId: "guest-ai-expired-1",
      title: "Timed AI Exam",
      mode: "exam",
      createdAt: now - 50_000,
      updatedAt: now - 15_000,
      deadline: expiredDeadline,
      submittedAt: null,
      answers: { [aiQ1.id]: aiWrong },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [aiQ1],
    };
    const graceAttempt: GuestRecord = {
      id: "within-grace-attempt",
      course: course.id,
      version: null,
      kind: "ai",
      guestAIId: "guest-ai-grace-1",
      title: "Grace Period AI Exam",
      mode: "exam",
      createdAt: now - 40_000,
      updatedAt: now - 1_000,
      deadline: withinGraceDeadline,
      submittedAt: null,
      answers: { [otherQ.id]: otherQ.answer! },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [otherQ],
    };
    await putRaw(fake, "attempts", [
      expiredPremade as unknown as Record<string, unknown>,
      expiredAI as unknown as Record<string, unknown>,
      graceAttempt as unknown as Record<string, unknown>,
    ]);

    fake.resetOpenCounts();
    const beforeFinalize = Date.now();
    const dash = await guestDashboard(course.id, course.data.objectives, validBanks);
    const afterFinalize = Date.now();
    const openCounts = fake.getOpenCounts();
    // 1 open for getAll(course) + 1 for readReviewFlags + 1 single batched open for finalizeExpiredGuestAttempts
    assert.equal(
      openCounts.byDb["p2-finals-guest-v1"],
      3,
      "guestDashboard batches multiple expired attempt finalizations into a single IndexedDB transaction",
    );

    const premadeSummary = dash.attempts.find(({ id }) => id === expiredPremade.id);
    const aiSummary = dash.attempts.find(({ id }) => id === expiredAI.id);
    const graceSummary = dash.attempts.find(({ id }) => id === graceAttempt.id);
    assert.ok(premadeSummary && premadeSummary.submittedAt !== null, "expired premade attempt is finalized on dashboard load");
    assert.ok(
      premadeSummary.submittedAt! >= beforeFinalize && premadeSummary.submittedAt! <= afterFinalize,
      "finalized premade submittedAt is persisted at current timestamp",
    );
    assert.equal(premadeSummary.updatedAt, premadeSummary.submittedAt, "finalized premade updatedAt matches submittedAt");
    assert.ok(aiSummary && aiSummary.submittedAt !== null, "expired AI attempt is finalized on dashboard load");
    assert.equal(graceSummary?.submittedAt, null, "attempt inside writtenSyncGraceMs is not finalized prematurely");

    // Persisted in IndexedDB attempts and guest-readiness stores
    const db = fake.databases.get("p2-finals-guest-v1")!;
    const storedPremade = db.stores.get("attempts")!.data.get(expiredPremade.id) as unknown as GuestRecord;
    const storedAI = db.stores.get("attempts")!.data.get(expiredAI.id) as unknown as GuestRecord;
    const storedGrace = db.stores.get("attempts")!.data.get(graceAttempt.id) as unknown as GuestRecord;
    assert.equal(storedPremade.submittedAt, premadeSummary.submittedAt, "premade submittedAt persisted to IndexedDB");
    assert.equal(storedAI.submittedAt, aiSummary.submittedAt, "AI submittedAt persisted to IndexedDB");
    assert.equal(storedGrace.submittedAt, null, "grace-window attempt remains unsubmitted in IndexedDB");
    assert.ok(db.stores.get("guest-readiness")!.data.has(expiredPremade.id), "readiness projection written for finalized premade attempt");
    assert.ok(db.stores.get("guest-readiness")!.data.has(expiredAI.id), "readiness projection written for finalized AI attempt");

    // Conflicting unflagged override cleared for premadeQ1, unrelated unflagged override kept for otherQ
    const flagStore = db.stores.get("guest-review-flags")!;
    assert.equal(
      flagStore.data.has(`${course.id}\u0000${premadeQ1.id}`),
      false,
      "conflicting unflagged review override is cleared when expired attempt with flag is finalized",
    );
    assert.equal(
      flagStore.data.has(`${course.id}\u0000${otherQ.id}`),
      true,
      "unrelated unflagged review override is preserved",
    );

    // Same-load review queue, objective coverage, tutor contexts, and readiness include finalized attempts
    const premadeReviewRow = dash.review.find(({ question }) => question.id === premadeQ1.id);
    const aiReviewRow = dash.review.find(({ question }) => question.id === aiQ1.id);
    assert.ok(premadeReviewRow && premadeReviewRow.missed && premadeReviewRow.flagged, "finalized premade missed+flagged question enters review queue on same load");
    assert.ok(aiReviewRow && aiReviewRow.missed, "finalized AI missed question enters review queue on same load");
    assert.ok(
      dash.coverage.some(({ id, answered }) => id === aiQ1.objectiveIds[0] && answered >= 1),
      "objective coverage includes finalized expired AI attempt on same load",
    );
    assert.ok(
      dash.contexts.some(({ id, submittedAt }) => id === expiredAI.id && submittedAt !== null),
      "tutor contexts include finalized expired attempt on same load",
    );
    const readiness = await guestCourseReadiness([course.id]);
    assert.ok(readiness[course.id] && readiness[course.id]!.due >= 2, "guestCourseReadiness reflects finalized expired attempts");

    // AI card summary and retry drill (startGuestReview) work immediately
    const aiCardState = summarizeGuestAIAttempts(dash.attempts, "guest-ai-expired-1");
    assert.equal(aiCardState.openAttemptId, undefined, "finalized AI exam has no openAttemptId");
    assert.equal(aiCardState.latestSubmittedAttemptId, expiredAI.id, "finalized AI exam exposes latestSubmittedAttemptId for View result / Retake");
    const retryDrill = await startGuestReview(course.id, [{ attemptId: expiredAI.id }], validBanks);
    assert.equal(retryDrill.total, 1, "startGuestReview builds retry drill from finalized expired attempt");

    // latestExpiredGuestAttempt helper matches signed-in Time ended banner semantics
    const expiredBanner = latestExpiredGuestAttempt(dash.attempts);
    assert.ok(
      expiredBanner && (expiredBanner.id === expiredPremade.id || expiredBanner.id === expiredAI.id),
      "latestExpiredGuestAttempt returns latest expired submitted attempt",
    );
    const onTimeSubmitted: GuestAttemptSummary = {
      ...aiSummary,
      id: "newer-on-time",
      deadline: afterFinalize + 60_000,
      submittedAt: afterFinalize + 1_000,
      updatedAt: afterFinalize + 1_000,
    };
    assert.equal(
      latestExpiredGuestAttempt([...dash.attempts, onTimeSubmitted]),
      undefined,
      "latestExpiredGuestAttempt clears Time ended banner when a newer non-expired attempt is submitted",
    );
    assert.equal(
      latestExpiredGuestAttempt([onTimeSubmitted]),
      undefined,
      "latestExpiredGuestAttempt ignores attempts submitted before their deadline",
    );

    // Concurrent tab safety: record submitted or deleted by another tab before the write transaction
    const concurrentSubmitted: GuestRecord = {
      id: "concurrent-submitted",
      course: course.id,
      version: "V1",
      kind: "premade",
      title: "Practice exam V1",
      mode: "exam",
      createdAt: now - 70_000,
      updatedAt: now - 30_000,
      deadline: expiredDeadline,
      submittedAt: null,
      answers: {},
      flags: [],
      checked: [],
      cursor: 0,
      questions: premadeQuestions,
      bankRevision: v1Revision,
    };
    const concurrentDeleted: GuestRecord = {
      ...concurrentSubmitted,
      id: "concurrent-deleted",
    };
    const refreshTrigger: GuestRecord = {
      id: "concurrent-refresh-trigger",
      course: course.id,
      version: "V1",
      kind: "premade",
      title: "Practice exam V1",
      mode: "exam",
      createdAt: now - 80_000,
      updatedAt: now - 40_000,
      deadline: null,
      submittedAt: now - 40_000,
      answers: {},
      flags: [],
      checked: [],
      cursor: 0,
      questions: premadeQuestions,
      bankRevision: "old-rev-trigger-load",
    };
    await putRaw(fake, "attempts", [
      concurrentSubmitted as unknown as Record<string, unknown>,
      concurrentDeleted as unknown as Record<string, unknown>,
      refreshTrigger as unknown as Record<string, unknown>,
    ]);
    const otherTabSubmittedAt = now - 5_000;
    const racingBanks = {
      revisions: { V1: v1Revision },
      load: async () => {
        // Simulate another tab submitting one expired attempt and deleting the other while dashboard is reconciling.
        const attemptsData = db.stores.get("attempts")!.data;
        const currentSub = attemptsData.get(concurrentSubmitted.id) as unknown as GuestRecord;
        attemptsData.set(concurrentSubmitted.id, {
          ...currentSub,
          answers: { [premadeQ1.id]: premadeQ1.answer! },
          submittedAt: otherTabSubmittedAt,
          updatedAt: otherTabSubmittedAt,
        } as unknown as Record<string, unknown>);
        attemptsData.delete(concurrentDeleted.id);
        return { version: "V1", revision: v1Revision, questions: premadeQuestions };
      },
    };
    const raceDash = await guestDashboard(course.id, course.data.objectives, racingBanks);
    const racedSub = raceDash.attempts.find(({ id }) => id === concurrentSubmitted.id);
    assert.equal(racedSub?.submittedAt, otherTabSubmittedAt, "auto-finalization does not overwrite an attempt already submitted by another tab");
    assert.equal(
      raceDash.attempts.some(({ id }) => id === concurrentDeleted.id),
      false,
      "auto-finalization skips and omits an attempt deleted by another tab",
    );

    // Stale premade deferral when question bank revisions are unavailable
    const staleExpiredRecord: GuestRecord = {
      id: "stale-expired-premade",
      course: course.id,
      version: "V1",
      kind: "premade",
      title: "Practice exam V1",
      mode: "exam",
      createdAt: now - 90_000,
      updatedAt: now - 25_000,
      deadline: expiredDeadline,
      submittedAt: null,
      answers: { [premadeQ1.id]: premadeWrong },
      flags: [],
      checked: [],
      cursor: 0,
      questions: premadeQuestions,
      bankRevision: "stale-rev",
    };
    await putRaw(fake, "attempts", [staleExpiredRecord as unknown as Record<string, unknown>]);
    const unavailableBanks = { revisions: null, load: async () => { throw new Error("offline"); } };
    const staleDash = await guestDashboard(course.id, course.data.objectives, unavailableBanks);
    const staleSummary = staleDash.attempts.find(({ id }) => id === staleExpiredRecord.id);
    assert.ok(staleSummary, "stale expired premade attempt remains visible in dashboard attempts");
    assert.equal(staleSummary.submittedAt, null, "stale expired premade attempt is not finalized while revisions are unavailable");
    assert.equal(staleSummary.needsRefresh, true, "stale expired premade attempt stays flagged for refresh");
    assert.ok(staleDash.staleCount >= 1, "stale expired premade attempt increments staleCount");
    const persistedStale = db.stores.get("attempts")!.data.get(staleExpiredRecord.id) as unknown as GuestRecord;
    assert.equal(persistedStale.submittedAt, null, "stale expired premade attempt stays unsubmitted in IndexedDB");
    const staleBanner = latestStaleExpiredGuestAttempt(staleDash.attempts, Date.now());
    assert.equal(staleBanner?.id, staleExpiredRecord.id, "latestStaleExpiredGuestAttempt surfaces stale expired premade attempt for retry notice");

    // Post-deadline edit lock & 2s written finalSync grace window for both online and offline guest attempts
    const writtenQuestion = Object.values(course.data.exams).flat().find((q) => q.fields?.length);
    assert.ok(writtenQuestion, "PK course has a written question for finalSync grace verification");
    const mcqQuestion = premadeQ1;
    const graceDeadlineNow = Date.now() - 1_000;
    const onlineGraceRecord: GuestRecord = {
      id: "online-grace-guard",
      course: course.id,
      version: "V1",
      kind: "premade",
      title: "Practice exam V1",
      mode: "study",
      createdAt: graceDeadlineNow - 60_000,
      updatedAt: graceDeadlineNow - 5_000,
      deadline: graceDeadlineNow,
      submittedAt: null,
      answers: { [mcqQuestion.id]: mcqQuestion.answer! },
      flags: [],
      checked: [],
      cursor: 0,
      questions: [mcqQuestion, writtenQuestion],
      bankRevision: v1Revision,
    };
    const offlineGraceRecord: GuestRecord = {
      ...onlineGraceRecord,
      id: "offline-grace-guard",
    };
    await putRaw(fake, "attempts", [
      onlineGraceRecord as unknown as Record<string, unknown>,
      offlineGraceRecord as unknown as Record<string, unknown>,
    ]);

    // 1. Online guest (gradingDeferred = false) inside 2s grace rejects MCQ, flag, check, cursor, and non-written finalSync edits
    const rejectedMcq = await updateGuestAttempt(
      course.id,
      onlineGraceRecord.id,
      { qid: mcqQuestion.id, answer: premadeWrong },
      course.data.objectives,
      false,
    );
    assert.equal(rejectedMcq?.answers[mcqQuestion.id], mcqQuestion.answer, "online post-deadline rejects MCQ answer edit");
    assert.equal(rejectedMcq?.submittedAt, null, "online post-deadline rejection inside 2s grace does not auto-submit early");

    const rejectedFlag = await updateGuestAttempt(
      course.id,
      onlineGraceRecord.id,
      { qid: mcqQuestion.id, flagged: true },
      course.data.objectives,
      false,
    );
    assert.deepEqual(rejectedFlag?.flags, [], "online post-deadline rejects flag edit");
    assert.equal(rejectedFlag?.submittedAt, null);

    const rejectedCheck = await updateGuestAttempt(
      course.id,
      onlineGraceRecord.id,
      { qid: mcqQuestion.id, check: true },
      course.data.objectives,
      false,
    );
    assert.deepEqual(rejectedCheck?.feedback, {}, "online post-deadline rejects study-mode check");
    assert.deepEqual(
      (db.stores.get("attempts")!.data.get(onlineGraceRecord.id) as unknown as GuestRecord).checked,
      [],
      "online post-deadline leaves stored checked list empty",
    );

    const rejectedCursor = await updateGuestAttempt(
      course.id,
      onlineGraceRecord.id,
      { cursor: 1 },
      course.data.objectives,
      false,
    );
    assert.equal(rejectedCursor?.cursor, 0, "online post-deadline rejects cursor edit");

    const rejectedMcqFinalSync = await updateGuestAttempt(
      course.id,
      onlineGraceRecord.id,
      { qid: mcqQuestion.id, answer: { bogus: "A" }, finalSync: true },
      course.data.objectives,
      false,
    );
    assert.equal(rejectedMcqFinalSync?.answers[mcqQuestion.id], mcqQuestion.answer, "finalSync rejects non-written MCQ question");

    // 2. Valid written finalSync inside 2s grace saves answer WITHOUT setting submittedAt (both online and offline)
    const writtenDraft = Object.fromEntries(writtenQuestion.fields!.map((field) => [field.id, "42"]));
    const savedOnlineGrace = await updateGuestAttempt(
      course.id,
      onlineGraceRecord.id,
      { qid: writtenQuestion.id, answer: writtenDraft, finalSync: true },
      course.data.objectives,
      false,
    );
    assert.deepEqual(savedOnlineGrace?.answers[writtenQuestion.id], writtenDraft, "online written finalSync inside 2s grace saves answer");
    assert.equal(savedOnlineGrace?.submittedAt, null, "online written finalSync inside 2s grace does not set submittedAt");

    const savedOfflineGrace = await updateGuestAttempt(
      course.id,
      offlineGraceRecord.id,
      { qid: writtenQuestion.id, answer: writtenDraft, finalSync: true },
      course.data.objectives,
      true,
    );
    assert.deepEqual(savedOfflineGrace?.answers[writtenQuestion.id], writtenDraft, "offline written finalSync inside 2s grace saves answer");
    assert.equal(savedOfflineGrace?.submittedAt, null, "offline written finalSync inside 2s grace does not set submittedAt");

    // 3. getGuestAttempt 1s after deadline returns unsubmitted attempt
    const loadedDuringGrace = await getGuestAttempt(course.id, onlineGraceRecord.id, course.data.objectives, validBanks);
    assert.equal(loadedDuringGrace?.submittedAt, null, "getGuestAttempt 1s after deadline preserves unsubmitted state");
    assert.deepEqual(loadedDuringGrace?.answers[writtenQuestion.id], writtenDraft, "getGuestAttempt returns saved finalSync written answer");

    // 4. After 2s grace elapses, late finalSync is rejected and online attempt auto-submits while offline stays deferred
    const expiredGraceNow = Date.now() - 3_000;
    const onlineCurrent = db.stores.get("attempts")!.data.get(onlineGraceRecord.id) as unknown as GuestRecord;
    const offlineCurrent = db.stores.get("attempts")!.data.get(offlineGraceRecord.id) as unknown as GuestRecord;
    db.stores.get("attempts")!.data.set(onlineGraceRecord.id, { ...onlineCurrent, deadline: expiredGraceNow } as unknown as Record<string, unknown>);
    db.stores.get("attempts")!.data.set(offlineGraceRecord.id, { ...offlineCurrent, deadline: expiredGraceNow } as unknown as Record<string, unknown>);

    const lateDraft = Object.fromEntries(writtenQuestion.fields!.map((field) => [field.id, "99"]));
    const expiredOnline = await updateGuestAttempt(
      course.id,
      onlineGraceRecord.id,
      { qid: writtenQuestion.id, answer: lateDraft, finalSync: true },
      course.data.objectives,
      false,
    );
    assert.deepEqual(expiredOnline?.answers[writtenQuestion.id], writtenDraft, "late finalSync after 2s grace does not overwrite written answer");
    assert.notEqual(expiredOnline?.submittedAt, null, "online updateGuestAttempt after 2s grace auto-submits");

    const expiredOffline = await updateGuestAttempt(
      course.id,
      offlineGraceRecord.id,
      { qid: writtenQuestion.id, answer: lateDraft, finalSync: true },
      course.data.objectives,
      true,
    );
    assert.deepEqual(expiredOffline?.answers[writtenQuestion.id], writtenDraft, "offline late finalSync after 2s grace does not overwrite written answer");
    assert.equal(expiredOffline?.submittedAt, null, "offline updateGuestAttempt keeps gradingDeferred attempt unsubmitted");
  } finally {
    restoreIndexedDB();
  }

  // Verify GuestPractice.tsx renders Time ended banner, stale expired notice, and Retry history action
  const guestPracticeSource = readFileSync("components/finals/GuestPractice.tsx", "utf8");
  assert.match(guestPracticeSource, /latestExpiredGuestAttempt\(history\)/, "GuestPractice derives latest expired attempt");
  assert.match(guestPracticeSource, /<strong>Time ended<\/strong>/, "GuestPractice renders Time ended banner");
  assert.match(guestPracticeSource, /onClick=\{\(\) => viewGuestResult\(expired\.id\)\}>View results<\/button>/, "GuestPractice Time ended banner opens review results");
  assert.match(guestPracticeSource, /latestStaleExpiredGuestAttempt\(history, reviewClock\)/, "GuestPractice derives stale expired attempt");
  assert.match(guestPracticeSource, /Finalizing your results awaits answer key verification\./, "GuestPractice renders notice for stale expired premade attempts");
  assert.match(guestPracticeSource, /needsRetry \? "Retry" : entry\.submittedAt \? "Results" : "Resume"/, "GuestPractice ReviewHistory shows Retry for stale expired attempts");
}

console.log("Guest quick-drill and calculation checks passed.");
