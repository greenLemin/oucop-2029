export const modes = {
  ask: "Ask",
  teach: "Teach me",
  hint: "Hint",
  compare: "Compare",
  calculation: "Calculation",
  case: "Case practice",
  guide: "Study guide",
  cards: "Flashcards",
  quiz: "Quiz",
};
export type StudyMode = keyof typeof modes;
export type Preferences = {
  mode: StudyMode;
  depth: "brief" | "standard" | "detailed";
  count: number;
  difficulty: "foundational" | "exam" | "challenge";
};
export function initialPreferences(mode?: string): Preferences {
  return {
    mode: mode && Object.hasOwn(modes, mode) ? (mode as StudyMode) : "ask",
    depth: "standard",
    count: 5,
    difficulty: "exam",
  };
}
export const directions: Record<StudyMode, string> = {
  ask: "",
  teach:
    "Explain the concept in plain language. Give an example, then ask one short check for understanding.",
  hint: "Give a single next-step hint. Withhold the answer, option letters, result, and worked solution even if present in context.",
  compare:
    "Contrast each relevant alternative in a compact table. State the discriminating clue and explain why tempting alternatives fail. Note any conflicting source claims.",
  calculation:
    "Start with the target and given values. Show the equation, substitutions, units, rounding and a sanity check. Identify the first incorrect step when shown. Do not invent missing inputs.",
  case: "Present one short fictional exam case using details supported by the course. Ask for the next decision and wait for the student's response before explaining it.",
  guide:
    "Build a concise study guide grouped by objective. Include key distinctions, applicable formulas, traps, self-check questions, then a separate answer key. Cite each section and flag missing coverage.",
  cards:
    "Return only flashcards. One per line in the exact format Question :: Short answer [S1]. Use one testable fact per card and cite the actual supporting source. Skip unsupported facts.",
  quiz: "Write new exam-style questions with one unambiguous answer and plausible alternatives, using the same concept but different details from any supplied question.",
};
