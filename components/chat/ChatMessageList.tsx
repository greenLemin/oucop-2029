"use client";

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useAnnounce } from "@/components/a11y/LiveAnnouncer";
import ReactMarkdown, { type Components } from "react-markdown";
import type { Element, Root as HastRoot } from "hast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import {
  ArrowDown,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  HelpCircle,
  Pencil,
  RotateCcw,
} from "lucide-react";
import {SaveResponse,cardLines,type Library} from "./StudyOptions";
import { cleanSourceLabel } from "../finals/Shared";
import { SrOnly } from "@/components/ui/sr-only";
import {
  isCitationHref,
  remarkCitationLinks,
  splitCitationLabel,
  type CitationItem,
} from "./citations";
import {
  InlineCitationChip,
  shouldInterceptCitationClick,
} from "./InlineCitationChip";
import type { TutorCourse } from "./tutorContext";
import {
  buildSiblingMap,
  findBranchLeaf,
  type BranchRef,
  type Checkpoint,
  type Message,
} from "./types";

type Props = {
  library?:Library;onFollow:(p:string)=>void;
  tutor?: { title: string; signedIn: boolean; objectives?: TutorCourse["objectives"] };
  contextLabel?: string;
  messages: Message[];
  branches: BranchRef[];
  checkpoints: Checkpoint[];
  older: boolean;
  busy: boolean;
  status: string;
  liveReasoning: string;
  liveSummary: string;
  answers: Record<string, number>;
  onAnswerChange: (questionId: string, choiceIndex: number) => void;
  onGradeQuiz: (quizId: string, questionIds: string[]) => Promise<void>;
  onDrillQuiz: (quizId: string) => void;
  onLoadOlder: () => void;
  onStarterClick: (prompt: string) => void;
  onEdit: (message: Message) => void;
  onRegenerate: (messageId: string) => void;
  onQuizFrom: (messageId: string) => void;
  onSwitchBranch: (headId: string) => void;
  onOpenCheckpoint: (checkpoint: Checkpoint) => void;
  activeCitationHref?: string;
  onOpenCitation?: (citation: CitationItem) => void;
};

const CARET_CONTAINER_TAGS = new Set(["ul", "ol", "blockquote"]);
const CARET_SKIP_TAGS = new Set(["pre", "table", "hr"]);

function findLastElementChild(parent: { children?: unknown[] }): Element | undefined {
  const children = parent.children;
  if (!Array.isArray(children)) return undefined;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i] as { type?: string } | undefined;
    if (child?.type === "element") return child as Element;
  }
  return undefined;
}

function rehypeStreamingCaret() {
  return (tree: HastRoot) => {
    const caret: Element = {
      type: "element",
      tagName: "span",
      properties: {
        className: ["chat-streaming-caret"],
        ariaHidden: "true",
      },
      children: [],
    };
    let target = findLastElementChild(tree);
    while (target && CARET_CONTAINER_TAGS.has(target.tagName)) {
      const nested = findLastElementChild(target);
      if (!nested) break;
      target = nested;
    }
    if (target && !CARET_SKIP_TAGS.has(target.tagName)) {
      target.children.push(caret);
    } else {
      tree.children.push(caret);
    }
  };
}

const STATIC_REHYPE_PLUGINS = [rehypeKatex, rehypeHighlight];
const STREAMING_REHYPE_PLUGINS = [rehypeKatex, rehypeHighlight, rehypeStreamingCaret];

