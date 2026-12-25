export type PracticeTool = "premade" | "ai" | "drills";

export type UnavailablePracticeTool = Exclude<PracticeTool, "ai">;

export type PracticeCapabilities = {
  hasPremade: boolean;
  hasDrills: boolean;
};

export type ResolvedPracticeTool = {
  tool: PracticeTool;
  requestedUnavailableTool?: UnavailablePracticeTool;
};

export function parsePracticeTool(raw: string | null | undefined): PracticeTool | undefined {
  return raw === "premade" || raw === "ai" || raw === "drills" ? raw : undefined;
}

export function getPracticeCapabilities({
  versions,
  calculationTopics,
}: {
  versions: readonly string[];
  calculationTopics: readonly string[];
}): PracticeCapabilities {
  const hasPremade = versions.length > 0;
  return {
    hasPremade,
    hasDrills: hasPremade || calculationTopics.length > 0,
  };
}

export function resolvePracticeTool(
  requested: string | null | undefined,
  capabilities: PracticeCapabilities,
): ResolvedPracticeTool {
  const parsed = parsePracticeTool(requested);
  if (parsed === "premade") {
    return capabilities.hasPremade
      ? { tool: "premade" }
      : { tool: "ai", requestedUnavailableTool: "premade" };
  }
  if (parsed === "drills") {
    return capabilities.hasDrills
      ? { tool: "drills" }
      : { tool: "ai", requestedUnavailableTool: "drills" };
  }
  if (parsed === "ai") {
    return { tool: "ai" };
  }
  return { tool: capabilities.hasPremade ? "premade" : "ai" };
}

export function unavailableToolMessage(tool: UnavailablePracticeTool): string {
  return tool === "premade"
    ? "Premade exams aren’t available for this course right now. Showing AI exams instead."
    : "Quick drills aren’t available for this course right now. Showing AI exams instead.";
}
