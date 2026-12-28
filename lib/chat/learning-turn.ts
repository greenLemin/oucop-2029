import { stripCitationMarkers } from "./citations";
import { isSelfContained, learnerRequest } from "./follow-up-prompts";
import { directions, type Preferences } from "./study";
import { chatExamVersion, examDocumentId } from "../finals/premade";

type HistoryTurn = { role: string; text: string };

const fold = (text: string) => text.replace(/[’‘]/g, "'");

export function asksForHint(text: string, mode?: Preferences["mode"]) {
  if (mode === "hint") return true;
  const request = fold(learnerRequest(text));
  if (/\b(?:no (?:more )?hints?|don'?t (?:give me|want|need) (?:a |any |more )?hints?|not (?:just )?a hint|stop (?:giving|with) (?:me )?hints?|skip the hints?)\b/i.test(request)) return false;
  return /\b(?:hints?|nudge|no spoilers?|without spoil(?:ing|ers?)|(?:give me|just|only) (?:a |one |another )?(?:small |little )?clue|without (?:revealing|giving|showing|telling|spoiling)(?: me)?(?: the| away)?(?: correct| final)? (?:answer|result|solution|key)|without (?:revealing|giving away|spoiling) (?:it|anything)\b|(?:don'?t|do not|never) (?:tell|give|show|reveal|spoil)(?: me| away)?(?: the)?(?: correct| final)? (?:answer|result|solution|key)|(?:don'?t|do not) (?:spoil|give (?:it )?away))\b/i.test(request);
}

const questionNumber = (text: string) => /(?:\b(?:question|q)|#)\s*(\d{1,3})\b/i.exec(text)?.[1];
const keyIntent = /\b(?:answer|key|solution|correct|rationale|explain|grade)\b/i;
const bookletWords = /\b(?:answer key|official (?:answer|key)|booklet|mock (?:final|exam|test|booklet|v\d|version)|practice (?:final )?exam)\b/i;

/** Request a booklet only for an actual question reference, never from a
 * lecture's version number or from text in a supplied review. Intent comes
 * from the current message; history only supplies the reference. */
export function keyRequest(query: string, current = query) {
  const request = learnerRequest(current);
  if (isSelfContained(current) || !keyIntent.test(request)) return;
  const own = questionNumber(request);
  const source = own ? request : query;
  const question = own ?? questionNumber(source);
  if (!question) return;
  const version = chatExamVersion(request) ?? (own && bookletWords.test(request) ? undefined : chatExamVersion(query));
  // Numbered course exams and assignments are not booklets.
  if (!version && !bookletWords.test(source)) return;
  return { question, version, documentId: version && examDocumentId(version, true) };
}

// A review handoff has a structured tail. Don't feed its answer key to
// retrieval or the hint generator, including on subsequent turns.
export function withoutReviewKey(text: string) {
  return text.replace(/^Correct answer:[\s\S]*?(?=^Objectives:|^My request about this exact material:|(?![\s\S]))/gm, "");
}

const explicitFollowUp = /\b(?:the (?:first|second|third|last|previous|other) (?:one|step|slide|option|answer)|my (?:setup|mistake|answer|work)|same (?:concept|topic|idea)|current topic|another (?:one|question|example|hint)|(?:the|a) (?:full|complete|worked|final) (?:solution|answer|explanation)|(?:show|tell|give|reveal)(?: me)? the (?:solution|answer)|what(?:'s| is) the answer\b|still (?:confused|don'?t (?:understand|get it))|where did .* come from|where did i go wrong|why (?:not|isn'?t|is) (?:option |choice )?[a-e]\b|what about (?:option |choice )?[a-e]\b|check my understanding|continue from where|where you stopped|(?:give|show)(?: me)? (?:a |an |another |one more )?(?:hint|example)(?! (?:of|for) (?!this|that|it))|i (?:don'?t|do not) (?:get|understand)(?: (?:it|that|this))?\s*[?.!]*$|what you (?:said|meant)|you (?:said|mentioned)|previous (?:slide|question|answer|example|equation)|compare (?:that|this|it) (?:with|to|against)|(?:question|one) i (?:missed|got wrong)|(?:now |okay,? |ok,? )?(?:show|give)(?: me)? (?:the )?(?:full|complete|whole) (?:worked )?(?:solution|answer)|(?:check|review) my (?:next )?step)\b/i;
const pronoun = /\b(?:that|this|it|those|these|them)\b/i;
const filler = new Set("what why how does do did is are was can could you explain mean means about with for and the from when would should tell more again please happen happens change changes if double half that this it those these them differently simpler simply detail make give show quiz flashcards".split(" "));

function isContinuation(raw: string) {
  const text = fold(raw);
  if (text.length > 320 || isSelfContained(raw) || /^(?:new (?:topic|question)|switching (?:topics?|to)|unrelated|on another note|different topic)\b/i.test(text)) return false;
  if (/^(?:why|how so|what next|again|continue|go on|simpler|more detail|(?:option )?[a-e])\s*[?!.]*$/i.test(text)) return true;
  if (explicitFollowUp.test(text)) return true;
  if (/^(?:correction|i meant|sorry,? i meant|instead use|use \d+ .*instead)\b/i.test(text)) return true;
  if (/^actually\b/i.test(text) && !/^actually,?\s+(?:what|why|how|when|where|which|who|explain|define|tell me)\b/i.test(text)) return true;
  if (!pronoun.test(text)) return false;
  // A pronoun inside a self-contained question is not a reference to the last turn.
  const content = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)?.filter(word => !filler.has(word)) ?? [];
  return content.length <= 3;
}

function topic(text: string) {
  return stripCitationMarkers(withoutReviewKey(text))
    .replace(/^(?:Here is the specific material|My request about this exact material|Course:|Session:|Student response:|Result:).*$/gm, "")
    .trim().slice(0, 1400);
}

const namesSource = (text: string) => /\blec(?:tures?)?\.?\s*#?\s*\d+\b/i.test(text) || Boolean(chatExamVersion(text));

/** Only user turns on the active branch can seed a follow-up search. */
export function learningQuery(prompt: string, previous: readonly HistoryTurn[], review?: string) {
  const current = stripCitationMarkers(prompt).trim();
  if (review) return [current.slice(0, 600), topic(review)].filter(Boolean).join("\n");
  if (namesSource(current) || !isContinuation(current)) return current;
  const parts = [current];
  for (let i = previous.length - 1; i >= 0 && parts.length < 5; i--) {
    const turn = previous[i];
    if (turn.role !== "user") continue;
    const prior = topic(turn.text);
    if (!prior) continue;
    parts.push(prior);
    if (!isContinuation(prior) || namesSource(prior)) break;
  }
  return parts.join("\n").slice(0, 4000);
}

/** Keep cited, distinct flashcards and any cited context around them. */
export function groundedCards(text: string, count: number, cited: (line: string) => boolean) {
  const seen = new Set<string>();
  const lines = text.split("\n");
  const cards: string[] = [];
  for (const line of lines) {
    if (cards.length >= count || !line.includes("::") || !cited(line)) continue;
    const [front, back] = stripCitationMarkers(line).split("::").map(part => part.trim());
    if (!front || !back) continue;
    const key = front.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (seen.has(key)) continue;
    seen.add(key);
    cards.push(line);
  }
  if (!cards.length) return "No flashcards had linked evidence. Select a different page or try a narrower topic.";
  const notes = lines.filter(line => !line.includes("::") && line.trim() && cited(line)).slice(0, 3);
  return [cards.join("\n"), notes.join("\n")].filter(Boolean).join("\n\n");
}

export function quizInstructions(preference: Preferences | undefined) {
  return 'Create a quiz using the request and evidence above. Return valid JSON only, with keys "title" and "questions". Each question has "prompt", "choices" (2 to 5 strings), "answer" (zero-based index), and "rationale". Use only the provided passages when available. Test distinct decisions. Give one defensible answer and parallel distractors based on plausible misconceptions. Explain the deciding clue and strongest distractor by meaning, not letter. Vary correct positions. Do not reveal answers in the title or prompt. ' +
    (preference?.mode === "quiz" ? "Create exactly " + preference.count + " questions at " + preference.difficulty + " difficulty." : "Honor the requested count up to 12; default to 3.");
}

export function teachingInstructions(preference: Preferences | undefined, hint: boolean) {
  if (hint) return directions.hint + " This takes precedence over examples, feedback, skills and study modes. Stop after one clue.";
  const mode = preference?.mode ?? "ask";
  return [
    directions[mode],
    preference && `Response length: ${preference.depth}.`,
    mode === "cards" && `Make ${preference?.count} ${preference?.difficulty} cards.`,
    "Honor the latest correction over old assumptions. For a setup check, locate the first error, explain its effect and let the learner repair it. Do not finish unless asked. For a correct attempt, distinguish the transferable rule from details of this example.",
    "For calculations use only the learner's givens, never a slide's sample values. Ask for any required missing input or ambiguous unit. Define symbols, distinguish assumptions from givens, carry units and precision through substitution, round only the final result as requested, and check its scale. Keep clinical scenarios educational, not individual treatment advice.",
  ].filter(Boolean).join("\n");
}
