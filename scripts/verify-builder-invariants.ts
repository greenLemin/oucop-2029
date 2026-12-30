import assert from "node:assert/strict";
import { registerHooks } from "node:module";

type GuestStepStoreCalls = {
  claim: number;
  complete: number;
  release: Array<{ sessionId: string; buildId: string; stepId: string; leaseToken: string }>;
};

const guestStepCalls: GuestStepStoreCalls = {
  claim: 0,
  complete: 0,
  release: [],
};

(globalThis as unknown as { __verifyBuilderGuestSteps?: GuestStepStoreCalls }).__verifyBuilderGuestSteps = guestStepCalls;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export const env = {
              SUPABASE_URL: "https://supabase.test",
              SUPABASE_PUBLISHABLE_KEY: "pub-key",
              SUPABASE_SECRET_KEY: "secret-key",
              OU_LITELLM_BASE_URL: "https://litellm.test/v1",
              OU_LITELLM_API_KEY: "fixture-api-key",
              FINALS_LIVE_AI: "true",
              FINALS_GUEST_SIGNING_KEY: "test-guest-signing-key-32-bytes-minimum!!",
              GUIDED_LEARNING_TEXT_MODEL: "fixture-model",
            };`,
          ),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith("/app/account.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export async function getAccount() { return null; }
          export async function getApiAccount() { return null; }
          export async function getAccountStatus() { return { user: null, authUnavailable: false }; }
        `,
      };
    }
    if (url.endsWith("/lib/finals/ai-admission.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export async function admitProviderCall() { return { leaseId: "fixture-lease" }; }
          export async function releaseProviderCall() {}
          export async function admitGuestStepClaim() {}
          export async function admitRateScopes() { return []; }
          export function positiveLimit(raw, fallback) { return fallback; }
          export async function rateLimitDigest(value) { return value; }
        `,
      };
    }
    if (url.endsWith("/lib/finals/guest-step-store.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export async function claimGuestStep(input) {
            globalThis.__verifyBuilderGuestSteps.claim += 1;
            return { kind: "claimed", leaseToken: "lease-token-1", resultKey: "guest-ai-steps/test/" + input.stepId + ".json" };
          }
          export async function completeGuestStep() {
            globalThis.__verifyBuilderGuestSteps.complete += 1;
            return true;
          }
          export async function releaseGuestStep(input) {
            globalThis.__verifyBuilderGuestSteps.release.push(input);
          }
          export async function deleteGuestStepResults() {}
        `,
      };
    }
    if (url.endsWith("/lib/finals/corpus.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export async function generationCorpusReady() { return true; }
          export async function lecturePages() {
            return {
              revision: "fixture-rev",
              pages: [{
                id: "S1",
                text: "First-order elimination rate is proportional to plasma drug concentration and half-life remains constant across therapeutic doses.",
                source: { documentId: "l1-slides", page: 4, label: "L1 Slides · p. 4" },
              }],
            };
          }
          export async function retrieveEvidence() { return []; }
          export async function questionTeachingPages() { return []; }
          export async function verifyTeachingQuotes() { return []; }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { BuilderOutputError, parseSolvedItems } = await import("../lib/finals/builder-schemas");
const { advanceGuestBuild, builderBudget, runBuildStep } = await import("../lib/finals/custom-generator");
const { findCourse, loadQuestionBank } = await import("../lib/finals/catalog");
const { guestSession, signGuestBuild } = await import("../lib/finals/guest-ai");
const { POST: guestAiPost } = await import("../app/api/finals/[course]/guest-ai/route");
import type { BuildState } from "../lib/finals/custom-store";
import type { Question } from "../lib/finals/types";

function jsonCompletion(output: unknown) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_invariant_fixture",
      choices: [{ message: { content: JSON.stringify(output) }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const pkCourse = findCourse("pharmacokinetics");
assert.ok(pkCourse, "pharmacokinetics course must exist");
const pkBank = await loadQuestionBank(pkCourse.id, pkCourse.data);
assert.ok(pkBank.length > 0, "pharmacokinetics question bank must be non-empty");
const validObjectiveId = pkCourse.data.objectives[0]?.id;
assert.ok(validObjectiveId, "pharmacokinetics must have at least one objective");

const evidenceQuote =
  "First-order elimination rate is proportional to plasma drug concentration and half-life remains constant";

function makeMcQuestion(overrides: Partial<Question> = {}): Question {
  return {
    id: "custom-mc-" + crypto.randomUUID(),
    number: 1,
    stem: "Which pharmacokinetic property remains constant during first-order elimination across therapeutic plasma concentrations?",
    options: [
      "Elimination half-life",
      "Constant amount eliminated per hour",
      "Zero-order saturation rate",
      "Non-linear Michaelis-Menten clearance",
    ],
    answer: "A",
    rationale: "Grounded rationale.",
    objectiveIds: [validObjectiveId],
    sources: [{ documentId: "l1-slides", page: 4, label: "L1 Slides · p. 4" }],
    ...overrides,
  };
}

// 1. parseSolvedItems detailed mode & width enforcement
{
  const minimalSolved = {
    items: [{ i: 0, answer: "A", quote: evidenceQuote }],
  };
  // Non-detailed mode continues accepting minimal payload
  assert.equal(parseSolvedItems(minimalSolved, 1).length, 1);
  assert.equal(parseSolvedItems(minimalSolved, 1, false, 4).length, 1);

  // Detailed mode rejects missing reasoning, trap, or explanations
  assert.throws(
    () => parseSolvedItems(minimalSolved, 1, true, 4),
    (err: unknown) => err instanceof BuilderOutputError && err.code === "verification_item_shape",
    "detailed mode rejects missing rationale fields",
  );

  const validDetailed4 = {
    items: [
      {
        i: 0,
        answer: "A",
        quote: evidenceQuote,
        reasoning: "First-order kinetics eliminates a constant fraction per unit time, keeping half-life constant.",
        trap: "Confusing first-order constant fraction with zero-order constant amount.",
        explanations: [
          "Correct because half-life is independent of concentration in first-order kinetics.",
          "Incorrect because a constant amount per hour describes zero-order elimination.",
          "Incorrect because zero-order saturation occurs only when enzymes are saturated.",
          "Incorrect because Michaelis-Menten clearance is concentration-dependent.",
        ],
      },
    ],
  };
  assert.equal(parseSolvedItems(validDetailed4, 1, true, 4).length, 1);

  // Missing reasoning
  assert.throws(
    () =>
      parseSolvedItems(
        { items: [{ ...validDetailed4.items[0], reasoning: "" }] },
        1,
        true,
        4,
      ),
    (err: unknown) => err instanceof BuilderOutputError && err.code === "verification_item_shape",
    "detailed mode rejects empty reasoning",
  );

  // Missing trap
  assert.throws(
    () =>
      parseSolvedItems(
        { items: [{ ...validDetailed4.items[0], trap: undefined }] },
        1,
        true,
        4,
      ),
    (err: unknown) => err instanceof BuilderOutputError && err.code === "verification_item_shape",
    "detailed mode rejects missing trap",
  );

  // Wrong explanations length (3 instead of 4, and 4 instead of 5)
  assert.throws(
    () =>
      parseSolvedItems(
        {
          items: [
            {
              ...validDetailed4.items[0],
              explanations: validDetailed4.items[0].explanations.slice(0, 3),
            },
          ],
        },
        1,
        true,
        4,
      ),
    (err: unknown) => err instanceof BuilderOutputError && err.code === "verification_item_shape",
    "detailed mode rejects explanations shorter than width",
  );
  assert.throws(
    () => parseSolvedItems(validDetailed4, 1, true, 5),
    (err: unknown) => err instanceof BuilderOutputError && err.code === "verification_item_shape",
    "detailed mode rejects explanations not matching width=5",
  );
}

// 2. runBuildStep invariant precedence (builder-invariant-status)
{
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    jsonCompletion({
      items: [
        {
          i: 0,
          answer: "A",
          quote: evidenceQuote,
          reasoning: "First-order elimination maintains a constant half-life across therapeutic plasma levels.",
          trap: "Confusing first-order elimination with zero-order constant-amount kinetics.",
          explanations: [
            "Correct because first-order elimination has a constant half-life.",
            "Incorrect because constant amount eliminated per hour is zero-order.",
            "Incorrect because zero-order saturation changes apparent half-life.",
            "Incorrect because non-linear clearance depends on concentration.",
          ],
        },
      ],
    })) as typeof fetch;

  const scope = {
    user: "user-invariant-1",
    course: pkCourse.id,
    courseTitle: pkCourse.title,
    data: pkCourse.data,
  };

  const makePending = (question: Question): BuildState["pending"] => ({
    items: [question],
    evidence: [
      {
        id: "S1",
        text: evidenceQuote + " across therapeutic doses.",
        source: { documentId: "l1-slides", page: 4, label: "L1 Slides · p. 4" },
      },
    ],
    batchId: "batch-invariant",
    provenance: "course-evidence",
    requestedCount: 1,
  });

  try {
    // 2a. Duplicate question ID at total
    {
      const existing = makeMcQuestion({ id: "dup-id-1", number: 1 });
      const incoming = makeMcQuestion({ id: "dup-id-1", number: 2 });
      const state: BuildState = {
        settings: {
          total: 2,
          multipleChoice: 2,
          calculations: 0,
          grounded: true,
          focus: { kind: "objectives", ids: [validObjectiveId] },
          mode: "study",
        },
        questions: [existing],
        pending: makePending(incoming),
        stalls: 0,
        issue: null,
      };
      const budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
      const step = await runBuildStep(scope, state, new AbortController().signal, budget, async () => []);
      assert.equal(state.questions.length, state.settings.total);
      assert.equal(step.status, "paused", "duplicate IDs must pause instead of ready");
      assert.ok(step.issue && step.issue.includes("duplicate"), "duplicate ID issue preserved");
      assert.equal(state.issue, step.issue);
      assert.deepEqual(state.pause, { kind: "focus-changed" });
    }

    // 2b. Bank collision at total
    {
      const bankCollision = makeMcQuestion({ id: pkBank[0].id, number: 1 });
      const state: BuildState = {
        settings: {
          total: 1,
          multipleChoice: 1,
          calculations: 0,
          grounded: true,
          focus: { kind: "objectives", ids: [validObjectiveId] },
          mode: "study",
        },
        questions: [],
        pending: makePending(bankCollision),
        stalls: 0,
        issue: null,
      };
      const budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
      const step = await runBuildStep(scope, state, new AbortController().signal, budget, async () => []);
      assert.equal(state.questions.length, state.settings.total);
      assert.equal(step.status, "paused", "bank collision must pause instead of ready");
      assert.ok(step.issue && step.issue.includes("existing course bank"), "bank collision issue preserved");
      assert.equal(state.issue, step.issue);
      assert.deepEqual(state.pause, { kind: "focus-changed" });
    }

    // 2c. Count mismatch at total (multipleChoice=0, calculations=1, but 1 MC question added)
    {
      const mcItem = makeMcQuestion({ id: "mismatch-mc-1", number: 1 });
      const state: BuildState = {
        settings: {
          total: 1,
          multipleChoice: 0,
          calculations: 1,
          grounded: true,
          focus: { kind: "all" },
          mode: "study",
        },
        questions: [],
        pending: makePending(mcItem),
        stalls: 0,
        issue: null,
      };
      const budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
      const step = await runBuildStep(scope, state, new AbortController().signal, budget, async () => []);
      assert.equal(state.questions.length, state.settings.total);
      assert.equal(step.status, "paused", "count mismatch must pause instead of ready");
      assert.ok(step.issue && step.issue.includes("counts"), "count mismatch issue preserved");
      assert.equal(state.issue, step.issue);
      assert.deepEqual(state.pause, { kind: "focus-changed" });
    }

    // 2d. Invalid objective ID at total
    {
      const badObjective = makeMcQuestion({
        id: "bad-obj-1",
        number: 1,
        objectiveIds: [validObjectiveId, "NON-EXISTENT-OBJ"],
      });
      const state: BuildState = {
        settings: {
          total: 1,
          multipleChoice: 1,
          calculations: 0,
          grounded: true,
          focus: { kind: "objectives", ids: [validObjectiveId] },
          mode: "study",
        },
        questions: [],
        pending: makePending(badObjective),
        stalls: 0,
        issue: null,
      };
      const noFinalScope = { ...scope, data: { ...pkCourse.data, finalScope: undefined } };
      const budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
      const step = await runBuildStep(noFinalScope, state, new AbortController().signal, budget, async () => []);
      assert.equal(state.questions.length, state.settings.total);
      assert.equal(step.status, "paused", "invalid objective must pause instead of ready");
      assert.ok(step.issue && step.issue.includes("objectives"), "invalid objective issue preserved");
      assert.equal(state.issue, step.issue);
      assert.deepEqual(state.pause, { kind: "focus-changed" });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 3. Grounded verification enters same-request repair when rationale fields are omitted
{
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      // First attempt omits reasoning/trap/explanations
      return jsonCompletion({
        items: [{ i: 0, answer: "A", quote: evidenceQuote }],
      });
    }
    // Same-request repair supplies full detailed fields
    return jsonCompletion({
      items: [
        {
          i: 0,
          answer: "A",
          quote: evidenceQuote,
          reasoning: "First-order elimination keeps half-life constant because rate scales with concentration.",
          trap: "Mixing up first-order fractional elimination with zero-order saturation.",
          explanations: [
            "Correct because half-life is constant for first-order elimination.",
            "Incorrect because constant amount eliminated per hour is zero-order.",
            "Incorrect because zero-order saturation occurs at high concentrations.",
            "Incorrect because Michaelis-Menten kinetics is non-linear.",
          ],
        },
      ],
    });
  }) as typeof fetch;

  try {
    const scope = {
      user: "user-repair-1",
      course: pkCourse.id,
      courseTitle: pkCourse.title,
      data: pkCourse.data,
    };
    const state: BuildState = {
      settings: {
        total: 1,
        multipleChoice: 1,
        calculations: 0,
        grounded: true,
        focus: { kind: "objectives", ids: [validObjectiveId] },
        mode: "study",
      },
      questions: [],
      pending: {
        items: [makeMcQuestion({ id: "repair-mc-1" })],
        evidence: [
          {
            id: "S1",
            text: evidenceQuote + " across therapeutic doses.",
            source: { documentId: "l1-slides", page: 4, label: "L1 Slides · p. 4" },
          },
        ],
        batchId: "batch-repair",
        provenance: "course-evidence",
        requestedCount: 1,
      },
      stalls: 0,
      issue: null,
    };
    const budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
    const step = await runBuildStep(scope, state, new AbortController().signal, budget, async () => []);
    assert.equal(calls, 2, "incomplete grounded verification must trigger same-request repair");
    assert.equal(step.status, "ready", "repaired item completes build");
    assert.equal(state.questions.length, 1);
    assert.ok(state.questions[0].rationale.includes("Common pitfall:"), "repaired rationale includes trap and explanations");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 4. advanceGuestBuild rollback on mid-step abort (guest-build-cancel)
{
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = (async () => {
    // Abort mid-step AFTER runBuildStep has already mutated working.recovery via ensureRecovery
    controller.abort();
    throw new DOMException("Aborted", "AbortError");
  }) as typeof fetch;

  try {
    const scope = {
      user: "guest-cancel-1",
      course: pkCourse.id,
      courseTitle: pkCourse.title,
      data: pkCourse.data,
      anonymous: true as const,
    };
    const initialState: BuildState = {
      settings: {
        total: 2,
        multipleChoice: 2,
        calculations: 0,
        grounded: true,
        focus: { kind: "objectives", ids: [validObjectiveId] },
        mode: "study",
      },
      questions: [],
      pending: {
        items: [makeMcQuestion({ id: "cancel-mc-1" })],
        evidence: [
          {
            id: "S1",
            text: evidenceQuote + " across therapeutic doses.",
            source: { documentId: "l1-slides", page: 4, label: "L1 Slides · p. 4" },
          },
        ],
        batchId: "batch-cancel",
        provenance: "course-evidence",
        requestedCount: 1,
      },
      stalls: 0,
      issue: null,
    };
    const preStepSnapshot = structuredClone(initialState);
    const result = await advanceGuestBuild(scope, initialState, controller.signal);
    assert.equal(result.canceled, true, "advanceGuestBuild must report canceled: true on abort");
    assert.deepEqual(result.state, preStepSnapshot, "returned state must equal unmutated pre-step snapshot");
    assert.deepEqual(initialState, preStepSnapshot, "caller state must remain unmutated");
    assert.equal(result.state.recovery, undefined, "mid-step recovery mutation must not leak");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 5. Route test for app/api/finals/[course]/guest-ai/route.ts
{
  const origin = "https://oucop-2029.test";
  const minted = await guestSession(new Request(origin + "/api/finals/pharmacokinetics/guest-ai"));
  const cookieHeader = (minted.setCookie ?? "").split(";")[0];
  assert.ok(cookieHeader, "guest session cookie must be minted");

  // 5a. Early ready check refuses to mark ready when pause or issue is set at total
  {
    const pausedFullState: BuildState = {
      settings: {
        total: 1,
        multipleChoice: 1,
        calculations: 0,
        grounded: true,
        focus: { kind: "objectives", ids: [validObjectiveId] },
        mode: "study",
      },
      questions: [makeMcQuestion({ id: "paused-full-1" })],
      stalls: 0,
      issue: "The generated exam contains duplicate question IDs.",
      pause: { kind: "focus-changed" },
    };
    const token = await signGuestBuild({
      version: 1,
      id: crypto.randomUUID(),
      course: pkCourse.id,
      session: minted.id,
      expiresAt: minted.expiresAt,
      title: "Paused Full Draft",
      state: pausedFullState,
    });
    const req = new Request(origin + "/api/finals/pharmacokinetics/guest-ai", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ action: "advance", continuation: token }),
    });
    const res = await guestAiPost(req, { params: Promise.resolve({ course: pkCourse.id }) });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { build: { status: string; issue: string | null }; artifact?: string; continuation?: string };
    assert.equal(body.build.status, "paused", "early check must not return ready when paused/issue is set");
    assert.equal(body.artifact, undefined, "early check must not sign exam artifact when paused");
    assert.ok(body.continuation, "early check returns paused continuation");
  }

  // 5b. Canceled guest step does not call completeGuestStep, does not sign a mutated draft, and releases lease
  {
    guestStepCalls.claim = 0;
    guestStepCalls.complete = 0;
    guestStepCalls.release.length = 0;

    const originalFetch = globalThis.fetch;
    const reqController = new AbortController();
    globalThis.fetch = (async () => {
      reqController.abort();
      throw new DOMException("Aborted", "AbortError");
    }) as typeof fetch;

    try {
      const buildId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      const buildingState: BuildState = {
        settings: {
          total: 2,
          multipleChoice: 2,
          calculations: 0,
          grounded: true,
          focus: { kind: "objectives", ids: [validObjectiveId] },
          mode: "study",
        },
        questions: [],
        pending: {
          items: [makeMcQuestion({ id: "route-cancel-1" })],
          evidence: [
            {
              id: "S1",
              text: evidenceQuote + " across therapeutic doses.",
              source: { documentId: "l1-slides", page: 4, label: "L1 Slides · p. 4" },
            },
          ],
          batchId: "batch-route-cancel",
          provenance: "course-evidence",
          requestedCount: 1,
        },
        stalls: 0,
        issue: null,
      };
      const token = await signGuestBuild({
        version: 1,
        id: buildId,
        course: pkCourse.id,
        session: minted.id,
        expiresAt: minted.expiresAt,
        title: "Cancelable Guest Draft",
        state: buildingState,
      });

      const req = new Request(origin + "/api/finals/pharmacokinetics/guest-ai", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          Cookie: cookieHeader,
        },
        body: JSON.stringify({ action: "advance", continuation: token, stepId }),
        signal: reqController.signal,
      });

      const res = await guestAiPost(req, { params: Promise.resolve({ course: pkCourse.id }) });
      assert.equal(res.status, 499, "aborted guest advance returns 499");
      const body = (await res.json()) as { canceled?: boolean; continuation?: string; artifact?: string };
      assert.equal(body.canceled, true);
      assert.equal(body.continuation, undefined, "canceled step must not sign a mutated continuation");
      assert.equal(body.artifact, undefined, "canceled step must not sign an artifact");
      assert.equal(guestStepCalls.claim, 1, "guest step was claimed");
      assert.equal(guestStepCalls.complete, 0, "canceled step must NOT call completeGuestStep");
      assert.equal(guestStepCalls.release.length, 1, "canceled step must release its step lease");
      assert.equal(guestStepCalls.release[0].buildId, buildId);
      assert.equal(guestStepCalls.release[0].stepId, stepId);
      assert.equal(guestStepCalls.release[0].leaseToken, "lease-token-1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
}

console.log("verify-builder-invariants: ok");
