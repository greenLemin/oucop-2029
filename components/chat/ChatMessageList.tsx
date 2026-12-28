"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowDown,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleQuestionMark,
  Copy,
  FileText,
  Loader2,
  Pencil,
  RotateCcw,
  X,
} from "lucide-react";
import { parseCoursePdfHref } from "@/lib/finals/links";
import { extractHighlightQuery } from "@/lib/finals/citation-navigation";
import { filterReferencedCitationsIncremental, stripCitationMarkers } from "@/lib/chat/citations";
import { citationConcerns } from "@/lib/chat/citation-check";
import { EARLIER_REPLY, PASSAGE_FROM } from "@/lib/chat/follow-up-prompts";
import type { StudyMode } from "@/lib/chat/study";
import { SaveResponse, cardLines, type Library } from "./StudyOptions";
import { studySuggestion } from "./study-suggestions";
import { StatusAnnouncer } from "@/components/ui/status-announcer";
import { ScrollRegion } from "@/components/ui/scroll-region";
import {
  useCitationDrawer,
  type CitationRequest,
} from "../finals/citation-drawer-context";
import { cleanSourceLabel, formatCitationLabel } from "../finals/Shared";
import {
  ChatMarkdown,
  QuizText,
  preloadChatMarkdown,
} from "./LazyChatMarkdown";
import {
  resolvePrependScrollAnchor,
  type PrependScrollAnchor,
} from "./scroll-anchor";
import {
  buildSiblingMap,
  findBranchLeaf,
  type BranchRef,
  type Checkpoint,
  type Message,
} from "./types";

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

type Props = {
  library?: Library;
  onFollow: (p: string, mode?: StudyMode) => void;
  tutor?: { title: string; signedIn: boolean };
  contextLabel?: string;
  selectedCount?: number;
  reviewQuestion?: boolean;
  threadId?: string;
  studyItems?: Library["items"];
  messages: Message[];
  branches: BranchRef[];
  checkpoints: Checkpoint[];
  older: boolean;
  busy: boolean;
  streamingMessageId?: string | null;
  loadingThread?: boolean;
  liveSummary: string;
  answers: Record<string, number>;
  onAnswerChange: (questionId: string, choiceIndex: number) => void;
  onGradeQuiz: (quizId: string, questionIds: string[]) => Promise<void>;
  onDrillQuiz: (quizId: string) => void;
  onLoadOlder: () => void | Promise<void>;
  onStarterClick: (prompt: string, mode?: StudyMode) => void;
  onEdit: (message: Message) => void;
  onRegenerate: (messageId: string) => void;
  onQuizFrom: (messageId: string) => void;
  onSwitchBranch: (headId: string) => void;
  onOpenCheckpoint: (checkpoint: Checkpoint) => void;
};

function CopyButton({ text }: { text: string }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const flashState = (next: "copied" | "failed") => {
    if (!mountedRef.current) return;
    setCopyState(next);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (mountedRef.current) setCopyState("idle");
    }, 1600);
  };

  const handleCopy = async () => {
    if (!navigator.clipboard?.writeText) {
      flashState("failed");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      flashState("copied");
    } catch {
      flashState("failed");
    }
  };

  const label =
    copyState === "copied"
      ? "Copied"
      : copyState === "failed"
        ? "Copy failed"
        : "Copy";

  return (
    <>
      <button
        type="button"
        className="chat-action-btn"
        title={label}
        onClick={() => {
          void handleCopy();
        }}
      >
        {copyState === "copied" ? (
          <Check size={14} aria-hidden="true" />
        ) : (
          <Copy size={14} aria-hidden="true" />
        )}
        <span>{label}</span>
        <span className="sr-only"> message</span>
      </button>
      <StatusAnnouncer
        srOnly
        message={
          copyState === "copied"
            ? "Message copied"
            : copyState === "failed"
              ? "Copy failed"
              : ""
        }
      />
    </>
  );
}

