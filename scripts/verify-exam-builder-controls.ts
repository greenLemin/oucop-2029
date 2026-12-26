import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { filterObjectivesByTopic } from "../components/finals/ExamBuilderControls";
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
  commitBoundedInteger,
  commitNumericDraft,
  numericDraftValue,
  type BlueprintSettings,
  type NumericDraft,
} from "../lib/finals/exam-builder-state";
import { finalObjectives } from "../lib/finals/final-scope";
import type { Objective } from "../lib/finals/types";

// 1. Empty and invalid numeric drafts restore the previous bounded fallback (PR #203 behavior)
assert.equal(commitBoundedInteger("", 1, 50, 15), 15, "empty total draft restores previous total");
assert.equal(
  commitBoundedInteger("   ", 1, 50, 15),
  15,
  "whitespace total draft restores previous total",
);
assert.equal(commitBoundedInteger("abc", 1, 50, 15), 15, "non-numeric draft restores fallback");
assert.equal(commitBoundedInteger("12.5", 1, 50, 15), 15, "fractional draft restores fallback");
assert.equal(commitBoundedInteger("12abc", 1, 50, 15), 15, "trailing non-digits restore fallback");
assert.equal(
  commitBoundedInteger("", 0, 15, 5),
  5,
  "empty calculations draft restores previous calculations",
);
assert.equal(commitBoundedInteger("   ", 0, 15, 0), 0, "empty calculations restores zero fallback");

// 2. Valid integers parse, trim, and clamp to [min, max]
assert.equal(commitBoundedInteger("25", 1, 50, 10), 25, "multi-digit integer commits cleanly");
assert.equal(commitBoundedInteger(" 25 ", 1, 50, 10), 25, "trimmed integer commits cleanly");
assert.equal(commitBoundedInteger("025", 1, 50, 10), 25, "leading zeros parse cleanly");
assert.equal(commitBoundedInteger("0", 1, 50, 10), 1, "zero total clamps to min=1");
assert.equal(commitBoundedInteger("-5", 1, 50, 10), 1, "negative total clamps to min=1");
assert.equal(commitBoundedInteger("+7", 1, 50, 10), 7, "positive sign parses");
assert.equal(commitBoundedInteger("999", 1, 50, 10), 50, "over-limit total clamps to max");
assert.equal(commitBoundedInteger("0", 0, 25, 5), 0, "zero calculations is allowed");
assert.equal(commitBoundedInteger("-3", 0, 25, 5), 0, "negative calculations clamps to min=0");
assert.equal(commitBoundedInteger("40", 0, 25, 5), 25, "over-total calculations clamps to max");
assert.equal(
  commitBoundedInteger("999999999999999999999", 1, 50, 10),
  50,
  "huge integers clamp safely",
);

