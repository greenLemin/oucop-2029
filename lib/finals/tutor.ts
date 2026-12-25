import { gradedQuestion, quizProgress, resultBrief } from "./attempts";
import {
  hydrateCourseData,
  loadCourseExam,
  loadDrillPool,
  publicQuestion,
  reviewQuestion,
} from "./catalog";
import { sanitizeAnswer } from "./answers";
import { db, FinalsError, isFinalsError, ownerAskEnabled } from "./db";
import {
  questionTeachingPages,
  retrieveEvidence,
  verifiedPracticeKeySource,
  verifyTeachingQuote,
} from "./corpus";
import { excerpt } from "./evidence";
import type { Evidence } from "./evidence";
import { finalObjectives } from "./final-scope";
import { OuError } from "./ou-provider";
import { ownerAskReply } from "./owner-ask";
import { generateTutorReply, providerAvailable } from "./tutor-ai";
import { noTutorEvidence } from "./tutor-output";
import type { TutorReply } from "./tutor-output";
import {
  bankPracticeReference,
  bankQuiz,
  needsTutorTopic,
  practiceKeySource,
  requestsLivePersonalData,
  tutorQuery,
} from "./tutor-study";
import { verifyGuestExamArtifact } from "./guest-ai";
import { applyQuestionCorrections } from "./question-grading";
import type {
  Answer,
  CourseData,
  Question,
  TutorMessage,
  TutorMode,
  TutorState,
} from "./types";

type Scope = {
  user: string;
  course: string;
  data: CourseData;
  courseTitle?: string;
  customOnly?: boolean;
  anonymous?: boolean;
  guestObjectiveResults?: {
    id: string;
    title: string;
    correct: number;
    total: number;
  }[];
  clientIp?: string;
};
type ChatRow = {
  id: string;
  title: string;
  updated_at: number;
  messages: string;
  run_id: string | null;
  run_until: number;
};
export type TutorTurn = {
  chatId: string;
  turnId: string;
  runId: string;
  mode: TutorMode;
  text: string;
  topic?: string;
  attemptId?: string;
  qid?: string;
};

const defaultQuestions: Record<TutorMode, string> = {
  ask: "Help me study this topic",
  hint: "Give me a hint",
  summary: "Summarize the material",
  flashcards: "Make flashcards",
  case: "Walk me through a case",
  quiz: "Quiz me",
  plan: "Make a study plan",
  explain: "Explain this graded question",
};

function messagesOf(row: ChatRow) {
  return JSON.parse(row.messages) as TutorMessage[];
}

function publicChat(row: ChatRow): TutorState {
  return {
    id: row.id,
    title: row.title,
    updatedAt: row.updated_at,
    messages: messagesOf(row).map((message) => ({
      ...message,
      items: message.items?.map((item) =>
        item.options && item.selected === undefined
          ? { prompt: item.prompt, options: item.options, sources: [] }
          : item,
      ),
    })),
  };
}

async function find(scope: Scope, chatId: string) {
  return db()
    .prepare("SELECT * FROM finals_chats WHERE id=? AND user_id=? AND course=?")
    .bind(chatId, scope.user, scope.course)
    .first<ChatRow>();
}

export async function getChat(scope: Scope, chatId: string) {
  const chat = await find(scope, chatId);
  if (!chat)
    throw new FinalsError("This conversation could not be found.", 404);
  return publicChat(chat);
}

export async function listChats(scope: Scope) {
  const rows = await db()
    .prepare(
      `
    SELECT id,title,updated_at FROM finals_chats
    WHERE user_id=? AND course=? AND messages!='[]' ORDER BY updated_at DESC,id DESC LIMIT 30
  `,
    )
    .bind(scope.user, scope.course)
    .all<Pick<ChatRow, "id" | "title" | "updated_at">>();
  return rows.results.map(({ id, title, updated_at }) => ({
    id,
    title,
    updatedAt: updated_at,
  }));
}

export async function dropChat(scope: Scope, chatId: string) {
  await db()
    .prepare("DELETE FROM finals_chats WHERE id=? AND user_id=? AND course=?")
    .bind(chatId, scope.user, scope.course)
    .run();
}

