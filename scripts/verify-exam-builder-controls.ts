import assert from "node:assert/strict";
import { findCourse } from "../lib/finals/catalog";
import { eligibleTemplates } from "../lib/finals/calculation-templates";
import {
  calculationObjectives,
  calculationTemplates,
  canCalculateForSelection,
} from "../lib/finals/custom-capabilities";
import { selectedObjectives } from "../lib/finals/custom-types";
import type { CustomFocus } from "../lib/finals/custom-types";
import {
  applyBlueprintPreset,
  commitNumericDraft,
  parseNumericDraft,
  type BlueprintSettings,
} from "../lib/finals/exam-builder-state";
import { finalObjectives } from "../lib/finals/final-scope";

// 1. Numeric draft buffering & blur clamping
{
  // Backspace from "5" to "" leaves draft empty without snapping to 1
  const cleared = parseNumericDraft("", 1, 50);
  assert.deepEqual(cleared, { draft: "", value: null });
  assert.equal(commitNumericDraft(cleared.draft, 1, 50), 1);

  // Typing "2" then "20" after clearing yields 2 then 20
  const digit1 = parseNumericDraft("2", 1, 50);
  assert.deepEqual(digit1, { draft: "2", value: 2 });
  const digit2 = parseNumericDraft("20", 1, 50);
  assert.deepEqual(digit2, { draft: "20", value: 20 });
  assert.equal(commitNumericDraft(digit2.draft, 1, 50), 20);

  // Typing "0" or out-of-range numbers preserves draft while notifying clamped fallback & clamping on blur
  const zeroTotal = parseNumericDraft("0", 1, 50);
  assert.deepEqual(zeroTotal, { draft: "0", value: 1 });
  assert.equal(commitNumericDraft(zeroTotal.draft, 1, 50), 1);

  const overMax = parseNumericDraft("120", 1, 30);
  assert.deepEqual(overMax, { draft: "120", value: 30 });
  assert.equal(commitNumericDraft(overMax.draft, 1, 30), 30);

  // Calculation count allows 0 and clamps empty draft to 0 on blur
  const clearedCalc = parseNumericDraft("", 0, 20);
  assert.deepEqual(clearedCalc, { draft: "", value: null });
  assert.equal(commitNumericDraft(clearedCalc.draft, 0, 20), 0);

  const validCalc = parseNumericDraft("7", 0, 20);
  assert.deepEqual(validCalc, { draft: "7", value: 7 });
  assert.equal(commitNumericDraft("25", 0, 20), 20);

  // Non-digit partial text does not crash or emit NaN
  const invalidDraft = parseNumericDraft("-3", 1, 20);
  assert.deepEqual(invalidDraft, { draft: "-3", value: null });
  assert.equal(commitNumericDraft(invalidDraft.draft, 1, 20), 1);
}

// 2. Preset selection clears stale documentIds across all presets
{
  const stale: BlueprintSettings = {
    total: 12,
    multipleChoice: 10,
    calculations: 2,
    mode: "exam",
    minutes: 60,
    focus: { kind: "objectives", ids: ["L1-LO5"] },
    preset: "custom",
    difficulty: "applied",
    documentIds: ["stale-doc-1", "stale-doc-2"],
  };

  for (const presetName of ["quick", "weak", "challenge", "simulation"] as const) {
    const next = applyBlueprintPreset("pharmacokinetics", stale, presetName, ["L1-LO5"]);
    assert.equal(next.preset, presetName, `${presetName} preset sets preset name`);
    assert.equal(next.documentIds, undefined, `${presetName} preset clears stale documentIds`);
  }

  const simulation = applyBlueprintPreset("pharmacokinetics", stale, "simulation", []);
  assert.equal(simulation.total, 34);
  assert.equal(simulation.calculations, 11);
  assert.equal(simulation.multipleChoice, 23);
  assert.equal(simulation.minutes, 120);
  assert.equal(simulation.documentIds, undefined);
}

