import type { RunInput } from "./store";

export function isSocialTurn(text: string, input: RunInput) {
  return (
    !input.sourceIds?.length &&
    !input.attachmentIds?.length &&
    !input.evidenceOnly &&
    !input.studyContext &&
    !input.quiz &&
    !input.quizFromId &&
    !input.drillQuizId &&
    !input.study &&
    (!input.preferences || input.preferences.mode === "ask") &&
    /^(?:h+i+|he+y+|he+llo+|yo+|howdy|sup|what[’']?s up|good (?:morning|evening|afternoon)|thanks?(?: you)?|thank you|ty|test|hello there)[!.?\s]*$/i.test(
      text.trim(),
    )
  );
}

export function automaticEffort(
  text: string,
  input: RunInput,
  efforts: readonly string[],
) {
  const demanding =
    input.preferences?.depth === "detailed" ||
    ["calculation", "case", "guide", "compare"].includes(
      input.preferences?.mode ?? "",
    ) ||
    /\b(calculate|derive|compare|solve|step.by.step)\b/i.test(text);
  const choices = demanding ? ["medium", "high", "low"] : ["off", "low", "medium"];
  return choices.find((level) => efforts.includes(level)) ?? efforts[0];
}
