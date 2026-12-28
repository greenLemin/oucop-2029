const LETTERS = ["A", "B", "C", "D", "E"] as const;

function remapRationaleLetters(rationale: string, oldToNew: number[]) {
  const placeholders = oldToNew.map((_, index) => `\u0000${index}\u0000`);
  let next = rationale;
  oldToNew.forEach((_, oldIndex) => {
    const letter = LETTERS[oldIndex];
    if (!letter) return;
    next = next.replace(
      new RegExp(`\\b((?:option|choice|answer)\\s+\\(?)${letter}(\\)?)`, "gi"),
      `$1${placeholders[oldIndex]}$2`,
    );
    next = next.replace(
      new RegExp(`(^|[.;:!?]\\s+)\\(?${letter}\\)?(?=\\s+is\\s+the\\s+(?:correct|right|best))`, "g"),
      `$1${placeholders[oldIndex]}`,
    );
  });
  oldToNew.forEach((newIndex, oldIndex) => {
    const letter = LETTERS[newIndex];
    if (!letter) return;
    next = next.replaceAll(placeholders[oldIndex], letter);
  });
  return next;
}

export function shuffleQuizQuestion<T extends { choices: string[]; answer: number; rationale?: string }>(
  question: T,
  random: () => number = Math.random,
): T {
  const arrangement = question.choices
    .map((text, index) => ({ text, index, correct: index === question.answer, order: random() }))
    .sort((a, b) => a.order - b.order);
  const oldToNew = question.choices.map((_, oldIndex) => arrangement.findIndex((item) => item.index === oldIndex));
  return {
    ...question,
    choices: arrangement.map(({ text }) => text),
    answer: arrangement.findIndex(({ correct }) => correct),
    ...(typeof question.rationale === "string"
      ? { rationale: remapRationaleLetters(question.rationale, oldToNew) }
      : {}),
  };
}
