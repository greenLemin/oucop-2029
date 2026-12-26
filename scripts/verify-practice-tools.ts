import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  getPracticeCapabilities,
  parsePracticeTool,
  resolvePracticeTool,
  unavailableToolMessage,
} from "../lib/finals/practice-tools";
import { planSteps } from "../lib/finals/study-plan";

// Stub CSS module imports so client components can be SSR-tested under tsx.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css")) {
      return {
        shortCircuit: true,
        url: `data:text/javascript,export default new Proxy({}, { get: (_, k) => String(k) });`,
      };
    }
    return nextResolve(specifier, context);
  },
});

async function main() {
  // 1. Capability derivation
  assert.deepEqual(
    getPracticeCapabilities({ versions: ["V1"], calculationTopics: ["Clearance"] }),
    { hasPremade: true, hasDrills: true },
  );
  assert.deepEqual(
    getPracticeCapabilities({ versions: ["V1"], calculationTopics: [] }),
    { hasPremade: true, hasDrills: true },
  );
  assert.deepEqual(
    getPracticeCapabilities({ versions: [], calculationTopics: ["Clearance"] }),
    { hasPremade: false, hasDrills: true },
  );
  assert.deepEqual(
    getPracticeCapabilities({ versions: [], calculationTopics: [] }),
    { hasPremade: false, hasDrills: false },
  );

  // 2. Parsing and resolving tools across all capability matrices
  assert.equal(parsePracticeTool("premade"), "premade");
  assert.equal(parsePracticeTool("drills"), "drills");
  assert.equal(parsePracticeTool("ai"), "ai");
  assert.equal(parsePracticeTool("other"), undefined);
  assert.equal(parsePracticeTool(null), undefined);

  const aiOnly = { hasPremade: false, hasDrills: false };
  assert.deepEqual(resolvePracticeTool("premade", aiOnly), {
    tool: "ai",
    requestedUnavailableTool: "premade",
  });
  assert.deepEqual(resolvePracticeTool("drills", aiOnly), {
    tool: "ai",
    requestedUnavailableTool: "drills",
  });
  assert.deepEqual(resolvePracticeTool("ai", aiOnly), { tool: "ai" });
  assert.deepEqual(resolvePracticeTool(undefined, aiOnly), { tool: "ai" });
  assert.deepEqual(resolvePracticeTool("invalid", aiOnly), { tool: "ai" });

  const calcOnly = { hasPremade: false, hasDrills: true };
  assert.deepEqual(resolvePracticeTool("premade", calcOnly), {
    tool: "drills",
    requestedUnavailableTool: "premade",
  });
  assert.deepEqual(resolvePracticeTool("drills", calcOnly), { tool: "drills" });
  assert.deepEqual(resolvePracticeTool("ai", calcOnly), { tool: "ai" });
  assert.deepEqual(resolvePracticeTool(undefined, calcOnly), { tool: "drills" });

  const full = { hasPremade: true, hasDrills: true };
  assert.deepEqual(resolvePracticeTool("premade", full), { tool: "premade" });
  assert.deepEqual(resolvePracticeTool("drills", full), { tool: "drills" });
  assert.deepEqual(resolvePracticeTool("ai", full), { tool: "ai" });
  assert.deepEqual(resolvePracticeTool(undefined, full), { tool: "premade" });

  // 3. planSteps with hasDrills: true (default) vs hasDrills: false
  const drillSteps = planSteps(60, "Health Literacy", "HM-1");
  assert.equal(drillSteps.length, 4);
  assert.equal(drillSteps[0].href, "?tool=drills&objective=HM-1");
  assert.equal(drillSteps[1].href, "?tool=drills&objective=HM-1");

  const aiStepsNoMiss = planSteps(60, "Health Literacy", "HM-1", undefined, undefined, { hasDrills: false });
  assert.equal(aiStepsNoMiss.length, 4);
  assert.ok(
    aiStepsNoMiss.every((step) => !step.href.includes("tool=drills")),
    "planSteps with hasDrills: false must never emit ?tool=drills",
  );
  assert.equal(aiStepsNoMiss[0].href, "?tool=ai&objective=HM-1");
  assert.equal(aiStepsNoMiss[1].href, "?tool=ai&objective=HM-1");
  assert.equal(aiStepsNoMiss[2].href, "?view=tutor&objective=HM-1&mode=teach");
  assert.equal(aiStepsNoMiss[3].href, "?tool=ai&objective=HM-1");
  assert.equal(
    new Set(aiStepsNoMiss.map((step) => step.label)).size,
    aiStepsNoMiss.length,
    "planSteps labels must be unique for React keys",
  );

  const aiStepsWithMiss = planSteps(30, "Health Literacy", "HM-1", "att-1", "q-9", { hasDrills: false });
  assert.equal(aiStepsWithMiss[0].href, "?attempt=att-1&question=q-9");
  assert.equal(aiStepsWithMiss[1].href, "?tool=ai&objective=HM-1");
  assert.ok(aiStepsWithMiss.every((step) => !step.href.includes("tool=drills")));

  // 4. Practice initial rendering under unavailable initialTool props
  const { Practice } = await import("../components/finals/Practice");
  const { Bookshelf } = await import("../components/finals/Bookshelf");
  const { default: StudyDesk, NextFocusRibbon } = await import("../components/finals/StudyDesk");

  const basePracticeProps = {
    course: "pharmaceutical-care-i-health-module",
    documents: [],
    objectives: [{ id: "HM-1", title: "Health literacy", topic: "Communication" }],
    versionActivity: [],
    open: null,
    expired: null,
    activityUnavailable: false,
    format: { versions: {}, suggestedMinutes: 50, formulaPages: {} },
  };

  const aiOnlyDrillsHtml = renderToStaticMarkup(
    React.createElement(Practice, {
      ...basePracticeProps,
      versions: [],
      capabilities: {
        hasPremade: false,
        hasCatalogDrills: false,
        calculationTopics: [],
        hasDrills: false,
        initialTool: "drills",
      },
    }),
  );
  assert.ok(
    !aiOnlyDrillsHtml.includes('class="ai-workspace" hidden'),
    "AI workspace must be visible when initialTool='drills' is unavailable",
  );
  assert.ok(
    aiOnlyDrillsHtml.includes(unavailableToolMessage("drills")),
    "Fallback notice must explain that quick drills are unavailable",
  );
  assert.ok(
    !aiOnlyDrillsHtml.includes('aria-label="Practice tools"'),
    "PracticeChoices stays hidden when only AI exams exist",
  );

  const aiOnlyPremadeHtml = renderToStaticMarkup(
    React.createElement(Practice, {
      ...basePracticeProps,
      versions: [],
      capabilities: {
        hasPremade: false,
        hasCatalogDrills: false,
        calculationTopics: [],
        hasDrills: false,
        initialTool: "premade",
      },
    }),
  );
  assert.ok(
    !aiOnlyPremadeHtml.includes('class="ai-workspace" hidden'),
    "AI workspace must be visible when initialTool='premade' is unavailable",
  );
  assert.ok(
    aiOnlyPremadeHtml.includes(unavailableToolMessage("premade")),
    "Fallback notice must explain that premade exams are unavailable",
  );

  const serverResolvedFallbackHtml = renderToStaticMarkup(
    React.createElement(Practice, {
      ...basePracticeProps,
      versions: [],
      capabilities: {
        hasPremade: false,
        hasCatalogDrills: false,
        calculationTopics: [],
        hasDrills: false,
        initialTool: "ai",
      },
      requestedUnavailableTool: "drills",
    }),
  );
  assert.ok(!serverResolvedFallbackHtml.includes('class="ai-workspace" hidden'));
  assert.ok(serverResolvedFallbackHtml.includes(unavailableToolMessage("drills")));

  const calcOnlyDrillsHtml = renderToStaticMarkup(
    React.createElement(Practice, {
      ...basePracticeProps,
      versions: [],
      capabilities: {
        hasPremade: false,
        hasCatalogDrills: false,
        calculationTopics: ["Clearance"],
        hasDrills: true,
        initialTool: "drills",
      },
    }),
  );
  assert.ok(calcOnlyDrillsHtml.includes("Practice calculations"));
  assert.ok(calcOnlyDrillsHtml.includes('aria-label="Practice tools"'));
  assert.ok(!calcOnlyDrillsHtml.includes(unavailableToolMessage("drills")));

  const fullPremadeHtml = renderToStaticMarkup(
    React.createElement(Practice, {
      ...basePracticeProps,
      versions: ["V1"],
      capabilities: {
        hasPremade: true,
        hasCatalogDrills: true,
        calculationTopics: ["Clearance"],
        hasDrills: true,
        initialTool: "premade",
      },
      format: {
        versions: { V1: { total: 50, written: 0 } },
        suggestedMinutes: 50,
        formulaPages: {},
      },
    }),
  );
  assert.ok(fullPremadeHtml.includes("Choose an exam"));
  assert.ok(fullPremadeHtml.includes('aria-label="Practice tools"'));
  assert.ok(!fullPremadeHtml.includes(unavailableToolMessage("premade")));

  // 5. Bookshelf StudyTools capability filtering
  const bookshelfHtml = renderToStaticMarkup(
    React.createElement(Bookshelf, {
      signedIn: true,
      resume: null,
      recent: null,
      courses: [
        {
          id: "pharmaceutical-care-i-health-module",
          title: "Health Module",
          exams: 0,
          documents: 12,
          objectives: 10,
          hasPremade: false,
          hasDrills: false,
        },
        {
          id: "calc-only-course",
          title: "Calc Only",
          exams: 0,
          documents: 5,
          objectives: 6,
          hasPremade: false,
          hasDrills: true,
        },
        {
          id: "pharmacokinetics",
          title: "Pharmacokinetics",
          exams: 2,
          documents: 18,
          objectives: 20,
          hasPremade: true,
          hasDrills: true,
        },
      ],
    }),
  );
  assert.ok(
    !bookshelfHtml.includes("/courses/pharmaceutical-care-i-health-module?tool=premade"),
    "Health Module omits Premade exams shortcut when offline",
  );
  assert.ok(
    !bookshelfHtml.includes("/courses/pharmaceutical-care-i-health-module?tool=drills"),
    "Health Module omits Quick drills shortcut when offline",
  );
  assert.ok(
    bookshelfHtml.includes("/courses/pharmaceutical-care-i-health-module?tool=ai"),
    "Health Module keeps AI exams shortcut",
  );
  assert.ok(
    !bookshelfHtml.includes("/courses/calc-only-course?tool=premade"),
    "Calc-only course omits Premade exams shortcut",
  );
  assert.ok(
    bookshelfHtml.includes("/courses/calc-only-course?tool=drills"),
    "Calc-only course keeps Quick drills shortcut",
  );
  assert.ok(bookshelfHtml.includes("/courses/pharmacokinetics?tool=premade"));
  assert.ok(bookshelfHtml.includes("/courses/pharmacokinetics?tool=drills"));

  // 6. NextFocusRibbon and StudyDesk with hasDrills: false
  const stubStudy = {
    items: [],
    itemsById: new Map(),
    ready: true,
    status: "",
    save: () => true,
    remove: () => {},
    retry: () => {},
  };
  const coverage = [{ id: "HM-1", title: "Health literacy", topic: "Communication", answered: 3, correct: 1 }];

  const ribbonAiHtml = renderToStaticMarkup(
    React.createElement(NextFocusRibbon, {
      coverage,
      misses: [],
      study: stubStudy,
      clock: 0,
      hasDrills: false,
    }),
  );
  assert.ok(ribbonAiHtml.includes("?tool=ai&amp;objective=HM-1"));
  assert.ok(ribbonAiHtml.includes("Build AI exam"));
  assert.ok(!ribbonAiHtml.includes("tool=drills"));

  const ribbonDrillHtml = renderToStaticMarkup(
    React.createElement(NextFocusRibbon, {
      coverage,
      misses: [],
      study: stubStudy,
      clock: 0,
      hasDrills: true,
    }),
  );
  assert.ok(ribbonDrillHtml.includes("?tool=drills&amp;objective=HM-1"));

  const deskAiHtml = renderToStaticMarkup(
    React.createElement(StudyDesk, {
      course: "pharmaceutical-care-i-health-module",
      coverage,
      misses: [],
      study: stubStudy,
      hasDrills: false,
    }),
  );
  assert.ok(deskAiHtml.includes("?tool=ai&amp;objective=HM-1"));
  assert.ok(!deskAiHtml.includes("tool=drills"));

  console.log("verify-practice-tools: ok");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