function CopyableCodeBlock({ children }: { children?: ReactNode }) {
  const announce = useAnnounce();
  const block = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="chat-code">
      <button
        type="button"
        onClick={() => {
          if (!block.current) return;
          void navigator.clipboard.writeText(block.current.innerText);
          setCopied(true);
          announce("Copied", "polite");
          setTimeout(() => setCopied(false), 1600);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <pre ref={block}>{children}</pre>
    </div>
  );
}

function citationMarkdownComponents(
  citations: Message["citations"] | undefined,
  activeCitationHref: string | undefined,
  onOpenCitation: ((citation: CitationItem) => void) | undefined,
): Components {
  return {
    pre: ({ children }) => <CopyableCodeBlock>{children}</CopyableCodeBlock>,
    a: ({ href, title, children }) => {
      if (isCitationHref(href)) {
        const matched =
          (title
            ? citations?.find(
                (item) => item.id.toUpperCase() === title.toUpperCase(),
              )
            : undefined) ?? citations?.find((item) => item.href === href);
        const citation: CitationItem = matched ?? {
          id: title,
          label: typeof children === "string" ? children : "Course source",
          href,
        };
        return (
          <InlineCitationChip
            citation={citation}
            active={activeCitationHref === citation.href}
            onOpen={onOpenCitation}
            fallbackText={children}
          />
        );
      }
      return (
        <a
          href={href}
          target={/\.pdf(?:[?#]|$)/i.test(href ?? "") ? "_blank" : undefined}
          rel="noreferrer"
        >
          {children}
        </a>
      );
    },
  };
}



const EMPTY_CITATIONS: NonNullable<Message["citations"]> = [];
const EMPTY_CHECKPOINTS: Checkpoint[] = [];

const QuizText = memo(function QuizText({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkMath]}
      rehypePlugins={[rehypeKatex]}
      components={{ p: ({ children }) => <span>{children}</span> }}
    >
      {text}
    </ReactMarkdown>
  );
});

const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  citations,
  isStreaming = false,
  activeCitationHref,
  onOpenCitation,
}: {
  text: string;
  citations?: Message["citations"];
  isStreaming?: boolean;
  activeCitationHref?: string;
  onOpenCitation?: (citation: CitationItem) => void;
}) {
  const remarkPlugins = useMemo(
    () => [
      remarkGfm,
      remarkMath,
      [remarkCitationLinks, citations ?? EMPTY_CITATIONS] as [
        typeof remarkCitationLinks,
        NonNullable<Message["citations"]>,
      ],
    ],
    [citations],
  );
  const markdownComponents = useMemo(
    () =>
      citationMarkdownComponents(
        citations,
        activeCitationHref,
        onOpenCitation,
      ),
    [citations, activeCitationHref, onOpenCitation],
  );
  return (
    <div className={"chat-markdown" + (isStreaming ? " is-streaming" : "")}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={
          isStreaming ? STREAMING_REHYPE_PLUGINS : STATIC_REHYPE_PLUGINS
        }
        components={markdownComponents}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

function CopyButton({ text }: { text: string }) {
  const announce = useAnnounce();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="chat-action-btn"
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        announce("Copied", "polite");
        setTimeout(() => setCopied(false), 1600);
      }}
    >
      {copied ? (
        <Check size={14} aria-hidden="true" />
      ) : (
        <Copy size={14} aria-hidden="true" />
      )}
      <span>{copied ? "Copied" : "Copy"}</span>
      <SrOnly>{" message"}</SrOnly>
    </button>
  );
}

