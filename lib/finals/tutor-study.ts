import { allQuestions, drillPool, findDocument } from "./catalog";
import { choices } from "./types";
import { examDocumentId, practiceVersionIn } from "./premade";
import type {
  CourseData,
  Source,
  TutorItem,
  TutorMessage,
  TutorMode,
  TutorPracticeReference,
} from "./types";

type QuizProgress = { id: string; missed: boolean };

const followUp =
  /^(?:why(?:\s+(?:is|was|does|do|would)\s+(?:it|that|this)(?:\s+\w+){0,3})?|how(?:\s+(?:did|do)\s+you\s+get\s+that)?|(?:can you )?(?:show|explain|walk me through)\s+(?:it|that|this|the (?:steps|reasoning|answer))|(?:what|how) about (?:option |choice )?[a-d])[?.!]*$/i;
const asksForSolution =
  /\b(?:answer|key|solution|correct|rationale|explain|solve)\b/i;
const inheritedSolution =
  /\b(?:answer|key|solution|correct|rationale|solve)\b/i;
const relativeQuestion =
  /^(?:how|when|where|why) (?:does|do|did|would|could|can|is|are|was|were) (?:it|they)\b/i;
const dependentRequest =
  /^(?:compare|contrast|apply|explain|summarize) (?:it|them)\b|^(?:compare|contrast|apply|explain|summarize) (?:this|that|these|those)(?=\s+(?:with|to|against|in|for|again)\b|[?.!]*$)/i;
const exampleRequest =
  /^(?:(?:can|could|would) you )?(?:(?:give|show|provide)(?: me)? (?:an?|another) )?example(?: of (?:it|this|that))?[?.!]*$/i;
const standaloneOpening =
  /^(?:define|compare|contrast|calculate|compute|describe|discuss|explain|list|state|show|what|why|which|how|when|where|who)\b/i;

function followsEarlierQuestion(text: string) {
  const prompt = text.trim();
  return (
    followUp.test(prompt) ||
    relativeQuestion.test(prompt) ||
    dependentRequest.test(prompt) ||
    exampleRequest.test(prompt)
  );
}

export function isExactTutorLookup(question: string) {
  const request = question.trim();
  if (
    /\b(?:compare|contrast|difference|different|why)\b/i.test(request) ||
    /^(?:(?:can|could|would) you )?(?:calculate|compute|derive|apply|interpret)\b/i.test(
      request,
    )
  )
    return false;
  if (
    /\b(?:and|then)\s+(?:explain|show|describe|discuss|calculate|how|which|what)\b/i.test(
      request,
    )
  )
    return false;
  const lookup =
    /\b(?:definition|formula|equation|threshold|cutoff|cut-off|range)s?\b/i;
  return (
    /^define\b/i.test(request) ||
    /\bhow (?:does|do) [^?.!]+\bdefine\b/i.test(request) ||
    /\bwhat (?:does|do) [^?.!]+\b(?:mean|stand for)\b/i.test(request) ||
    (lookup.test(request) &&
      /(?:\bwhat (?:is|are)\b|^(?:(?:can|could|would) you )?(?:give|list|state|quote|show)\b)/i.test(
        request,
      ))
  );
}

export function needsTutorTopic(text: string) {
  const prompt = text.trim();
  if (followsEarlierQuestion(prompt)) return true;
  return (
    /^(?:what should i (?:use|choose|give)|how much should i give)(?: for (?:my|a|the) patient)?[.!?]*$/i.test(
      prompt,
    ) ||
    /^(?:what is (?:the|this|that) (?:link|answer|value|dose|mechanism|rule|formula)|what does (?:the|this|that) (?:theory|example|rule) (?:assume|mean|show|say))[.!?]*$/i.test(
      prompt,
    )
  );
}

export function requestsLivePersonalData(text: string) {
  const privateRecord =
    /\b(?:my|our) patient\b/i.test(text) &&
    /\b(?:current|latest|actual|today|tomorrow|chart|recorded)\b/i.test(text) &&
    /\b(?:chart|record|recorded|copay|concentration|lab result|weight|reading)\b/i.test(
      text,
    );
  const localPrice =
    /\b(?:current|latest|today|tomorrow)\b/i.test(text) &&
    /\b(?:price|cost|copay)\b/i.test(text) &&
    /\b(?:my|our) local pharmacy\b/i.test(text);
  return privateRecord || localPrice;
}

function usesClarification(text: string, reply: TutorMessage | undefined) {
  return (
    reply?.role === "tutor" &&
    reply.status === "clarify" &&
    !standaloneOpening.test(text.trim())
  );
}
const asksForHint =
  /\b(?:hint|nudge|without (?:giving|revealing|showing) the answer)\b/i;

