"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  BookOpen,
  Check,
  ChevronDown,
  ClipboardList,
  GitCompare,
  ListChecks,
  LoaderCircle,
  MessageCircle,
  SlidersHorizontal,
  Square,
  X,
} from "lucide-react";
import { courseApi, courseLink } from "@/lib/finals/links";
import { choices } from "@/lib/finals/types";
import type {
  Attempt,
  AttemptSummary,
  DocumentSummary,
  Objective,
  QuestionReview,
  QuestionView,
  TutorCitation,
  TutorItem,
  TutorMessage,
  TutorMode,
  TutorState,
  TutorSummary,
} from "@/lib/finals/types";
import {
  attemptLink,
  dateLabel,
  getData,
  messageFrom,
  postData,
  readData,
} from "./client";
import { ConfirmDialog } from "./ConfirmDialog";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import { Notice, SourceLinks, sanitizeDisplaySnippet } from "./Shared";
import { CourseGlyph } from "./Shell";
import { AskResponse } from "./AskResponse";
import { AskWorkspace } from "./AskWorkspace";
import askStyles from "./AskWorkspace.module.css";

const modeLabels: Record<TutorMode, string> = {
  ask: "Ask a question",
  hint: "Give me a hint",
  summary: "Summarize a topic",
  flashcards: "Make flashcards",
  case: "Walk through a case",
  quiz: "Quiz me",
  plan: "Make a study plan",
  explain: "Explain this question",
};

type Send = {
  turnId: string;
  chatId: string;
  mode: TutorMode;
  text: string;
  topic?: string;
  attemptId?: string;
  qid?: string;
};

type Retry = { input: Send; retryAt?: number };

async function readTurn(response: Response): Promise<TutorState> {
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get("Content-Type")?.includes("application/x-ndjson")
  )
    return readData(response);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remainder = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      remainder += decoder.decode(chunk.value, { stream: true });
      const lines = remainder.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as { chat?: TutorState; error?: string };
        if (event.error) throw new Error(event.error);
        if (event.chat) return event.chat;
      }
    }
    throw new Error("The reply was interrupted. Your question is still here.");
  } finally {
    reader.releaseLock();
  }
}