export async function stopChat(scope: Scope, chatId: string, runId: string) {
  await db()
    .prepare(
      `
    UPDATE finals_chats SET run_id=NULL,run_until=0
    WHERE id=? AND user_id=? AND course=? AND run_id=?
  `,
    )
    .bind(chatId, scope.user, scope.course, runId)
    .run();
}

function unavailable(
  mode: TutorMode,
  evidence: Evidence[],
  reason?: unknown,
  askOnly?: boolean,
): TutorReply {
  const throttled = reason instanceof OuError && reason.kind === "rate_limit";
  const retryAt = throttled
    ? Date.now() + (reason.retryAfterMs ?? 30_000)
    : undefined;
  const retryable =
    retryAt !== undefined ||
    (reason instanceof OuError &&
      ["connection", "unavailable", "timeout"].includes(reason.kind)) ||
    (reason instanceof DOMException && reason.name === "TimeoutError");
  const detail = throttled
    ? "The AI service is busy. Try again when the retry is available."
    : "The AI tutor is temporarily unavailable.";
  const status = {
    status: "unavailable" as const,
    ...(retryable ? { retryable, retryAt } : {}),
  };
  if (reason)
    console.warn("finals_tutor_fallback", {
      mode,
      category:
        reason instanceof OuError
          ? reason.kind
          : reason instanceof DOMException && reason.name === "TimeoutError"
            ? "timeout"
            : "unavailable",
    });
  if (mode === "explain")
    return {
      ...status,
      title: "Question review",
      text: detail + " Your checked answer and rationale are ready to review.",
    };
  const citations = evidence.slice(0, 2);
  if (citations.length) {
    return {
      ...status,
      title: "From your course materials",
      text: detail + " Open the excerpts below to keep studying.",
      citations,
      sources: citations.map(({ source }) => source),
    };
  }
  return {
    ...status,
    title: "Keep studying",
    text:
      detail +
      (askOnly
        ? " Open Practice to study with your saved exams."
        : " You can take a quick quiz, open Materials, or start a practice drill."),
  };
}

async function explainGradedQuestion(
  scope: Scope,
  qid: string,
  question: string,
  graded: Awaited<ReturnType<typeof gradedQuestion>>,
  history: TutorMessage[],
  pool: "learner" | "anonymous",
  signal: AbortSignal,
): Promise<TutorReply> {
  try {
    signal.throwIfAborted();
    const reference = bankPracticeReference(qid);
    const key = graded.feedback.rationaleSource;
    if (reference && key?.page === null) {
      const verified = await verifiedPracticeKeySource(
        scope,
        reference,
        graded.feedback.rationale,
        signal,
      );
      if (verified) graded.feedback.rationaleSource = verified;
    }
    if (!providerAvailable()) return { ...unavailable("explain", []), graded };
    const evidence = await explanationEvidence(scope, graded, signal);
    if (scope.customOnly && !evidence.length)
      return {
        status: "unsupported",
        title: "Question review",
        text: "There’s no verified supporting passage for an AI explanation. Use the saved feedback and course links to review this question.",
        graded,
      };
    const reply = await generateTutorReply({
      user: scope.user,
      courseTitle: scope.courseTitle,
      mode: "explain",
      question,
      graded,
      context: "",
      history,
      evidence,
      signal,
      pool,
      clientIp: scope.clientIp,
    });
    return { ...reply, graded };
  } catch (error) {
    if (isFinalsError(error) && error.status === 429) throw error;
    return { ...unavailable("explain", [], error), graded };
  }
}

async function explainQuestion(
  scope: Scope,
  { attemptId, qid }: TutorTurn,
  question: string,
  signal: AbortSignal,
): Promise<TutorReply> {
  if (!attemptId || !qid)
    throw new FinalsError("Open a graded question to request an explanation.");
  const graded = await gradedQuestion(scope, attemptId, qid);
  if (scope.customOnly && graded.feedback.correct)
    throw new FinalsError(
      "This question does not have a graded miss to explain.",
      400,
    );
  return explainGradedQuestion(
    scope,
    qid,
    question,
    graded,
    [],
    "learner",
    signal,
  );
}

