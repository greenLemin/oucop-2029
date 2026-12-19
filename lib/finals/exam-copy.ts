import { FinalsError } from "./db";
import type { BuildState } from "./custom-store";
import type { Question } from "./types";
import type { CustomSettings } from "./custom-types";

/** Always fork a snapshot, preserving the draft, history and existing attempts. */
export function copyExam(
  settings: CustomSettings,
  original: Question[],
  replace?: number,
): BuildState {
  if (
    !original.length ||
    (replace !== undefined &&
      (!original[replace - 1] || original.length !== settings.total))
  )
    throw new FinalsError("Select an available question to replace.", 409);
  const questions = original
    .filter((_, i) => i + 1 !== replace)
    .map((q, i) => ({ ...q, number: i + 1 }));
  const calculations = questions.filter((q) => q.fields?.length).length;
  return {
    settings: replace
      ? { ...settings, grounded: true }
      : {
          ...settings,
          total: questions.length,
          calculations,
          multipleChoice: questions.length - calculations,
        },
    questions,
    stalls: 0,
    issue: null,
    ...(replace
      ? { excluded: [original[replace - 1]], replacement: replace }
      : {}),
  };
}
