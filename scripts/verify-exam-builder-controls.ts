import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ExamBuilderControls,
  filterObjectivesByTopic,
} from "../components/finals/ExamBuilderControls";
import { findCourse } from "../lib/finals/catalog";
import { eligibleTemplates, templateCapacity } from "../lib/finals/calculation-templates";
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
  previewNumericDraft,
  resolveCalculationAvailability,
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

  // Live preview derives calculation max and summary from drafts without firing parent callbacks
  assert.match(controls, /previewTotal = previewNumericDraft\(totalDraft, boundedTotal, 1, safeLimit\)/);
  assert.match(controls, /max=\{previewTotal\}/);
  assert.match(controls, /estimateBuildTime\(previewTotal\)/);

  // One-click question count presets (5, 10, 20, 40) filtered to safeLimit
  assert.match(controls, /QUESTION_COUNT_PRESETS = \[5, 10, 20, 40\]/);
  assert.match(controls, /QUESTION_COUNT_PRESETS\.filter\(\(preset\) => preset <= safeLimit\)/);
  assert.match(controls, /aria-label="Question count presets"/);
}

// 8. previewNumericDraft parses valid integers, clamps to [min, max], and falls back cleanly
{
  // Null and stale drafts return the committed value clamped to [min, max]
  assert.equal(previewNumericDraft(null, 15, 1, 50), 15, "null draft previews committed value");
  assert.equal(
    previewNumericDraft(null, 10, 0, 5),
    5,
    "null draft clamps committed calculations to lower live previewTotal",
  );
  assert.equal(
    previewNumericDraft({ synced: 15, value: "9" }, 34, 1, 50),
    34,
    "stale draft ignores outdated text and previews updated committed value",
  );

  // Valid integers parse, trim, and clamp
  assert.equal(previewNumericDraft({ synced: 15, value: "25" }, 15, 1, 50), 25, "valid integer previews live");
  assert.equal(previewNumericDraft({ synced: 15, value: " 25 " }, 15, 1, 50), 25, "trimmed integer previews live");
  assert.equal(previewNumericDraft({ synced: 15, value: "025" }, 15, 1, 50), 25, "leading zeros preview live");
  assert.equal(previewNumericDraft({ synced: 15, value: "0" }, 15, 1, 50), 1, "zero total previews clamped to min=1");
  assert.equal(previewNumericDraft({ synced: 15, value: "-5" }, 15, 1, 50), 1, "negative total previews clamped to min=1");
  assert.equal(previewNumericDraft({ synced: 15, value: "999" }, 15, 1, 50), 50, "over-limit total previews clamped to max");
  assert.equal(previewNumericDraft({ synced: 5, value: "0" }, 5, 0, 25), 0, "zero calculations previews cleanly");
  assert.equal(previewNumericDraft({ synced: 5, value: "40" }, 5, 0, 25), 25, "over-total calculations previews clamped to previewTotal");

  // Empty and invalid drafts fall back to committed value (clamped to [min, max])
  assert.equal(previewNumericDraft({ synced: 15, value: "" }, 15, 1, 50), 15, "empty draft falls back to committed total");
  assert.equal(previewNumericDraft({ synced: 15, value: "   " }, 15, 1, 50), 15, "whitespace draft falls back to committed total");
  assert.equal(previewNumericDraft({ synced: 15, value: "abc" }, 15, 1, 50), 15, "non-numeric draft falls back to committed total");
  assert.equal(previewNumericDraft({ synced: 15, value: "12.5" }, 15, 1, 50), 15, "fractional draft falls back to committed total");
  assert.equal(previewNumericDraft({ synced: 15, value: "12abc" }, 15, 1, 50), 15, "trailing text falls back to committed total");

  // Multi-digit typing updates live preview without mutating committed calculations
  const committedTotal = 15;
  const committedCalculations = 5;
  const draftFirstDigit: NumericDraft = { synced: committedTotal, value: "2" };
  const previewTotal1 = previewNumericDraft(draftFirstDigit, committedTotal, 1, 50);
  const previewCalc1 = previewNumericDraft(null, committedCalculations, 0, previewTotal1);
  assert.equal(previewTotal1, 2, "typing first digit '2' previews total=2");
  assert.equal(previewCalc1, 2, "live preview clamps calculations to previewTotal=2");
  assert.equal(committedCalculations, 5, "committed calculations remains untouched mid-typing");

  const draftSecondDigit: NumericDraft = { synced: committedTotal, value: "25" };
  const previewTotal2 = previewNumericDraft(draftSecondDigit, committedTotal, 1, 50);
  const previewCalc2 = previewNumericDraft(null, committedCalculations, 0, previewTotal2);
  assert.equal(previewTotal2, 25, "typing second digit '25' previews total=25");
  assert.equal(previewCalc2, 5, "live preview restores full committed calculations=5");
}

