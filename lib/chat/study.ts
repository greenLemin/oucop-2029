export const modes = {
  ask: "Ask", teach: "Teach me", hint: "Hint", compare: "Compare", calculation: "Calculation",
  case: "Case practice", guide: "Study guide", cards: "Flashcards", quiz: "Quiz"
};
export type StudyMode = keyof typeof modes;
export type Preferences = {mode:StudyMode; depth:"brief"|"standard"|"detailed"; count:number; difficulty:"foundational"|"exam"|"challenge"};
export function initialPreferences(mode?:string):Preferences {
  return {mode:mode && Object.hasOwn(modes,mode)?mode as StudyMode:"ask",depth:"standard", count:5,difficulty:"exam"};
}
export const directions:Record<StudyMode,string> = {
  ask:"",
  teach:"Teach from the prerequisite idea to the mechanism and then its consequence. Use one concrete example or analogy and say where the analogy breaks down. End with one short check for understanding and wait.",
  hint:"Give a single next-step hint. Withhold the answer, option letters, result, and worked solution even if present in context. If an earlier hint was already given, make this one slightly more specific.",
  compare:"Contrast each relevant alternative in a compact table whose rows are the features that actually differ. State the discriminating clue and explain why tempting alternatives fail. Note any conflicting source claims or a side the sources do not cover.",
  calculation:"Start with the target and given values. Show the equation, substitutions, units, rounding and a sanity check. Identify the first incorrect step when shown. Do not invent missing inputs. Label the final result clearly.",
  case:"Present one short fictional exam case using details supported by the course. Ask for the next decision and wait for the student's response before explaining it. When the student answers, grade that decision against the sources and, if correct, raise the difficulty of the next case.",
  guide:"Build a concise study guide grouped by objective or concept. Include key distinctions, applicable formulas, traps, self-check questions, then a separate answer key. Cite each section and flag missing coverage.",
  cards:"Return only flashcards. One per line in the exact format Question :: Short answer [S1]. Use one testable fact per card and cite the actual supporting source. Each question must make sense without this conversation. Skip unsupported or repeated facts.",
  quiz:"Write new exam-style questions with one unambiguous answer and plausible alternatives, using the same concept but different details from any supplied question."
};
