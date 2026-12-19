"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  BookOpen,
  ChevronDown,
  ClipboardList,
  ListChecks,
  LoaderCircle,
  MessageCircle,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { Objective, TutorMessage, TutorMode } from "@/lib/finals/types";
import { courseApi } from "@/lib/finals/links";
import {
  deleteGuestTutorChat,
  getGuestAI,
  listGuestTutorAttemptContexts,
  listGuestTutorChats,
  putGuestTutorChat,
  type GuestTutorAttemptContext,
  type GuestTutorChat,
} from "@/lib/finals/guest-store";
import { AskResponse } from "./AskResponse";
import { AskWorkspace } from "./AskWorkspace";
import askStyles from "./AskWorkspace.module.css";
import { ConfirmDialog } from "./ConfirmDialog";
import { useAnchoredPopover } from "@/hooks/use-anchored-popover";
import { Notice, SourceLinks } from "./Shared";
import { CourseGlyph } from "./Shell";
import { TutorCard } from "./Tutor";

const modes: { value: TutorMode; label: string }[] = [
  { value: "ask", label: "Ask a question" },
  { value: "hint", label: "Give me a hint" },
  { value: "summary", label: "Summarize a topic" },
  { value: "flashcards", label: "Make flashcards" },
  { value: "case", label: "Walk through a case" },
  { value: "quiz", label: "Quiz me" },
  { value: "plan", label: "Make a study plan" },
  { value: "explain", label: "Explain a missed question" },
];