export function Tutor({
  course,
  title,
  objectives,
  initialAttempt,
  question,
  focus,
  releasedDocuments,
  ownerAsk,
}: {
  course: string;
  title: string;
  objectives: Objective[];
  ownerAsk?: boolean;
  initialAttempt?: string;
  question?: string;
  focus?: string;
  releasedDocuments?: DocumentSummary[];
}) {
  const askOnly = releasedDocuments !== undefined;
  const linkedAsk = askOnly && Boolean(initialAttempt && question);
  const [context, setContext] = useState<{
    key: string;
    attempt?: Attempt;
    error?: string;
  }>();
  const contextKey =
    course + ":" + (initialAttempt ?? "") + ":" + (question ?? "");
  const linkedAttempt =
    context?.key === contextKey ? context.attempt : undefined;
  const contextError = context?.key === contextKey ? context.error : undefined;
  const linkedQuestion = linkedAttempt?.questions.find(
    (item) => item.id === question,
  );
  const linkedFeedback = linkedAttempt?.feedback[question ?? ""];
  const validLinkedMiss = Boolean(
    linkedAsk && linkedQuestion && linkedFeedback && !linkedFeedback.correct,
  );

  const [chat, setChat] = useState<TutorState>();
  const [chats, setChats] = useState<TutorSummary[]>([]);
  const [attempts, setAttempts] = useState<AttemptSummary[]>([]);
  const [attemptId, setAttemptId] = useState(initialAttempt ?? "");
  const [available, setAvailable] = useState<boolean>();
  const [corpusReady, setCorpusReady] = useState<boolean>();
  const [topic, setTopic] = useState(
    askOnly &&
      focus &&
      objectives.some(({ id, topic }) => focus === id || focus === topic)
      ? focus
      : "",
  );
  const canAsk = corpusReady === true;
  const [mode, setMode] = useState<TutorMode>(
    askOnly
      ? linkedAsk
        ? "explain"
        : "ask"
      : question
        ? "explain"
        : focus === "plan"
          ? "plan"
          : "ask",
  );
  const enhancedAsk = ownerAsk && !linkedAsk && mode === "ask";
  const [draft, setDraft] = useState("");
  const [pendingText, setPendingText] = useState("");
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [last, setLast] = useState<Retry>();
  const [retryClock, setRetryClock] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [historyFilter, setHistoryFilter] = useState("");
  const [showLatest, setShowLatest] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const currentRun = useRef<{
    controller: AbortController;
    runId: string;
    input: Send;
  } | null>(null);
  const chatScroll = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const drafts = useRef(new Map<string, string>());
  const followLatest = useRef(true);
  const {
    id: optionsId,
    triggerRef: optionsTriggerRef,
    popoverRef: optionsPopoverRef,
    open: optionsOpen,
    close: closeOptionsMenu,
  } = useAnchoredPopover({ placement: "top", align: "start" });

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      getData<{
        chats: TutorSummary[];
        available: boolean;
        corpusReady?: boolean;
      }>(course, { view: "chats" }, controller.signal),
      askOnly
        ? undefined
        : getData<{ attempts: AttemptSummary[] }>(
            course,
            { view: "attempts" },
            controller.signal,
          ),
    ])
      .then(([loaded, results]) => {
        setChats(loaded.chats);
        setAvailable(loaded.available);
        setCorpusReady(loaded.corpusReady);
        if (results)
          setAttempts(
            results.attempts.filter((attempt) => attempt.submittedAt !== null),
          );
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(messageFrom(cause));
      });
    return () => controller.abort();
  }, [askOnly, course, refresh]);

  const retryAt = last?.retryAt;
  useEffect(() => {
    if (retryAt === undefined) return;
    const timer = window.setTimeout(
      () => setRetryClock(Date.now()),
      Math.max(0, retryAt - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [retryAt]);

  useEffect(() => {
    if (!initialAttempt || !question) return;
    const controller = new AbortController();
    void getData<Attempt>(
      course,
      { view: "attempt", id: initialAttempt },
      controller.signal,
    )
      .then((attempt) => setContext({ key: contextKey, attempt }))
      .catch((cause) => {
        if (!controller.signal.aborted)
          setContext({ key: contextKey, error: messageFrom(cause) });
      });
    return () => controller.abort();
  }, [course, initialAttempt, question, contextKey]);

  useEffect(() => () => currentRun.current?.controller.abort(), []);

  function scrollToLatest(force = false) {
    requestAnimationFrame(() => {
      const pane = chatScroll.current;
      if (!pane) return;
      if (force || followLatest.current) {
        pane.scrollTop = pane.scrollHeight;
        followLatest.current = true;
        setShowLatest(false);
      }
    });
  }

  function newChat() {
    if (chat) drafts.current.set(chat.id, draft);
    else drafts.current.delete("new");
    setChat(undefined);
    setDraft(drafts.current.get("new") ?? "");
    setLast(undefined);
    setError("");
    followLatest.current = true;
    setShowLatest(false);
    requestAnimationFrame(() => composerInput.current?.focus());
  }

  function remember(result: TutorState) {
    if (!chat) drafts.current.delete("new");
    setChat(result);
    const summary = {
      id: result.id,
      title: result.title,
      updatedAt: result.updatedAt,
    };
    setChats((current) =>
      [summary, ...current.filter((item) => item.id !== result.id)].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      ),
    );
  }

  async function launch(input: Send) {
    const enhanced = ownerAsk && !linkedAsk && input.mode === "ask";
    if (currentRun.current || (askOnly && !canAsk && !enhanced)) return;
    setBusy(true);
    setPendingText(input.text);
    setDraft((value) => (value.trim() === input.text ? "" : value));
    scrollToLatest(true);
    setError("");
    setLast(undefined);
    const run = {
      controller: new AbortController(),
      runId: crypto.randomUUID(),
      input,
    };
    currentRun.current = run;
    setRunning(true);
    try {
      const response = await fetch(courseApi(course), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "send", ...input, runId: run.runId }),
        signal: run.controller.signal,
      });
      const reply = await readTurn(response);
      if (currentRun.current !== run) return;
      remember(reply);
      const completedIndex = reply.messages.findIndex(
        ({ id }) => id === input.turnId,
      );
      const answer =
        completedIndex >= 0 ? reply.messages[completedIndex + 1] : undefined;
      if (answer?.status === "unavailable" && answer.retryable) {
        setLast({
          input: { ...input, turnId: crypto.randomUUID() },
          retryAt: answer.retryAt,
        });
      }
      setDraft((value) => (value.trim() === input.text ? "" : value));
      scrollToLatest();
    } catch (cause) {
      if (currentRun.current === run) {
        setDraft((value) => value || input.text);
        setLast({ input });
        setError(messageFrom(cause));
      }
    } finally {
      if (currentRun.current === run) {
        currentRun.current = null;
        setRunning(false);
        setBusy(false);
        setPendingText("");
      }
    }
  }

  async function stop() {
    const run = currentRun.current;
    if (!run) return;
    currentRun.current = null;
    setRunning(false);
    setPendingText("");
    run.controller.abort();
    setDraft((value) => value || run.input.text);
    setLast({ input: run.input });
    setError("");
    try {
      await postData(
        course,
        { action: "stop", chatId: run.input.chatId, runId: run.runId },
        AbortSignal.timeout(5000),
      );
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  const canSend = askOnly
    ? (canAsk || enhancedAsk) && (!linkedAsk || validLinkedMiss)
    : available === true || ["ask", "quiz", "explain"].includes(mode);

  function send() {
    const text = draft.trim();
    const sendMode = linkedAsk ? "explain" : mode;
    if (
      busy ||
      !canSend ||
      (sendMode === "ask" && !text) ||
      (linkedAsk && !validLinkedMiss)
    )
      return;
    closeOptionsMenu();
    void launch({
      chatId: chat?.id ?? crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      text:
        linkedAsk && !text
          ? "Explain the reasoning for this graded question using course materials."
          : text,
      mode: sendMode,
      topic: topic || undefined,
      attemptId:
        (ownerAsk && sendMode === "ask") || (askOnly && !linkedAsk)
          ? undefined
          : attemptId || undefined,
      qid: sendMode === "explain" ? question : undefined,
    });
  }

  async function openChat(item: TutorSummary) {
    if (item.id === chat?.id) return;
    setBusy(true);
    setError("");
    try {
      const data = await getData<TutorState>(course, {
        view: "chat",
        id: item.id,
      });
      drafts.current.set(chat?.id ?? "new", draft);
      setDraft(drafts.current.get(data.id) ?? "");
      setChat(data);
      const [student, answer] = data.messages.slice(-2);
      const canRecover =
        student?.mode === "explain"
          ? Boolean(student.explanation)
          : ((askOnly && !linkedAsk) || ownerAsk) && student?.mode === "ask";
      setLast(
        canRecover &&
          student?.role === "student" &&
          answer?.status === "unavailable" &&
          answer.retryable
          ? {
              input: {
                chatId: data.id,
                turnId: crypto.randomUUID(),
                mode: student.mode,
                text: student.text,
                topic: student.topic,
                ...student.explanation,
              },
              retryAt: answer.retryAt,
            }
          : undefined,
      );
      scrollToLatest(true);
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemoveChat() {
    if (!chat) return;
    setBusy(true);
    setError("");
    try {
      await postData(course, { action: "deleteChat", chatId: chat.id });
      setChats((items) => items.filter((item) => item.id !== chat.id));
      drafts.current.delete(chat.id);
      setChat(undefined);
      setLast(undefined);
      setDraft("");
      followLatest.current = true;
      setShowLatest(false);
    } finally {
      setBusy(false);
    }
  }

  async function grade(messageId: string, index: number, choice: number) {
    if (!chat || busy) return;
    setBusy(true);
    setError("");
    try {
      remember(
        await postData<TutorState>(course, {
          action: "gradeTutor",
          chatId: chat.id,
          messageId,
          index,
          choice,
        }),
      );
    } catch (cause) {
      setError(messageFrom(cause));
    } finally {
      setBusy(false);
    }
  }

  const names = (Object.keys(modeLabels) as TutorMode[]).filter(
    (key) => key !== "explain" || question,
  );
  const waitingToRetry = retryAt !== undefined && retryAt > retryClock;
  const previousReply = chat?.messages.at(-1);
  const previousTurn = chat?.messages.at(-2);
  const legacyExplanation =
    previousTurn?.mode === "explain" &&
    !previousTurn.explanation &&
    previousReply?.status === "unavailable" &&
    previousReply.retryable;
  const reload = () => {
    setError("");
    setRefresh((n) => n + 1);
  };

  const topicOptions = (
    <>
      <option value="">Whole course</option>
      {[...new Set(objectives.map(({ topic }) => topic))].map((group) => (
        <optgroup key={group} label={group}>
          <option value={group}>All {group}</option>
          {objectives
            .filter(({ topic: itemTopic }) => itemTopic === group)
            .map((objective) => (
              <option key={objective.id} value={objective.id}>
                {objective.id} · {objective.title}
              </option>
            ))}
        </optgroup>
      ))}
    </>
  );

  const canAttach =
    !askOnly &&
    !(ownerAsk && mode === "ask") &&
    (attempts.length > 0 || initialAttempt) &&
    mode !== "explain";
  const attemptControl = canAttach && (
    <label className="field">
      Attach practice results
      <select
        value={attemptId}
        onChange={(event) => setAttemptId(event.target.value)}
      >
        <option value="">
          {mode === "plan" ? "Use recent practice" : "No attachment"}
        </option>
        {initialAttempt &&
          !attempts.some(({ id }) => id === initialAttempt) && (
            <option value={initialAttempt}>Linked attempt</option>
          )}
        {attempts.map((attempt) => (
          <option key={attempt.id} value={attempt.id}>
            {attempt.title} · {attempt.score}/{attempt.total} ·{" "}
            {dateLabel(attempt.updatedAt)}
          </option>
        ))}
      </select>
    </label>
  );

  const sampleTopic = objectives[0]?.topic ?? title;
  const starters = askOnly
    ? [
        {
          label: "Explain a concept",
          icon: BookOpen,
          mode: "ask" as TutorMode,
          text: `Explain the key ideas in ${sampleTopic} in plain language.`,
        },
        {
          label: "Compare concepts",
          icon: GitCompare,
          mode: "ask" as TutorMode,
          text: `Compare two concepts that are easy to confuse when studying ${sampleTopic}.`,
        },
        {
          label: "Worked example",
          icon: ListChecks,
          mode: "ask" as TutorMode,
          text: `Give me a worked example about ${sampleTopic} and walk me through the reasoning.`,
        },
      ]
    : [
        {
          label: "Explain a concept",
          icon: MessageCircle,
          mode: "ask" as TutorMode,
          text: `Explain the high-yield concepts in ${sampleTopic}.`,
        },
        {
          label: "Quiz me",
          icon: ListChecks,
          mode: "quiz" as TutorMode,
          text: `Quiz me on ${sampleTopic}.`,
        },
        {
          label: "Make a study plan",
          icon: ClipboardList,
          mode: "plan" as TutorMode,
          text: "Build a study plan based on my weakest topics.",
        },
      ];

  const current = chat && {
    id: chat.id,
    title: chat.title,
    updatedAt: chat.updatedAt,
  };
  const topicLabel = topic
    ? (objectives.find((item) => item.id === topic)?.title ?? topic)
    : "";
  const hasActivePills = mode !== "ask" || Boolean(topicLabel);

  const composer = (
    <div className={askStyles.composerDock}>
      <form
        className={askStyles.composer}
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        {hasActivePills && (
          <div className={askStyles.activePills}>
            {mode !== "ask" && (
              <span className={askStyles.activePill}>
                <span>Mode: {modeLabels[mode]}</span>
                {!linkedAsk && (
                  <button
                    type="button"
                    aria-label="Reset mode to Ask"
                    onClick={() => setMode("ask")}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                )}
              </span>
            )}
            {topicLabel && (
              <span className={askStyles.activePill + " " + askStyles.isTopic}>
                <span>Topic: {topicLabel}</span>
                <button
                  type="button"
                  aria-label="Clear topic filter"
                  onClick={() => setTopic("")}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            )}
          </div>
        )}

        <label htmlFor="course-chat-message" className="sr-only">
          Your message
        </label>
        <textarea
          id="course-chat-message"
          ref={composerInput}
          rows={1}
          maxLength={1100}
          value={draft}
          placeholder={
            linkedAsk
              ? "Ask a follow-up about this question…"
              : mode === "ask"
                ? "Ask about this course…"
                : "Add instructions (optional)…"
          }
          disabled={available === undefined || (busy && !running)}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing ||
              busy ||
              !window.matchMedia("(pointer: fine)").matches
            )
              return;
            event.preventDefault();
            send();
          }}
          aria-describedby="course-chat-help"
        />

        <div className={askStyles.composerActions}>
          <div className={askStyles.composerLeft}>
            {!linkedAsk && (
              <>
                <button
                  ref={optionsTriggerRef}
                  type="button"
                  className={askStyles.optionsTrigger}
                  popoverTarget={optionsId}
                  aria-expanded={optionsOpen}
                  aria-label="Study options"
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>Study options</span>
                </button>
                <div
                  ref={optionsPopoverRef}
                  id={optionsId}
                  popover="auto"
                  role="group"
                  className={"app-popover " + askStyles.optionsPopover}
                  data-placement="top"
                  data-align="start"
                  aria-label="Study options"
                >
                  {!askOnly && (
                    <label className="field">
                      Activity
                      <select
                        value={mode}
                        disabled={busy}
                        onChange={(event) =>
                          setMode(event.target.value as TutorMode)
                        }
                      >
                        {names.map((key) => (
                          <option key={key} value={key}>
                            {modeLabels[key]}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="field">
                    Course focus
                    <select
                      value={topic}
                      disabled={busy}
                      onChange={(event) => setTopic(event.target.value)}
                    >
                      {topicOptions}
                    </select>
                  </label>
                  {attemptControl}
                  <button
                    type="button"
                    className="button secondary small full"
                    onClick={() => {
                      closeOptionsMenu();
                      requestAnimationFrame(() =>
                        composerInput.current?.focus(),
                      );
                    }}
                  >
                    Done
                  </button>
                </div>
              </>
            )}
          </div>

          <span className="sr-only" id="course-chat-help">
            Leave out personal or patient information. On desktop, Enter sends
            and Shift+Enter adds a line.
          </span>

          {busy ? (
            <button
              type="button"
              className={askStyles.sendCircle + " " + askStyles.isStop}
              aria-label="Stop generating"
              title="Stop generating"
              disabled={!running}
              onClick={() => void stop()}
            >
              <Square size={14} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="submit"
              className={askStyles.sendCircle}
              aria-label={
                linkedAsk
                  ? "Explain my miss"
                  : mode === "ask"
                    ? "Send message"
                    : modeLabels[mode]
              }
              title={
                linkedAsk
                  ? "Explain my miss"
                  : mode === "ask"
                    ? "Send message"
                    : modeLabels[mode]
              }
              disabled={
                available === undefined ||
                !canSend ||
                (!linkedAsk && mode === "ask" && !draft.trim())
              }
            >
              <ArrowUp size={17} strokeWidth={2.25} aria-hidden="true" />
            </button>
          )}
        </div>
      </form>
    </div>
  );

  return (
    <div className="workspace">
      <AskWorkspace
        course={course}
        ownerChat={Boolean(ownerAsk)}
        current={current}
        chats={chats}
        filter={historyFilter}
        busy={busy}
        onFilter={setHistoryFilter}
        onNew={newChat}
        onOpen={(item) => void openChat(item)}
        onDelete={() => setDeleteOpen(true)}
        composer={composer}
      >
        <div
          className={askStyles.scroll}
          ref={chatScroll}
          onScroll={(event) => {
            const pane = event.currentTarget;
            const atEnd =
              pane.scrollHeight - pane.clientHeight - pane.scrollTop < 96;
            followLatest.current = atEnd;
            setShowLatest(!atEnd);
          }}
        >
          <div className={askStyles.reading}>
            {linkedAsk && (
              <div className="notice" style={{ marginBottom: "1rem" }}>
                {contextError ? (
                  <p>Could not load the linked question: {contextError}</p>
                ) : !linkedAttempt ? (
                  <p>Loading linked question…</p>
                ) : !validLinkedMiss ? (
                  <p>This question does not have a graded miss to explain.</p>
                ) : (
                  <>
                    <strong>Reviewing your missed question</strong>
                    {!chat?.messages.some(
                      (message) => message.graded?.question.id === question,
                    ) && (
                      <GradedQuestion
                        course={course}
                        question={linkedQuestion!}
                        feedback={linkedFeedback!}
                        courseSourceLabels
                      />
                    )}
                  </>
                )}
                <a
                  className="text-link"
                  style={{ display: "inline-block", marginTop: ".45rem" }}
                  href={
                    attemptLink(course, initialAttempt!) +
                    "&question=" +
                    encodeURIComponent(question!)
                  }
                >
                  Back to this question’s feedback
                </a>
              </div>
            )}

            {!askOnly && initialAttempt && question && mode === "explain" && (
              <div className="notice" style={{ marginBottom: "1rem" }}>
                {contextError ? (
                  <p>Could not load the linked question: {contextError}</p>
                ) : !linkedAttempt ? (
                  <p>Loading linked question…</p>
                ) : linkedAttempt.feedback[question] &&
                  linkedAttempt.questions.find(
                    (item) => item.id === question,
                  ) ? (
                  <>
                    <strong>Explaining this graded question</strong>
                    {!chat?.messages.some(
                      (message) => message.graded?.question.id === question,
                    ) && (
                      <GradedQuestion
                        course={course}
                        question={linkedAttempt.questions.find(
                          (item) => item.id === question,
                        )!}
                        feedback={linkedAttempt.feedback[question]}
                      />
                    )}
                    <a
                      className="text-link"
                      style={{ display: "inline-block", marginTop: ".45rem" }}
                      href={
                        attemptLink(course, initialAttempt) +
                        "&question=" +
                        encodeURIComponent(question)
                      }
                    >
                      Back to question feedback
                    </a>
                  </>
                ) : (
                  <p>Question feedback is not available for this attempt.</p>
                )}
              </div>
            )}

            {!chat?.messages.length && !running && !linkedAsk && (
              <div className={askStyles.welcome}>
                <div className={askStyles.welcomeGlyph}>
                  <CourseGlyph course={course} large />
                </div>
                <h2>What are you studying?</h2>
                <p>
                  {askOnly
                    ? `Ask a question about ${title} with exact-page citations from your course PDFs.`
                    : `Ask questions, quiz yourself, or map out a study plan for ${title}.`}
                </p>
                <div
                  className={askStyles.starters}
                  role="group"
                  aria-label="Suggested prompts"
                >
                  {starters.map(
                    ({ label, icon: Icon, mode: starterMode, text }) => (
                      <button
                        key={label}
                        type="button"
                        disabled={busy || available === undefined}
                        onClick={() => {
                          setMode(starterMode);
                          setDraft(text);
                          composerInput.current?.focus();
                        }}
                      >
                        <Icon size={15} aria-hidden="true" />
                        <span>{label}</span>
                      </button>
                    ),
                  )}
                </div>
              </div>
            )}

            {(Boolean(chat?.messages.length) || running) && (
              <ol className={askStyles.thread} aria-label="Conversation">
                {chat?.messages.map((message) =>
                  message.role === "student" ? (
                    <li key={message.id} className={askStyles.userRow}>
                      <div className={askStyles.userBubble}>
                        <span className="sr-only">You</span>
                        {message.text}
                      </div>
                    </li>
                  ) : (
                    <li key={message.id} className={askStyles.turn}>
                      <div className={askStyles.role}>
                        <BookOpen size={15} aria-hidden="true" />
                        <span>Tutor</span>
                      </div>
                      {message.title && <h3>{message.title}</h3>}
                      {message.graded && (
                        <GradedQuestion
                          course={course}
                          {...message.graded}
                          courseSourceLabels={askOnly}
                        />
                      )}
                      <AskResponse course={course} message={message} />
                      {!message.citations?.length && (
                        <SourceLinks
                          course={course}
                          sources={message.sources ?? []}
                        />
                      )}
                      {!askOnly &&
                        message.items?.map((item, index) => (
                          <TutorCard
                            key={index}
                            item={item}
                            message={message}
                            index={index}
                            course={course}
                            busy={busy}
                            grade={grade}
                          />
                        ))}
                    </li>
                  ),
                )}
                {pendingText && (
                  <li className={askStyles.userRow}>
                    <div className={askStyles.userBubble}>
                      <span className="sr-only">You</span>
                      {pendingText}
                    </div>
                  </li>
                )}
                {running && (
                  <li className={askStyles.working} role="status">
                    <LoaderCircle size={17} aria-hidden="true" />
                    <span>Thinking…</span>
                  </li>
                )}
              </ol>
            )}

            <div className={askStyles.statuses}>
              {error && (
                <Notice error>
                  {error}
                  {available === undefined && (
                    <button
                      type="button"
                      className="inline-action"
                      onClick={reload}
                    >
                      Reload chat
                    </button>
                  )}
                </Notice>
              )}
              {available === undefined && !error && (
                <p className="muted" role="status">
                  Loading chats…
                </p>
              )}
              {askOnly && available !== undefined && !canAsk && (
                <Notice>
                  Course search is temporarily unavailable.{" "}
                  <button
                    className="inline-action"
                    type="button"
                    onClick={reload}
                  >
                    Check again
                  </button>
                </Notice>
              )}
              {available === false && (!askOnly || canAsk) && (
                <Notice>
                  AI generation is temporarily unavailable. Saved chats and
                  sources remain accessible.
                </Notice>
              )}
              {legacyExplanation && (
                <Notice>
                  Open the graded question to request the explanation again.{" "}
                  {initialAttempt && question ? (
                    <a
                      className="text-link"
                      href={
                        attemptLink(course, initialAttempt) +
                        "&question=" +
                        encodeURIComponent(question)
                      }
                    >
                      Open question feedback
                    </a>
                  ) : (
                    <a
                      className="text-link"
                      href={courseLink(course) + "?view=review"}
                    >
                      Open Review
                    </a>
                  )}
                </Notice>
              )}
              {last && (
                <div className="button-row">
                  <button
                    type="button"
                    className="button secondary small"
                    disabled={
                      busy ||
                      (askOnly &&
                        !canAsk &&
                        !(ownerAsk && last.input.mode === "ask")) ||
                      waitingToRetry
                    }
                    onClick={() => void launch(last.input)}
                  >
                    Retry last request
                  </button>
                  {waitingToRetry && (
                    <span className="muted" style={{ fontSize: ".84rem" }}>
                      Retry available at{" "}
                      {new Date(retryAt).toLocaleTimeString()}.
                    </span>
                  )}
                </div>
              )}
            </div>

            {!running && previousReply?.role === "tutor" && (
              <span className="sr-only" role="status">
                Reply available.
              </span>
            )}
            {showLatest && (
              <button
                type="button"
                className={askStyles.jump}
                aria-label="Jump to latest message"
                title="Jump to latest message"
                onClick={() => scrollToLatest(true)}
              >
                <ChevronDown size={18} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </AskWorkspace>

      <ConfirmDialog
        open={deleteOpen}
        title="Delete conversation?"
        message={`Delete "${chat?.title || "this conversation"}" and all of its messages?`}
        confirmLabel="Delete"
        onClose={() => setDeleteOpen(false)}
        onConfirm={confirmRemoveChat}
      />
    </div>
  );
}

export function CitedAnswer({
  course,
  message,
}: {
  course: string;
  message: TutorMessage;
}) {
  return <AskResponse course={course} message={message} />;
}

export function TutorCard({
  item,
  message,
  index,
  course,
  busy,
  grade,
}: {
  item: TutorItem;
  message: TutorMessage;
  index: number;
  course: string;
  busy: boolean;
  grade: (messageId: string, index: number, choice: number) => Promise<void>;
}) {
  const [selected, setSelected] = useState<number>();
  if (item.reveal)
    return (
      <details className="tutor-card">
        <summary>
          <span>{item.prompt}</span>
          <ChevronDown
            size={16}
            className="accordion-chevron"
            aria-hidden="true"
          />
        </summary>
        <p>{item.reveal}</p>
        <Evidence
          course={course}
          citations={item.citations}
          sources={item.sources}
        />
      </details>
    );
  if (!item.options) return null;
  const graded = item.selected !== undefined;
  const isCorrect = graded && item.selected === item.answer;

  return (
    <form
      className="tutor-card"
      onSubmit={(event) => {
        event.preventDefault();
        if (selected !== undefined) void grade(message.id, index, selected);
      }}
    >
      <fieldset className="answers">
        <legend>{item.prompt}</legend>
        {item.options.map((option, choice) => {
          const picked = (item.selected ?? selected) === choice;
          const isRightOption = graded && item.answer === choice;
          const isWrongPicked = graded && picked && item.answer !== choice;
          const cls = isRightOption
            ? " correct"
            : isWrongPicked
              ? " wrong"
              : picked && !graded
                ? " selected"
                : "";
          return (
            <label className={"answer compact" + cls} key={choice}>
              <input
                type="radio"
                name={message.id + "-" + index}
                value={choice}
                checked={picked}
                disabled={busy || graded}
                onChange={() => setSelected(choice)}
              />
              <span className="answer-badge" aria-hidden="true">
                {isRightOption ? (
                  <Check size={13} strokeWidth={2.5} />
                ) : isWrongPicked ? (
                  <X size={13} strokeWidth={2.5} />
                ) : (
                  (choices[choice] ?? choice + 1)
                )}
              </span>
              <span className="answer-body">{option}</span>
            </label>
          );
        })}
      </fieldset>
      {!graded ? (
        <button
          className="button primary small"
          type="submit"
          disabled={busy || selected === undefined}
        >
          Check answer
        </button>
      ) : (
        <p className={"checked-result" + (isCorrect ? "" : " is-wrong")}>
          {isCorrect ? (
            <Check size={16} aria-hidden="true" />
          ) : (
            <X size={16} aria-hidden="true" />
          )}
          <span>
            {isCorrect ? "Correct." : "Incorrect."} {item.explanation}
          </span>
        </p>
      )}
      <Evidence
        course={course}
        citations={item.citations}
        sources={item.sources}
      />
    </form>
  );
}

export function Evidence({
  course,
  citations,
  sources,
  summary = "View course evidence",
  initiallyOpen = false,
  showCitationLinks = true,
}: {
  course: string;
  citations?: TutorCitation[];
  sources?: TutorMessage["sources"];
  summary?: string;
  initiallyOpen?: boolean;
  showCitationLinks?: boolean;
}) {
  const cited = new Set(
    (citations ?? []).map(
      ({ source }) => source.documentId + ":" + source.page,
    ),
  );
  const otherSources = (sources ?? []).filter(
    (source) => !cited.has(source.documentId + ":" + source.page),
  );
  return (
    <>
      {citations?.length ? (
        <details open={initiallyOpen} style={{ marginTop: ".5rem" }}>
          <summary
            style={{
              fontSize: ".84rem",
              fontWeight: 600,
              color: "var(--muted)",
            }}
          >
            {summary}
          </summary>
          {citations.map((citation) => (
            <div
              key={citation.id + ":" + (citation.quote ?? "")}
              style={{ marginTop: ".45rem" }}
            >
              <p className="excerpt">
                <strong>[{citation.id}]</strong>{" "}
                {citation.quote ? (
                  <q>{sanitizeDisplaySnippet(citation.quote)}</q>
                ) : (
                  sanitizeDisplaySnippet(citation.text)
                )}
              </p>
              {showCitationLinks && (
                <SourceLinks course={course} sources={[citation.source]} />
              )}
            </div>
          ))}
        </details>
      ) : null}
      <SourceLinks course={course} sources={otherSources} />
    </>
  );
}

function GradedQuestion({
  course,
  question,
  feedback,
  courseSourceLabels,
}: {
  course: string;
  question: QuestionView;
  feedback: QuestionReview;
  courseSourceLabels?: boolean;
}) {
  const choice = (value: string) => {
    const index = (choices as readonly string[]).indexOf(value);
    return index >= 0 && question.options[index]
      ? value + " · " + question.options[index]
      : value;
  };
  const supporting = feedback.sources.filter(
    (source) =>
      !feedback.rationaleSource ||
      source.documentId !== feedback.rationaleSource.documentId ||
      source.page !== feedback.rationaleSource.page,
  );
  return (
    <section
      className="feedback"
      style={{ marginTop: ".5rem" }}
      aria-label="Graded question"
    >
      <p>
        <strong>{question.stem}</strong>
      </p>
      <p>
        {feedback.correct
          ? "Correct"
          : feedback.response
            ? "Incorrect"
            : "Unanswered"}
      </p>
      {typeof feedback.response === "string" ? (
        <p>Your answer: {choice(feedback.response)}</p>
      ) : (
        !feedback.response && <p>Your answer: Unanswered</p>
      )}
      {feedback.answer && <p>Correct answer: {choice(feedback.answer)}</p>}
      {feedback.fieldResults?.map((field) => (
        <p key={field.id}>
          <strong>{field.label}</strong>: Your answer{" "}
          {field.response || "Blank"}; expected {field.expected}
          {field.unit &&
          !field.expected
            .trim()
            .toLowerCase()
            .endsWith(field.unit.trim().toLowerCase())
            ? " " + field.unit
            : ""}{" "}
          · {field.correct ? "Correct" : "Review"}
        </p>
      ))}
      {feedback.answerText && <p>{feedback.answerText}</p>}
      {feedback.rationale && <p>{feedback.rationale}</p>}
      {feedback.rationaleSource && (
        <>
          <p className="muted" style={{ fontSize: ".82rem", marginBottom: 0 }}>
            {courseSourceLabels ? "Course source" : "Practice answer key"}
          </p>
          <SourceLinks course={course} sources={[feedback.rationaleSource]} />
        </>
      )}
      {supporting.length > 0 && (
        <>
          <p className="muted" style={{ fontSize: ".82rem", marginBottom: 0 }}>
            {courseSourceLabels
              ? "Course sources"
              : feedback.rationaleSource
                ? "Supporting sources"
                : "Answer key and supporting sources"}
          </p>
          <SourceLinks course={course} sources={supporting} />
        </>
      )}
    </section>
  );
}
