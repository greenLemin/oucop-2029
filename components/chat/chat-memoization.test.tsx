import { readFileSync } from "node:fs";
import path from "node:path";
import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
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
import * as curatedHighlightMod from "@/components/chat/markdown-highlight-plugins";
import {
  __setHighlightPluginsLoaderForTests,
  hasHighlightableCodeBlock,
  loadHighlightPlugins,
} from "@/components/chat/markdown-plugins";
import { QuizText } from "@/components/chat/QuizText";
import type { Message } from "@/components/chat/types";

type MemoComponentMetadata = {
  $$typeof: symbol;
  type: { name?: string };
  compare: unknown;
};

afterEach(() => {
  __setHighlightPluginsLoaderForTests(null);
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

  it("renders pending assistant turn indicator and disables actions while a run is active even when streamingMessageId is null", () => {
    const noop = () => {};
    const asyncNoop = async () => {};
    const pendingMessages: Message[] = [
      { id: "u1", parentId: null, role: "user", text: "Explain clearance" },
      {
        id: "a1",
        parentId: "u1",
        role: "assistant",
        text: "Clearance is the volume of plasma cleared per unit time.",
        status: "complete",
        quizEligible: true,
      },
      { id: "u2", parentId: "a1", role: "user", text: "Now explain half-life" },
      {
        id: "a2",
        parentId: "u2",
        role: "assistant",
        text: "",
        status: "pending",
      },
    ];

    const { container } = render(
      <ChatMessageList
        onFollow={noop}
        messages={pendingMessages}
        branches={[]}
        checkpoints={[]}
        older={false}
        busy={false}
        hasActiveRun={true}
        streamingMessageId={null}
        liveReasoning=""
        liveSummary=""
        answers={{}}
        onAnswerChange={noop}
        onGradeQuiz={asyncNoop}
        onDrillQuiz={noop}
        onLoadOlder={asyncNoop}
        onStarterClick={noop}
        onEdit={noop}
        onRegenerate={noop}
        onQuizFrom={noop}
        onSwitchBranch={noop}
        onOpenCheckpoint={noop}
      />,
    );

    expect(
      container.textContent,
      "Empty pending assistant turn renders an active generating indicator even when streamingMessageId is null",
    ).toContain("Generating response…");

    const pendingStatus = container.querySelector(".chat-turn-status.is-pending");
    expect(
      pendingStatus?.textContent,
      "Pending assistant turn renders a Generating status badge",
    ).toContain("Generating…");

    const regenerateButtons = screen.getAllByRole("button", { name: "Regenerate" });
    expect(regenerateButtons).toHaveLength(2);
    for (const btn of regenerateButtons) {
      expect(
        btn.hasAttribute("disabled"),
        "Regenerate must be disabled while a run is active",
      ).toBe(true);
    }

    const quizMeButton = container.querySelector<HTMLButtonElement>("button.chat-quiz-me-pill");
    expect(quizMeButton, "Expected Quiz me button on completed eligible turn").not.toBeNull();
    expect(quizMeButton?.textContent).toContain("Quiz me");
    expect(
      quizMeButton?.disabled,
      "Quiz me must be disabled while a run is active",
    ).toBe(true);
  });
});