// 9. Builder load gating and scoped error placement in CustomExams and GuestAIExams
{
  const customExams = fs.readFileSync(
    path.join(process.cwd(), "components/finals/CustomExams.tsx"),
    "utf8",
  );
  const guestExams = fs.readFileSync(
    path.join(process.cwd(), "components/finals/GuestAIExams.tsx"),
    "utf8",
  );

  for (const [name, src] of [
    ["CustomExams.tsx", customExams],
    ["GuestAIExams.tsx", guestExams],
  ] as const) {
    assert.match(src, /<ExamBuilderLoadGate\b/, `${name} uses shared ExamBuilderLoadGate`);
    assert.match(src, /useState\(""\);\s*const \[createError, setCreateError\]/, `${name} splits loadError and createError`);
    assert.match(src, /const \[listError, setListError\] = useState\(""\)/, `${name} defines scoped listError`);

    const builderStart = src.indexOf("ai-builder-panel");
    const actionsPos = src.indexOf("custom-actions");
    const createErrPos = src.indexOf("{createError && <Notice error>{createError}</Notice>}");
    assert.ok(
      builderStart > 0 && createErrPos > builderStart && createErrPos < actionsPos,
      `${name} renders createError inside .ai-builder-panel above .custom-actions`,
    );

    const ledgerStart = src.indexOf("ledger-section");
    const listPos = src.indexOf("content-list");
    const listErrPos = src.indexOf("{listError && <Notice error>{listError}</Notice>}");
    assert.ok(
      ledgerStart > 0 && listErrPos > ledgerStart && listErrPos < listPos,
      `${name} renders listError inside .ledger-section above .content-list`,
    );
  }

  assert.match(
    customExams,
    /ready=\{library\?\.generationReady === true\}/,
    "CustomExams gates builder form strictly on library?.generationReady === true",
  );
  assert.match(
    guestExams,
    /ready=\{availability\?\.available === true\}/,
    "GuestAIExams gates builder form strictly on availability?.available === true",
  );
}

// 10. Scope-filtered calculation templates and domain-constrained templateCapacity / settingsIssue
{
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export const env = {};", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  const { settingsIssue } = await import("../lib/finals/custom-generator");

  const pk = findCourse("pharmacokinetics");
  assert.ok(pk, "pharmacokinetics course exists");
  const l1Objectives = finalObjectives(pk.data).filter(({ id }) => id === "L1-LO5" || id === "L1-LO3");

  // Teaching page filtering: l1-slides page 19 allows vancomycin-auc-mic, excludes p. 32 & p. 37 templates.
  const pageScopedData = {
    ...pk.data,
    finalScope: {
      ...(pk.data.finalScope ?? { excludedObjectiveIds: [], teaching: {}, topics: [] }),
      teaching: { "l1-slides": [19] },
    },
  };
  const scopedTemplates = eligibleTemplates("pharmacokinetics", l1Objectives, pageScopedData);
  assert.deepEqual(
    scopedTemplates.map(({ id }) => id),
    ["vancomycin-auc-mic"],
    "eligibleTemplates filters out templates whose sourceRefs fall outside finalScope.teaching pages",
  );

  // Domain-constrained capacity: vancomycin-elimination-rate requires c1 > c2 and t2 > t1.
  const elimTemplate = eligibleTemplates("pharmacokinetics", finalObjectives(pk.data)).find(
    ({ id }) => id === "vancomycin-elimination-rate",
  );
  assert.ok(elimTemplate, "vancomycin-elimination-rate template exists");
  assert.equal(
    templateCapacity({
      ...elimTemplate,
      inputs: [
        { id: "c1", unit: "mg/L", min: 18, max: 20, step: 1 },
        { id: "c2", unit: "mg/L", min: 18, max: 20, step: 1 },
        { id: "t1", unit: "h", min: 1, max: 1, step: 1 },
        { id: "t2", unit: "h", min: 5, max: 5, step: 1 },
      ],
    }),
    3,
    "templateCapacity counts only domain-valid tuples where c1 > c2 (3 of 9 raw combinations)",
  );
  assert.equal(
    templateCapacity({
      ...elimTemplate,
      inputs: [
        { id: "c1", unit: "mg/L", min: 10, max: 12, step: 1 },
        { id: "c2", unit: "mg/L", min: 15, max: 17, step: 1 },
        { id: "t1", unit: "h", min: 1, max: 1, step: 1 },
        { id: "t2", unit: "h", min: 5, max: 5, step: 1 },
      ],
    }),
    0,
    "templateCapacity returns 0 when no tuple satisfies template domain constraints",
  );
  assert.equal(
    templateCapacity(elimTemplate, 5),
    5,
    "templateCapacity stops early once the requested limit is reached",
  );
  assert.equal(templateCapacity(elimTemplate, 0), 0, "templateCapacity returns 0 for non-positive limit");

  // settingsIssue enforces finalScope.teaching page limits and exact calculation capacity.
  const baseScope = { user: "u1", course: "pharmacokinetics", courseTitle: pk.title, data: pageScopedData };
  assert.match(
    settingsIssue(baseScope, {
      total: 5,
      multipleChoice: 4,
      calculations: 1,
      mode: "study",
      focus: { kind: "objectives", ids: ["L1-LO5"] },
    }) ?? "",
    /No supported calculation formulas/,
    "settingsIssue rejects calculations when finalScope.teaching excludes all template pages for the focus",
  );

  // Allowing only l1-slides p. 32 leaves vancomycin-continuous-auc (25 valid values: 16..28 step 0.5).
  const singleTemplateData = {
    ...pk.data,
    finalScope: {
      ...(pk.data.finalScope ?? { excludedObjectiveIds: [], teaching: {}, topics: [] }),
      teaching: { "l1-slides": [32] },
    },
  };
  const singleScope = { user: "u1", course: "pharmacokinetics", courseTitle: pk.title, data: singleTemplateData };
  assert.equal(
    settingsIssue(singleScope, {
      total: 25,
      multipleChoice: 0,
      calculations: 25,
      mode: "study",
      focus: { kind: "objectives", ids: ["L1-LO5"] },
    }),
    null,
    "settingsIssue accepts calculations up to exact scope-filtered template capacity",
  );
  assert.match(
    settingsIssue(singleScope, {
      total: 26,
      multipleChoice: 0,
      calculations: 26,
      mode: "study",
      focus: { kind: "objectives", ids: ["L1-LO5"] },
    }) ?? "",
    /too few unique calculation variants/i,
    "settingsIssue rejects calculations exceeding scope-filtered template capacity",
  );
}