function BranchSwitcher({
  messageId,
  siblingMap,
  branches,
  disabled,
  onSwitch,
}: {
  messageId: string;
  siblingMap: ReturnType<typeof buildSiblingMap>;
  branches: BranchRef[];
  disabled: boolean;
  onSwitch: (headId: string) => void;
}) {
  const info = siblingMap.get(messageId);
  if (!info) return null;
  const { index, siblings } = info;
  return (
    <div className="chat-branch-nav" role="group" aria-label="Response versions">
      <button
        type="button"
        className="chat-branch-btn"
        aria-label="Previous version"
        disabled={disabled || index === 0}
        onClick={() =>
          onSwitch(findBranchLeaf(branches, siblings[index - 1].id))
        }
      >
        <ChevronLeft size={14} aria-hidden="true" />
      </button>
      <span className="chat-branch-count">
        {index + 1} / {siblings.length}
      </span>
      <button
        type="button"
        className="chat-branch-btn"
        aria-label="Next version"
        disabled={disabled || index === siblings.length - 1}
        onClick={() =>
          onSwitch(findBranchLeaf(branches, siblings[index + 1].id))
        }
      >
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

type TurnProps = {
  message: Message;
  msgCheckpoints?: Checkpoint[];
  isStreamingThis: boolean;
  isLatest: boolean;
  busy: boolean;
  liveSummary: string;
  siblingMap: ReturnType<typeof buildSiblingMap>;
  branches: BranchRef[];
  library?: Library;
  quizAnswers?: Record<string, number>;
  onFollow: (prompt: string, mode?: StudyMode) => void;
  onAnswerChange: (questionId: string, choiceIndex: number) => void;
  onGradeQuiz: (quizId: string, questionIds: string[]) => Promise<void>;
  onDrillQuiz: (quizId: string) => void;
  onEdit: (message: Message) => void;
  onRegenerate: (messageId: string) => void;
  onQuizFrom: (messageId: string) => void;
  onSwitchBranch: (headId: string) => void;
  onOpenCheckpoint: (checkpoint: Checkpoint) => void;
  onOpenCitation: (
    request: CitationRequest,
    trigger?: HTMLElement | null,
  ) => void;
};

const ChatMessageTurn = memo(function ChatMessageTurn({
  message: m,
  msgCheckpoints,
  isStreamingThis,
  isLatest,
  busy,
  liveSummary,
  siblingMap,
  branches,
  library,
  quizAnswers,
  onFollow,
  onAnswerChange,
  onGradeQuiz,
  onDrillQuiz,
  onEdit,
  onRegenerate,
  onQuizFrom,
  onSwitchBranch,
  onOpenCheckpoint,
  onOpenCitation,
}: TurnProps) {
  const [grading, setGrading] = useState(false);
  const thinkingText = (isStreamingThis && liveSummary) || m.reasoningSummary;
  const displayedCitations = useMemo(() => {
    if (!m.citations?.length) return [];
    if (!isStreamingThis) return m.citations;
    return filterReferencedCitationsIncremental(m.id, m.text, m.citations);
  }, [m.id, m.citations, m.text, isStreamingThis]);
  const concerns = useMemo(() => m.status === "complete" && displayedCitations.length
    ? citationConcerns(m.text, displayedCitations) : [], [m.text, m.status, displayedCitations]);

  if (m.role === "user") {
    return (
      <article className="chat-turn is-user">
        {msgCheckpoints?.map((c) => (
          <div className="chat-checkpoint-divider" key={c.id}>
            <button type="button" onClick={() => onOpenCheckpoint(c)}>
              Earlier messages summarized
            </button>
          </div>
        ))}
        <div className="chat-user-wrap">
          <div className="chat-user-bubble">
            {m.text}
            {m.studyContext && (
              <details className="chat-saved-context">
                <summary>{m.studyContext.label}</summary>
                {m.studyContext.context}
              </details>
            )}
          </div>
          <div className="chat-turn-actions is-user">
            <BranchSwitcher
              messageId={m.id}
              siblingMap={siblingMap}
              branches={branches}
              disabled={busy}
              onSwitch={onSwitchBranch}
            />
            <CopyButton text={m.text} />
            <button
              type="button"
              className="chat-action-btn"
              aria-label="Edit message"
              onClick={() => onEdit(m)}
              disabled={busy}
            >
              <Pencil size={14} aria-hidden="true" />
              <span>Edit</span>
            </button>
          </div>
        </div>
      </article>
    );
  }

  const hasCompletedFlashcards =
    m.status === "complete" && cardLines(m).length > 0;
  const answers = quizAnswers ?? {};

  return (
    <article className="chat-turn is-assistant">
      {msgCheckpoints?.map((c) => (
        <div className="chat-checkpoint-divider" key={c.id}>
          <button type="button" onClick={() => onOpenCheckpoint(c)}>
            Earlier messages summarized
          </button>
        </div>
      ))}

      <div className="chat-assistant-body">
        {isStreamingThis && !m.text && !thinkingText && (
          <p className="chat-thinking-label is-live" aria-hidden="true">Working on a reply…</p>
        )}
        {thinkingText && (
          <details className="chat-thinking">
            <summary>
              <span
                className={
                  "chat-thinking-label" +
                  (isStreamingThis && !m.text ? " is-live" : "")
                }
              >
                Model summary
              </span>
              <ChevronDown
                size={14}
                className="chat-thinking-chevron"
                aria-hidden="true"
              />
            </summary>
            {thinkingText ? (
              <ScrollRegion
                className="chat-thinking-trace"
                role="group"
                aria-label="Model summary"
              >
                {thinkingText}
              </ScrollRegion>
            ) : null}
          </details>
        )}

        {m.text && !m.quiz && !hasCompletedFlashcards && (
          <ChatMarkdown
            text={m.text}
            citations={m.citations}
            highlight
            streaming={isStreamingThis}
            className="chat-markdown"
          />
        )}

        {m.status === "complete" && m.text && (!m.quiz || m.quiz.attempt) && (
          <SaveResponse library={library} m={m} follow={onFollow} latest={isLatest} busy={busy} />
        )}
        {displayedCitations.length ? (
          <div className="chat-citations" role="group" aria-label="Sources">
            {concerns.map(note => <p className="chat-source-caution" key={note}>{note}</p>)}
            <div className="chat-citation-pills">
              {displayedCitations.map((c) => {
                const parsedPdf = parseCoursePdfHref(c.href);
                const label = formatCitationLabel(
                  cleanSourceLabel(c.label) || "Source",
                  parsedPdf?.page,
                );
                if (parsedPdf) {
                  return (
                    <button
                      key={c.id}
                      type="button"
                      className="chat-citation-pill"
                      onClick={(event) =>
                        onOpenCitation(
                          {
                            course: parsedPdf.course,
                            documentId: parsedPdf.documentId,
                            page: parsedPdf.page,
                            label: cleanSourceLabel(c.label) || label,
                            excerpt: c.excerpt?.trim() || undefined,
                            highlightQuery: extractHighlightQuery(c.excerpt),
                          },
                          event.currentTarget,
                        )
                      }
                    >
                      <FileText size={13} aria-hidden="true" />
                      <span>{label}</span>
                    </button>
                  );
                }
                return (
                  <a
                    href={c.href}
                    key={c.id}
                    className="chat-citation-pill"
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>{label}</span>
                    <ArrowUpRight size={13} aria-hidden="true" />
                  </a>
                );
              })}
            </div>
            {displayedCitations.some((c) => c.excerpt) && (
              <details className="chat-citation-passages">
                <summary>Inspect cited passages</summary>
                {displayedCitations
                  .filter((c) => c.excerpt)
                  .map((c) => {
                    const parsedPdf = parseCoursePdfHref(c.href);
                    const label = formatCitationLabel(
                      cleanSourceLabel(c.label) || "Source",
                      parsedPdf?.page,
                    );
                    return (
                      <blockquote key={c.id} className="chat-citation-passage">
                        {parsedPdf ? (
                          <button
                            type="button"
                            className="chat-citation-passage-link"
                            onClick={(event) =>
                              onOpenCitation(
                                {
                                  course: parsedPdf.course,
                                  documentId: parsedPdf.documentId,
                                  page: parsedPdf.page,
                                  label: cleanSourceLabel(c.label) || label,
                                  excerpt: c.excerpt?.trim() || undefined,
                                  highlightQuery: extractHighlightQuery(c.excerpt),
                                },
                                event.currentTarget,
                              )
                            }
                          >
                            <FileText size={13} aria-hidden="true" />
                            <span>
                              {c.id} · {label}
                            </span>
                          </button>
                        ) : (
                          <a
                            className="chat-citation-passage-link"
                            href={c.href}
                            target="_blank"
                            rel="noreferrer"
                          >
                            <span>
                              {c.id} · {label}
                            </span>
                            <ArrowUpRight size={13} aria-hidden="true" />
                          </a>
                        )}
                        <p>{c.excerpt}</p>
                        {!isStreamingThis && c.excerpt !== "Native attachment supplied in this request." && (
                          <div className="chat-passage-actions" role="group" aria-label={`Ask about ${label}`}>
                            {PASSAGE_ACTIONS.map(([name, request, mode]) => (
                              <button key={name} type="button" className="chat-action-btn" disabled={busy}
                                onClick={() => onFollow(`${request}${PASSAGE_FROM}${label}:\n“${passageExcerpt(c.excerpt ?? "")}”`, mode)}>
                                {name}
                              </button>
                            ))}
                          </div>
                        )}
                      </blockquote>
                    );
                  })}
              </details>
            )}
          </div>
        ) : null}

        {m.quiz && (
          <div className="chat-quiz-card">
            <div className="chat-quiz-head">
              <h2>{m.quiz.title}</h2>
              <StatusAnnouncer
                className="chat-quiz-score"
                message={
                  m.quiz.attempt
                    ? `Score: ${m.quiz.attempt.score} / ${m.quiz.attempt.total}`
                    : ""
                }
              />
            </div>
            {m.quiz.questions.map((q, qi) => {
              const result = m.quiz?.attempt?.results.find(
                (r) => r.id === q.id,
              );
              const chosen = m.quiz?.attempt?.answers[q.id] ?? answers[q.id];
              return (
                <fieldset className="chat-quiz-q" key={q.id}>
                  <legend>
                    <span className="chat-quiz-num">{qi + 1}.</span>{" "}
                    <QuizText text={q.prompt} />
                  </legend>
                  <div className="chat-quiz-choices">
                    {q.choices.map((c, i) => {
                      const selected = chosen === i;
                      const isCorrect = Boolean(result) && result?.answer === i;
                      const isWrong =
                        Boolean(result) && selected && !result?.correct;
                      return (
                        <label
                          key={i}
                          className={
                            "chat-quiz-choice" +
                            (selected ? " is-selected" : "") +
                            (isCorrect ? " is-correct" : "") +
                            (isWrong ? " is-wrong" : "")
                          }
                        >
                          <input
                            type="radio"
                            name={q.id}
                            checked={selected}
                            disabled={Boolean(m.quiz?.attempt) || grading}
                            onChange={() => onAnswerChange(q.id, i)}
                          />
                          <span className="chat-quiz-choice-body">
                            <span className="chat-quiz-choice-text">
                              <QuizText text={c} />
                            </span>
                            {isCorrect && (
                              <span className="chat-quiz-choice-badge is-correct">
                                <Check size={13} aria-hidden="true" />
                                Correct
                              </span>
                            )}
                            {isWrong && (
                              <span className="chat-quiz-choice-badge is-wrong">
                                <X size={13} aria-hidden="true" />
                                Incorrect
                              </span>
                            )}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  {result && (
                    <div
                      className={
                        "chat-quiz-rationale " +
                        (result.correct ? "is-correct" : "is-wrong")
                      }
                    >
                      <strong>
                        {result.correct
                          ? "Correct."
                          : `Answer: ${q.choices[result.answer]}.`}
                      </strong>{" "}
                      <QuizText text={stripCitationMarkers(result.rationale)} />
                      {result.source && (() => {
                        const parsedPdf = parseCoursePdfHref(result.source.href);
                        const label = formatCitationLabel(
                          cleanSourceLabel(result.source.label) || "Source",
                          parsedPdf?.page,
                        );
                        return (
                          <details>
                            <summary>Check the evidence</summary>
                            {parsedPdf ? (
                              <button
                                type="button"
                                className="chat-citation-pill"
                                onClick={(event) =>
                                  onOpenCitation(
                                    {
                                      course: parsedPdf.course,
                                      documentId: parsedPdf.documentId,
                                      page: parsedPdf.page,
                                      label:
                                        cleanSourceLabel(result.source!.label) ||
                                        label,
                                      excerpt: result.source!.excerpt?.trim() || undefined,
                                      highlightQuery: extractHighlightQuery(
                                        result.source!.excerpt,
                                      ),
                                    },
                                    event.currentTarget,
                                  )
                                }
                              >
                                <FileText size={13} aria-hidden="true" />
                                <span>{label}</span>
                              </button>
                            ) : (
                              <a
                                href={result.source.href}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {label}
                              </a>
                            )}
                            <p>{result.source.excerpt}</p>
                          </details>
                        );
                      })()}
                    </div>
                  )}
                </fieldset>
              );
            })}
            <div className="chat-quiz-footer">
              {!m.quiz.attempt && <span className="chat-quiz-progress">
                {m.quiz.questions.filter(q => answers[q.id] !== undefined).length} of {m.quiz.questions.length} answered
              </span>}
              {!m.quiz.attempt ? (
                <button
                  type="button"
                  className="chat-quiz-submit"
                  disabled={
                    grading ||
                    m.quiz.questions.some(
                      ({ id }) => answers[id] === undefined,
                    )
                  }
                  onClick={async () => {
                    if (grading || !m.quiz) return;
                    setGrading(true);
                    try {
                      await onGradeQuiz(
                        m.quiz.id,
                        m.quiz.questions.map(({ id }) => id),
                      );
                    } finally {
                      setGrading(false);
                    }
                  }}
                >
                  {grading ? "Checking answers…" : "Check answers"}
                </button>
              ) : m.quiz.attempt.score < m.quiz.attempt.total ? (
                <button
                  type="button"
                  className="chat-quiz-drill"
                  disabled={busy}
                  onClick={() => onDrillQuiz(m.quiz!.id)}
                >
                  Practice missed questions
                </button>
              ) : null}
            </div>
          </div>
        )}

        {!isStreamingThis && (
          <div className="chat-turn-actions">
            {(m.status === "cancelled" || m.status === "interrupted") && (
              <span
                className={
                  "chat-turn-status" +
                  (m.status === "interrupted" ? " is-interrupted" : " is-stopped")
                }
              >
                {m.status === "cancelled" ? "Stopped" : "Interrupted"}
              </span>
            )}
            <BranchSwitcher
              messageId={m.id}
              siblingMap={siblingMap}
              branches={branches}
              disabled={busy}
              onSwitch={onSwitchBranch}
            />
            {m.text && <CopyButton text={m.text} />}
            {m.text && (m.status === "cancelled" || m.status === "interrupted") && !m.quiz && (
              <button className="chat-action-btn" type="button" disabled={busy}
                onClick={() => onFollow(m.status === "cancelled" && isLatest
                  ? "Continue from where you stopped."
                  : `Continue this interrupted explanation from where it stopped.${EARLIER_REPLY}${stripCitationMarkers(m.text.slice(-360)).trim()}`, "ask")}>
                Continue
              </button>
            )}
            <button
              type="button"
              className="chat-action-btn"
              onClick={() => onRegenerate(m.id)}
              disabled={busy}
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>Regenerate</span>
            </button>
            {m.quizEligible && !m.quiz && m.status === "complete" && (
              <button
                type="button"
                className="chat-quiz-me-pill"
                onClick={() => onQuizFrom(m.id)}
                disabled={busy}
              >
                <CircleQuestionMark size={14} aria-hidden="true" />
                <span>Quiz me</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
});

const PASSAGE_ACTIONS: [string, string, StudyMode][] = [
  ["Explain", "Explain what this passage means in simpler terms.", "ask"],
  ["Why it matters", "Why is this passage important?", "ask"],
  ["Example", "Show me an example of the idea in this passage.", "ask"],
  ["Quiz me", "Quiz me on this passage.", "quiz"],
  ["Flashcard", "Turn the key idea in this passage into flashcards.", "cards"],
];

function passageExcerpt(text: string) {
  const clean = text.trim();
  if (clean.length <= 600) return clean;
  const cut = clean.slice(0, 600);
  return cut.slice(0, Math.max(cut.lastIndexOf(" "), 400)) + "…";
}

type Starter = [string, string, StudyMode];
function starters({ reviewQuestion, contextLabel, selectedCount, tutor }: Props): Starter[] {
  if (reviewQuestion) return [
    ["Find my mistake", "Compare my choice with the correct one. Which clue changes the decision?", "ask"],
    ["Give me a hint", "Give me just one clue without revealing the correct answer.", "hint"],
    ["Try a similar question", "Give me one new practice case testing the same distinction. Wait for my answer.", "case"],
  ];
  if (contextLabel || selectedCount) return [
    (selectedCount ?? 0) > 1
      ? ["Compare sources", "Compare the key differences across my selected materials. Cite each side and flag gaps.", "compare"]
      : ["Explain the key idea", "Explain the most important idea in this material using a concrete example.", "teach"],
    ["Build a study guide", "Organize this material by concept, common mistakes and self-checks.", "guide"],
    ["Practice recall", "Quiz me on this material, focusing on decisions rather than memorized wording.", "quiz"],
  ];
  return [
    ["Explain a concept", "Help me understand ", "teach"],
    ["Work through a calculation", "Help me check my setup for ", "calculation"],
    tutor ? ["Start a practice case", "Give me a short practice case about ", "case"]
      : ["Compare two medications", "Compare these medications by mechanism, effects and the clue that distinguishes them: ", "compare"],
  ];
}

const positionKey = (threadId: string) => "chat-position:" + threadId;

function readPosition(threadId: string, lastId: string) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(positionKey(threadId)) ?? "null");
    return saved?.lastId === lastId && Number.isFinite(saved.top) ? (saved.top as number) : undefined;
  } catch {
    return undefined;
  }
}

function writePosition(threadId: string, lastId: string, top: number | undefined) {
  try {
    if (top === undefined) sessionStorage.removeItem(positionKey(threadId));
    else sessionStorage.setItem(positionKey(threadId), JSON.stringify({ lastId, top }));
  } catch {
    // Reading position is optional when storage is unavailable.
  }
}

export const ChatMessageList = memo(function ChatMessageList(props: Props) {
  const { openCitation } = useCitationDrawer();
  const pane = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastScroll = useRef(0);
  const restoredThread = useRef<string | undefined>(undefined);
  const pendingRestore = useRef<number | undefined>(undefined);
  const positionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(positionTimer.current), []);
  const prependAnchorRef = useRef<PrependScrollAnchor | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOverflowBelow, setHasOverflowBelow] = useState(false);
  const lastId = props.messages.at(-1)?.id;
  const [openedAt] = useState(() => Date.now());
  const studyItems = props.studyItems;
  const suggestion = useMemo(
    () => !lastId && studyItems?.length ? studySuggestion(studyItems, openedAt) : undefined,
    [lastId, studyItems, openedAt],
  );
  const showSuggestion = Boolean(suggestion && !props.busy && !props.contextLabel && !props.selectedCount && !props.reviewQuestion);

  const updateScrollCue = useCallback(() => {
    const el = pane.current;
    if (!el) return;
    const overflowBelow = el.scrollHeight - el.scrollTop - el.clientHeight > 12;
    setHasOverflowBelow((prev) => (prev === overflowBelow ? prev : overflowBelow));
  }, []);

  useEffect(() => {
    const el = pane.current;
    const col = columnRef.current;
    if (!el) return;
    const raf = window.requestAnimationFrame(updateScrollCue);
    window.addEventListener("resize", updateScrollCue);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        if (pendingRestore.current !== undefined) {
          el.scrollTop = pendingRestore.current;
          lastScroll.current = el.scrollTop;
          if (Math.abs(el.scrollTop - pendingRestore.current) < 2) pendingRestore.current = undefined;
        } else if (following.current && !prependAnchorRef.current && lastId) {
          el.scrollTop = el.scrollHeight;
          lastScroll.current = el.scrollTop;
        }
        updateScrollCue();
      });
      observer.observe(el);
      if (col) observer.observe(col);
    }
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updateScrollCue);
      observer?.disconnect();
    };
  }, [
    props.messages.length,
    props.loadingThread,
    props.contextLabel,
    props.older,
    lastId,
    updateScrollCue,
  ]);
  useEffect(() => {
    if (props.messages.length > 0 || props.busy) {
      void preloadChatMarkdown().catch(() => {});
    }
  }, [props.messages.length, props.busy]);
  useIsomorphicLayoutEffect(() => {
    const el = pane.current;
    const anchor = prependAnchorRef.current;
    if (!el || !anchor) return;
    const resolution = resolvePrependScrollAnchor({
      anchor,
      firstId: props.messages[0]?.id,
      lastId,
      scrollHeight: el.scrollHeight,
      loadingOlder,
    });
    if (resolution.action === "restore") {
      el.scrollTop = resolution.scrollTop;
      prependAnchorRef.current = null;
    } else if (resolution.action === "clear") {
      prependAnchorRef.current = null;
    }
  }, [props.messages, lastId, loadingOlder]);
  useIsomorphicLayoutEffect(() => {
    following.current = true;
    restoredThread.current = undefined;
    pendingRestore.current = undefined;
  }, [props.threadId]);
  // Starting a new reply brings the student back to it.
  useIsomorphicLayoutEffect(() => {
    if (props.streamingMessageId) {
      following.current = true;
      pendingRestore.current = undefined;
    }
  }, [props.streamingMessageId]);
  useIsomorphicLayoutEffect(() => {
    const el = pane.current;
    if (el && lastId && props.threadId && !props.loadingThread && restoredThread.current !== props.threadId) {
      restoredThread.current = props.threadId;
      const saved = props.streamingMessageId ? undefined : readPosition(props.threadId, lastId);
      if (saved !== undefined) {
        following.current = false;
        el.scrollTop = saved;
        lastScroll.current = el.scrollTop;
        if (Math.abs(el.scrollTop - saved) >= 2) pendingRestore.current = saved;
        return;
      }
    }
    if (el && following.current && lastId && !prependAnchorRef.current) {
      el.scrollTop = el.scrollHeight;
      lastScroll.current = el.scrollTop;
    }
  }, [lastId, props.threadId, props.streamingMessageId, props.messages, props.loadingThread]);

  const handlersRef = useRef(props);
  const openCitationRef = useRef(openCitation);
  useEffect(() => {
    handlersRef.current = props;
    openCitationRef.current = openCitation;
  });

  const handleOpenCitation = useCallback(
    (request: CitationRequest, trigger?: HTMLElement | null) =>
      openCitationRef.current(request, trigger),
    [],
  );

  const handleFollow = useCallback(
    (prompt: string, mode?: StudyMode) => handlersRef.current.onFollow(prompt, mode),
    [],
  );
  const handleAnswerChange = useCallback(
    (questionId: string, choiceIndex: number) =>
      handlersRef.current.onAnswerChange(questionId, choiceIndex),
    [],
  );
  const handleGradeQuiz = useCallback(
    (quizId: string, questionIds: string[]) =>
      handlersRef.current.onGradeQuiz(quizId, questionIds),
    [],
  );
  const handleDrillQuiz = useCallback(
    (quizId: string) => handlersRef.current.onDrillQuiz(quizId),
    [],
  );
  const handleEdit = useCallback(
    (message: Message) => handlersRef.current.onEdit(message),
    [],
  );
  const handleRegenerate = useCallback(
    (messageId: string) => handlersRef.current.onRegenerate(messageId),
    [],
  );
  const handleQuizFrom = useCallback(
    (messageId: string) => handlersRef.current.onQuizFrom(messageId),
    [],
  );
  const handleSwitchBranch = useCallback(
    (headId: string) => handlersRef.current.onSwitchBranch(headId),
    [],
  );
  const handleOpenCheckpoint = useCallback(
    (checkpoint: Checkpoint) => handlersRef.current.onOpenCheckpoint(checkpoint),
    [],
  );

  const siblingMap = useMemo(
    () => buildSiblingMap(props.branches),
    [props.branches],
  );
  const checkpointsByMessage = useMemo(() => {
    const map = new Map<string, Checkpoint[]>();
    for (const c of props.checkpoints) {
      const list = map.get(c.messageId);
      if (list) list.push(c);
      else map.set(c.messageId, [c]);
    }
    return map;
  }, [props.checkpoints]);

  const visibleMessageIdKey = props.messages.map((m) => m.id).join("\0");
  const visibleMessageIds = useMemo(
    () => new Set(visibleMessageIdKey ? visibleMessageIdKey.split("\0") : []),
    [visibleMessageIdKey],
  );
  const hiddenCheckpoints = useMemo(
    () =>
      props.checkpoints
        .filter((c) => !visibleMessageIds.has(c.messageId))
        .slice(-1),
    [props.checkpoints, visibleMessageIds],
  );

  return (
    <div className="chat-scroll-stage">
      <ScrollRegion
        className="chat-scroll-region"
        role="region"
        aria-label="Chat transcript"
        ref={pane}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (pendingRestore.current !== undefined) {
            if (Math.abs(el.scrollTop - lastScroll.current) < 2) return;
            pendingRestore.current = undefined;
          }
          const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
          following.current = gap <= 12 || (el.scrollTop > lastScroll.current && gap < 64);
          lastScroll.current = el.scrollTop;
          updateScrollCue();
          const threadId = props.threadId;
          if (threadId && lastId && restoredThread.current === threadId && !props.streamingMessageId) {
            clearTimeout(positionTimer.current);
            const top = following.current ? undefined : el.scrollTop;
            positionTimer.current = setTimeout(() => writePosition(threadId, lastId, top), 200);
          }
        }}
      >
        <StatusAnnouncer srOnly message={props.library?.status} />
        <div className="chat-column" ref={columnRef} onClickCapture={event => {
          if (event.target instanceof Element && event.target.closest("summary")) following.current = false;
        }}>
        {props.loadingThread ? (
          <div
            className="chat-thread-loading"
            role="status"
            aria-live="polite"
            aria-label="Loading chat"
          >
            <p className="chat-thread-loading-label">
              <Loader2 size={16} className="chat-spin" aria-hidden="true" />
              <span>Loading chat…</span>
            </p>
            <div className="chat-thread-loading-skeleton" aria-hidden="true">
              <span className="chat-skeleton-row chat-skeleton-bubble is-user" />
              <span className="chat-skeleton-row chat-skeleton-bubble is-assistant" />
              <span className="chat-skeleton-row chat-skeleton-bubble is-assistant-short" />
            </div>
          </div>
        ) : (
          <>
        {props.older && props.messages.length > 0 && (
          <div className="chat-older-wrap">
            <button
              type="button"
              className="chat-older-btn"
              disabled={loadingOlder || props.busy}
              onClick={async () => {
                if (loadingOlder) return;
                const el = pane.current;
                const firstId = props.messages[0]?.id;
                prependAnchorRef.current =
                  el && firstId && lastId
                    ? {
                        scrollHeight: el.scrollHeight,
                        scrollTop: el.scrollTop,
                        firstId,
                        lastId,
                      }
                    : null;
                following.current = false;
                setLoadingOlder(true);
                let threw = false;
                try {
                  await props.onLoadOlder();
                } catch (err) {
                  threw = true;
                  throw err;
                } finally {
                  if (threw) prependAnchorRef.current = null;
                  setLoadingOlder(false);
                }
              }}
            >
              {loadingOlder ? "Loading earlier messages…" : "Load earlier messages"}
            </button>
          </div>
        )}

        {props.messages.length === 0 && (
          <div className="chat-welcome">
            <h2>{props.contextLabel || (props.tutor ? props.tutor.title : "What are you studying?")}</h2>
            <p>
              {props.reviewQuestion
                ? "Your question, response and feedback are attached."
                : props.selectedCount
                  ? `${props.selectedCount} ${props.selectedCount === 1 ? "source" : "sources"} selected. Ask about a passage or choose a study activity.`
                : props.contextLabel ? "Your study context is attached. Ask about any step."
                : props.tutor
                  ? "Ask about a lecture, select sources or attach your own notes."
                  : "Search across courses or choose specific sources. Your chat is private."}
            </p>
            <div className="chat-prompts">
              {showSuggestion && suggestion && (
                <button type="button" disabled={props.busy}
                  onClick={() => props.onStarterClick(suggestion.prompt, suggestion.mode)}>
                  {suggestion.label}
                </button>
              )}
              {starters(props).map(([label, prompt, mode]) => (
                <button
                  key={prompt}
                  type="button"
                  disabled={props.busy}
                  onClick={() => props.onStarterClick(prompt, mode)}
                >
                  {label}
                </button>
              ))}
            </div>
            {showSuggestion && suggestion && <p className="chat-guest-note">{suggestion.reason}</p>}
            {props.tutor && !props.tutor.signedIn && (
              <p className="chat-guest-note">
                Guest chats and uploads are saved on the site for this browser
                and sync when you sign in.
              </p>
            )}
          </div>
        )}

        {hiddenCheckpoints.map((c) => (
          <div className="chat-checkpoint-divider" key={c.id}>
            <button
              type="button"
              onClick={() => props.onOpenCheckpoint(c)}
            >
              Earlier messages summarized
            </button>
          </div>
        ))}

        {props.messages.map((m) => {
          const isStreamingThis =
            props.busy &&
            m.role === "assistant" &&
            m.id === props.streamingMessageId;
          return (
            <ChatMessageTurn
              key={m.id}
              message={m}
              msgCheckpoints={checkpointsByMessage.get(m.id)}
              isStreamingThis={isStreamingThis}
              isLatest={m.id === lastId}
              busy={props.busy}
              liveSummary={isStreamingThis ? props.liveSummary : ""}
              siblingMap={siblingMap}
              branches={props.branches}
              library={
                m.status === "complete" && m.text && (!m.quiz || m.quiz.attempt)
                  ? props.library
                  : undefined
              }
              quizAnswers={m.quiz ? props.answers : undefined}
              onFollow={handleFollow}
              onAnswerChange={handleAnswerChange}
              onGradeQuiz={handleGradeQuiz}
              onDrillQuiz={handleDrillQuiz}
              onEdit={handleEdit}
              onRegenerate={handleRegenerate}
              onQuizFrom={handleQuizFrom}
              onSwitchBranch={handleSwitchBranch}
              onOpenCheckpoint={handleOpenCheckpoint}
              onOpenCitation={handleOpenCitation}
            />
          );
        })}
          </>
        )}
        </div>
      </ScrollRegion>
      {hasOverflowBelow && lastId && (
        <button type="button" className="chat-latest" onClick={() => {
          const el = pane.current;
          if (!el) return;
          following.current = true;
          pendingRestore.current = undefined;
          el.scrollTop = el.scrollHeight;
          lastScroll.current = el.scrollTop;
          el.focus({ preventScroll: true });
          updateScrollCue();
        }}>
          <ArrowDown size={16} aria-hidden="true" /> Latest
        </button>
      )}
      <div
        className="chat-scroll-fade"
        aria-hidden="true"
        data-visible={hasOverflowBelow ? "true" : "false"}
      />
    </div>
  );
});
