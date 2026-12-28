const STOPWORDS = new Set([
  "a", "an", "the", "of", "to", "in", "on", "for", "and", "or", "is", "are", "was", "were",
  "be", "by", "with", "from", "as", "at", "that", "this", "which", "what", "who", "whom",
  "whose", "when", "where", "why", "how", "does", "do", "did", "can", "could", "should",
  "would", "may", "might", "will", "shall", "than", "then", "into", "onto", "over", "under",
  "about", "after", "before", "during", "between", "among", "each", "every", "any", "all",
  "most", "more", "less", "least", "its", "their", "his", "her", "our", "your",
]);

const CHOICE_STOPWORDS = new Set([
  "a", "an", "the", "of", "to", "in", "on", "for", "and", "or", "is", "are", "was", "were",
  "be", "by", "with", "from", "as", "at",
]);

export type ItemQualityReason =
  | "duplicate-choice"
  | "near-duplicate-choice"
  | "all-or-none"
  | "giveaway"
  | "meta-question"
  | "multi-select"
  | "overlapping-numeric"
  | "stem-echo"
  | "empty-choice";

export type ItemQualityIssue = { reason: ItemQualityReason };

const ALL_NONE_RE =
  /^(?:all|none) of (?:the )?(?:above|these|the choices|the options|the following)$/i;
const MULTI_SELECT_RE =
  /\b(?:select|choose|check|mark|pick)\s+all\s+(?:that|which)\s+apply\b|\b(?:select|choose|pick)\s+(?:two|three|four|[2-4])\s+(?:answers?|options?|choices?)\b/i;
const META_RE =
  /\b(?:learning )?objectives?\b.*\b(?:say|says|state|states|list|lists|titled|title)\b|\b(?:slide|lecture) title\b|\bwhich bullet\b|\bwhat does (?:the )?(?:learning )?objective\b/i;
const GIVEAWAY_RE =
  /[✅✔✓☑❌✗✘❎]|[([]\s*(?:correct|answer|incorrect|distractor)\s*[)\]]|\b(?:correct answer|answer key)\s*[:=]/i;
const NUMBER_RE = /(?<![A-Za-z])[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?![A-Za-z])/g;
const NEGATION_RE = /\b(?:not|no|never|without|cannot|neither|nor|n't)\b/i;
const QUANTITY_RE = /^([-+]?(?:\d+(?:\.\d+)?|\.\d+))(?:\s+(.+))?$/;

const SUPERSCRIPT_DIGITS = "⁰¹²³⁴⁵⁶⁷⁸⁹";

export function foldChoice(text: string) {
  const scripted = text.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, (digit) => `^${SUPERSCRIPT_DIGITS.indexOf(digit)}`);
  return scripted.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}.+\-%^]+/gu, "").replace(/^\.+|\.+$/g, "");
}

export function contentWords(text: string) {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length > 2 && !STOPWORDS.has(word)),
  );
}

export function choiceTokens(text: string) {
  return new Set(choiceTokenList(text));
}

function choiceTokenList(text: string) {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length > 0 && !CHOICE_STOPWORDS.has(word));
}

export function stemWords(stem: string) {
  return new Set(stem.toLowerCase().match(/[a-z0-9]+/g) ?? []);
}

function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const word of a) if (b.has(word)) common += 1;
  return common / (a.size + b.size - common);
}

export function isNovelStem(stem: string, prior: Set<string>[]) {
  const next = contentWords(stem);
  const fallback = next.size >= 4 ? next : stemWords(stem);
  return !prior.some((seen) => {
    const previous = seen.size >= 4 ? contentWordsFromSet(seen) : seen;
    if (Math.min(fallback.size, previous.size) / Math.max(fallback.size, previous.size) < 0.81) return false;
    return jaccard(fallback, previous) >= 0.81;
  });
}

function contentWordsFromSet(words: Set<string>) {
  const filtered = new Set([...words].filter((word) => word.length > 2 && !STOPWORDS.has(word)));
  return filtered.size >= 4 ? filtered : words;
}

function numericValues(text: string) {
  return [...text.matchAll(NUMBER_RE)].map((match) => Number(match[0])).filter((value) => Number.isFinite(value));
}