export function extractSavedQuote(rationale: string) {
  const trimmed = rationale.trim();
  const marker = "\nCourse evidence: “";
  const markerIndex = trimmed.lastIndexOf(marker);
  if (markerIndex >= 0 && trimmed.endsWith("”")) {
    const extracted = trimmed.slice(markerIndex + marker.length, -1);
    if (extracted) return extracted;
  }
  const prefix = "Course evidence: “";
  if (trimmed.startsWith(prefix) && trimmed.endsWith("”")) {
    const extracted = trimmed.slice(prefix.length, -1);
    if (extracted) return extracted;
  }
  if (trimmed.startsWith("“") && trimmed.endsWith("”")) {
    const extracted = trimmed.slice(1, -1);
    if (extracted) return extracted;
  }
  return trimmed;
}

async function explanationEvidence(
  scope: Scope,
  graded: Awaited<ReturnType<typeof gradedQuestion>>,
  signal: AbortSignal,
) {
  const { question, feedback } = graded;
  if (
    scope.customOnly &&
    (await loadDrillPool(scope.course, scope.data)).some(
      ({ id }) => id === question.id,
    )
  ) {
    const query = [question.stem, ...question.options].join(" ");
    const pages = await questionTeachingPages(
      scope,
      feedback.sources,
      query,
      signal,
    );
    signal.throwIfAborted();
    return pages.map((page, index) => ({ ...page, id: "S" + (index + 1) }));
  }

  const source = scope.customOnly ? feedback.sources[0] : undefined;
  const savedQuote = extractSavedQuote(feedback.rationale);
  if (
    scope.customOnly &&
    (!source || !(await verifyTeachingQuote(scope, source, savedQuote, signal)))
  )
    return [];
  const evidence = await retrieveEvidence(
    scope,
    question.stem,
    scope.customOnly ? feedback.objectiveIds[0] : undefined,
    {
      purpose: scope.customOnly ? "course-ask" : "teaching",
      maxExcerptChars: 520,
      signal,
    },
  );
  const origin = source ?? feedback.rationaleSource;
  if (origin)
    evidence.unshift({
      id: "S7",
      text: scope.customOnly
        ? savedQuote
        : excerpt(feedback.rationale, [], 480),
      source: origin,
    });
  return evidence;
}

async function studyReply(
  scope: Scope,
  input: TutorTurn,
  question: string,
  history: TutorMessage[],
  focus: ReturnType<typeof tutorQuery>,
  signal: AbortSignal,
): Promise<TutorReply> {
  const { mode, topic, attemptId } = input;
  if (mode === "explain")
    return explainQuestion(scope, input, question, signal);
  if (mode === "ask" && requestsLivePersonalData(question))
    return {
      status: "unsupported",
      title: "Outside the course materials",
      text: "Course materials cannot provide live patient, insurance, or pharmacy records. You can ask about the underlying course concept.",
    };
  if (mode === "quiz") {
    const [hydrated, progress] = await Promise.all([
      hydrateCourseData(scope.course, scope.data),
      quizProgress(scope),
    ]);
    const items = bankQuiz(hydrated, topic, history, progress);
    return items.length
      ? {
          title: "Quick practice quiz",
          text: "Answer each practice question, then check the reasoning and sources.",
          items,
        }
      : {
          title: "No quick quiz for this focus",
          text: "Choose a broader focus or start a practice drill for this objective.",
        };
  }
  const performance =
    mode === "plan" && scope.anonymous
      ? (scope.guestObjectiveResults ?? [])
          .sort(
            (a, b) =>
              a.correct / a.total - b.correct / b.total || b.total - a.total,
          )
          .slice(0, 5)
      : attemptId || mode === "plan"
        ? (await resultBrief(scope, attemptId))
            .sort(
              (a, b) =>
                a.correct / a.total - b.correct / b.total || b.total - a.total,
            )
            .slice(0, 5)
        : [];
  if (mode === "plan" && !performance.length)
    return {
      title: "Start with a baseline",
      text: "Complete a practice exam or a short drill first. Then come back for a plan based on the objectives you missed.",
    };

  const survey = mode !== "ask" && mode !== "hint";
  const selected = topic ?? (survey ? performance[0]?.id : undefined);
  const objective = finalObjectives(scope.data).find(
    ({ id }) => id === selected,
  );
  const query = focus.query || objective?.title || "";
  let evidence: Evidence[] = [];
  try {
    evidence = await retrieveEvidence(scope, query, selected, {
      survey,
      practiceReference: focus.practiceReference,
      purpose: scope.customOnly
        ? "course-ask"
        : mode === "hint"
          ? "hint"
          : survey
            ? "teaching"
            : "tutor",
      signal,
    });
    if (
      mode === "ask" &&
      !topic &&
      !focus.history.length &&
      !focus.practiceReference &&
      needsTutorTopic(question)
    ) {
      return {
        status: "clarify",
        title: "One detail to clarify",
        text: "Which course topic, term, or worked example do you mean?",
      };
    }
    if (!evidence.length) return noTutorEvidence();
    if (!providerAvailable())
      return unavailable(mode, evidence, undefined, scope.customOnly);
    return await generateTutorReply({
      user: scope.user,
      courseTitle: scope.courseTitle,
      mode,
      question,
      evidence,
      history: focus.history,
      signal,
      retrievalQuery: query,
      pool: scope.anonymous ? "anonymous" : "learner",
      context: performance
        .map(
          ({ id, title, correct, total }) =>
            id + ": " + title + " (" + correct + "/" + total + ")",
        )
        .join("\n"),
      clientIp: scope.clientIp,
    });
  } catch (error) {
    if (isFinalsError(error) && error.status === 429) throw error;
    if (
      scope.customOnly &&
      isFinalsError(error) &&
      error.status === 503 &&
      !evidence.length
    )
      return {
        status: "unavailable",
        title: "Course materials are being prepared",
        text: error.message,
      };
    return unavailable(mode, evidence, error, scope.customOnly);
  }
}