export function GuestTutor({
  course,
  title,
  objectives,
  initialAttempt,
  initialQuestion,
  focus,
}: {
  course: string;
  title: string;
  objectives: Objective[];
  initialAttempt?: string;
  initialQuestion?: string;
  focus?: string;
}) {
  const [chats, setChats] = useState<GuestTutorChat[]>([]);
  const [chat, setChat] = useState<GuestTutorChat>();
  const [mode, setMode] = useState<TutorMode>(
    focus === "plan"
      ? "plan"
      : focus === "explain" || initialQuestion
        ? "explain"
        : "ask",
  );
  const [topic, setTopic] = useState("");
  const [attempts, setAttempts] = useState<GuestTutorAttemptContext[]>([]);
  const [attemptId, setAttemptId] = useState(initialAttempt ?? "");
  const [questionId, setQuestionId] = useState(initialQuestion ?? "");
  const [draft, setDraft] = useState("");
  const [pendingText, setPendingText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [historyFilter, setHistoryFilter] = useState("");
  const [showLatest, setShowLatest] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const chatScroll = useRef<HTMLDivElement>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const running = useRef(false);
  const followLatest = useRef(true);
  const {
    id: optionsId,
    triggerRef: optionsTriggerRef,
    popoverRef: optionsPopoverRef,
    open: optionsOpen,
    close: closeOptionsMenu,
  } = useAnchoredPopover({ placement: "top", align: "start" });

  const refresh = useCallback(
    async () => setChats(await listGuestTutorChats(course)),
    [course],
  );
  const refreshAttempts = useCallback(
    async () =>
      setAttempts(await listGuestTutorAttemptContexts(course, objectives)),
    [course, objectives],
  );

  useEffect(() => {
    const timer = window.setTimeout(
      () =>
        void Promise.all([refresh(), refreshAttempts()]).catch((cause) =>
          setError(
            cause instanceof Error
              ? cause.message
              : "Browser storage is unavailable.",
          ),
        ),
      0,
    );
    return () => window.clearTimeout(timer);
  }, [refresh, refreshAttempts]);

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

  const newChat = () => {
    const now = Date.now();
    const next: GuestTutorChat = {
      id: crypto.randomUUID(),
      course,
      title: "New conversation",
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    setChat(next);
    setError("");
    followLatest.current = true;
    setShowLatest(false);
    requestAnimationFrame(() => composerInput.current?.focus());
  };

  const openChat = async (id: string) => {
    setBusy(true);
    setError("");
    try {
      setChat(
        await import("@/lib/finals/guest-store").then(({ getGuestTutorChat }) =>
          getGuestTutorChat(id),
        ),
      );
      scrollToLatest(true);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Saved conversation could not be opened.",
      );
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    const text = draft.trim();
    if ((!text && mode !== "explain") || busy || running.current) return;
    const requestText =
      text ||
      "Explain the reasoning for this missed question using course materials.";
    closeOptionsMenu();
    setBusy(true);
    setPendingText(requestText);
    setDraft("");
    scrollToLatest(true);
    running.current = true;
    setError("");
    try {
      const current = chat ?? {
        id: crypto.randomUUID(),
        course,
        title: requestText.slice(0, 68),
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      };
      const objectiveTotals = new Map<
        string,
        { correct: number; total: number }
      >();
      for (const saved of attempts)
        for (const result of saved.objectives) {
          const score = objectiveTotals.get(result.id) ?? {
            correct: 0,
            total: 0,
          };
          score.correct += result.correct;
          score.total += result.total;
          objectiveTotals.set(result.id, score);
        }
      let explanation: Record<string, unknown> | undefined;
      if (mode === "explain") {
        const saved = attempts.find(({ id }) => id === attemptId);
        const question = saved?.questions.find(
          ({ id, correct }) =>
            id === questionId &&
            !correct &&
            (saved.guestAIId || !id.startsWith("custom-")),
        );
        if (!saved || !question)
          throw new Error(
            "Choose a saved missed question before asking for an explanation.",
          );
        const base = {
          qid: question.id,
          mode: saved.mode,
          submitted: saved.submittedAt !== null,
          checked: saved.mode === "study" && saved.submittedAt === null,
          answer: question.answered,
        };
        if (saved.guestAIId) {
          const generated = await getGuestAI(saved.guestAIId);
          if (!generated?.artifact)
            throw new Error("Saved exam data is unavailable in this browser.");
          explanation = {
            ...base,
            artifact: generated.artifact,
            artifactId: saved.guestAIId,
          };
        } else if (saved.version)
          explanation = { ...base, version: saved.version };
        else explanation = { ...base, drill: true };
      }
      const response = await fetch(courseApi(course) + "/guest-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({
          action: "tutor",
          mode,
          text: requestText,
          topic: topic || undefined,
          explanation,
          objectiveResults:
            mode === "plan"
              ? [...objectiveTotals].map(([id, score]) => ({ id, ...score }))
              : undefined,
          history: current.messages
            .slice(-12)
            .map(
              ({
                role,
                mode: previousMode,
                text: previousText,
                topic: previousTopic,
              }) => ({
                role,
                mode: previousMode,
                text: previousText.slice(0, 2200),
                topic: previousTopic,
              }),
            ),
        }),
      });
      const value = (await response.json()) as {
        reply?: Omit<TutorMessage, "id" | "role" | "mode" | "text"> & {
          text?: string;
        };
        error?: string;
      };
      if (!response.ok || !value.reply)
        throw new Error(
          value.error || "The tutor could not complete this request.",
        );
      const student: TutorMessage = {
        id: crypto.randomUUID(),
        role: "student",
        mode,
        text: requestText,
        topic: topic || undefined,
      };
      const answer: TutorMessage = {
        id: crypto.randomUUID(),
        role: "tutor",
        mode,
        text: value.reply.text ?? "",
        ...value.reply,
      };
      const next: GuestTutorChat = {
        ...current,
        title: current.messages.length
          ? current.title
          : value.reply.title || requestText.slice(0, 68),
        updatedAt: Date.now(),
        messages: [...current.messages, student, answer].slice(-60),
      };
      await putGuestTutorChat(next);
      setChat(next);
      await Promise.all([refresh(), refreshAttempts()]);
      scrollToLatest();
    } catch (cause) {
      setDraft((prev) => prev || text);
      setError(
        cause instanceof Error
          ? cause.message
          : "The tutor request failed. Your saved conversations remain in this browser.",
      );
    } finally {
      running.current = false;
      setBusy(false);
      setPendingText("");
    }
  };

  const grade = async (messageId: string, index: number, choice: number) => {
    if (!chat || busy) return;
    const messages = chat.messages.map((message) => {
      if (message.id !== messageId || !message.items?.[index]) return message;
      return {
        ...message,
        items: message.items.map((item, itemIndex) =>
          itemIndex === index ? { ...item, selected: choice } : item,
        ),
      };
    });
    const next = { ...chat, updatedAt: Date.now(), messages };
    setBusy(true);
    try {
      await putGuestTutorChat(next);
      setChat(next);
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Quiz feedback could not be saved in this browser.",
      );
    } finally {
      setBusy(false);
    }
  };

  const confirmRemoveChat = async () => {
    if (!chat) return;
    setBusy(true);
    try {
      await deleteGuestTutorChat(chat.id);
      setChat(undefined);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const topicOptions = useMemo(
    () => [...new Set(objectives.map(({ topic: group }) => group))],
    [objectives],
  );
  const explainAttempts = attempts.filter(({ guestAIId, questions }) =>
    questions.some(
      ({ correct, id }) => !correct && (guestAIId || !id.startsWith("custom-")),
    ),
  );
  const selectedAttempt = explainAttempts.find(({ id }) => id === attemptId);
  const explainQuestions =
    selectedAttempt?.questions.filter(
      ({ correct, id }) =>
        !correct && (selectedAttempt.guestAIId || !id.startsWith("custom-")),
    ) ?? [];

  const chatSummaries = chats.map(({ id, title: t, updatedAt }) => ({
    id,
    title: t,
    updatedAt,
  }));
  const currentSummary = chat
    ? { id: chat.id, title: chat.title, updatedAt: chat.updatedAt }
    : undefined;
  const activeModeLabel =
    modes.find((item) => item.value === mode)?.label ?? "Ask a question";
  const topicLabel = topic
    ? (objectives.find((item) => item.id === topic)?.title ?? topic)
    : "";
  const sampleTopic = objectives[0]?.topic ?? title;

  const composer = (
    <div className={askStyles.composerDock}>
      <form
        className={askStyles.composer}
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {(mode !== "ask" || Boolean(topicLabel)) && (
          <div className={askStyles.activePills}>
            {mode !== "ask" && (
              <span className={askStyles.activePill}>
                <span>Mode: {activeModeLabel}</span>
                <button
                  type="button"
                  aria-label="Reset mode to Ask"
                  onClick={() => setMode("ask")}
                >
                  <X size={12} aria-hidden="true" />
                </button>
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

        <label htmlFor="guest-chat-message" className="sr-only">
          Your message
        </label>
        <textarea
          id="guest-chat-message"
          ref={composerInput}
          rows={1}
          maxLength={1100}
          value={draft}
          placeholder={
            mode === "ask"
              ? "Ask about this course…"
              : "Add instructions (optional)…"
          }
          disabled={busy}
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
            void send();
          }}
        />

        <div className={askStyles.composerActions}>
          <div className={askStyles.composerLeft}>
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
              <label className="field">
                Activity
                <select
                  value={mode}
                  onChange={(event) => setMode(event.target.value as TutorMode)}
                >
                  {modes.map(({ value, label }) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Course focus
                <select
                  value={topic}
                  onChange={(event) => setTopic(event.target.value)}
                >
                  <option value="">Whole course</option>
                  {topicOptions.map((group) => (
                    <optgroup key={group} label={group}>
                      <option value={group}>All {group}</option>
                      {objectives
                        .filter(({ topic: itemTopic }) => itemTopic === group)
                        .map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.id} · {item.title}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="button secondary small full"
                onClick={() => {
                  closeOptionsMenu();
                  requestAnimationFrame(() => composerInput.current?.focus());
                }}
              >
                Done
              </button>
            </div>
          </div>

          <button
            className={askStyles.sendCircle}
            type="submit"
            aria-label={mode === "ask" ? "Send question" : activeModeLabel}
            title={mode === "ask" ? "Send question" : activeModeLabel}
            disabled={
              busy ||
              (mode !== "explain" && !draft.trim()) ||
              (mode === "explain" && (!attemptId || !questionId))
            }
          >
            <ArrowUp size={17} strokeWidth={2.25} aria-hidden="true" />
          </button>
        </div>
      </form>
    </div>
  );

  return (
    <div className="workspace">
      <AskWorkspace
        course={course}
        ownerChat={false}
        current={currentSummary}
        chats={chatSummaries}
        filter={historyFilter}
        busy={busy}
        onFilter={setHistoryFilter}
        onNew={newChat}
        onOpen={(item) => void openChat(item.id)}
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
            {mode === "explain" && (
              <div
                className="panel"
                style={{ marginBottom: "1rem", padding: ".95rem 1.1rem" }}
              >
                <strong style={{ fontSize: ".9rem" }}>
                  Choose a missed question to explain
                </strong>
                <div className="form-pair" style={{ marginTop: ".65rem" }}>
                  <label className="field">
                    Saved attempt
                    <select
                      value={attemptId}
                      onChange={(event) => {
                        setAttemptId(event.target.value);
                        setQuestionId("");
                      }}
                    >
                      <option value="">Choose an attempt</option>
                      {explainAttempts.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    Missed question
                    <select
                      value={questionId}
                      onChange={(event) => setQuestionId(event.target.value)}
                      disabled={!selectedAttempt}
                    >
                      <option value="">Choose a missed question</option>
                      {explainQuestions.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.stem.slice(0, 120)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              </div>
            )}

            {!chat?.messages.length && !busy && (
              <div className={askStyles.welcome}>
                <div className={askStyles.welcomeGlyph}>
                  <CourseGlyph course={course} large />
                </div>
                <h2>What are you studying?</h2>
                <p>
                  Ask a question, quiz yourself, or build a study plan using{" "}
                  {title} materials.
                </p>
                <div
                  className={askStyles.starters}
                  role="group"
                  aria-label="Suggested tutor actions"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setMode("ask");
                      setDraft(`Explain the key concepts in ${sampleTopic}.`);
                      composerInput.current?.focus();
                    }}
                  >
                    <MessageCircle size={15} aria-hidden="true" />
                    <span>Ask a course question</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMode("quiz");
                      setDraft(`Quiz me on ${sampleTopic}.`);
                      composerInput.current?.focus();
                    }}
                  >
                    <ListChecks size={15} aria-hidden="true" />
                    <span>Quiz me</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMode("plan");
                      setDraft(
                        "Make a study plan based on my recent attempts.",
                      );
                      composerInput.current?.focus();
                    }}
                  >
                    <ClipboardList size={15} aria-hidden="true" />
                    <span>Make a study plan</span>
                  </button>
                </div>
              </div>
            )}

            {(Boolean(chat?.messages.length) || busy) && (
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
                      <AskResponse course={course} message={message} />
                      {!message.citations?.length && (
                        <SourceLinks
                          course={course}
                          sources={message.sources ?? []}
                        />
                      )}
                      {message.items?.map((item, index) => (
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
                {busy && pendingText && (
                  <li className={askStyles.working} role="status">
                    <LoaderCircle size={17} aria-hidden="true" />
                    <span>Thinking…</span>
                  </li>
                )}
              </ol>
            )}

            <div className={askStyles.statuses}>
              {error && <Notice error>{error}</Notice>}
            </div>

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
        message={`Delete "${chat?.title || "this conversation"}" from this browser?`}
        confirmLabel="Delete"
        onClose={() => setDeleteOpen(false)}
        onConfirm={confirmRemoveChat}
      />
    </div>
  );
}
