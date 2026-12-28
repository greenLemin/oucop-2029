import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import templates from "../data/calculation-templates.json";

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
              GUIDED_LEARNING_TEXT_MODEL: "fixture-model",
            };`,
          ),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith("/lib/finals/ai-admission.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: "export async function admitProviderCall() { return { leaseId: 'fixture-lease' }; } export async function releaseProviderCall() {}",
      };
    }
    if (url.endsWith("/lib/finals/corpus.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: `export async function lecturePages() {
          globalThis.__calcVerifyLecturePagesCalls = (globalThis.__calcVerifyLecturePagesCalls ?? 0) + 1;
          return {
            revision: "fixture-rev",
            pages: [{
              id: "S1",
              text: "Phenytoin albumin adjustment uses coefficient 0.275 for normal renal function (albumin <= 3.2 g/dL). Noncompartmental analysis uses linear trapezoid and IV bioavailability of 1.",
              source: { documentId: "l3-slides", page: 8, label: "L3 Slides · p. 8" },
            }],
          };
        }
        export async function retrieveEvidence() { return []; }`,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  calculationDrill,
  calculationQuestion,
  calculationSignature,
  calculationTemplateMetadata,
  evaluateCalculation,
  reconstructCalculationQuestion,
} = await import("../lib/finals/calculation-templates");
const {
  authorCalculations,
  builderBudget,
  deterministicCalculationQuestion,
  runBuildStep,
  validateCalculationStemCandidate,
} = await import("../lib/finals/custom-generator");
const {
  calculationDecision,
  parseCalculationDecisionItems,
} = await import("../lib/finals/builder-schemas");
const { findCourse } = await import("../lib/finals/catalog");
const { finalObjectives } = await import("../lib/finals/final-scope");
import type { BuildState } from "../lib/finals/custom-store";
import type { Question } from "../lib/finals/types";

function jsonCompletion(output: unknown) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_calc_fixture",
      choices: [{ message: { content: JSON.stringify(output) }, finish_reason: "stop" }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const pkCourse = findCourse("pharmacokinetics");
assert.ok(pkCourse, "pharmacokinetics course must exist");
const pp3Course = findCourse("pharmacy-practice-iii");
assert.ok(pp3Course, "pharmacy-practice-iii course must exist");

const courseById = new Map([
  [pkCourse.id, pkCourse],
  [pp3Course.id, pp3Course],
]);

// 1. Metadata helper covers all 16 templates and returns null for unknown IDs.
assert.equal(templates.length, 16, "expected 16 calculation templates");
assert.equal(calculationTemplateMetadata("does-not-exist"), null, "unknown templateId returns null");

const generatedAll16: Question[] = [];
for (const template of templates) {
  const meta = calculationTemplateMetadata(template.id);
  assert.ok(meta, `metadata must exist for ${template.id}`);
  assert.equal(meta.templateId, template.id);
  assert.equal(meta.stemGuidance, template.stemGuidance);
  assert.ok(meta.stemGuidance.length > 0, `stemGuidance non-empty for ${template.id}`);
  assert.ok(meta.baselinePrompt.length >= 25, `baselinePrompt non-empty for ${template.id}`);
  assert.ok(Array.isArray(meta.allowedConstants), `allowedConstants is array for ${template.id}`);

  const course = courseById.get(template.courseId);
  assert.ok(course, `course ${template.courseId} found for ${template.id}`);
  assert.ok(template.sourceRefs.length > 0, `sourceRefs non-empty for ${template.id}`);
  for (const ref of template.sourceRefs) {
    const document = course.data.documents.find((candidate) => candidate.id === ref.documentId);
    assert.ok(document, `${template.id}: cited document ${ref.documentId} must exist in ${template.courseId}`);
    assert.ok(
      Number.isInteger(ref.page) && ref.page >= 1 && ref.page <= document.pages,
      `${template.id}: cited page ${ref.page} must be within 1..${document.pages} of ${ref.documentId}`,
    );
    const pageEntry = course.data.pages.find(
      (candidate) => candidate.documentId === ref.documentId && candidate.page === ref.page,
    );
    assert.ok(
      pageEntry && pageEntry.text.trim().length > 0,
      `${template.id}: cited page ${ref.documentId}:${ref.page} must resolve to course page text`,
    );
  }
  const question = calculationQuestion(
    template,
    template.objectiveIds,
    course.data,
    "Use the values from this practice worksheet.",
    new Set<string>(),
  );
  assert.ok(question, `generated question for ${template.id}`);
  generatedAll16.push(question);

  // Every baseline prompt must pass the deterministic pre-check against its own question
  // (unless expected happens to coincide with an allowed constant like 1.00 for nca-iv-clearance).
  const check = validateCalculationStemCandidate(meta.baselinePrompt, question, []);
  if (!check.ok) {
    assert.equal(
      check.reason,
      "answer_leak",
      `baselinePrompt for ${template.id} failed unexpectedly with reason ${check.reason}`,
    );
  }
}

// 2. authorCalculations sends stemGuidance and baselinePrompt for all 16 templates
//    and omits lecture evidence/notes even when a 240 KB LectureContext is passed.
{
  const originalFetch = globalThis.fetch;
  const sentPayloads: Array<{
    bodyBytes: number;
    payload: Record<string, unknown> & {
      problems: Array<{ stemGuidance: string; baselinePrompt: string; target: string; unit: string }>;
    };
  }> = [];
  globalThis.fetch = (async (_input, init) => {
    const rawBody = String(init?.body ?? "{}");
    const body = JSON.parse(rawBody) as { messages: Array<{ content: string }> };
    const payload = JSON.parse(body.messages[1].content) as Record<string, unknown> & {
      problems: Array<{ stemGuidance: string; baselinePrompt: string; target: string; unit: string }>;
    };
    sentPayloads.push({ bodyBytes: Buffer.byteLength(rawBody, "utf8"), payload });
    return jsonCompletion({
      stems: payload.problems.map((p) => p.baselinePrompt),
    });
  }) as typeof fetch;

  try {
    for (const question of generatedAll16) {
      const templateId = question.calculationSource!.templateId;
      const meta = calculationTemplateMetadata(templateId)!;
      const template = templates.find((t) => t.id === templateId)!;
      const course = courseById.get(template.courseId)!;
      const state: BuildState = {
        settings: {
          total: 1,
          multipleChoice: 0,
          calculations: 1,
          focus: { kind: "all" },
          mode: "study",
        },
        questions: [],
        stalls: 0,
        issue: null,
      };
      const budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
      await authorCalculations(
        { user: "u1", course: course.id, courseTitle: course.title, data: course.data },
        state,
        [question],
        { evidence: [] },
        [],
        new AbortController().signal,
        budget,
      );
      const last = sentPayloads.at(-1);
      assert.ok(last && last.payload.problems.length === 1, `payload sent for ${templateId}`);
      assert.equal(last.payload.problems[0].stemGuidance, meta.stemGuidance, `stemGuidance forwarded for ${templateId}`);
      assert.equal(last.payload.problems[0].baselinePrompt, meta.baselinePrompt, `baselinePrompt forwarded for ${templateId}`);
      assert.equal("evidence" in last.payload, false, `evidence must be omitted for ${templateId}`);
      assert.equal("notes" in last.payload, false, `notes must be omitted for ${templateId}`);
    }
    assert.equal(sentPayloads.length, 16, "authorCalculations sent payloads for all 16 templates");

    // 5-problem batch with a 240 KB LectureContext must omit evidence/notes and stay <= 8,000 bytes.
    const batch5 = generatedAll16.slice(0, 5);
    const largeLectureContext = {
      evidence: Array.from({ length: 10 }, (_, idx) => ({
        id: `S${idx + 1}`,
        text: `Lecture page ${idx + 1}: ` + "A".repeat(24_000),
        source: { documentId: "l3-slides", page: idx + 1, label: `L3 Slides · p. ${idx + 1}` },
      })),
      notes: ["Lecture summary notes: " + "N".repeat(4_000)],
    };
    const batchState: BuildState = {
      settings: {
        total: 5,
        multipleChoice: 0,
        calculations: 5,
        focus: { kind: "all" },
        mode: "study",
      },
      questions: [],
      stalls: 0,
      issue: null,
    };
    const batchBudget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
    await authorCalculations(
      { user: "u1", course: pkCourse.id, courseTitle: pkCourse.title, data: pkCourse.data },
      batchState,
      batch5,
      largeLectureContext,
      [],
      new AbortController().signal,
      batchBudget,
    );
    const batchEntry = sentPayloads.at(-1);
    assert.ok(batchEntry && batchEntry.payload.problems.length === 5, "5-problem batch payload sent");
    assert.equal("evidence" in batchEntry.payload, false, "evidence must be omitted from 5-problem batch payload");
    assert.equal("notes" in batchEntry.payload, false, "notes must be omitted from 5-problem batch payload");
    assert.ok(
      batchEntry.bodyBytes <= 8_000,
      `5-problem calculation authoring request body must be <= 8,000 bytes, got ${batchEntry.bodyBytes}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 3. Deterministic pre-check rejects the 133-char contradictory & answer-leaking vignette,
