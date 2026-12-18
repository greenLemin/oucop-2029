export type PracticeTool = "premade" | "ai" | "drills";

export function hasPracticeDrills(hasPremade: boolean, calculationTopics: readonly string[]): boolean {
  return hasPremade || calculationTopics.length > 0;
}

export function resolvePracticeTool(
  tool: string | null | undefined,
  hasPremade: boolean,
  calculationTopics: readonly string[],
): PracticeTool {
  const hasDrills = hasPracticeDrills(hasPremade, calculationTopics);
  if (tool === "drills" && hasDrills) return "drills";
  if (tool === "premade" && hasPremade) return "premade";
  if (tool === "ai") return "ai";
  return hasPremade ? "premade" : "ai";
}