// 3. Frontend-to-backend canCalculate parity with settingsIssue() template filter
{
  const serverCanCalculate = (
    courseId: string,
    objectives: ReturnType<typeof finalObjectives>,
    focus: CustomFocus,
    documentIds?: string[],
  ) => {
    const selection = selectedObjectives(objectives, focus);
    const templates = eligibleTemplates(courseId, selection).filter(
      (template) =>
        !documentIds?.length ||
        template.sourceRefs.every((ref) => documentIds.includes(ref.documentId)),
    );
    return templates.length > 0;
  };

  for (const courseId of [
    "pharmacokinetics",
    "pharmacy-practice-iii",
    "pharmaceutical-biotechnology",
  ]) {
    const course = findCourse(courseId);
    assert.ok(course, `course ${courseId} exists`);
    const objectives = finalObjectives(course.data);
    const capabilities = {
      calculationObjectives: calculationObjectives(courseId),
      calculationTemplates: calculationTemplates(courseId),
    };

    const allFocus: CustomFocus = { kind: "all" };
    const allSelectedIds = selectedObjectives(objectives, allFocus).map(({ id }) => id);
    const templateDocIds = new Set(
      capabilities.calculationTemplates.flatMap(({ documentIds }) => documentIds),
    );
    const teachingDocs = course.data.documents.filter(
      ({ id, kind }) =>
        (!course.data.finalScope || course.data.finalScope.teaching[id]) &&
        ["slide", "handout", "supplement", "study-guide", "reference", "calculation-reference", "drugs", "assignment", "case"].includes(kind),
    );
    const nonCalcDoc = teachingDocs.find(({ id }) => !templateDocIds.has(id));
    const calcDoc = teachingDocs.find(({ id }) => templateDocIds.has(id));

    const documentCases: Array<string[] | undefined> = [
      undefined,
      [],
      ...(nonCalcDoc ? [[nonCalcDoc.id]] : []),
      ...(calcDoc ? [[calcDoc.id]] : []),
      ...(nonCalcDoc && calcDoc ? [[nonCalcDoc.id, calcDoc.id]] : []),
    ];

    for (const documentIds of documentCases) {
      const frontend = canCalculateForSelection(allSelectedIds, capabilities, documentIds);
      const backend = serverCanCalculate(courseId, objectives, allFocus, documentIds);
      assert.equal(
        frontend,
        backend,
        `${courseId} all-focus parity failed for documentIds=${JSON.stringify(documentIds)}`,
      );
    }

    if (courseId === "pharmacokinetics") {
      assert.ok(nonCalcDoc, "PK has at least one non-calculation teaching document");
      assert.ok(calcDoc, "PK has at least one calculation teaching document");
      assert.equal(
        canCalculateForSelection(allSelectedIds, capabilities, [nonCalcDoc.id]),
        false,
        "PK calculation eligibility is false when filtered to a non-calculation document",
      );
      assert.equal(
        canCalculateForSelection(allSelectedIds, capabilities, [calcDoc.id]),
        true,
        "PK calculation eligibility is true when filtered to a calculation document",
      );

      // Objective-scoped parity check
      const calcObjFocus: CustomFocus = { kind: "objectives", ids: ["L1-LO5"] };
      const calcObjIds = selectedObjectives(objectives, calcObjFocus).map(({ id }) => id);
      assert.equal(
        canCalculateForSelection(calcObjIds, capabilities, ["l1-slides"]),
        serverCanCalculate(courseId, objectives, calcObjFocus, ["l1-slides"]),
      );
      assert.equal(canCalculateForSelection(calcObjIds, capabilities, ["l1-slides"]), true);
      assert.equal(canCalculateForSelection(calcObjIds, capabilities, [nonCalcDoc.id]), false);
    }
  }
}

console.log("verify-exam-builder-controls: all checks passed");