describe("Curated lowlight highlight plugin invariants and fallback safety", () => {
  const highlightableLanguageSamples: Array<[string, string, boolean]> = [
    ["python", "def clearance(ke, vd):\n    return ke * vd", true],
    ["py", "def half_life(ke):\n    return 0.693 / ke", true],
    ["r", "pk_model <- function(dose, cl) { dose / cl }", true],
    ["sql", "SELECT drug_name, half_life_h FROM kinetics WHERE renal = 1;", true],
    ["json", '{"drug": "vancomycin", "doseMg": 1000}', true],
    ["bash", 'if [ -n "$DOSE" ]; then echo "$DOSE"; fi', true],
    ["sh", 'export COURSE="p2-finals"', true],
    ["shell", 'echo "Loading dose"', true],
    ["markdown", "# Pharmacokinetics\n\n- **Clearance**: `CL = ke * Vd`", true],
    ["md", "## Dosing\n\n1. Check renal function", true],
    ["javascript", "const auc = (dose, cl) => dose / cl;", true],
    ["js", "function loadingDose(cp, vd) { return cp * vd; }", true],
    ["plaintext", "Vancomycin 15 mg/kg q12h", false],
    ["text", "Plain dosing table", false],
    ["txt", "Notes", false],
  ];

  it("keeps markdown-highlight-plugins.ts on curated createLowlight with deferred github.css", () => {
    const highlightPluginSource = readFileSync(
      path.join(process.cwd(), "components/chat/markdown-highlight-plugins.ts"),
      "utf8",
    );
    expect(highlightPluginSource).not.toMatch(/from\s+["']rehype-highlight["']/);
    expect(highlightPluginSource).not.toMatch(
      /\b(?:common|all)\b[\s\S]*?from\s+["']lowlight["']/,
    );
    expect(highlightPluginSource).toMatch(
      /import\s*\{\s*createLowlight\s*\}\s*from\s+["']lowlight["']/,
    );
    expect(highlightPluginSource).toMatch(
      /import\s+["']highlight\.js\/styles\/github\.css["']/,
    );
  });

  it("classifies highlightable vs non-highlightable fenced code blocks accurately", () => {
    const nonHighlightableSamples = [
      "```\nVancomycin 15 mg/kg IV q12h\n```",
      "```plaintext\nVancomycin 15 mg/kg IV q12h\n```",
      "```text\nCL = ke * Vd\n```",
      "```txt\nAUC = Dose / CL\n```",
      "```no-highlight\nconst x = 1;\n```",
      "```nohighlight\nconst x = 1;\n```",
      "Use ```inline code``` in a sentence.",
    ];

    for (const sample of nonHighlightableSamples) {
      expect(
        hasHighlightableCodeBlock(sample),
        `Expected non-highlightable block to skip highlight chunk: ${sample}`,
      ).toBe(false);
    }

    for (const [lang, snippet, shouldTriggerLoad] of highlightableLanguageSamples) {
      const fenced = `\`\`\`${lang}\n${snippet}\n\`\`\``;
      expect(
        hasHighlightableCodeBlock(fenced),
        `hasHighlightableCodeBlock mismatch for language "${lang}"`,
      ).toBe(shouldTriggerLoad);
    }
  });

  it("skips loading the highlight chunk for unlabeled and plaintext fenced blocks", () => {
    let highlightLoadCount = 0;
    __setHighlightPluginsLoaderForTests(async () => {
      highlightLoadCount += 1;
      return curatedHighlightMod;
    });

    for (const plainFenced of [
      "```\nDrug | Dose\nVancomycin | 15 mg/kg\n```",
      "```plaintext\nDrug | Dose\nVancomycin | 15 mg/kg\n```",
    ]) {
      const { container } = render(
        <ChatMarkdown text={plainFenced} highlight={true} />,
      );
      const codeEl = container.querySelector("pre code");
      expect(codeEl).not.toBeNull();
      expect(codeEl?.textContent).toContain("Vancomycin");
      expect(container.querySelector('[class*="hljs-"]')).toBeNull();
    }

    expect(highlightLoadCount).toBe(0);
  });

  it("loads curated highlight plugins once and renders syntax tokens for all 8 languages and aliases", async () => {
    let highlightLoadCount = 0;
    __setHighlightPluginsLoaderForTests(async () => {
      highlightLoadCount += 1;
      return curatedHighlightMod;
    });

    await loadHighlightPlugins();
    expect(highlightLoadCount).toBe(1);

    for (const [lang, snippet, expectHighlight] of highlightableLanguageSamples) {
      const fenced = `\`\`\`${lang}\n${snippet}\n\`\`\``;
      const { container, unmount } = render(
        <ChatMarkdown text={fenced} highlight={true} />,
      );

      if (expectHighlight) {
        await waitFor(() => {
          const codeEl = container.querySelector("pre code");
          expect(
            codeEl?.classList.contains("hljs"),
            `Expected hljs class for supported language "${lang}"`,
          ).toBe(true);
          expect(
            container.querySelector('[class^="hljs-"], [class*=" hljs-"]'),
            `Expected hljs-* syntax token spans for supported language "${lang}"`,
          ).not.toBeNull();
        });
      } else {
        const codeEl = container.querySelector("pre code");
        expect(
          codeEl,
          `Expected plain <pre><code> for non-highlightable language "${lang}"`,
        ).not.toBeNull();
        expect(
          container.querySelector('[class^="hljs-"], [class*=" hljs-"]'),
          `Plain-text language "${lang}" must not emit hljs-* token spans`,
        ).toBeNull();
      }
      unmount();
    }

    expect(highlightLoadCount).toBe(1);
  });

  it("highlights code blocks alongside plaintext blocks and safely falls back for unregistered languages", async () => {
    __setHighlightPluginsLoaderForTests(async () => curatedHighlightMod);
    await loadHighlightPlugins();

    const mixedDoc = [
      "```python\ndef clearance(ke, vd):\n    return ke * vd\n```",
      "```plaintext\nVancomycin 15 mg/kg q12h\n```",
      "```txt\nPlain notes\n```",
      "```text\nMore notes\n```",
    ].join("\n\n");

    const { container, unmount } = render(
      <ChatMarkdown text={mixedDoc} highlight={true} />,
    );
    expect(container.querySelector(".hljs-keyword")).not.toBeNull();
    expect(container.textContent).toContain("Vancomycin 15 mg/kg q12h");
    expect(container.textContent).toContain("Plain notes");
    expect(container.textContent).toContain("More notes");
    unmount();

    const fallbackSamples: Array<[string, string]> = [
      ["rust", "fn half_life(ke: f64) -> f64 { 0.693 / ke }"],
      ["kotlin", "fun clearance(ke: Double, vd: Double) = ke * vd"],
      ["no-highlight", "const untouched = 42;"],
      ["nohighlight", "const untouched2 = 43;"],
    ];

    for (const [lang, snippet] of fallbackSamples) {
      const fenced = `\`\`\`${lang}\n${snippet}\n\`\`\``;
      const { container: fallbackContainer, unmount: unmountFallback } = render(
        <ChatMarkdown text={fenced} highlight={true} />,
      );
      const codeEl = fallbackContainer.querySelector("pre code");
      expect(
        codeEl,
        `Expected <pre><code> output for unregistered/disabled language "${lang}"`,
      ).not.toBeNull();
      expect(
        fallbackContainer.querySelector('[class^="hljs-"], [class*=" hljs-"]'),
        `Unregistered/disabled language "${lang}" must not emit hljs-* token spans`,
      ).toBeNull();
      expect(
        codeEl?.textContent,
        `Code text must be preserved for language "${lang}"`,
      ).toContain(snippet.split(" ")[0]);
      unmountFallback();
    }
  });
});
