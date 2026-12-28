import assert from "node:assert/strict";
import {
  applyUserPause,
  assertCalculationsSupported,
  assertShortenableDraft,
  buildSummaryCore,
  clientTabIdSchema,
  createInitialBuildState,
  customExamCapabilities,
  customFocusIdsSchema,
  customSettingsSchema,
  customTitleSchema,
  derivedExamTitle,
  deriveGuestBuildStatus,
  isCorpusReady,
  isRetryBlocked,
  resetPausedBuildState,
} from "../lib/finals/custom-exam-shared";
import type { BuildState } from "../lib/finals/custom-store";
import { providerAttemptLimit } from "../lib/finals/custom-types";
import type { CustomSettings } from "../lib/finals/custom-types";
import { isFinalsError } from "../lib/finals/errors";
import type { Question } from "../lib/finals/types";

const baseSettings: CustomSettings = {
  difficulty: "mixed",
  grounded: true,
  total: 4,
  multipleChoice: 3,
  calculations: 1,
  mode: "study",
  focus: { kind: "all" },
};

const mcQuestion: Question = {
  id: "q-mc-1",
  number: 1,
  stem: "Which receptor is blocked?",
  options: ["A", "B", "C", "D"],
  answer: "A",
  rationale: "Grounded rationale.",
  objectiveIds: ["L1-LO1"],
  sources: [],
};

const calcQuestion: Question = {
  id: "q-calc-1",
  number: 2,
  stem: "Calculate clearance.",
  options: [],
  fields: [{ id: "cl", label: "CL", unit: "L/h", expected: "5", decimals: 1 }],
  answerText: "5",
  rationale: "Grounded calculation.",
  objectiveIds: ["L1-LO5"],
  sources: [],
};

// 1. Shared Zod schemas
{
  assert.equal(customTitleSchema.parse("  Midterm Practice  "), "Midterm Practice");
  assert.equal(customTitleSchema.safeParse("   ").success, false);
  assert.equal(customTitleSchema.safeParse("a".repeat(81)).success, false);

  assert.deepEqual(customFocusIdsSchema.parse([" L1-LO1 "]), ["L1-LO1"]);
  assert.equal(customFocusIdsSchema.safeParse([]).success, false);

  const parsedSettings = customSettingsSchema.parse({
    total: 10,
    multipleChoice: 8,
    calculations: 2,
    mode: "exam",
    focus: { kind: "lectures", ids: ["L1"] },
  });
  assert.equal(parsedSettings.difficulty, "mixed");
  assert.equal(parsedSettings.grounded, true);
  assert.equal(customSettingsSchema.safeParse({ ...baseSettings, grounded: false }).success, false);

  assert.equal(clientTabIdSchema.parse(" tab_123-abc "), "tab_123-abc");
  assert.equal(clientTabIdSchema.parse(undefined), undefined);
  assert.equal(clientTabIdSchema.safeParse("bad tab id!").success, false);
}

// 2. Corpus readiness and GET capabilities
{
  let called = 0;
  const ready = await isCorpusReady(
    { course: "pharmacokinetics", customOnly: false, data: {} },
    async () => {
      called += 1;
      return false;
    },
  );
  assert.equal(ready, true, "short-circuits when !customOnly and !finalScope");
  assert.equal(called, 0, "does not invoke checkCorpusReady on short-circuit");

  const rejectedCaps = await customExamCapabilities(
    { course: "pharmacokinetics", customOnly: true, data: {} },
    async () => {
      throw new Error("network error");
    },
  );
  assert.equal(rejectedCaps.corpusReady, false);
  assert.equal(rejectedCaps.generationMode, "hybrid");
  assert.ok(rejectedCaps.calculationObjectives.includes("L1-LO5"));
  assert.ok(rejectedCaps.calculationTemplates.length > 0);

  const groundedCaps = await customExamCapabilities(
    { course: "pharmacokinetics", customOnly: false, data: { finalScope: { teaching: {} } } },
    async () => true,
  );
  assert.equal(groundedCaps.corpusReady, true);
  assert.equal(groundedCaps.generationMode, "grounded");
}

