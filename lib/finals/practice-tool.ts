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