function quantityChoice(option: string) {
  const trimmed = option.trim();
  const match = QUANTITY_RE.exec(trimmed);
  if (!match || numericValues(trimmed).length !== 1) return null;
  return {
    value: Number(match[1]),
    unit: (match[2] ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim(),
  };
}

function overlappingNumericChoices(options: string[]) {
  const quantities = options.map(quantityChoice);
  if (quantities.some((quantity) => quantity === null)) return false;
  return quantities.some((left, index) =>
    quantities.some((right, other) => other > index && left!.value === right!.value && left!.unit === right!.unit),
  );
}

function nearDuplicateChoices(options: string[]) {
  const folded = options.map(foldChoice);
  for (let i = 0; i < folded.length; i += 1) {
    for (let j = i + 1; j < folded.length; j += 1) {
      if (!folded[i] || !folded[j]) continue;
      if (folded[i] === folded[j]) return true;
      if (NEGATION_RE.test(options[i]) !== NEGATION_RE.test(options[j])) continue;
      const leftList = choiceTokenList(options[i]);
      const rightList = choiceTokenList(options[j]);
      const left = new Set(leftList);
      const right = new Set(rightList);
      if (
        left.size >= 3 &&
        right.size >= 3 &&
        jaccard(left, right) >= 0.92 &&
        leftList.join(" ") === rightList.join(" ")
      ) return true;
    }
  }
  return false;
}

function uniqueStemEcho(stem: string, options: string[], answer: number) {
  const foldedStem = foldChoice(stem);
  const foldedCorrect = foldChoice(options[answer] ?? "");
  if (foldedCorrect.length < 28 || foldedStem.length < 28) return false;
  const copiesStem = foldedStem.includes(foldedCorrect) || foldedCorrect.includes(foldedStem);
  if (!copiesStem) return false;
  return options.every((option, index) => {
    if (index === answer) return true;
    const folded = foldChoice(option);
    return folded.length < 28 || (!foldedStem.includes(folded) && !folded.includes(foldedStem));
  });
}

export function inspectMcqItem(
  stem: string,
  options: string[],
  answer: number,
  flags: { allowAllOrNone?: boolean; skipChoiceIdentity?: boolean } = {},
): ItemQualityIssue | undefined {
  if (!options.length || answer < 0 || answer >= options.length) return { reason: "empty-choice" };
  if (options.some((option) => !option.trim())) return { reason: "empty-choice" };
  if (!flags.skipChoiceIdentity && new Set(options.map(foldChoice)).size !== options.length) return { reason: "duplicate-choice" };
  if (!flags.skipChoiceIdentity && nearDuplicateChoices(options)) return { reason: "near-duplicate-choice" };
  if (!flags.allowAllOrNone && options.some((option) => ALL_NONE_RE.test(option.trim()))) return { reason: "all-or-none" };
  if (GIVEAWAY_RE.test(stem) || options.some((option) => GIVEAWAY_RE.test(option))) return { reason: "giveaway" };
  if (MULTI_SELECT_RE.test(stem)) return { reason: "multi-select" };
  if (META_RE.test(stem)) return { reason: "meta-question" };
  if (overlappingNumericChoices(options)) return { reason: "overlapping-numeric" };
  if (uniqueStemEcho(stem, options, answer)) return { reason: "stem-echo" };
  return undefined;
}

function optionSupport(quote: string, option: string) {
  const foldedQuote = foldChoice(quote);
  const foldedOption = foldChoice(option);
  if (foldedOption.length >= 4 && foldedQuote.includes(foldedOption) && !NEGATION_RE.test(quote)) {
    return 1;
  }
  const quoteTokens = choiceTokens(quote);
  const tokens = choiceTokens(option);
  if (!tokens.size || !quoteTokens.size) return 0;
  let hit = 0;
  for (const token of tokens) if (quoteTokens.has(token)) hit += 1;
  const score = hit / tokens.size;
  if (score < 0.8) return score;
  if (NEGATION_RE.test(quote) && [...tokens].some((token) => quoteTokens.has(token))) return 0;
  if (tokens.size < 2 && foldedOption.length < 8) return 0;
  return score;
}

export function quoteConflictsWithDistractor(
  quote: string,
  options: string[],
  answerLetter: string,
) {
  const answer = "ABCDE".indexOf(answerLetter);
  if (answer < 0 || answer >= options.length) return true;
  if (choiceTokens(quote).size < 2) return false;
  const scores = options.map((option) => optionSupport(quote, option));
  const keyScore = scores[answer];
  return scores.some((score, index) => index !== answer && score >= 0.8 && score > keyScore + 0.25);
}

export function shuffleChoices<T extends { text: string; correct: boolean }>(
  options: T[],
  random: () => number = Math.random,
) {
  return options
    .map((option) => ({ option, order: random() }))
    .sort((a, b) => a.order - b.order)
    .map(({ option }) => option);
}