// 3. Create, shorten, and replace helpers
{
  assert.doesNotThrow(() => assertCalculationsSupported(false, baseSettings));
  assert.doesNotThrow(() =>
    assertCalculationsSupported(true, { ...baseSettings, calculations: 0, multipleChoice: 4 }),
  );
  assert.throws(
    () => assertCalculationsSupported(true, baseSettings),
    (error: unknown) =>
      isFinalsError(error) &&
      error.status === 400 &&
      error.message === "This course supports multiple-choice exams.",
  );

  const initial = createInitialBuildState(baseSettings, "No templates");
  assert.deepEqual(initial, {
    settings: baseSettings,
    questions: [],
    stalls: 0,
    issue: "No templates",
  });

  // Shorten guard checks
  assert.throws(
    () => assertShortenableDraft(initial),
    (error: unknown) =>
      isFinalsError(error) &&
      error.status === 409 &&
      error.message ===
        "Only an unfinished draft with generated questions can be kept as a partial exam.",
  );
  const partialState: BuildState = {
    ...initial,
    questions: [mcQuestion],
  };
  assert.doesNotThrow(() => assertShortenableDraft(partialState));
  assert.doesNotThrow(() => assertShortenableDraft(partialState, "paused"));
  assert.throws(
    () => assertShortenableDraft(partialState, "ready"),
    (error: unknown) => isFinalsError(error) && error.status === 409,
  );
  const fullState: BuildState = {
    ...initial,
    settings: { ...baseSettings, total: 1 },
    questions: [mcQuestion],
  };
  assert.throws(
    () => assertShortenableDraft(fullState),
    (error: unknown) => isFinalsError(error) && error.status === 409,
  );

  // Title truncation & suffixes
  const longTitle = "A".repeat(80);
  assert.equal(derivedExamTitle(longTitle, "replace"), `${"A".repeat(65)} · revised`);
  assert.equal(derivedExamTitle(longTitle, "shorten"), `${"A".repeat(65)} · verified partial`);
  assert.equal(derivedExamTitle("PK Review", "replace"), "PK Review · revised");
  assert.equal(derivedExamTitle("PK Review", "shorten"), "PK Review · verified partial");
}

// 4. Summary shaping & guest status parity
{
  const draftingState: BuildState = {
    settings: baseSettings,
    questions: [mcQuestion, calcQuestion],
    stalls: 0,
    issue: null,
    providerFailure: {
      kind: "provider-output",
      attempts: 2,
      lastKind: "provider-timeout",
      serviceCode: "output_limit",
    },
  };
  const draftingSummary = buildSummaryCore("Draft", draftingState);
  assert.equal(draftingSummary.stage, "drafting");
  assert.equal(draftingSummary.readyCount, 2);
  assert.equal(draftingSummary.calculationsReady, 1);
  assert.equal(draftingSummary.multipleChoiceReady, 1);
  assert.deepEqual(draftingSummary.providerProgress, {
    kind: "provider-output",
    stage: "builder",
    attempts: 2,
    limit: providerAttemptLimit,
    lastKind: "provider-timeout",
    serviceCode: "output_limit",
  });
  assert.equal(deriveGuestBuildStatus(draftingState), "building");

  const verifyingState: BuildState = {
    ...draftingState,
    pending: { items: [], evidence: [] },
    providerFailure: {
      kind: "provider-access",
      stage: "course-verification",
      attempts: 1,
      serviceCode: "other_code",
    },
  };
  const verifyingSummary = buildSummaryCore("Verifying", verifyingState);
  assert.equal(verifyingSummary.stage, "verifying");
  assert.equal("serviceCode" in (verifyingSummary.providerProgress ?? {}), false);

  const readyByFlag = buildSummaryCore("Ready", draftingState, true);
  assert.equal(readyByFlag.stage, "ready");

  const pausedState: BuildState = { ...draftingState, pause: { kind: "user" } };
  assert.equal(deriveGuestBuildStatus(pausedState), "paused");

  const readyState: BuildState = {
    ...draftingState,
    settings: { ...baseSettings, total: 2 },
  };
  assert.equal(deriveGuestBuildStatus(readyState), "ready");
  assert.equal(buildSummaryCore("Done", readyState).stage, "ready");

  const pausedAtTotalState: BuildState = {
    ...readyState,
    pause: { kind: "focus-changed" },
  };
  assert.equal(deriveGuestBuildStatus(pausedAtTotalState), "paused");
  assert.notEqual(buildSummaryCore("Paused at total", pausedAtTotalState).stage, "ready");

  const issueAtTotalState: BuildState = {
    ...readyState,
    issue: "The generated exam contains duplicate question IDs.",
  };
  assert.equal(deriveGuestBuildStatus(issueAtTotalState), "paused");
  assert.notEqual(buildSummaryCore("Issue at total", issueAtTotalState).stage, "ready");
}

