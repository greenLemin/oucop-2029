import { calculationDrillCapabilities } from "./calculation-templates";
import type { Objective, Question } from "./types";

export type PracticeTool = "premade" | "ai" | "drills";

export type CoursePracticeCapabilities = {
  hasPremade: boolean;
  hasCatalogDrills: boolean;
  calculationTopics: string[];
  hasDrills: boolean;
  initialTool: PracticeTool;
};

export function resolvePracticeTool(
  requested: string | null | undefined,
  capabilities: Pick<CoursePracticeCapabilities, "hasPremade" | "hasDrills">,
): PracticeTool {
  if (requested === "drills" && capabilities.hasDrills) return "drills";
  if (requested === "premade" && capabilities.hasPremade) return "premade";
  if (requested === "ai") return "ai";
  if (capabilities.hasPremade) return "premade";
  if (capabilities.hasDrills) return "drills";
  return "ai";
}

export function resolvePracticeCapabilities({
  course,
  objectives,
  hasPremade,
  hasDrills,
  drills,
  requestedTool,
}: {
  course: string;
  objectives: Objective[];
  hasPremade: boolean;
  /** Whether the course has any active drill-bank questions, computed from its drill pool. */
  hasDrills?: boolean;
  /** Optional raw drill bank used to derive whether active drill questions exist. */
  drills?: readonly Pick<Question, "archived" | "objectiveIds">[];
  requestedTool?: string | null;
}): CoursePracticeCapabilities {
  const { topics: calculationTopics } = calculationDrillCapabilities(course, objectives);
  const activeObjectives = new Set(objectives.map(({ id }) => id));
  const hasDrillBank =
    hasDrills ??
    Boolean(
      drills?.some(
        (question) =>
          !question.archived &&
          question.objectiveIds.every((id) => activeObjectives.has(id)),
      ),
    );
  const hasCatalogDrills = hasPremade || hasDrillBank;
  const drillsAvailable = hasCatalogDrills || calculationTopics.length > 0;
  const initialTool = resolvePracticeTool(requestedTool, {
    hasPremade,
    hasDrills: drillsAvailable,
  });
  return {
    hasPremade,
    hasCatalogDrills,
    calculationTopics,
    hasDrills: drillsAvailable,
    initialTool,
  };
}