// 11. Centralized calculation fallback state, plain-language copy, and inline ExamBuilderControls rendering
{
  // Available state preserves requested calculations and hides fallback notice
  const available = resolveCalculationAvailability({
    total: 34,
    requestedCalculations: 11,
    focusCanCalculate: true,
    selectionCanCalculate: true,
    hasDocumentFilters: false,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  assert.deepEqual(available, {
    canCalculate: true,
    showCalculations: true,
    requestedCalculations: 11,
    calculations: 11,
    multipleChoice: 23,
    reason: "available",
    notice: null,
  });

  // Available state clamps requested calculations to total
  const clampedAvailable = resolveCalculationAvailability({
    total: 5,
    requestedCalculations: 11,
    focusCanCalculate: true,
    selectionCanCalculate: true,
    hasDocumentFilters: false,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  assert.equal(clampedAvailable.calculations, 5);
  assert.equal(clampedAvailable.multipleChoice, 0);
  assert.equal(clampedAvailable.notice, null);

  // customOnly hides calculations and never shows fallback notice
  const customOnlyState = resolveCalculationAvailability({
    total: 10,
    requestedCalculations: 4,
    focusCanCalculate: true,
    selectionCanCalculate: true,
    hasDocumentFilters: true,
    hasSelection: true,
    capabilitiesLoaded: true,
    customOnly: true,
  });
  assert.equal(customOnlyState.canCalculate, false);
  assert.equal(customOnlyState.showCalculations, false);
  assert.equal(customOnlyState.calculations, 0);
  assert.equal(customOnlyState.multipleChoice, 10);
  assert.equal(customOnlyState.reason, "custom-only");
  assert.equal(customOnlyState.notice, null);

  // Loading capabilities hides calculations and suppresses fallback notice
  const loadingState = resolveCalculationAvailability({
    total: 10,
    requestedCalculations: 4,
    focusCanCalculate: false,
    selectionCanCalculate: false,
    hasDocumentFilters: false,
    hasSelection: true,
    capabilitiesLoaded: false,
  });
  assert.equal(loadingState.reason, "loading");
  assert.equal(loadingState.showCalculations, false);
  assert.equal(loadingState.calculations, 0);
  assert.equal(loadingState.multipleChoice, 10);
  assert.equal(loadingState.notice, null);

  // Empty selection hides calculations and suppresses fallback notice
  const emptySelectionState = resolveCalculationAvailability({
    total: 10,
    requestedCalculations: 4,
    focusCanCalculate: false,
    selectionCanCalculate: false,
    hasDocumentFilters: false,
    hasSelection: false,
    capabilitiesLoaded: true,
  });
  assert.equal(emptySelectionState.reason, "no-selection");
  assert.equal(emptySelectionState.showCalculations, false);
  assert.equal(emptySelectionState.calculations, 0);
  assert.equal(emptySelectionState.multipleChoice, 10);
  assert.equal(emptySelectionState.notice, null);

  // Non-calculation focus with requestedCalculations === 0 suppresses fallback notice
  const focusUnsupportedZero = resolveCalculationAvailability({
    total: 10,
    requestedCalculations: 0,
    focusCanCalculate: false,
    selectionCanCalculate: false,
    hasDocumentFilters: false,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  assert.equal(focusUnsupportedZero.reason, "focus-unsupported");
  assert.equal(focusUnsupportedZero.showCalculations, false);
  assert.equal(focusUnsupportedZero.calculations, 0);
  assert.equal(focusUnsupportedZero.multipleChoice, 10);
  assert.equal(focusUnsupportedZero.notice, null);

  // Non-calculation focus with non-zero requestedCalculations falls back to MC-only with plain-language notice
  const focusUnsupportedFallback = resolveCalculationAvailability({
    total: 15,
    requestedCalculations: 5,
    focusCanCalculate: false,
    selectionCanCalculate: false,
    hasDocumentFilters: false,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  assert.equal(focusUnsupportedFallback.reason, "focus-unsupported");
  assert.equal(focusUnsupportedFallback.showCalculations, false);
  assert.equal(focusUnsupportedFallback.calculations, 0);
  assert.equal(focusUnsupportedFallback.multipleChoice, 15);
  assert.ok(focusUnsupportedFallback.notice, "focus fallback shows inline notice");
  assert.match(focusUnsupportedFallback.notice, /multiple-choice questions only/i);
  assert.doesNotMatch(focusUnsupportedFallback.notice, /\bmix\b|template|clamp/i);

  // Document filters excluding calculation formulas show document-filter notice (for both 0 and >0 requested)
  for (const requested of [0, 6]) {
    const docFilterFallback = resolveCalculationAvailability({
      total: 20,
      requestedCalculations: requested,
      focusCanCalculate: true,
      selectionCanCalculate: false,
      hasDocumentFilters: true,
      hasSelection: true,
      capabilitiesLoaded: true,
    });
    assert.equal(docFilterFallback.reason, "document-filters");
    assert.equal(docFilterFallback.showCalculations, false);
    assert.equal(docFilterFallback.calculations, 0);
    assert.equal(docFilterFallback.multipleChoice, 20);
    assert.ok(docFilterFallback.notice, "document-filter fallback shows inline notice");
    assert.match(docFilterFallback.notice, /document filters exclude calculation formulas/i);
    assert.match(docFilterFallback.notice, /multiple-choice questions only/i);
    assert.match(docFilterFallback.notice, /clear filters/i);
    assert.doesNotMatch(docFilterFallback.notice, /\bmix\b|template|clamp/i);
  }

  // Document filters on a non-calculation focus classify as focus-unsupported (not document-filters)
  const docFilterOnNonCalcFocus = resolveCalculationAvailability({
    total: 10,
    requestedCalculations: 3,
    focusCanCalculate: false,
    selectionCanCalculate: false,
    hasDocumentFilters: true,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  assert.equal(docFilterOnNonCalcFocus.reason, "focus-unsupported");

  // Switching from simulation preset to a non-calculation focus and back restores requested calculations
  const sim = applyBlueprintPreset(
    "pharmacokinetics",
    { total: 5, multipleChoice: 5, calculations: 0, mode: "study", focus: { kind: "all" } },
    "simulation",
    [],
  );
  const preservedRequestedCalculations = sim.calculations;
  assert.equal(preservedRequestedCalculations, 11);

  const narrowedFallback = resolveCalculationAvailability({
    total: sim.total,
    requestedCalculations: preservedRequestedCalculations,
    focusCanCalculate: false,
    selectionCanCalculate: false,
    hasDocumentFilters: false,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  assert.equal(narrowedFallback.calculations, 0);
  assert.equal(narrowedFallback.multipleChoice, 34);
  assert.equal(narrowedFallback.reason, "focus-unsupported");
  assert.ok(narrowedFallback.notice);

  const restoredEligible = resolveCalculationAvailability({
    total: sim.total,
    requestedCalculations: preservedRequestedCalculations,
    focusCanCalculate: true,
    selectionCanCalculate: true,
    hasDocumentFilters: false,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  assert.equal(restoredEligible.calculations, 11);
  assert.equal(restoredEligible.multipleChoice, 23);
  assert.equal(restoredEligible.showCalculations, true);
  assert.equal(restoredEligible.notice, null);

  // SSR render of ExamBuilderControls verifies hidden calculation input and inline note placement
  const baseControlProps = {
    course: "pharmacokinetics",
    objectives: [
      { id: "L1-LO1", topic: "Concepts", title: "Explain bioavailability" },
      { id: "L1-LO5", topic: "Vancomycin", title: "Calculate vancomycin AUC" },
    ] satisfies Objective[],
    documents: [
      { id: "doc-1", title: "Lecture 1 Slides", group: "Lectures", kind: "slide", pages: 20 },
    ],
    scope: "lectures" as const,
    ids: ["Concepts"],
    documentIds: [],
    total: 15,
    calculations: 0,
    difficulty: "mixed" as const,
    limit: 50,
    onScopeChange: () => {},
    onToggleId: () => {},
    onToggleDocument: () => {},
    onClearFilters: () => {},
    onTotalChange: () => {},
    onCalculationsChange: () => {},
    onDifficultyChange: () => {},
  };

  const focusFallbackHtml = renderToStaticMarkup(
    React.createElement(ExamBuilderControls, {
      ...baseControlProps,
      showCalculations: focusUnsupportedFallback.showCalculations,
      calculationAvailability: focusUnsupportedFallback,
    }),
  );
  assert.doesNotMatch(
    focusFallbackHtml,
    /Calculation questions/,
    "Calculation questions input is hidden during focus fallback",
  );
  assert.match(focusFallbackHtml, /15 multiple choice/);
  const mixSummaryIdx = focusFallbackHtml.indexOf("builder-mix-summary");
  const calcNoteIdx = focusFallbackHtml.indexOf("builder-calculation-note");
  assert.ok(
    mixSummaryIdx > 0 && calcNoteIdx > mixSummaryIdx,
    "Fallback guidance renders directly below builder-mix-summary",
  );
  assert.ok(
    focusFallbackHtml.includes(focusUnsupportedFallback.notice!),
    "Focus fallback notice text renders inside ExamBuilderControls",
  );
  assert.doesNotMatch(focusFallbackHtml, /Adjust your selection or mix/i);

  const docFilterFallback = resolveCalculationAvailability({
    total: 15,
    requestedCalculations: 4,
    focusCanCalculate: true,
    selectionCanCalculate: false,
    hasDocumentFilters: true,
    hasSelection: true,
    capabilitiesLoaded: true,
  });
  const docFilterHtml = renderToStaticMarkup(
    React.createElement(ExamBuilderControls, {
      ...baseControlProps,
      documentIds: ["doc-1"],
      showCalculations: docFilterFallback.showCalculations,
      calculationAvailability: docFilterFallback,
    }),
  );
  assert.doesNotMatch(docFilterHtml, /Calculation questions/);
  assert.ok(docFilterHtml.includes(docFilterFallback.notice!));

  const availableHtml = renderToStaticMarkup(
    React.createElement(ExamBuilderControls, {
      ...baseControlProps,
      calculations: 5,
      showCalculations: available.showCalculations,
      calculationAvailability: available,
    }),
  );
  assert.match(availableHtml, /Calculation questions/);
  assert.doesNotMatch(availableHtml, /builder-calculation-note/);

  // Both parent builders wire resolveCalculationAvailability and contain no duplicate warning blocks
  for (const file of ["components/finals/CustomExams.tsx", "components/finals/GuestAIExams.tsx"]) {
    const src = fs.readFileSync(path.join(process.cwd(), file), "utf8");
    assert.match(src, /resolveCalculationAvailability\(/, `${file} uses shared resolveCalculationAvailability`);
    assert.match(
      src,
      /calculationAvailability=\{calculationAvailability\}/,
      `${file} passes calculationAvailability to ExamBuilderControls`,
    );
    assert.doesNotMatch(
      src,
      /Adjust your selection or mix/i,
      `${file} removes contradictory mix-adjustment warning`,
    );
    assert.doesNotMatch(
      src,
      /Selected document filters exclude/i,
      `${file} removes duplicate document-filter warning`,
    );
  }
}

console.log(
  "verify-exam-builder-controls: all checks passed (draft buffering, live preview, load gating, scoped errors, presets, and calculation eligibility).",
);
