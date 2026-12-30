import { courseLink } from "./links";

export type PracticeTool = "premade" | "ai" | "drills";

export type CoursePracticeCapabilities = {
  hasPremade: boolean;
  hasCatalogDrills: boolean;
  drillableObjectiveIds: string[];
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

export function filterDrillableObjectives<T extends { id: string }>(
  objectives: readonly T[],
  drillableObjectiveIds: readonly string[],
): T[] {
  const drillable = new Set(drillableObjectiveIds);
  return objectives.filter((item) => drillable.has(item.id));
}

export type DrillFocusStatus<T extends { id: string } = { id: string }> =
  | { kind: "mixed" }
  | { kind: "focused"; objective: T }
  | { kind: "unavailable"; objective: T };

export function resolveDrillFocusStatus<T extends { id: string }>(
  requestedObjective: string | null | undefined,
  objectives: readonly T[],
  drillableObjectiveIds: readonly string[],
): DrillFocusStatus<T> {
  if (!requestedObjective) return { kind: "mixed" };
  const objective = objectives.find((item) => item.id === requestedObjective);
  if (!objective) return { kind: "mixed" };
  const drillable = new Set(drillableObjectiveIds);
  if (drillable.has(objective.id)) {
    return { kind: "focused", objective };
  }
  return { kind: "unavailable", objective };
}

export function resolveDrillFocus(
  requestedObjective: string | null | undefined,
  objectives: readonly { id: string }[],
  drillableObjectiveIds: readonly string[],
): string {
  if (!requestedObjective) return "mixed";
  const drillable = new Set(drillableObjectiveIds);
  return objectives.some((item) => item.id === requestedObjective) && drillable.has(requestedObjective)
    ? requestedObjective
    : "mixed";
}

export function resolveZeroMissedExamCta(
  course: string,
  capabilities: Pick<CoursePracticeCapabilities, "hasDrills" | "hasPremade">,
): { label: string; href: string } {
  const base = courseLink(course);
  if (capabilities.hasDrills) {
    return { label: "Start a new drill", href: base + "?tool=drills" };
  }
  if (capabilities.hasPremade) {
    return { label: "Choose another exam", href: base + "?tool=premade" };
  }
  return { label: "Build an AI exam", href: base + "?tool=ai" };
}
