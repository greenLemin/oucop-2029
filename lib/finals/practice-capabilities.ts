import { calculationDrillCapabilities } from "./calculation-templates";
import type { Objective } from "./types";

export type PracticeTool = "premade" | "ai" | "drills";

export type CoursePracticeCapabilities = {
  hasPremade: boolean;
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
  return capabilities.hasPremade ? "premade" : "ai";
}

export function resolvePracticeCapabilities({
  course,
  objectives,
  hasPremade,
  requestedTool,
}: {
  course: string;
  objectives: Objective[];
  hasPremade: boolean;
  requestedTool?: string | null;
}): CoursePracticeCapabilities {
  const { topics: calculationTopics } = calculationDrillCapabilities(course, objectives);
  const hasDrills = hasPremade || calculationTopics.length > 0;
  const initialTool = resolvePracticeTool(requestedTool, { hasPremade, hasDrills });
  return {
    hasPremade,
    calculationTopics,
    hasDrills,
    initialTool,
  };
}