async function ownerStudyReply(
  scope: Scope,
  question: string,
  topic: string | undefined,
  history: TutorMessage[],
  focus: ReturnType<typeof tutorQuery>,
  signal: AbortSignal,
): Promise<TutorReply> {
  try {
    return await ownerAskReply(scope, question, topic, history, focus, signal);
  } catch (error) {
    if (isFinalsError(error) && error.status === 503)
      return {
        status: "unavailable",
        title: "Course search is temporarily unavailable",
        text: "I couldn’t search the course files. Try again in a moment.",
        retryable: true,
      };
    if (isFinalsError(error) && error.status === 429)
      return {
        status: "unavailable",
        title: "Ask is busy",
        text: error.message,
        retryable: true,
        retryAt:
          Date.now() + 1000 * (Number(error.headers?.["Retry-After"]) || 30),
      };
    return {
      ...unavailable("ask", [], error, true),
      title: "Ask couldn’t complete this reply",
      text:
        error instanceof OuError && error.kind === "rate_limit"
          ? "The AI service is busy. Try again when retry is available."
          : "I couldn’t generate a reliable reply. Try again or rephrase your question.",
      retryable: true,
    };
  }
}

/** A single guest tutor turn; the caller owns any conversation state. */
export async function guestTutorTurn(
  scope: Scope,
  input: Pick<TutorTurn, "mode" | "text" | "topic"> & {
    history?: Pick<TutorMessage, "role" | "mode" | "text" | "topic">[];
    explanation?: {
      qid: string;
      mode: "exam" | "study";
      submitted: boolean;
      checked: boolean;
      answer: Answer | null;
      version?: string;
      drill?: true;
      artifact?: string;
      artifactId?: string;
    };
    objectiveResults?: { id: string; correct: number; total: number }[];
  },
  signal: AbortSignal,
) {
  if (
    ![
      "ask",
      "hint",
      "summary",
      "flashcards",
      "case",
      "quiz",
      "plan",
      "explain",
    ].includes(input.mode)
  )
    throw new FinalsError("This tutor action is unavailable.", 403);
  if (
    input.topic &&
    !finalObjectives(scope.data).some(
      (objective) =>
        objective.id === input.topic || objective.topic === input.topic,
    )
  )
    throw new FinalsError("Choose a topic in this course.");
  const question = input.text || defaultQuestions[input.mode];
  const history = (input.history ?? []).map((message) => ({
    ...message,
  })) as TutorMessage[];
  if (input.mode === "explain") {
    const supplied = input.explanation;
    if (
      !supplied ||
      (!supplied.submitted && !(supplied.mode === "study" && supplied.checked))
    )
      throw new FinalsError(
        "Only a submitted exam or checked study question can be explained.",
        403,
      );
    let sourceQuestion: Question | undefined;
    if (supplied.version) {
      sourceQuestion = (
        await loadCourseExam(scope.course, supplied.version, scope.data)
      )?.find(({ id }) => id === supplied.qid);
      if (!sourceQuestion)
        throw new FinalsError(
          "This question is not in the current course exam.",
          422,
        );
      sourceQuestion = (
        await applyQuestionCorrections({ course: scope.course, user: "" }, [
          sourceQuestion,
        ])
      ).questions[0];
    } else if (supplied.drill) {
      sourceQuestion = (await loadDrillPool(scope.course, scope.data)).find(
        ({ id }) => id === supplied.qid,
      );
      if (!sourceQuestion)
        throw new FinalsError(
          "This question is not in the current course drill bank.",
          422,
        );
      sourceQuestion = (
        await applyQuestionCorrections({ course: scope.course, user: "" }, [
          sourceQuestion,
        ])
      ).questions[0];
    } else {
      if (!supplied.artifact || !supplied.artifactId)
        throw new FinalsError(
          "This generated exam could not be verified.",
          422,
        );
      const artifact = await verifyGuestExamArtifact(
        supplied.artifact,
        scope.course,
      );
      if (artifact.id !== supplied.artifactId)
        throw new FinalsError(
          "This generated exam does not match the selected attempt.",
          422,
        );
      sourceQuestion = artifact.questions.find(({ id }) => id === supplied.qid);
    }
    if (!sourceQuestion)
      throw new FinalsError("This question is unavailable.", 404);
    const answer =
      supplied.answer === null
        ? undefined
        : sanitizeAnswer(sourceQuestion, supplied.answer);
    if (supplied.answer !== null && answer === undefined)
      throw new FinalsError(
        "This saved answer does not match the question.",
        422,
      );
    const state = {
      questionIds: [sourceQuestion.id],
      answers: answer ? { [sourceQuestion.id]: answer } : {},
      flags: [],
      checked: [],
      cursor: 0,
    };
    const graded = {
      question: publicQuestion(sourceQuestion),
      feedback: {
        ...reviewQuestion(sourceQuestion, state),
        rationaleSource: practiceKeySource(
          scope.data,
          sourceQuestion.id,
          sourceQuestion.sources,
        ),
      },
    };
    return explainGradedQuestion(
      scope,
      supplied.qid,
      question,
      graded,
      history,
      "anonymous",
      signal,
    );
  }
  let tutorScope = scope;
  if (input.mode === "plan") {
    const values = input.objectiveResults ?? [];
    const objectiveById = new Map(
      scope.data.objectives.map((objective) => [objective.id, objective]),
    );
    if (
      new Set(values.map(({ id }) => id)).size !== values.length ||
      values.some(
        ({ id, correct, total }) =>
          !objectiveById.has(id) || total < 1 || correct > total,
      )
    )
      throw new FinalsError(
        "Guest practice results do not match this course.",
        422,
      );
    tutorScope = {
      ...scope,
      guestObjectiveResults: values.map((value) => ({
        ...value,
        title: objectiveById.get(value.id)!.title,
      })),
    };
  }
  if (input.mode === "quiz") {
    const items = bankQuiz(
      await hydrateCourseData(scope.course, scope.data),
      input.topic,
      history,
      [],
    );
    return items.length
      ? {
          title: "Quick practice quiz",
          text: "Answer each practice question, then check the reasoning and sources.",
          items,
        }
      : {
          title: "No quick quiz for this focus",
          text: "Choose a broader focus or start a practice drill for this objective.",
        };
  }
  const focus = tutorQuery(question, input.mode, input.topic, history);
  return studyReply(
    tutorScope,
    {
      chatId: "",
      turnId: "",
      runId: "",
      mode: input.mode,
      text: question,
      topic: input.topic,
    },
    question,
    history,
    focus,
    signal,
  );
}

