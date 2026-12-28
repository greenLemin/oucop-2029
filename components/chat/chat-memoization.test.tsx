import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChatMarkdown,
  MemoizedMarkdownBlock,
} from "@/components/chat/ChatMarkdown";
import { ChatMessageList } from "@/components/chat/ChatMessageList";
import {
  ChatMarkdown as LazyChatMarkdown,
  QuizText as LazyQuizText,
} from "@/components/chat/LazyChatMarkdown";
import { splitStreamingMarkdownBlocks } from "@/components/chat/markdown-blocks";
import { QuizText } from "@/components/chat/QuizText";
import type { Message } from "@/components/chat/types";

type MemoComponentMetadata = {
  $$typeof: symbol;
  type: { name?: string };
  compare: unknown;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Chat component memoization and streaming stability", () => {
  it("exports chat markdown and message-list components as React.memo wrappers", () => {
    const REACT_MEMO = Symbol.for("react.memo");
    const memoExports = [
      ["ChatMessageList", ChatMessageList],
      ["ChatMarkdown", ChatMarkdown],
      ["MemoizedMarkdownBlock", MemoizedMarkdownBlock],
      ["QuizText", QuizText],
      ["ChatMarkdown (lazy)", LazyChatMarkdown],
      ["QuizText (lazy)", LazyQuizText],
    ] as const;

    for (const [label, component] of memoExports) {
      const meta = component as unknown as MemoComponentMetadata;
      expect(meta.$$typeof, `${label} must be wrapped in React.memo`).toBe(REACT_MEMO);
      expect(meta.compare, `${label} must use default shallow comparison`).toBeNull();
      expect(meta.type.name).toBeTruthy();
    }
  });

  it("skips ChatMessageList re-renders when parent state updates with stable props", async () => {
    const user = userEvent.setup();
    const listSpy = vi.spyOn(
      ChatMessageList as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );

    const messages: Message[] = [
      {
        id: "m-1",
        role: "user",
        text: "What is first-order elimination?",
      },
      {
        id: "m-2",
        role: "assistant",
        text: "A constant fraction of drug is cleared per unit time.",
      },
    ];
    const branches: never[] = [];
    const checkpoints: never[] = [];
    const answers: Record<string, number> = {};
    const noop = () => {};
    const noopAsync = async () => {};

    function ComposerParentHarness() {
      const [draft, setDraft] = useState("");
      return (
        <div>
          <label>
            Draft input
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <ChatMessageList
            messages={messages}
            branches={branches}
            checkpoints={checkpoints}
            older={false}
            busy={false}
            liveReasoning=""
            liveSummary=""
            answers={answers}
            onFollow={noop}
            onAnswerChange={noop}
            onGradeQuiz={noopAsync}
            onDrillQuiz={noop}
            onLoadOlder={noop}
            onStarterClick={noop}
            onEdit={noop}
            onRegenerate={noop}
            onQuizFrom={noop}
            onSwitchBranch={noop}
            onOpenCheckpoint={noop}
          />
        </div>
      );
    }

    render(<ComposerParentHarness />);
    expect(listSpy).toHaveBeenCalledTimes(1);

    const input = screen.getByLabelText("Draft input");
    await user.type(input, "clearance");
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it("skips QuizText re-renders when parent updates with unchanged text", async () => {
    const user = userEvent.setup();
    const quizTextSpy = vi.spyOn(
      QuizText as unknown as { type: (...args: unknown[]) => unknown },
      "type",
    );

    function QuizHarness() {
      const [tick, setTick] = useState(0);
      return (
        <div>
          <button type="button" onClick={() => setTick((n) => n + 1)}>
            Tick {tick}
          </button>
          <QuizText text="Half-life is inversely proportional to the elimination rate constant." />
        </div>
      );
    }

    render(<QuizHarness />);
    expect(quizTextSpy).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: /Tick/ }));
    await user.click(screen.getByRole("button", { name: /Tick/ }));
    expect(quizTextSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps completed prefix blocks immutable across streaming deltas so prefixes parse once", () => {
    const streamingParagraphs = [
      "## Section 1\n\nFirst paragraph with $CL = k_e V_d$ and [S1].",
      "```ts\nconst halfLife = (ke: number) => Math.LN2 / ke;\n```",
      "$$\nC(t) = C_0 e^{-k_e t}\n$$",
      "| Drug | Half-life |\n| --- | --- |\n| Vancomycin | 6 h |",
      "Final streaming tail paragraph that keeps growing token by token.",
    ];
    const fullDoc = streamingParagraphs.join("\n\n");
    const parsedCompletedKeys = new Map<number, string>();
    let completedParseCount = 0;
    let finalCompleted: string[] = [];

    for (let end = 10; end <= fullDoc.length; end += 15) {
      const slice = fullDoc.slice(0, end);
      const { completed } = splitStreamingMarkdownBlocks(slice);
      finalCompleted = completed;
      for (let i = 0; i < completed.length; i += 1) {
        if (parsedCompletedKeys.get(i) !== completed[i]) {
          expect(
            parsedCompletedKeys.has(i),
            `Completed prefix block ${i} must never mutate once committed`,
          ).toBe(false);
          parsedCompletedKeys.set(i, completed[i]);
          completedParseCount += 1;
        }
      }
    }

    expect(finalCompleted).toHaveLength(5);
    expect(completedParseCount).toBe(finalCompleted.length);
  });

  it("renders ChatMarkdown incrementally while streaming without throwing or losing completed blocks", () => {
    const prefix = "## Pharmacokinetics\n\nClearance determines maintenance dose.\n\n";
    const { rerender, container } = render(
      <ChatMarkdown
        text={prefix + "Tail start"}
        streaming={true}
        highlight={false}
        className="chat-markdown"
      />,
    );

    expect(container.querySelector("h2")?.textContent).toBe("Pharmacokinetics");
    expect(container.textContent).toContain("Tail start");

    rerender(
      <ChatMarkdown
        text={prefix + "Tail start growing with more tokens"}
        streaming={true}
        highlight={false}
        className="chat-markdown"
      />,
    );

    expect(container.querySelector("h2")?.textContent).toBe("Pharmacokinetics");
    expect(container.textContent).toContain("Tail start growing with more tokens");
  });
});
