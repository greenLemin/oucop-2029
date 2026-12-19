export const DEFAULT_SEARCH_PURPOSES = [
  "teaching",
  "reference",
  "formula",
] as const;
export const CHUNKABLE_PURPOSES = [
  "teaching",
  "reference",
  "formula",
  "practice",
  "key",
] as const;
export const HINT_SELECTED_SEARCH_PURPOSES = [
  "teaching",
  "reference",
  "formula",
  "practice",
] as const;
export const FULL_SELECTED_SEARCH_PURPOSES = [
  "teaching",
  "reference",
  "formula",
  "practice",
  "key",
] as const;

const assessmentKinds = new Set(["exam", "exam-key", "assignment-key"]);

export function selectedSearchPurposes(
  kinds: readonly (string | undefined)[],
  hint: boolean,
) {
  if (!kinds.some((kind) => kind && assessmentKinds.has(kind)))
    return undefined;
  return hint
    ? [...HINT_SELECTED_SEARCH_PURPOSES]
    : [...FULL_SELECTED_SEARCH_PURPOSES];
}