// 3. Numeric draft synchronization and component-level parent state regression
{
  const totalDraftState = (value: string, synced: number): NumericDraft => ({ synced, value });

  // A draft synced to a previous prop is overridden by an external prop update.
  const staleDraft = totalDraftState("9", 15);
  assert.equal(numericDraftValue(staleDraft, 15), "9", "synced draft renders raw text");
  assert.equal(
    numericDraftValue(staleDraft, 34),
    "34",
    "external prop update overrides stale draft display",
  );
  assert.equal(
    commitNumericDraft(staleDraft, 34, 1, 50),
    null,
    "stale draft does not commit over an external prop update",
  );

  let total = 15;
  let calculations = 5;
  let totalChangeCalls = 0;
  let totalDraft: NumericDraft | null = null;
  const limit = 50;

  const onTotalChange = (nextTotal: number) => {
    totalChangeCalls += 1;
    total = nextTotal;
    calculations = Math.min(calculations, nextTotal);
  };
  const commitTotal = () => {
    const committed = commitNumericDraft(totalDraft, total, 1, limit);
    totalDraft = null;
    if (committed !== null && committed !== total) onTotalChange(committed);
  };

  // User clears Question count and types "2" then "5" without notifying the parent mid-typing.
  totalDraft = totalDraftState("", total);
  assert.equal(numericDraftValue(totalDraft, total), "", "clearing draft leaves input empty");
  assert.equal(totalChangeCalls, 0, "clearing draft does not emit onTotalChange");
  assert.equal(calculations, 5, "clearing draft does not clamp calculations");

  totalDraft = totalDraftState("2", total);
  assert.equal(numericDraftValue(totalDraft, total), "2", "first digit renders");
  assert.equal(totalChangeCalls, 0, "first digit does not emit onTotalChange");
  assert.equal(calculations, 5, "first digit does not clamp calculations to 2");

  totalDraft = totalDraftState("25", total);
  assert.equal(numericDraftValue(totalDraft, total), "25", "second digit renders");
  assert.equal(calculations, 5, "multi-digit typing preserves calculation count");
  commitTotal();
  assert.equal(total, 25, "committing multi-digit draft updates total to 25");
  assert.equal(calculations, 5, "saved calculation count is preserved after commit");
  assert.equal(totalDraft, null, "draft clears back to null after commit");
  assert.equal(totalChangeCalls, 1, "onTotalChange runs once on commit");

  // Empty blur restores previous bounded total without firing parent callback.
  totalDraft = totalDraftState("", total);
  commitTotal();
  assert.equal(total, 25, "empty blur restores previous total instead of snapping to 1");
  assert.equal(calculations, 5, "empty blur preserves saved calculations");
  assert.equal(totalChangeCalls, 1, "no-op empty blur does not fire onTotalChange");

  // External preset update overrides stale draft and stale blur cannot undo the preset.
  totalDraft = totalDraftState("9", total);
  const preset = applyBlueprintPreset(
    "pharmacokinetics",
    {
      total,
      multipleChoice: total - calculations,
      calculations,
      mode: "study",
      focus: { kind: "all" },
      documentIds: ["stale-doc"],
    },
    "simulation",
    [],
  );
  total = preset.total;
  calculations = preset.calculations;
  assert.equal(numericDraftValue(totalDraft, total), "34", "preset override replaces stale draft");
  assert.equal(commitNumericDraft(totalDraft, total, 1, limit), null, "stale draft commit is ignored");
  totalDraft = null;
  assert.equal(total, 34, "stale blur cannot revert preset total");
  assert.equal(calculations, 11, "preset calculations remain intact");

  // Calculation draft also defers parent updates until commit and respects stale sync.
  let calcCalls = 0;
  let calcDraft: NumericDraft | null = totalDraftState("2", calculations);
  const onCalculationsChange = (nextCalculations: number) => {
    calcCalls += 1;
    calculations = nextCalculations;
  };
  const commitCalculations = () => {
    const committed = commitNumericDraft(calcDraft, calculations, 0, total);
    calcDraft = null;
    if (committed !== null && committed !== calculations) onCalculationsChange(committed);
  };
  assert.equal(calcCalls, 0, "calculation draft change does not emit mid-typing");
  calcDraft = totalDraftState("4", calculations);
  commitCalculations();
  assert.equal(calculations, 4, "calculation draft commits on blur/Enter");
  assert.equal(calcCalls, 1, "onCalculationsChange runs once on commit");
  calcDraft = totalDraftState("9", calculations);
  calculations = 11;
  assert.equal(
    commitNumericDraft(calcDraft, calculations, 0, total),
    null,
    "stale calculation draft is ignored after external update",
  );
}

// 4. Preset selection clears stale documentIds across all presets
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

// 5. Frontend-to-backend canCalculate parity with settingsIssue() template filter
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
        [
          "slide",
          "handout",
          "supplement",
          "study-guide",
          "reference",
          "calculation-reference",
          "drugs",
          "assignment",
          "case",
        ].includes(kind),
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

// 6. Existing objective filtering helper remains intact (PR #203 coverage)
{
  const objectives: Objective[] = [
    { id: "obj-1", topic: "Renal", title: "Calculate creatinine clearance" },
    { id: "obj-2", topic: "Hepatic", title: "Describe first-pass metabolism" },
  ];
  const groups = filterObjectivesByTopic(objectives, ["Renal", "Hepatic"], "creatinine");
  assert.deepEqual(groups, [{ topic: "Renal", items: [objectives[0]] }]);
}

// 7. Component input wiring keeps parent callbacks commit-only (blur/Enter), never per keystroke
{
  const controls = fs.readFileSync(
    path.join(process.cwd(), "components/finals/ExamBuilderControls.tsx"),
    "utf8",
  );
  const totalStart = controls.indexOf("Question count");
  const calcStart = controls.indexOf("Calculation questions");
  assert.ok(totalStart > 0 && calcStart > totalStart, "numeric input labels exist");
  const totalField = controls.slice(totalStart, calcStart);
  assert.match(totalField, /onChange=\{\(event\) => \{\s*setTotalDraft\(\{ synced: boundedTotal, value: event\.target\.value \}\);/);
  assert.doesNotMatch(totalField, /onTotalChange\(/, "total input must not emit onTotalChange mid-typing");
  assert.match(totalField, /onBlur=\{commitTotal\}/);
  assert.match(totalField, /flushSync\(commitTotal\)/);

  const calcField = controls.slice(calcStart, controls.indexOf("</label>", calcStart));
  assert.match(calcField, /onChange=\{\(event\) => \{\s*setCalcDraft\(\{ synced: boundedCalculations, value: event\.target\.value \}\);/);
  assert.doesNotMatch(
    calcField,
    /onCalculationsChange\(/,
    "calculations input must not emit onCalculationsChange mid-typing",
  );
  assert.match(calcField, /onBlur=\{commitCalculations\}/);
  assert.match(calcField, /flushSync\(commitCalculations\)/);
}

console.log(
  "verify-exam-builder-controls: all checks passed (draft buffering, stale-draft sync, presets, and calculation eligibility).",
);