// 5. Pause, resume, and retry-block helpers
{
  const now = 1_700_000_000_000;
  assert.equal(isRetryBlocked(undefined, now), false);
  assert.equal(isRetryBlocked({ kind: "user" }, now), false);
  assert.equal(isRetryBlocked({ kind: "daily-limit", retryAt: now + 60_000 }, now), false);
  assert.equal(isRetryBlocked({ kind: "provider-throttled", retryAt: now + 60_000 }, now), true);
  assert.equal(isRetryBlocked({ kind: "provider-throttled", retryAt: now }, now), false);
  assert.equal(isRetryBlocked({ kind: "provider-output", retryAt: now + 5_000 }, now), true);
  assert.equal(isRetryBlocked({ kind: "provider-output" }, now), false);

  const runningState: BuildState = {
    settings: baseSettings,
    questions: [mcQuestion],
    stalls: 3,
    issue: "Previous issue",
  };
  const paused = applyUserPause(runningState);
  assert.deepEqual(paused.pause, { kind: "user" });
  assert.equal(paused.issue, null);
  assert.equal(runningState.issue, "Previous issue", "applyUserPause does not mutate input");

  // Resume when !state.pause resets stalls = 0 and clears issue
  const resumedNoPause = resetPausedBuildState(runningState);
  assert.equal(resumedNoPause.stalls, 0, "resuming with !state.pause resets stalls to 0");
  assert.equal(resumedNoPause.issue, null);
  assert.equal("pause" in resumedNoPause, false);

  // Resume from evidence pause resets stalls and deletes evidence tracking fields
  const evidencePaused: BuildState = {
    settings: baseSettings,
    questions: [mcQuestion],
    stalls: 4,
    issue: "Evidence stall",
    pause: { kind: "evidence" },
    objectiveFailures: { "L1-LO1": 2 },
    objectiveCooldowns: ["L1-LO1"],
    unavailableProposalObjectives: ["L1-LO2"],
    failedProposalObjective: "L1-LO1",
    providerFailure: { kind: "provider-output", attempts: 2 },
  };
  const resumedEvidence = resetPausedBuildState(evidencePaused);
  assert.equal(resumedEvidence.stalls, 0);
  assert.equal(resumedEvidence.issue, null);
  assert.equal("pause" in resumedEvidence, false);
  assert.equal("objectiveFailures" in resumedEvidence, false);
  assert.equal("objectiveCooldowns" in resumedEvidence, false);
  assert.equal("unavailableProposalObjectives" in resumedEvidence, false);
  assert.equal("failedProposalObjective" in resumedEvidence, false);
  assert.equal(resumedEvidence.providerFailure?.attempts, 2, "evidence resume keeps providerFailure attempts");

  // Resume from provider pause resets providerFailure.attempts without resetting stalls or mutating input
  for (const kind of ["provider-output", "provider-access", "provider-timeout"] as const) {
    const providerPaused: BuildState = {
      settings: baseSettings,
      questions: [mcQuestion],
      stalls: 2,
      issue: "Provider error",
      pause: { kind, retryAt: now - 1000 },
      providerFailure: { kind, attempts: 4, stage: "course-proposal" },
    };
    const resumedProvider = resetPausedBuildState(providerPaused);
    assert.equal(resumedProvider.stalls, 2, `${kind} resume preserves stalls`);
    assert.equal(resumedProvider.providerFailure?.attempts, 0, `${kind} resume resets providerFailure.attempts`);
    assert.equal(providerPaused.providerFailure?.attempts, 4, `${kind} resume does not mutate input`);
    assert.equal(resumedProvider.issue, null);
    assert.equal("pause" in resumedProvider, false);
  }
}

console.log("verify-custom-exam-shared: ok");
