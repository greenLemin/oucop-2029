import {
  resolvePracticeTool as resolveCapabilityTool,
  type CoursePracticeCapabilities,
  type PracticeTool,
} from "./practice-capabilities";

export type { PracticeTool };

export type UnavailablePracticeTool = Exclude<PracticeTool, "ai">;

export type PracticeCapabilities = Pick<CoursePracticeCapabilities, "hasPremade" | "hasDrills">;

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

export function requestedUnavailablePracticeTool(
  requested: string | null | undefined,
  capabilities: PracticeCapabilities,
): UnavailablePracticeTool | undefined {
  const parsed = parsePracticeTool(requested);
  if (parsed === "premade" && !capabilities.hasPremade) return "premade";
  if (parsed === "drills" && !capabilities.hasDrills) return "drills";
  return undefined;
}

export function resolvePracticeTool(
  requested: string | null | undefined,
  capabilities: PracticeCapabilities,
): ResolvedPracticeTool {
  const tool = resolveCapabilityTool(requested, capabilities);
  const unavailable = requestedUnavailablePracticeTool(requested, capabilities);
  return unavailable ? { tool, requestedUnavailableTool: unavailable } : { tool };
}

export function unavailableToolMessage(
  tool: UnavailablePracticeTool,
  fallback: PracticeTool = "ai",
): string {
  const fallbackLabel = fallback === "drills" ? "quick drills" : "AI exams";
  return tool === "premade"
    ? `Premade exams aren’t available for this course right now. Showing ${fallbackLabel} instead.`
    : `Quick drills aren’t available for this course right now. Showing ${fallbackLabel} instead.`;
}
