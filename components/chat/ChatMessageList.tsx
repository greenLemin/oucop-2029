"use client";

import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import {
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
import { remarkCitationLinks } from "./citations";
import {
  buildSiblingMap,
  findBranchLeaf,
  type BranchRef,
  type Checkpoint,
  type Message,
} from "./types";

type Props = {
  library?:Library;onFollow:(p:string)=>void;
  tutor?: { title: string; signedIn: boolean };
  contextLabel?: string;
  messages: Message[];
  branches: BranchRef[];
  checkpoints: Checkpoint[];
  older: boolean;
  busy: boolean;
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
};

function CopyableCodeBlock({ children }: { children?: ReactNode }) {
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
          setTimeout(() => setCopied(false), 1600);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <pre ref={block}>{children}</pre>
    </div>
  );
}

const QUIZ_REMARK_PLUGINS: ComponentProps<typeof ReactMarkdown>["remarkPlugins"] = [
  remarkMath,
];
const QUIZ_REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>["rehypePlugins"] = [
  rehypeKatex,
];
const QUIZ_MARKDOWN_COMPONENTS: Components = {
  p: ({ children }) => <span>{children}</span>,
};

const EMPTY_CITATIONS: NonNullable<Message["citations"]> = [];
const DEFAULT_ASSISTANT_REMARK_PLUGINS: ComponentProps<
  typeof ReactMarkdown
>["remarkPlugins"] = [remarkGfm, remarkMath, [remarkCitationLinks, EMPTY_CITATIONS]];
const ASSISTANT_REHYPE_PLUGINS: ComponentProps<
  typeof ReactMarkdown
