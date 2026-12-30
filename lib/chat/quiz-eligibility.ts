const MIN_ANSWER_CHARS = 90;
const MIN_WORD_COUNT = 10;
const MIN_SINGLE_SENTENCE_WORDS = 20;

const SYSTEM_FALLBACK_PATTERNS = [
  /^no flashcards had linked evidence\b/i,
  /^i couldn['’]t (?:find|verify) (?:a passage in each selected source|enough (?:cited )?evidence in the selected sources)\b/i,
  /^the (?:response|model) (?:timed out|stopped before finishing|was (?:stopped|interrupted))\b/i,
];

const GREETING_OPENER =
  /^(?:hi|hello|hey|greetings|welcome|good (?:morning|afternoon|evening|luck)|thanks|thank you|you['’]re welcome|happy to help|glad to help|no problem|sure thing)\b/i;

const PLEASANTRY_OR_HELP_OFFER =
  /^(?:(?:hi|hello|hey|greetings|welcome|good (?:morning|afternoon|evening|luck)|thanks|thank you|you['’]re welcome|happy to help|glad to help|no problem)\b|(?:i['’]m |i am )?(?:your |the )?(?:p2 finals |private |course )?(?:study assistant|tutor)\b|(?:how can i|what would you like to|let me know|feel free to|if you need|just ask|whenever you['’]re ready|please let me know)\b)/i;

const REFUSAL_PATTERNS = [
  /^(?:(?:i['’]m |i am )?(?:sorry|apologies)[,!. ]+)?(?:i (?:can['’]t|cannot|am unable to|couldn['’]t|could not|do not|don['’]t|won['’]t|will not) (?:help|assist|answer|provide|comply|fulfill|find|access|have (?:access|enough|sufficient|information|details)|verify|determine|generate|create|complete|diagnose|prescribe)|(?:the )?(?:supplied|provided|selected) (?:sources?|materials?|documents?|passages?|slides?) (?:do not|don['’]t|did not|didn['’]t) (?:contain|include|cover|provide|have|mention)|there (?:is|are) (?:not enough|no|insufficient) (?:evidence|information|details|sources?))/i,
  /\b(?:cannot|can['’]t|unable to) (?:provide medical advice|diagnose|treat patients|access external|help with that request)\b/i,
];

const CLARIFICATION_OPENER =
  /^(?:(?:could|can|would) you (?:clarify|specify|tell me|share|paste|let me know|confirm|provide)|please (?:clarify|specify|share|paste|provide|select|choose|tell me)|which (?:lecture|topic|course|drug|question|slide|source|chapter|part|concept|exam|section)\b|what (?:lecture|topic|course|drug|question|slide|source|chapter|part|concept|exam|section|specific)\b|do you (?:want|mean|prefer)\b)/i;

const CITATION_MARKER = /\[S\d+\]/i;
const FLASHCARD_LINE = /^.{4,}\s::\s.{4,}/;
const LIST_ITEM_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
const HEADING_LINE = /^\s*#{1,4}\s+\S/;
const TABLE_SEPARATOR_LINE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

export type QuizEligibilityOptions = {
  createdQuiz?: boolean;
  citationCount?: number;
};

function countWords(value: string) {
  const cleaned = value
    .replace(/\[S\d+\]/gi, " ")
    .replace(/[`*_#>|]/g, " ")
    .trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter((token) => /[a-z0-9]/i.test(token)).length;
}

function splitSentences(value: string) {
  const normalized = value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\b(?:e\.g|i\.e|vs|dr|mr|mrs|ms|prof|fig|eq|no|st)\./gi, (m) =>
      m.replace(".", ""),
    )
    .replace(/(\d)\.(\d)/g, "$1_$2");
  return normalized
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.replace(/^[\s\-*+#>]+/, "").trim())
    .filter((part) => part.length > 0);
}

function hasStructuredStudyNotes(trimmed: string) {
  const lines = trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const flashcardLines = lines.filter((line) => FLASHCARD_LINE.test(line));
  if (flashcardLines.length >= 1) return true;
  const listLines = lines.filter((line) => LIST_ITEM_LINE.test(line));
  if (listLines.length >= 2) return true;
  const hasHeading = lines.some((line) => HEADING_LINE.test(line));
  if (hasHeading && lines.length >= 2) return true;
  const hasTable =
    lines.some((line) => TABLE_SEPARATOR_LINE.test(line)) &&
    lines.filter((line) => line.includes("|")).length >= 3;
  if (hasTable) return true;
  return false;
}

function isQuestionSentence(sentence: string) {
  return /\?["'”’)\]]*$/.test(sentence.trim());
}

function isMetaOrClarificationSentence(sentence: string) {
  const clean = sentence.trim();
  return (
    isQuestionSentence(clean) ||
    PLEASANTRY_OR_HELP_OFFER.test(clean) ||
    CLARIFICATION_OPENER.test(clean)
  );
}

/**
 * Deterministic local heuristic deciding whether a completed assistant answer
 * contains enough substantive study material to offer a follow-up quiz.
 */
export function quizEligibility(
  text: string,
  options?: QuizEligibilityOptions,
): boolean {
  if (options?.createdQuiz) return false;
  const trimmed = text.trim();
  if (trimmed.length < MIN_ANSWER_CHARS) return false;
  const totalWords = countWords(trimmed);
  if (totalWords < MIN_WORD_COUNT) return false;

  for (const pattern of SYSTEM_FALLBACK_PATTERNS) {
    if (pattern.test(trimmed)) return false;
  }

  const hasCitations =
    (options?.citationCount ?? 0) > 0 || CITATION_MARKER.test(trimmed);
  const structured = hasStructuredStudyNotes(trimmed);

  const sentences = splitSentences(trimmed);
  const substantiveSentences = sentences.filter(
    (sentence) =>
      !isMetaOrClarificationSentence(sentence) &&
      !REFUSAL_PATTERNS.some((pattern) => pattern.test(sentence)) &&
      countWords(sentence) >= 4,
  );
  const questionSentences = sentences.filter(isQuestionSentence);

  // Reject pure refusals / inability responses unless backed by cited or
  // structured study content plus substantive explanation.
  if (REFUSAL_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    if (!hasCitations && !structured) return false;
    if (substantiveSentences.length === 0) return false;
  }

  // Reject greetings / pleasantries that do not continue into real study content.
  if (GREETING_OPENER.test(trimmed) && !hasCitations && !structured) {
    if (substantiveSentences.length === 0) return false;
    const substantiveText = substantiveSentences.join(" ");
    if (substantiveText.length < 70 || countWords(substantiveText) < 12) {
      return false;
    }
  }

  // Reject clarification prompts and purely interrogative responses.
  if (CLARIFICATION_OPENER.test(trimmed) && !hasCitations && !structured) {
    if (substantiveSentences.length < 2) return false;
  }
  if (!hasCitations && !structured) {
    if (substantiveSentences.length === 0) return false;
    if (
      questionSentences.length >= substantiveSentences.length &&
      substantiveSentences.length < 2
    ) {
      return false;
    }
  }

  // Positive signals: cited answers, structured study notes, multi-sentence
  // declarative explanations, or substantial single-sentence explanations.
  if (hasCitations && (structured || substantiveSentences.length >= 1)) {
    return true;
  }
  if (structured && (substantiveSentences.length >= 1 || FLASHCARD_LINE.test(trimmed))) {
    return true;
  }
  if (substantiveSentences.length >= 2) {
    return true;
  }
  if (
    substantiveSentences.length === 1 &&
    countWords(substantiveSentences[0]) >= MIN_SINGLE_SENTENCE_WORDS
  ) {
    return true;
  }

  return false;
}