//    answer leaks, conflicting numeric values, length violations, and duplicates.
{
  const phenytoinTemplate = templates.find((t) => t.id === "phenytoin-adjusted-concentration")!;
  const phenytoinLoadingTemplate = templates.find((t) => t.id === "phenytoin-loading-amount")!;
  const phenytoinMaintenanceTemplate = templates.find((t) => t.id === "phenytoin-maintenance-amount")!;

  // Verify phenytoin slide citations align with l5-slides equation pages in pharmacokinetics.json
  assert.deepEqual(phenytoinTemplate.sourceRefs, [{ documentId: "l5-slides", page: 22 }]);
  assert.deepEqual(phenytoinLoadingTemplate.sourceRefs, [{ documentId: "l5-slides", page: 29 }]);
  assert.deepEqual(phenytoinMaintenanceTemplate.sourceRefs, [
    { documentId: "l4-slides", page: 29 },
    { documentId: "l5-slides", page: 30 },
  ]);
  const l5Slide22 = pkCourse.data.pages.find((p) => p.documentId === "l5-slides" && p.page === 22);
  const l5Slide29 = pkCourse.data.pages.find((p) => p.documentId === "l5-slides" && p.page === 29);
  const l5Slide30 = pkCourse.data.pages.find((p) => p.documentId === "l5-slides" && p.page === 30);
  assert.match(l5Slide22?.text ?? "", /0\.275/, "l5-slides page 22 must define the 0.275 coefficient");
  assert.match(l5Slide22?.text ?? "", /3\.2/, "l5-slides page 22 must specify albumin <= 3.2 g/dL");
  assert.match(l5Slide29?.text ?? "", /Loading Dose/i, "l5-slides page 29 must hold the loading dose equation");
  assert.match(l5Slide30?.text ?? "", /Maintenance Dose/i, "l5-slides page 30 must hold the maintenance dose equation");

  // Verify phenytoin-adjusted-concentration enforces 0.275 and albumin <= 3.2
  const albuminInput = phenytoinTemplate.inputs.find((input) => input.id === "albumin");
  assert.ok(albuminInput, "phenytoin-adjusted-concentration must preserve albumin input key");
  assert.ok(albuminInput.max <= 3.2, `albumin upper bound must be <= 3.2, got ${albuminInput.max}`);
  assert.equal(albuminInput.max, 3.2, "albumin upper bound must be 3.2 g/dL");
  assert.deepEqual(
    calculationTemplateMetadata("phenytoin-adjusted-concentration")?.allowedConstants,
    [0.275],
    "phenytoin-adjusted-concentration must allow 0.275 constant",
  );
  assert.equal(
    evaluateCalculation("phenytoin-adjusted-concentration", { observedConc: 8, albumin: 2.5 }, 2),
    "10.16",
    "evaluateCalculation must compute 8 / (0.275 * 2.5 + 0.1) = 10.16",
  );
  assert.throws(
    () =>
      reconstructCalculationQuestion(
        "pharmacokinetics",
        {
          id: "custom-11111111-1111-4111-8111-111111111112",
          templateId: phenytoinTemplate.id,
          inputs: { observedConc: 8, albumin: 3.3 },
          objectiveIds: ["L5-LO2"],
        },
        pkCourse.data,
        1,
      ),
    /outside the template's allowed values/,
    "albumin > 3.2 g/dL must be rejected",
  );

  const phenytoinQuestion = reconstructCalculationQuestion(
    "pharmacokinetics",
    {
      id: "custom-11111111-1111-4111-8111-111111111111",
      templateId: phenytoinTemplate.id,
      inputs: { observedConc: 8, albumin: 2.5 },
      objectiveIds: ["L5-LO2"],
    },
    pkCourse.data,
    1,
  );
  assert.equal(phenytoinQuestion.fields?.[0]?.expected, "10.16");

  // Exact 133-character contradictory (renal failure + 0.1 coeff) and answer-leaking (10.16) vignette
  const auditVignette133 =
    "A patient with end-stage renal disease uses the 0.1 phenytoin albumin coefficient, yielding an adjusted concentration of 10.16 mg/L!!";
  assert.equal(auditVignette133.length, 133, "audit vignette fixture is 133 characters");
  const auditCheck = validateCalculationStemCandidate(auditVignette133, phenytoinQuestion, []);
  assert.equal(auditCheck.ok, false, "deterministic guard must reject the 133-char audit vignette");
  assert.equal(auditCheck.reason, "answer_leak");

  // Contradictory coefficients (0.1 and legacy 0.2) without answer leak are rejected as conflicting_number
  const wrongCoeffVignette =
    "A patient with end-stage renal disease uses the 0.1 albumin adjustment coefficient to determine the adjusted total concentration.";
  const wrongCoeffCheck = validateCalculationStemCandidate(wrongCoeffVignette, phenytoinQuestion, []);
  assert.equal(wrongCoeffCheck.ok, false, "deterministic guard must reject conflicting 0.1 coefficient");
  assert.equal(wrongCoeffCheck.reason, "conflicting_number");

  const legacyCoeffVignette =
    "In a classroom patient with normal renal function, apply the 0.2 albumin adjustment coefficient to calculate the adjusted total phenytoin concentration.";
  const legacyCoeffCheck = validateCalculationStemCandidate(legacyCoeffVignette, phenytoinQuestion, []);
  assert.equal(legacyCoeffCheck.ok, false, "deterministic guard must reject legacy 0.2 coefficient");
  assert.equal(legacyCoeffCheck.reason, "conflicting_number");

  // Valid phenytoin vignette with allowed 0.275 coefficient passes deterministic pre-check
  const validPhenytoinVignette =
    "In a classroom patient with normal renal function, apply the 0.275 albumin adjustment coefficient to calculate the adjusted total phenytoin concentration.";
  const validPhenytoinCheck = validateCalculationStemCandidate(validPhenytoinVignette, phenytoinQuestion, []);
  assert.equal(validPhenytoinCheck.ok, true, "valid phenytoin vignette with 0.275 passes pre-check");

  // Equivalent numeric format answer leak (e.g., 480 for expected "480.0")
  const vancoQuestion = reconstructCalculationQuestion(
    "pharmacokinetics",
    {
      id: "custom-22222222-2222-4222-8222-222222222222",
      templateId: "vancomycin-continuous-auc",
      inputs: { steadyConc: 20 },
      objectiveIds: ["L1-LO5"],
    },
    pkCourse.data,
    1,
  );
  assert.equal(vancoQuestion.fields?.[0]?.expected, "480.0");
  const equivLeakCheck = validateCalculationStemCandidate(
    "A continuous infusion produces a constant steady-state concentration giving an AUC over 24 hours of 480 mg·h/L.",
    vancoQuestion,
    [],
  );
  assert.equal(equivLeakCheck.ok, false, "numeric equivalent 480 must be rejected for expected 480.0");
  assert.equal(equivLeakCheck.reason, "answer_leak");

  // Valid vancomycin vignette with allowed constant 24 and alphanumeric AUC24
  const validVancoCheck = validateCalculationStemCandidate(
    "A patient on a continuous vancomycin infusion has a constant steady-state concentration below. Calculate the 24-hour AUC24 exposure.",
    vancoQuestion,
    [],
  );
  assert.equal(validVancoCheck.ok, true, "valid vancomycin vignette with 24 and AUC24 passes pre-check");

  // Length limits (25 to 500 chars)
  const shortCheck = validateCalculationStemCandidate("Calculate 24h AUC now.", vancoQuestion, []);
  assert.deepEqual(shortCheck, { ok: false, reason: "length" });
  const longCheck = validateCalculationStemCandidate("Calculate the continuous infusion AUC. ".repeat(20), vancoQuestion, []);
  assert.deepEqual(longCheck, { ok: false, reason: "length" });

  // Duplicate stem rejection
  const priorSet = new Set(validPhenytoinVignette.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  const dupCheck = validateCalculationStemCandidate(validPhenytoinVignette, phenytoinQuestion, [priorSet]);
  assert.deepEqual(dupCheck, { ok: false, reason: "duplicate" });
}

// 4. Calculation verifier schema accepts strict verified/reject items and rejects partial booleans.
{
  const parsed = parseCalculationDecisionItems(
    {
      items: [
        {
          i: 0,
          decision: "verified",
          guidanceSatisfied: true,
          targetAndUnitMatch: true,
          noExtraFacts: true,
          noAnswerLeak: true,
        },
        { i: 1, decision: "reject", reason: "Omitted normal renal function assumption." },
      ],
    },
    2,
  );
  assert.equal(parsed.length, 2);
  assert.equal(calculationDecision.safeParse(parsed[0]).success, true);
  assert.equal(calculationDecision.safeParse(parsed[1]).success, true);

  const partial = calculationDecision.safeParse({
    i: 0,
    decision: "verified",
    guidanceSatisfied: false,
    targetAndUnitMatch: true,
    noExtraFacts: true,
    noAnswerLeak: true,
  });
  assert.equal(partial.success, false, "verified decision with guidanceSatisfied: false must fail schema");
}

// 5. runBuildStep integration: calculation candidates enter state.pending before state.questions,
//    approved items commit with AI stem, rejected items fall back deterministically with intact metadata.
{
  const originalFetch = globalThis.fetch;
  let authoringCalls = 0;
  let verificationCalls = 0;
  let capturedVerifyPayload: { items: Array<{ i: number; stemGuidance: string; baselinePrompt: string; target: string; unit: string }> } | undefined;

  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
    const payload = JSON.parse(body.messages[1].content) as {
      task?: string;
      problems?: Array<{ target: string; unit: string; stemGuidance: string; baselinePrompt: string }>;
      items?: Array<{ i: number; stemGuidance: string; baselinePrompt: string; target: string; unit: string }>;
    };
    if (payload.problems) {
      authoringCalls++;
      return jsonCompletion({
        stems: payload.problems.map((p, idx) =>
          idx === 0
            ? `In a classroom pharmacokinetics case, determine the ${p.target} (${p.unit}) using the measurements provided below.`
            : `In an inpatient pharmacy workshop, determine the ${p.target} (${p.unit}) from the clinical measurements below.`,
        ),
      });
    }
    if (payload.task?.startsWith("Independently verify each pharmacy calculation")) {
      verificationCalls++;
      capturedVerifyPayload = { items: payload.items ?? [] };
      return jsonCompletion({
        items: [
          {
            i: 0,
            decision: "verified",
            guidanceSatisfied: true,
            targetAndUnitMatch: true,
            noExtraFacts: true,
            noAnswerLeak: true,
          },
          {
            i: 1,
            decision: "reject",
            reason: "Missing required clinical assumption from stemGuidance.",
          },
        ],
      });
    }
    throw new Error("Unexpected provider call: " + JSON.stringify(payload).slice(0, 200));
  }) as typeof fetch;

  try {
    const scope = {
      user: "user-calc-1",
      course: pkCourse.id,
      courseTitle: pkCourse.title,
      data: pkCourse.data,
    };
    const state: BuildState = {
      settings: {
        total: 2,
        multipleChoice: 0,
        calculations: 2,
        focus: { kind: "objectives", ids: ["L3-LO1"] },
        mode: "study",
      },
      questions: [],
      stalls: 0,
      issue: null,
    };

    // Step 1: Authoring puts valid candidates into state.pending, NOT state.questions
    (globalThis as { __calcVerifyLecturePagesCalls?: number }).__calcVerifyLecturePagesCalls = 0;
    const step1Budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
    const step1 = await runBuildStep(scope, state, new AbortController().signal, step1Budget, async () => []);
    assert.equal(step1.status, "building", "step 1 stays building while calculations await verification");
    assert.equal(authoringCalls, 1);
    assert.equal(verificationCalls, 0);
    assert.equal(
      (globalThis as { __calcVerifyLecturePagesCalls?: number }).__calcVerifyLecturePagesCalls,
      0,
      "calculation authoring must skip readLectures / lecturePages corpus reads",
    );
    assert.equal(state.questions.length, 0, "calculations must NOT enter state.questions before verification");
    assert.ok(state.pending, "calculation candidates must enter state.pending");
    assert.equal(state.pending.provenance, "calculation");
    assert.equal(state.pending.items.length, 2);
    assert.equal(state.stalls, 0, "queuing calculations for verification must not increment stalls");
    assert.equal(state.objectiveCooldowns, undefined, "no objective cooldown");

    const pendingSnapshots = state.pending.items.map((item) => ({
      id: item.id,
      givens: item.stem.split("\n\n").at(-1)!,
      calculationSource: structuredClone(item.calculationSource),
      fields: structuredClone(item.fields),
      rationale: item.rationale,
      sources: structuredClone(item.sources),
    }));

    // Step 2: Verification commits approved item 0 and falls back rejected item 1
    const step2Budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
    const step2 = await runBuildStep(scope, state, new AbortController().signal, step2Budget, async () => []);
    assert.equal(step2.status, "ready", "step 2 reaches ready after verification");
    assert.equal(verificationCalls, 1);
    assert.ok(capturedVerifyPayload, "verifier payload must be captured");
    assert.equal((capturedVerifyPayload as { items: unknown[] }).items.length, 2);
    assert.equal(
      JSON.stringify(capturedVerifyPayload).includes("expected"),
      false,
      "calculation verifier must not receive the expected numeric answer",
    );
    for (const snapshot of pendingSnapshots) {
      const expected = snapshot.fields?.[0]?.expected;
      if (expected) {
        assert.equal(
          JSON.stringify(capturedVerifyPayload).includes(String(expected)),
          false,
          "calculation verifier payload must not leak the expected value " + expected,
        );
      }
    }
    assert.equal(state.pending, undefined, "state.pending is cleared after verification");
    assert.equal(state.questions.length, 2, "both calculations committed to state.questions");
    assert.equal(state.stalls, 0);
    assert.equal(state.objectiveCooldowns, undefined);

    // Item 0 was verified: keeps AI vignette + exact givens and metadata
    const q0 = state.questions[0];
    assert.ok(q0.stem.startsWith("In a classroom pharmacokinetics case"), "verified item keeps AI vignette");
    assert.equal(q0.stem.split("\n\n").at(-1), pendingSnapshots[0].givens, "verified item preserves givens");
    assert.deepEqual(q0.calculationSource, pendingSnapshots[0].calculationSource, "calculationSource unmutated");
    assert.deepEqual(q0.fields, pendingSnapshots[0].fields, "fields unmutated");
    assert.equal(q0.rationale, pendingSnapshots[0].rationale, "rationale preserved");
    assert.deepEqual(q0.sources, pendingSnapshots[0].sources, "sources preserved");

    // Item 1 was rejected: fell back to deterministic baselinePrompt + exact givens and metadata
    const q1 = state.questions[1];
    const q1Meta = calculationTemplateMetadata(q1.calculationSource!.templateId)!;
    assert.equal(q1.stem, q1Meta.baselinePrompt + "\n\n" + pendingSnapshots[1].givens, "rejected item uses deterministic fallback");
    assert.deepEqual(q1.calculationSource, pendingSnapshots[1].calculationSource, "fallback calculationSource unmutated");
    assert.deepEqual(q1.fields, pendingSnapshots[1].fields, "fallback fields unmutated");
    assert.equal(q1.rationale, pendingSnapshots[1].rationale, "fallback rationale preserved");
    assert.deepEqual(q1.sources, pendingSnapshots[1].sources, "fallback sources preserved");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 6. runBuildStep integration: custom exam reaches ready even when AI returns invalid stems
//    for every item in a batch (deterministic fallback never stalls or triggers cooldown).
{
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_input, init) => {
    calls++;
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> };
    const payload = JSON.parse(body.messages[1].content) as {
      problems?: Array<{ target: string; givens: string }>;
    };
    assert.ok(payload.problems, "expected calculation authoring request");
    // Return invalid stems for every single item (too short, conflicting numbers, omitted)
    return jsonCompletion({
      stems: [
        "Too short",
        "A 72-year-old patient with CrCl 12 mL/min uses the 0.1 coefficient for a 999 mg dose.",
      ],
    });
  }) as typeof fetch;

  try {
    const scope = {
      user: "user-calc-2",
      course: pkCourse.id,
      courseTitle: pkCourse.title,
      data: pkCourse.data,
    };
    const state: BuildState = {
      settings: {
        total: 3,
        multipleChoice: 0,
        calculations: 3,
        focus: { kind: "objectives", ids: ["L5-LO2", "L3-LO1"] },
        mode: "study",
      },
      questions: [],
      stalls: 0,
      issue: null,
    };
    const budget = builderBudget(60_000, 2, 30_000, [{ model: "fixture-model", reasoningOptions: false, jsonOnly: false }]);
    const step = await runBuildStep(scope, state, new AbortController().signal, budget, async () => []);
    assert.equal(step.status, "ready", "build reaches ready when every AI stem is invalid or omitted");
    assert.equal(calls, 1, "only 1 authoring call needed when all items fall back deterministically");
    assert.equal(state.questions.length, 3, "all 3 calculations committed via deterministic fallback");
    assert.equal(state.pending, undefined);
    assert.equal(state.stalls, 0);
    assert.equal(state.objectiveCooldowns, undefined);
    for (const q of state.questions) {
      const meta = calculationTemplateMetadata(q.calculationSource!.templateId)!;
      const expectedFallback = deterministicCalculationQuestion(q);
      assert.equal(q.stem, expectedFallback.stem);
      assert.ok(q.stem.startsWith(meta.baselinePrompt + "\n\n"));
      assert.ok(q.fields && q.fields.length === 1);
      assert.ok(q.rationale.length > 0);
      assert.ok(q.sources.length > 0);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 7. Existing deterministic calculation utilities remain intact.
{
  const drill = calculationDrill(
    pkCourse.id,
    { documents: pkCourse.data.documents, objectives: finalObjectives(pkCourse.data) },
    "mixed",
    [],
  );
  assert.equal(drill.length, 3, "calculationDrill returns 3 questions");
  for (const q of drill) {
    assert.ok(q.calculationSource, "drill question carries calculationSource");
    const sig = calculationSignature(q.calculationSource.templateId, q);
    assert.ok(sig.startsWith(q.calculationSource.templateId + "\n"));
    const reconstructed = reconstructCalculationQuestion(
      pkCourse.id,
      {
        id: q.id,
        templateId: q.calculationSource.templateId,
        inputs: q.calculationSource.inputs,
        objectiveIds: q.objectiveIds,
      },
      pkCourse.data,
      q.number,
    );
    assert.equal(reconstructed.stem, q.stem, "reconstructCalculationQuestion matches calculationDrill");
    assert.deepEqual(reconstructed.fields, q.fields);
  }
}

console.log("verify-calculation-authoring: ok");