function BranchSwitcher({
  siblingInfo,
  branches,
  disabled,
  onSwitch,
}: {
  siblingInfo?: { index: number; siblings: BranchRef[] };
  branches: BranchRef[];
  disabled: boolean;
  onSwitch: (headId: string) => void;
}) {
  if (!siblingInfo) return null;
  const { index, siblings } = siblingInfo;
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

type RowProps = {
  message: Message;
  checkpoints?: Checkpoint[];
  siblingInfo?: { index: number; siblings: BranchRef[] };
  branches: BranchRef[];
  busy: boolean;
  isStreaming: boolean;
  liveStatus: string;
  liveReasoning: string;
  liveSummary: string;
  library?: Library;
  answers?: Record<string, number>;
  onFollow: (prompt: string) => void;
  onAnswerChange: (questionId: string, choiceIndex: number) => void;
  onGradeQuiz: (quizId: string, questionIds: string[]) => Promise<void>;
  onDrillQuiz: (quizId: string) => void;
  onEdit: (message: Message) => void;
  onRegenerate: (messageId: string) => void;
  onQuizFrom: (messageId: string) => void;
  onSwitchBranch: (headId: string) => void;
  onOpenCheckpoint: (checkpoint: Checkpoint) => void;
  activeCitationHref?: string;
  onOpenCitation?: (citation: CitationItem) => void;
};

export const MessageRow = memo(function MessageRow({
  message: m,
  checkpoints,
  siblingInfo,
  branches,
  busy,
  isStreaming,
  liveStatus,
  liveReasoning,
  liveSummary,
  library,
  answers,
  onFollow,
  onAnswerChange,
  onGradeQuiz,
  onDrillQuiz,
  onEdit,
  onRegenerate,
  onQuizFrom,
  onSwitchBranch,
  onOpenCheckpoint,
  activeCitationHref,
  onOpenCitation,
}: RowProps) {
  if (m.role === "user") {
    return (
      <article className="chat-turn is-user">
        {checkpoints?.map((c) => (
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
              siblingInfo={siblingInfo}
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

  const thinkingText = isStreaming
    ? liveReasoning || liveSummary || m.reasoning || ""
    : m.reasoning || m.reasoningSummary || "";
  const showThinking =
    Boolean(thinkingText) || (isStreaming && !m.text);

  return (
    <article className="chat-turn is-assistant">
      {checkpoints?.map((c) => (
        <div className="chat-checkpoint-divider" key={c.id}>
          <button type="button" onClick={() => onOpenCheckpoint(c)}>
            Earlier messages summarized
          </button>
        </div>
      ))}

      <div className="chat-assistant-body">
        {showThinking && (
          <details className="chat-thinking" open={isStreaming && !m.text}>
            <summary>
              <span
                className={
                  "chat-thinking-label" +
                  (isStreaming && !m.text ? " is-live" : "")
                }
              >
                {isStreaming && !m.text
                  ? liveStatus || "Thinking…"
                  : m.thinkingSeconds && m.thinkingSeconds > 0
                    ? `Thought for ${m.thinkingSeconds}s`
                    : "Thought process"}
              </span>
              <ChevronDown
                size={14}
                className="chat-thinking-chevron"
                aria-hidden="true"
              />
            </summary>
            {thinkingText ? (
              <div className="chat-thinking-trace">{thinkingText}</div>
            ) : null}
          </details>
        )}

        {m.text && !m.quiz && !(m.status === "complete" && cardLines(m).length) && (
          <AssistantMarkdown
            text={m.text}
            citations={m.citations}
            isStreaming={isStreaming}
            activeCitationHref={activeCitationHref}
            onOpenCitation={onOpenCitation}
          />
        )}

        {m.status === "complete" && m.text && (!m.quiz || m.quiz.attempt) && (
          <SaveResponse library={library} m={m} follow={onFollow} onOpenCitation={onOpenCitation} />
        )}
        {m.citations?.length ? (
          <div className="chat-citations" role="group" aria-label="Sources">
            {m.citations.map((c) => {
              const isActive = activeCitationHref === c.href;
              const { chipText } = splitCitationLabel(c.label, c.href, c.id);
              return (
                <button
                  type="button"
                  key={c.id}
                  className={"chat-citation-pill" + (isActive ? " is-active" : "")}
                  aria-pressed={isActive}
                  onClick={() => onOpenCitation?.(c)}
                >
                  <span className="chat-citation-pill-dot" aria-hidden="true" />
                  <span>{chipText || cleanSourceLabel(c.label) || "Source"}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {m.quiz && (
          <div className="chat-quiz-card">
            <div className="chat-quiz-head">
              <h3>{m.quiz.title}</h3>
              {m.quiz.attempt && (
                <span className="chat-quiz-score">
                  Score: {m.quiz.attempt.score} / {m.quiz.attempt.total}
                </span>
              )}
            </div>
            {m.quiz.questions.map((q, qi) => {
              const result = m.quiz?.attempt?.results.find(
                (r) => r.id === q.id,
              );
              const chosen =
                m.quiz?.attempt?.answers[q.id] ?? answers?.[q.id];
              return (
                <fieldset className="chat-quiz-q" key={q.id}>
                  <legend>
                    <span className="chat-quiz-num">{qi + 1}.</span>{" "}
                    <QuizText text={q.prompt} />
                  </legend>
                  <div className="chat-quiz-choices">
                    {q.choices.map((c, i) => {
                      const selected = chosen === i;
                      const isCorrect =
                        Boolean(result) && result?.answer === i;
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
                            disabled={Boolean(m.quiz?.attempt)}
                            onChange={() => onAnswerChange(q.id, i)}
                          />
                          <span>
                            <QuizText text={c} />
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  {result && (
                    <p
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
                      {result.rationale}
                      {result.source && (
                        <details>
                          <summary>Check the evidence</summary>
                          <a
                            href={result.source.href}
                            onClick={(event) => {
                              if (
                                onOpenCitation &&
                                shouldInterceptCitationClick(event)
                              ) {
                                event.preventDefault();
                                onOpenCitation(result.source!);
                              }
                            }}
                          >
                            {result.source.label}
                          </a>
                          <p>{result.source.excerpt}</p>
                        </details>
                      )}
                    </p>
                  )}
                </fieldset>
              );
            })}
            <div className="chat-quiz-footer">
              {!m.quiz.attempt ? (
                <button
                  type="button"
                  className="chat-quiz-submit"
                  disabled={m.quiz.questions.some(
                    ({ id }) => answers?.[id] === undefined,
                  )}
                  onClick={() =>
                    void onGradeQuiz(
                      m.quiz!.id,
                      m.quiz!.questions.map(({ id }) => id),
                    )
                  }
                >
                  Check answers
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

        {!isStreaming && (
          <div className="chat-turn-actions">
            <BranchSwitcher
              siblingInfo={siblingInfo}
              branches={branches}
              disabled={busy}
              onSwitch={onSwitchBranch}
            />
            {m.text && <CopyButton text={m.text} />}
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
                <HelpCircle size={14} aria-hidden="true" />
                <span>Quiz me</span>
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
});

const STARTERS = [
  "Explain a difficult concept",
  "Walk me through a practice problem",
  "Quiz me on a topic",
];

const STARTER_TEMPLATES = [
  (topic: string) => `Explain ${topic}`,
  (topic: string) => `Walk me through ${topic}`,
  (topic: string) => `Quiz me on ${topic}`,
];

function objectiveStarters(objectives?: TutorCourse["objectives"]): string[] {
  if (!objectives?.length) return STARTERS;
  const ordered = [
    ...objectives.filter((o) => o.coveragePriority),
    ...objectives.filter((o) => !o.coveragePriority),
  ];
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const o of ordered) {
    const topic = o.topic?.trim();
    if (!topic) continue;
    const key = topic.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    labels.push(topic);
    if (labels.length === 3) break;
  }
  if (labels.length < 3) {
    for (const o of ordered) {
      const title = o.title?.trim().replace(/\.$/, "");
      if (!title) continue;
      const short =
        title.length > 72 ? title.slice(0, 71).trimEnd() + "…" : title;
      const key = short.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(short);
      if (labels.length === 3) break;
    }
  }
  if (!labels.length) return STARTERS;
  return labels.map((label, i) => STARTER_TEMPLATES[i](label));
}

export const ChatMessageList = memo(function ChatMessageList(props: Props) {
  const announce = useAnnounce();
  const pane = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const jumpingRef = useRef(false);
  const jumpTimerRef = useRef<number | null>(null);
  const prevStatuses = useRef<Map<string, string | undefined>>(new Map());
  const prevQuizGraded = useRef<Map<string, boolean>>(new Map());
  const statusInitialized = useRef(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const callbacksRef = useRef(props);
  useEffect(() => {
    callbacksRef.current = props;
  });
  useEffect(() => {
    return () => {
      if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    };
  }, []);

  const onFollow = useCallback(
    (prompt: string) => callbacksRef.current.onFollow(prompt),
    [],
  );
  const onAnswerChange = useCallback(
    (questionId: string, choiceIndex: number) =>
      callbacksRef.current.onAnswerChange(questionId, choiceIndex),
    [],
  );
  const onGradeQuiz = useCallback(
    (quizId: string, questionIds: string[]) =>
      callbacksRef.current.onGradeQuiz(quizId, questionIds),
    [],
  );
  const onDrillQuiz = useCallback(
    (quizId: string) => callbacksRef.current.onDrillQuiz(quizId),
    [],
  );
  const onEdit = useCallback(
    (message: Message) => callbacksRef.current.onEdit(message),
    [],
  );
  const onRegenerate = useCallback(
    (messageId: string) => callbacksRef.current.onRegenerate(messageId),
    [],
  );
  const onQuizFrom = useCallback(
    (messageId: string) => callbacksRef.current.onQuizFrom(messageId),
    [],
  );
  const onSwitchBranch = useCallback(
    (headId: string) => callbacksRef.current.onSwitchBranch(headId),
    [],
  );
  const onOpenCheckpoint = useCallback(
    (checkpoint: Checkpoint) =>
      callbacksRef.current.onOpenCheckpoint(checkpoint),
    [],
  );

  const messageCount = props.messages.length;
  const firstId = props.messages[0]?.id;
  const lastId = props.messages.at(-1)?.id;
  useEffect(() => {
    following.current = true;
  }, [messageCount, firstId]);
  useEffect(() => {
    const el = pane.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [lastId, props.messages, props.liveReasoning, props.liveSummary, props.status]);
  useEffect(() => {
    const nextStatuses = new Map<string, string | undefined>();
    const nextQuizGraded = new Map<string, boolean>();

    for (const m of props.messages) {
      nextStatuses.set(m.id, m.status);
      if (m.quiz) {
        const hasAttempt = Boolean(m.quiz.attempt);
        nextQuizGraded.set(m.id, hasAttempt);
        if (statusInitialized.current) {
          const hadAttempt = prevQuizGraded.current.get(m.id);
          if (hadAttempt === false && hasAttempt && m.quiz.attempt) {
            announce(`Score: ${m.quiz.attempt.score} of ${m.quiz.attempt.total}.`, "polite");
          }
        }
      }
      if (statusInitialized.current && m.role === "assistant" && m.status === "complete") {
        const prevStatus = prevStatuses.current.get(m.id);
        if (prevStatus !== undefined && prevStatus !== "complete") {
          announce("Reply complete.", "polite");
        }
      }
    }

    prevStatuses.current = nextStatuses;
    prevQuizGraded.current = nextQuizGraded;
    statusInitialized.current = true;
  }, [props.messages, announce]);

  const siblingMap = useMemo(
    () => buildSiblingMap(props.branches),
    [props.branches],
  );
  const starters = useMemo(
    () => objectiveStarters(props.tutor?.objectives),
    [props.tutor?.objectives],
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

  const lastAssistantId = props.messages.at(-1)?.id;
  const hiddenCheckpoints = useMemo(() => {
    const messageIds = new Set(props.messages.map((m) => m.id));
    return props.checkpoints
      .filter((c) => !messageIds.has(c.messageId))
      .slice(-1);
  }, [props.checkpoints, props.messages]);

  const jumpToBottom = () => {
    const el = pane.current;
    following.current = true;
    setScrolledUp(false);
    if (!el) return;
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!prefersReducedMotion) {
      jumpingRef.current = true;
      if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = window.setTimeout(() => {
        jumpingRef.current = false;
        jumpTimerRef.current = null;
      }, 650);
    }
    el.scrollTo({
      top: el.scrollHeight,
      behavior: prefersReducedMotion ? "auto" : "smooth",
    });
  };

  const showJumpToBottom = scrolledUp && props.messages.length > 0;

  return (
    <div className="chat-scroll-wrap">
      <div
        className="chat-scroll-region"
        ref={pane}
        onWheel={() => {
          jumpingRef.current = false;
        }}
        onTouchStart={() => {
          jumpingRef.current = false;
        }}
        onScroll={(event) => {
          const el = event.currentTarget;
          const away = el.scrollHeight - el.scrollTop - el.clientHeight > 90;
          if (jumpingRef.current) {
            if (!away) {
              jumpingRef.current = false;
              if (jumpTimerRef.current !== null) {
                window.clearTimeout(jumpTimerRef.current);
                jumpTimerRef.current = null;
              }
            }
            return;
          }
          following.current = !away;
          setScrolledUp(away);
        }}
      >
        <div className="chat-column" role="log" aria-label="Chat messages" aria-busy={props.busy}>
          {props.older && props.messages.length > 0 && (
            <div className="chat-older-wrap">
              <button
                type="button"
                className="chat-older-btn"
                onClick={props.onLoadOlder}
              >
                Load earlier messages
              </button>
            </div>
          )}

          {props.messages.length === 0 && (
            <div className="chat-welcome">
              <h2>{props.contextLabel || "What are you working through?"}</h2>
              <p>
                {props.contextLabel
                  ? "Your study context is attached. Ask about any step or send the suggested question."
                  : props.tutor
                    ? (props.tutor.signedIn
                        ? "Ask a question, attach notes, or start a quiz. Tutor searches "
                        : "Ask a question, review course topics, or start a quiz. Tutor searches ") +
                      props.tutor.title +
                      " materials."
                    : "Ask a question, attach notes or slides, or start a practice quiz from your courses."}
              </p>
              <div className="chat-prompts">
                {(props.contextLabel
                  ? [
                      "Walk me through it step by step",
                      "Give me a hint",
                      "Quiz me on this",
                    ]
                  : starters
                ).map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => props.onStarterClick(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
              {props.tutor && !props.tutor.signedIn && (
                <p className="chat-guest-note">
                  Guest chats are saved on the site for this browser and sync
                  when you sign in. Sign in to upload files.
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
              props.busy && m.role === "assistant" && m.id === lastAssistantId;
            return (
              <MessageRow
                key={m.id}
                message={m}
                checkpoints={
                  checkpointsByMessage.get(m.id) ?? EMPTY_CHECKPOINTS
                }
                siblingInfo={siblingMap.get(m.id)}
                branches={props.branches}
                busy={props.busy}
                isStreaming={isStreamingThis}
                liveStatus={isStreamingThis ? props.status : ""}
                liveReasoning={isStreamingThis ? props.liveReasoning : ""}
                liveSummary={isStreamingThis ? props.liveSummary : ""}
                library={props.library}
                answers={m.quiz && !m.quiz.attempt ? props.answers : undefined}
                onFollow={onFollow}
                onAnswerChange={onAnswerChange}
                onGradeQuiz={onGradeQuiz}
                onDrillQuiz={onDrillQuiz}
                onEdit={onEdit}
                onRegenerate={onRegenerate}
                onQuizFrom={onQuizFrom}
                onSwitchBranch={onSwitchBranch}
                onOpenCheckpoint={onOpenCheckpoint}
                activeCitationHref={props.activeCitationHref}
                onOpenCitation={props.onOpenCitation}
              />
            );
          })}
        </div>
      </div>

      {showJumpToBottom && (
        <button
          type="button"
          className="chat-jump-bottom"
          onClick={jumpToBottom}
        >
          <ArrowDown size={14} aria-hidden="true" />
          <span>Jump to bottom</span>
        </button>
      )}
    </div>
  );
});
