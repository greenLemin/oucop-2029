import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement, useCallback, useMemo, useState, type ComponentType, type ReactNode } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatComposer } from "@/components/chat/ChatComposer";
import {
  ConfirmDialog,
  FilesDialog,
  ModelStatusDialog,
  RenameThreadDialog,
  SkillsDialog,
  SourcesDialog,
  SummaryDialog,
} from "@/components/chat/ChatDialogs";
import {
  ChatMarkdown,
  MemoizedMarkdownBlock,
} from "@/components/chat/ChatMarkdown";
import { ChatMessageList } from "@/components/chat/ChatMessageList";
import { ChatSidebar } from "@/components/chat/ChatSidebar";
import {
  DRAFT_PERSIST_DEBOUNCE_MS,
  createDebouncedDraftPersister,
  persistThreadDrafts,
  restoreThreadDrafts,
  type ThreadDraft,
} from "@/components/chat/drafts";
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
import { StudyOptions } from "@/components/chat/StudyOptions";
import type { Checkpoint, Message, Model, Skill, Thread } from "@/components/chat/types";
import { initialPreferences } from "@/lib/chat/study";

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

describe("ChatDesk sibling memoization, draft debouncing, and resize stability", () => {
  const sampleModels: Model[] = [
    {
      key: "m1",
      label: "Model 1",
      status: "verified",
      efforts: ["low", "medium"],
      defaultEffort: "medium",
      context: 200_000,
    },
  ];
  const sampleSkills: Skill[] = [
    {
      id: "s1",
      name: "Mechanism",
      slug: "mech",
      description: "Steps",
      instructions: "Explain",
    },
  ];
  const sampleThreads: Thread[] = [
    { id: "t1", title: "PK Review", updatedAt: "2026-01-01T00:00:00Z" },
  ];

  it("exports ChatSidebar, StudyOptions, ChatComposer, and all 7 ChatDialogs as React.memo wrappers", () => {
    const REACT_MEMO = Symbol.for("react.memo");
    const siblingMemoExports = [
      ["ChatSidebar", ChatSidebar],
      ["StudyOptions", StudyOptions],
      ["ChatComposer", ChatComposer],
      ["RenameThreadDialog", RenameThreadDialog],
      ["ConfirmDialog", ConfirmDialog],
      ["SkillsDialog", SkillsDialog],
      ["SourcesDialog", SourcesDialog],
      ["FilesDialog", FilesDialog],
      ["SummaryDialog", SummaryDialog],
      ["ModelStatusDialog", ModelStatusDialog],
    ] as const;

    for (const [name, component] of siblingMemoExports) {
      const meta = component as unknown as MemoComponentMetadata;
      expect(meta.$$typeof, `${name} must be exported as a React.memo wrapper`).toBe(
        REACT_MEMO,
      );
      expect(
        meta.compare,
        `${name} must use React.memo's default shallow prop comparison`,
      ).toBeNull();
      expect(
        meta.type.name,
        `${name} must wrap its named component implementation`,
      ).toBe(name);
    }
  });

  it("keeps ChatDesk wired with debounced draft persistence, lifecycle flushes, and no inline JSX callbacks for memoized siblings", () => {
    const desk = readFileSync(
      path.join(process.cwd(), "components/chat/ChatDesk.tsx"),
      "utf8",
    );

    expect(desk).toMatch(
      /createDebouncedDraftPersister\(\{\s*persist: \(\) => persistDraftsRef\.current\(\),\s*delayMs: DRAFT_PERSIST_DEBOUNCE_MS,/,
    );
    expect(desk).toMatch(/scheduleDraftPersist\(\);/);
    expect(desk).toMatch(
      /document\.addEventListener\("visibilitychange", onVisibilityChange\)/,
    );
    expect(desk).toMatch(/window\.addEventListener\("pagehide", onPageHide\)/);
    expect(desk).toMatch(/const lastReported = useMemo\(/);
    expect(desk).toMatch(/const contextLimit = useMemo\(/);
    expect(desk).toMatch(/const canSend = useMemo\(/);
    expect(desk).toMatch(/const hasVerifiedModel = useMemo\(/);
    expect(desk).toMatch(/const sidebarFooter = useMemo\(/);
    expect(desk).toMatch(
      /useIsomorphicLayoutEffect\(\(\) => \{\s*deskActionsRef\.current = \{/,
    );

    for (const tag of [
      "ChatSidebar",
      "StudyOptions",
      "ChatComposer",
      "RenameThreadDialog",
      "ConfirmDialog",
      "SkillsDialog",
      "SourcesDialog",
      "FilesDialog",
      "SummaryDialog",
      "ModelStatusDialog",
    ]) {
      const jsxMatch = desk.match(new RegExp(`<${tag}[\\s\\S]*?(?:\\/>|>)`));
      expect(jsxMatch, `ChatDesk must render <${tag}>`).not.toBeNull();
      expect(
        jsxMatch?.[0],
        `${tag} JSX in ChatDesk must not pass inline arrow-function callbacks`,
      ).not.toMatch(/=>/);
    }
  });

  it("debounces draft persistence across 200 edits and flushes synchronously on thread switch and pagehide", () => {
    const makeDraft = (text: string): ThreadDraft => ({
      text,
      files: [],
      preferences: initialPreferences(),
      editing: null,
      skillIds: ["skill-1"],
      sourceIds: ["pk:lecture-1"],
      evidenceOnly: false,
      selectedAttachments: [],
    });

    const buildInitialDrafts = () => {
      const map = new Map<string, ThreadDraft>();
      for (let i = 0; i < 10; i += 1) {
        map.set(
          `thread-${i}`,
          makeDraft(`Saved draft for thread ${i} with pharmacology notes.`),
        );
      }
      return map;
    };

    const baselineStore = new Map<string, string>();
    let baselineSetItemCalls = 0;
    const baselineStorage = {
      setItem: (k: string, v: string) => {
        baselineSetItemCalls += 1;
        baselineStore.set(k, v);
      },
      removeItem: (k: string) => {
        baselineStore.delete(k);
      },
    };
    const baselineDrafts = buildInitialDrafts();
    for (let i = 1; i <= 200; i += 1) {
      baselineDrafts.set("thread-0", makeDraft("A".repeat(i)));
      persistThreadDrafts(
        baselineStorage,
        "p2.chat.drafts.standalone",
        baselineDrafts,
      );
    }
    expect(baselineSetItemCalls).toBe(200);

    let now = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; cb: () => void }>();
    const advanceTime = (ms: number) => {
      now += ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.fireAt <= now && entry.fireAt < earliestAt) {
            earliestAt = entry.fireAt;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        entry.cb();
      }
    };

    const debouncedStore = new Map<string, string>();
    let debouncedSetItemCalls = 0;
    const debouncedStorage = {
      setItem: (k: string, v: string) => {
        debouncedSetItemCalls += 1;
        debouncedStore.set(k, v);
      },
      removeItem: (k: string) => {
        debouncedStore.delete(k);
      },
    };
    const debouncedDrafts = buildInitialDrafts();
    const persister = createDebouncedDraftPersister({
      persist: () =>
        persistThreadDrafts(
          debouncedStorage,
          "p2.chat.drafts.standalone",
          debouncedDrafts,
        ),
      delayMs: DRAFT_PERSIST_DEBOUNCE_MS,
      setTimer: (cb, ms) => {
        const id = nextTimerId++;
        timers.set(id, { fireAt: now + ms, cb });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id) => {
        timers.delete(id as unknown as number);
      },
    });

    for (let i = 1; i <= 200; i += 1) {
      debouncedDrafts.set("thread-0", makeDraft("A".repeat(i)));
      persister.schedule();
      advanceTime(i === 100 ? 350 : 50);
    }
    advanceTime(350);

    expect(debouncedSetItemCalls).toBeLessThanOrEqual(2);
    const restoredAfterTyping = restoreThreadDrafts(
      debouncedStore.get("p2.chat.drafts.standalone"),
    );
    expect(restoredAfterTyping.get("thread-0")?.text.length).toBe(200);
    expect(restoredAfterTyping.size).toBe(10);

    const callsBeforeSwitch = debouncedSetItemCalls;
    debouncedDrafts.set(
      "thread-0",
      makeDraft("Latest draft before switching threads"),
    );
    persister.schedule();
    advanceTime(40);
    expect(debouncedSetItemCalls).toBe(callsBeforeSwitch);
    persister.flush();
    expect(debouncedSetItemCalls).toBe(callsBeforeSwitch + 1);
    expect(
      restoreThreadDrafts(debouncedStore.get("p2.chat.drafts.standalone")).get(
        "thread-0",
      )?.text,
    ).toBe("Latest draft before switching threads");
    advanceTime(400);
    expect(debouncedSetItemCalls).toBe(callsBeforeSwitch + 1);

    const callsBeforePageHide = debouncedSetItemCalls;
    debouncedDrafts.set(
      "thread-1",
      makeDraft("Draft saved right before pagehide"),
    );
    persister.schedule();
    advanceTime(25);
    persister.flush();
    expect(debouncedSetItemCalls).toBe(callsBeforePageHide + 1);
    expect(
      restoreThreadDrafts(debouncedStore.get("p2.chat.drafts.standalone")).get(
        "thread-1",
      )?.text,
    ).toBe("Draft saved right before pagehide");
  });

  it("registers ChatComposer window resize listener once on mount without rebinding on text edits", () => {
    const noop = () => {};
    let resizeAddCount = 0;
    let resizeRemoveCount = 0;
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);

    vi.spyOn(window, "addEventListener").mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
        if (type === "resize") resizeAddCount += 1;
        return origAdd(type, listener, options);
      },
    );
    vi.spyOn(window, "removeEventListener").mockImplementation(
      (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
        if (type === "resize") resizeRemoveCount += 1;
        return origRemove(type, listener, options);
      },
    );

    const makeComposerProps = (text: string) => ({
      owner: false,
      text,
      onTextChange: noop,
      onSend: noop,
      onStop: noop,
      busy: false,
      status: "",
      error: "",
      onRetryError: noop,
      onDismissError: noop,
      canSend: Boolean(text.trim()),
      editing: false,
      onCancelEdit: noop,
      models: sampleModels,
      loadingModels: false,
      model: "m1",
      effort: "medium" as const,
      onSelectModel: noop,
      skills: sampleSkills,
      skillIds: [] as string[],
      threadSkillIds: [] as string[],
      onRemoveSkill: noop,
      onActivateSkill: noop,
      sourceIds: [] as string[],
      evidenceOnly: false,
      onClearSources: noop,
      files: [] as File[],
      onAddFiles: noop,
      onRemoveFile: noop,
      attachments: [],
      selectedAttachments: [] as string[],
      onToggleAttachment: noop,
      onOpenSkills: noop,
      onOpenSources: noop,
      onOpenFiles: noop,
      contextPercent: 12,
      hasCompacted: false,
      focusSignal: 0,
    });

    const { rerender, unmount } = render(
      <ChatComposer {...makeComposerProps("")} />,
    );
    expect({ add: resizeAddCount, remove: resizeRemoveCount }).toEqual({
      add: 1,
      remove: 0,
    });

    for (let i = 1; i <= 20; i += 1) {
      rerender(<ChatComposer {...makeComposerProps("x".repeat(i))} />);
    }
    expect({ add: resizeAddCount, remove: resizeRemoveCount }).toEqual({
      add: 1,
      remove: 0,
    });

    unmount();
    expect({ add: resizeAddCount, remove: resizeRemoveCount }).toEqual({
      add: 1,
      remove: 1,
    });
  });

  it("skips re-rendering all 10 memoized ChatDesk sibling subtrees across 60 streaming frames", () => {
    const trackedSubtrees = [
      "ChatSidebar",
      "StudyOptions",
      "ChatComposer",
      "RenameThreadDialog",
      "ConfirmDialog",
      "SkillsDialog",
      "SourcesDialog",
      "FilesDialog",
      "SummaryDialog",
      "ModelStatusDialog",
    ] as const;

    const runStreamingBenchmark = (memoized: boolean) => {
      const counts: Record<string, number> = Object.fromEntries(
        trackedSubtrees.map((name) => [name, 0]),
      );
      let tracking = false;
      let pushFrame: ((delta: string) => void) | null = null;

      const exportedTargets = [
        ["ChatSidebar", ChatSidebar],
        ["StudyOptions", StudyOptions],
        ["ChatComposer", ChatComposer],
        ["RenameThreadDialog", RenameThreadDialog],
        ["ConfirmDialog", ConfirmDialog],
        ["SkillsDialog", SkillsDialog],
        ["SourcesDialog", SourcesDialog],
        ["FilesDialog", FilesDialog],
        ["SummaryDialog", SummaryDialog],
        ["ModelStatusDialog", ModelStatusDialog],
      ] as const;

      const originals = exportedTargets.map(([name, comp]) => ({
        name,
        comp: comp as unknown as { type: unknown },
        originalType: (comp as unknown as { type: unknown }).type,
      }));

      if (memoized) {
        for (const entry of originals) {
          const origFn = entry.originalType as (
            p: Record<string, unknown>,
            ref: unknown,
          ) => ReactNode;
          const instrumented = function (
            p: Record<string, unknown>,
            ref: unknown,
          ) {
            if (tracking) counts[entry.name] += 1;
            return origFn(p, ref);
          };
          Object.defineProperty(instrumented, "name", { value: entry.name });
          entry.comp.type = instrumented;
        }
      }

      const makeUnmemoized = (
        name: (typeof trackedSubtrees)[number],
        comp: unknown,
      ) => {
        const inner = (comp as { type: ComponentType<Record<string, unknown>> })
          .type;
        return function Unmemoized(p: Record<string, unknown>) {
          if (tracking) counts[name] += 1;
          return createElement(inner, p);
        };
      };

      const SidebarComp = (
        memoized ? ChatSidebar : makeUnmemoized("ChatSidebar", ChatSidebar)
      ) as ComponentType<Record<string, unknown>>;
      const StudyComp = (
        memoized ? StudyOptions : makeUnmemoized("StudyOptions", StudyOptions)
      ) as ComponentType<Record<string, unknown>>;
      const ComposerComp = (
        memoized ? ChatComposer : makeUnmemoized("ChatComposer", ChatComposer)
      ) as ComponentType<Record<string, unknown>>;
      const RenameComp = (
        memoized
          ? RenameThreadDialog
          : makeUnmemoized("RenameThreadDialog", RenameThreadDialog)
      ) as ComponentType<Record<string, unknown>>;
      const ConfirmComp = (
        memoized ? ConfirmDialog : makeUnmemoized("ConfirmDialog", ConfirmDialog)
      ) as ComponentType<Record<string, unknown>>;
      const SkillsComp = (
        memoized ? SkillsDialog : makeUnmemoized("SkillsDialog", SkillsDialog)
      ) as ComponentType<Record<string, unknown>>;
      const SourcesComp = (
        memoized ? SourcesDialog : makeUnmemoized("SourcesDialog", SourcesDialog)
      ) as ComponentType<Record<string, unknown>>;
      const FilesComp = (
        memoized ? FilesDialog : makeUnmemoized("FilesDialog", FilesDialog)
      ) as ComponentType<Record<string, unknown>>;
      const SummaryComp = (
        memoized ? SummaryDialog : makeUnmemoized("SummaryDialog", SummaryDialog)
      ) as ComponentType<Record<string, unknown>>;
      const ModelStatusComp = (
        memoized
          ? ModelStatusDialog
          : makeUnmemoized("ModelStatusDialog", ModelStatusDialog)
      ) as ComponentType<Record<string, unknown>>;

      const emptyStrings: string[] = [];
      const emptyFiles: File[] = [];
      const emptyAttachments: [] = [];
      const emptySources: [] = [];
      const prefs = initialPreferences();

      function StreamingHost() {
        const [messages, setMessages] = useState<Message[]>([
          { id: "u1", role: "user", text: "Explain renal clearance" },
          { id: "a1", role: "assistant", text: "", status: "pending" },
        ]);
        const [liveSummary, setLiveSummary] = useState("");
        const [liveReasoning, setLiveReasoning] = useState("");

        pushFrame = (delta: string) => {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === "a1" ? { ...m, text: m.text + delta } : m,
            ),
          );
          setLiveSummary((s) => s + ".");
          setLiveReasoning((r) => r + ".");
        };

        const stableNoop = useCallback(() => {}, []);
        const stableAsyncNoop = useCallback(async () => {}, []);
        const sidebarChildren = useMemo(() => null, []);

        const cb = memoized ? stableNoop : () => {};
        const asyncCb = memoized ? stableAsyncNoop : async () => {};

        return createElement(
          "div",
          null,
          createElement("div", {
            "data-stream-len": String(
              messages[1].text.length + liveSummary.length + liveReasoning.length,
            ),
          }),
          createElement(
            SidebarComp,
            {
              embedded: false,
              busy: true,
              threadsStatus: "ready",
              threadsError: "",
              searchingThreads: false,
              onRetryThreads: cb,
              loadingThreadId: null,
              open: true,
              mobileOpen: false,
              onClose: cb,
              threads: sampleThreads,
              currentId: "t1",
              search: "",
              onSearchChange: cb,
              onNewChat: cb,
              onOpenThread: cb,
              onPin: cb,
              onRequestRename: cb,
              onRequestDelete: cb,
              owner: true,
              models: sampleModels,
              onOpenModelStatus: cb,
            },
            memoized ? sidebarChildren : createElement("span", null, "footer"),
          ),
          createElement(StudyComp, {
            value: prefs,
            set: cb,
            busy: true,
            ocr: false,
            setOcr: cb,
          }),
          createElement(ComposerComp, {
            owner: true,
            text: "",
            onTextChange: cb,
            onSend: cb,
            onStop: cb,
            busy: true,
            status: "",
            error: "",
            onRetryError: cb,
            onDismissError: cb,
            canSend: false,
            editing: false,
            onCancelEdit: cb,
            models: sampleModels,
            loadingModels: false,
            model: "m1",
            effort: "medium",
            onSelectModel: cb,
            skills: sampleSkills,
            skillIds: emptyStrings,
            threadSkillIds: emptyStrings,
            onRemoveSkill: cb,
            onActivateSkill: cb,
            sourceIds: emptyStrings,
            evidenceOnly: false,
            onClearSources: cb,
            files: emptyFiles,
            onAddFiles: cb,
            onRemoveFile: cb,
            attachments: emptyAttachments,
            selectedAttachments: emptyStrings,
            onToggleAttachment: cb,
            onOpenSkills: cb,
            onOpenSources: cb,
            onOpenFiles: cb,
            contextPercent: 10,
            hasCompacted: false,
            focusSignal: 0,
          }),
          createElement(RenameComp, { thread: null, onClose: cb, onSave: asyncCb }),
          createElement(ConfirmComp, {
            open: false,
            title: "Delete file?",
            message: "",
            onClose: cb,
            onConfirm: asyncCb,
          }),
          createElement(SkillsComp, {
            open: false,
            onClose: cb,
            skills: sampleSkills,
            status: "ready",
            error: "",
            onRetry: cb,
            skillIds: emptyStrings,
            threadSkillIds: emptyStrings,
            onToggleSkill: cb,
            onToggleThreadSkill: cb,
            onSaveSkill: asyncCb,
            onDeleteSkill: cb,
          }),
          createElement(SourcesComp, {
            open: false,
            onClose: cb,
            sources: emptySources,
            status: "ready",
            error: "",
            onRetry: cb,
            sourceIds: emptyStrings,
            evidenceOnly: false,
            onToggleSource: cb,
            onSetSourceIds: cb,
            onToggleEvidenceOnly: cb,
            onClear: cb,
          }),
          createElement(FilesComp, {
            open: false,
            onClose: cb,
            attachments: emptyAttachments,
            selectedAttachments: emptyStrings,
            busy: true,
            error: "",
            onDismissError: cb,
            onToggleAttachment: cb,
            onRetryExtraction: asyncCb,
            onDeleteAttachment: cb,
          }),
          createElement(SummaryComp, {
            checkpoint: null as Checkpoint | null,
            onClose: cb,
          }),
          createElement(ModelStatusComp, {
            open: false,
            onClose: cb,
            models: sampleModels,
            probingKey: null,
            error: "",
            onDismissError: cb,
            onProbe: asyncCb,
          }),
        );
      }

      const { unmount } = render(<StreamingHost />);
      try {
        tracking = true;
        for (let frame = 0; frame < 60; frame += 1) {
          act(() => {
            pushFrame?.(`tok${frame} `);
          });
        }
        tracking = false;
        unmount();
      } finally {
        for (const entry of originals) {
          entry.comp.type = entry.originalType;
        }
      }
      return counts;
    };

    const baselineCounts = runStreamingBenchmark(false);
    const memoizedCounts = runStreamingBenchmark(true);

    for (const name of trackedSubtrees) {
      expect(
        baselineCounts[name],
        `Baseline unmemoized ${name} must re-render 60 times over 60 streaming frames`,
      ).toBe(60);
      expect(
        memoizedCounts[name],
        `Memoized ${name} must re-render 0 times over 60 streaming frames`,
      ).toBe(0);
    }
  });
});