export async function sendTurn(
  scope: Scope,
  input: TutorTurn,
  signal: AbortSignal,
) {
  const now = Date.now();
  const { chatId, turnId, runId, mode, text, topic } = input;
  if (
    topic &&
    !finalObjectives(scope.data).some(
      (objective) => objective.id === topic || objective.topic === topic,
    )
  )
    throw new FinalsError("Choose a topic in this course.");
  const current = await find(scope, chatId);
  if (current && messagesOf(current).some(({ id }) => id === turnId))
    return publicChat(current);
  if (!current)
    await db()
      .prepare(
        `
    INSERT INTO finals_chats (id,user_id,course,title,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO NOTHING
  `,
      )
      .bind(chatId, scope.user, scope.course, "New conversation", now)
      .run();
  const active = await db()
    .prepare(
      `
    UPDATE finals_chats SET run_id=?,run_until=?
    WHERE id=? AND user_id=? AND course=? AND (run_id IS NULL OR run_until<?)
    RETURNING *
  `,
    )
    .bind(runId, now + 48_000, chatId, scope.user, scope.course, now)
    .first<ChatRow>();
  if (!active)
    throw new FinalsError(
      "This conversation is still working. Try again in a moment.",
      409,
    );
  try {
    const history = messagesOf(active);
    if (history.some(({ id }) => id === turnId)) return publicChat(active);
    if (history.length >= 80)
      throw new FinalsError("Start a new conversation to keep studying.");
    const displayText = text || defaultQuestions[mode];
    const focus = tutorQuery(text, mode, topic, history);
    const budget = AbortSignal.timeout(Math.max(1, now + 40_000 - Date.now()));
    if (signal.aborted) throw new FinalsError("The reply was stopped.", 409);
    const turnSignal = AbortSignal.any([signal, budget]);
    const enhanced =
      mode === "ask" &&
      !input.attemptId &&
      !input.qid &&
      (await ownerAskEnabled(scope.user));
    const reply = enhanced
      ? await ownerStudyReply(
          scope,
          displayText,
          topic,
          history,
          focus,
          turnSignal,
        )
      : await studyReply(scope, input, displayText, history, focus, turnSignal);
    if (signal.aborted) throw new FinalsError("The reply was stopped.", 409);
    const next: TutorMessage[] = [
      ...history,
      {
        id: turnId,
        role: "student",
        mode,
        text: displayText,
        topic,
        practiceReference: focus.practiceReference,
        ...(mode === "explain" && input.attemptId && input.qid
          ? { explanation: { attemptId: input.attemptId, qid: input.qid } }
          : {}),
      },
      { id: crypto.randomUUID(), role: "tutor", mode, ...reply },
    ];
    const saved = await db()
      .prepare(
        `
      UPDATE finals_chats SET updated_at=?,title=?,messages=?,run_id=NULL,run_until=0
      WHERE id=? AND user_id=? AND course=? AND run_id=? RETURNING *
    `,
      )
      .bind(
        Date.now(),
        history.length
          ? active.title
          : enhanced
            ? displayText.slice(0, 68)
            : reply.title || displayText.slice(0, 68),
        JSON.stringify(next),
        chatId,
        scope.user,
        scope.course,
        runId,
      )
      .first<ChatRow>();
    if (!saved) throw new FinalsError("The reply was stopped.", 409);
    console.info("finals_tutor_turn", {
      course: scope.course,
      mode,
      status: reply.status ?? reply.basis ?? "practice",
      elapsedMs: Date.now() - now,
    });
    return publicChat(saved);
  } finally {
    await stopChat(scope, chatId, runId);
  }
}

export async function gradeTutorQuestion(
  scope: Scope,
  chatId: string,
  messageId: string,
  index: number,
  choice: number,
) {
  const row = await find(scope, chatId);
  if (!row) throw new FinalsError("This conversation could not be found.", 404);
  const messages = messagesOf(row);
  const item = messages.find(
    (message) =>
      message.id === messageId &&
      message.role === "tutor" &&
      message.mode === "quiz",
  )?.items?.[index];
  if (!item || !item.options || choice >= item.options.length)
    throw new FinalsError("This quiz question is unavailable.", 404);
  if (item.selected !== undefined) return publicChat(row);
  item.selected = choice;
  const saved = await db()
    .prepare(
      `
    UPDATE finals_chats SET messages=?,updated_at=?
    WHERE id=? AND user_id=? AND course=? AND messages=? AND (run_id IS NULL OR run_until<?)
    RETURNING *
  `,
    )
    .bind(
      JSON.stringify(messages),
      Date.now(),
      chatId,
      scope.user,
      scope.course,
      row.messages,
      Date.now(),
    )
    .first<ChatRow>();
  if (!saved)
    throw new FinalsError(
      "Wait for the tutor to finish, then check your answer again.",
      409,
    );
  return publicChat(saved);
}