function explicitPracticeReference(
  text: string,
): TutorPracticeReference | undefined {
  const version = practiceVersionIn(text);
  if (!version) return;
  const question = /(?:\b(?:question|q)\s*|#\s*)(\d{1,3})\b/i.exec(text)?.[1];
  return { version, question, wantsKey: asksForSolution.test(text) };
}

export function tutorQuery(
  text: string,
  mode: TutorMode,
  focus: string | undefined,
  history: TutorMessage[],
) {
  if (mode !== "ask" && mode !== "hint") return { query: text, history: [] };
  const explicit = explicitPracticeReference(text);
  const lastStudent = history.at(-2);
  const lastReply = history.at(-1);
  const retry =
    lastReply?.status === "unavailable" &&
    lastStudent?.role === "student" &&
    lastStudent.text === text &&
    lastStudent.topic === focus &&
    lastStudent.mode === mode;
  const recent = retry ? history.slice(0, -2) : history;
  const contextual =
    !explicit &&
    (followsEarlierQuestion(text) ||
      (mode === "ask" && usesClarification(text, recent.at(-1))));
  const prior: TutorMessage[] = [];
  if (contextual) {
    for (
      let i = recent.length - 2;
      i >= Math.max(0, recent.length - 6);
      i -= 2
    ) {
      const student = recent[i];
      if (
        student.role !== "student" ||
        student.topic !== focus ||
        (student.mode !== "ask" && student.mode !== "hint")
      )
        break;
      prior.unshift(student);
      if (
        explicitPracticeReference(student.text) ||
        (!followsEarlierQuestion(student.text) &&
          !usesClarification(student.text, recent[i - 1]))
      )
        break;
    }
  }
  const anchor = prior[0];
  const previous = prior.at(-1);
  const reference =
    explicit ??
    previous?.practiceReference ??
    (anchor && explicitPracticeReference(anchor.text));
  const practiceReference = reference && {
    ...reference,
    wantsKey:
      mode === "ask" &&
      !asksForHint.test(text) &&
      (explicit
        ? asksForSolution.test(text)
        : reference.wantsKey || inheritedSolution.test(text)),
  };
  const reply = recent.at(-1);
  const searchContext =
    anchor &&
    !practiceReference &&
    !(usesClarification(text, reply) && needsTutorTopic(anchor.text));
  return {
    query: searchContext
      ? [
          text,
          anchor.text.slice(0, 250),
          ...(previous && previous !== anchor
            ? [previous.text.slice(0, 130)]
            : []),
        ].join(" ")
      : text,
    practiceReference,
    history: anchor
      ? [anchor, ...(mode === "ask" && reply?.role === "tutor" ? [reply] : [])]
      : [],
  };
}

export function bankPracticeReference(questionId: string) {
  const mock = /(?:^|-)mock-v([1-5])-q(\d+)$/i.exec(questionId);
  if (mock) return { version: "V" + (Number(mock[1]) + 5), question: mock[2] };
  const match = /^(?:(?:pk|health|php)-)?(v[1-5])-q(\d+)$/i.exec(questionId);
  if (match) return { version: match[1].toUpperCase(), question: match[2] };
}

export function practiceKeySource(
  data: CourseData,
  questionId: string,
  sources: Source[],
) {
  const reference = bankPracticeReference(questionId);
  const key =
    reference && findDocument(data, examDocumentId(reference.version, true));
  if (!key) return;
  return (
    sources.find(({ documentId }) => documentId === key.id) ?? {
      documentId: key.id,
      page: null,
      label: key.title,
    }
  );
}

function prioritizedSources(
  data: CourseData,
  questionId: string,
  sources: Source[],
) {
  const key = practiceKeySource(data, questionId, sources);
  return key
    ? [
        key,
        ...sources.filter(({ documentId }) => documentId !== key.documentId),
      ]
    : sources;
}

export function bankQuiz(
  data: CourseData,
  focus: string | undefined,
  history: TutorMessage[],
  recentQuestions: QuizProgress[],
): TutorItem[] {
  const selection = new Set(
    data.objectives
      .filter(({ id, topic }) => id === focus || topic === focus)
      .map(({ id }) => id),
  );
  const seen = new Set(
    history.flatMap(
      ({ items }) =>
        items?.flatMap(({ questionId }) => (questionId ? [questionId] : [])) ??
        [],
    ),
  );
  const prior = new Map(recentQuestions.map(({ id, missed }) => [id, missed]));
  const priority = (id: string) =>
    Number(seen.has(id)) * 3 + (prior.get(id) ? 0 : prior.has(id) ? 2 : 1);
  const sorted = (data.finalScope ? drillPool(data) : allQuestions(data))
    .filter(
      ({ answer, options, objectiveIds }) =>
        answer &&
        [4, 5].includes(options.length) &&
        (!focus || objectiveIds.some((id) => selection.has(id))),
    )
    .map((question) => ({
      question,
      score: priority(question.id),
      tie: Math.random(),
    }))
    .sort((a, b) => a.score - b.score || a.tie - b.tie);
  const seenStems = new Set<string>();
  const items: TutorItem[] = [];
  for (const { question } of sorted) {
    const stem = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
    if (seenStems.has(stem)) continue;
    seenStems.add(stem);
    items.push({
      questionId: question.id,
      prompt: question.stem,
      options: question.options,
      answer: choices.findIndex((choice) => choice === question.answer),
      explanation: question.rationale,
      sources: prioritizedSources(data, question.id, question.sources),
    });
    if (items.length === 3) break;
  }
  return items;
}