>["rehypePlugins"] = [rehypeKatex, rehypeHighlight];
const ASSISTANT_MARKDOWN_COMPONENTS: Components = {
  pre: ({ children }) => <CopyableCodeBlock>{children}</CopyableCodeBlock>,
  a: ({ href, children }) => {
    const isCitation =
      href && /^\/(?:api\/(?:finals|chat)\/|chat\/source\/)/.test(href);
    return (
      <a
        href={href}
        className={isCitation ? "chat-inline-cite" : undefined}
        target={
          isCitation || /\.pdf(?:[?#]|$)/i.test(href ?? "")
            ? "_blank"
            : undefined
        }
        rel="noreferrer"
      >
        {children}
      </a>
    );
  },
};

const EMPTY_CHECKPOINTS: Checkpoint[] = [];

const QuizText = memo(function QuizText({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={QUIZ_REMARK_PLUGINS}
      rehypePlugins={QUIZ_REHYPE_PLUGINS}
      components={QUIZ_MARKDOWN_COMPONENTS}
    >
      {text}
    </ReactMarkdown>
  );
});

const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  citations,
}: {
  text: string;
  citations?: Message["citations"];
}) {
  const remarkPlugins = useMemo<
    ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
  >(
    () =>
      citations && citations.length > 0
        ? [remarkGfm, remarkMath, [remarkCitationLinks, citations]]
        : DEFAULT_ASSISTANT_REMARK_PLUGINS,
    [citations],
  );
  return (
    <div className="chat-markdown">
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={ASSISTANT_REHYPE_PLUGINS}
        components={ASSISTANT_MARKDOWN_COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="chat-action-btn"
      aria-label="Copy message"
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      }}
    >
      {copied ? (
        <Check size={14} aria-hidden="true" />
      ) : (
        <Copy size={14} aria-hidden="true" />
      )}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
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
    <div className="chat-branch-nav" aria-label="Response versions">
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

const STARTERS = [
  "Explain a difficult concept",
  "Walk me through a practice problem",
  "Quiz me on a topic",
];

type MessageRowProps = {
  message: Message;
  checkpoints: Checkpoint[];
  isStreaming: boolean;
  liveReasoning: string;
  liveSummary: string;
  siblingMap: ReturnType<typeof buildSiblingMap>;
  branches: BranchRef[];
  busy: boolean;
  library?: Library;
  answers?: Record<string, number>;
  onFollow: (p: string) => void;
  onAnswerChange: (questionId: string, choiceIndex: number) => void;
  onGradeQuiz: (quizId: string, questionIds: string[]) => Promise<void>;
  onDrillQuiz: (quizId: string) => void;
  onEdit: (message: Message) => void;
  onRegenerate: (messageId: string) => void;
  onQuizFrom: (messageId: string) => void;
  onSwitchBranch: (headId: string) => void;
  onOpenCheckpoint: (checkpoint: Checkpoint) => void;
};

export const MessageRow = memo(function MessageRow({
  message: m,
  checkpoints: msgCheckpoints,
  isStreaming: isStreamingThis,
  liveReasoning,
  liveSummary,
  siblingMap,
  branches,
  busy,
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
}: MessageRowProps) {
  const thinkingText = isStreamingThis
    ? liveReasoning || liveSummary || m.reasoning || ""
    : m.reasoning || m.reasoningSummary || "";
  const showThinking =
    m.role === "assistant" &&
    (Boolean(thinkingText) || (isStreamingThis && !m.text));

  if (m.role === "user") {
    return (
      <article className="chat-turn is-user">
        {msgCheckpoints.map((c) => (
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

  return (
    <article className="chat-turn is-assistant">
      {msgCheckpoints.map((c) => (
        <div className="chat-checkpoint-divider" key={c.id}>
          <button type="button" onClick={() => onOpenCheckpoint(c)}>
            Earlier messages summarized
          </button>
        </div>
      ))}

      <div className="chat-assistant-body">
        {showThinking && (
          <details
            className="chat-thinking"
            open={isStreamingThis && !m.text}
          >
            <summary>
              <span
                className={
                  "chat-thinking-label" +
                  (isStreamingThis && !m.text ? " is-live" : "")
                }
              >
                {isStreamingThis && !m.text
                  ? "Thinking…"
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

        {m.text &&
          !m.quiz &&
          !(m.status === "complete" && cardLines(m).length) && (
            <AssistantMarkdown text={m.text} citations={m.citations} />
          )}

        {m.status === "complete" &&
          m.text &&
          (!m.quiz || m.quiz.attempt) && (
            <SaveResponse library={library} m={m} follow={onFollow} />
          )}
        {m.citations?.length ? (
          <div className="chat-citations" aria-label="Sources">
            {m.citations.map((c) => (
              <a
                href={c.href}
                key={c.id}
                className="chat-citation-pill"
                target="_blank"
                rel="noreferrer"
              >
                <span>{cleanSourceLabel(c.label) || "Source"}</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </a>
            ))}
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
                            target="_blank"
                            rel="noreferrer"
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

        {!isStreamingThis && (
          <div className="chat-turn-actions">
            <BranchSwitcher
              messageId={m.id}
              siblingMap={siblingMap}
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

export const ChatMessageList = memo(function ChatMessageList(props: Props) {
  const pane = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastId = props.messages.at(-1)?.id;
  useEffect(() => { following.current = true; }, [lastId]);
  useEffect(() => {
    const el = pane.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [lastId, props.messages, props.liveReasoning, props.liveSummary]);
  const siblingMap = useMemo(
    () => buildSiblingMap(props.branches),
    [props.branches],
  );
  const checkpointsByMessageId = useMemo(() => {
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

  return (
    <div className="chat-scroll-region" ref={pane} onScroll={(event) => {
      const el = event.currentTarget;
      following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    }}>
      <div className="chat-column">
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
            <p>{props.contextLabel
              ? "Your study context is attached. Ask about any step or send the suggested question."
              : props.tutor
                ? (props.tutor.signedIn
                    ? "Ask a question, attach notes, or start a quiz. Tutor searches "
                    : "Ask a question, review course topics, or start a quiz. Tutor searches ") +
                  props.tutor.title + " materials."
                : "Ask a question, attach notes or slides, or start a practice quiz from your courses."}</p>
            <div className="chat-prompts">
              {(props.contextLabel ? ["Walk me through it step by step", "Give me a hint", "Quiz me on this"] : STARTERS).map((prompt) => (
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
              <p className="chat-guest-note">Guest chats are saved on the site for this browser and sync when you sign in. Sign in to upload files.</p>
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
                checkpointsByMessageId.get(m.id) ?? EMPTY_CHECKPOINTS
              }
              isStreaming={isStreamingThis}
              liveReasoning={isStreamingThis ? props.liveReasoning : ""}
              liveSummary={isStreamingThis ? props.liveSummary : ""}
              siblingMap={siblingMap}
              branches={props.branches}
              busy={props.busy}
              library={props.library}
              answers={m.quiz && !m.quiz.attempt ? props.answers : undefined}
              onFollow={props.onFollow}
              onAnswerChange={props.onAnswerChange}
              onGradeQuiz={props.onGradeQuiz}
              onDrillQuiz={props.onDrillQuiz}
              onEdit={props.onEdit}
              onRegenerate={props.onRegenerate}
              onQuizFrom={props.onQuizFrom}
              onSwitchBranch={props.onSwitchBranch}
              onOpenCheckpoint={props.onOpenCheckpoint}
            />
          );
        })}
      </div>
    </div>
  );
});
