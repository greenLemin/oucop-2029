import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const read = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

const pkg = JSON.parse(read("package.json")) as {
  scripts: Record<string, string>;
};
const desk = read("components/chat/ChatDesk.tsx");
const messageList = read("components/chat/ChatMessageList.tsx");
const markdown = read("components/chat/ChatMarkdown.tsx");
const quizText = read("components/chat/QuizText.tsx");
const lazyMarkdown = read("components/chat/LazyChatMarkdown.tsx");

// 1. The verifier must be wired into the release suite.
assert.equal(
  pkg.scripts["verify:chat-memoization"],
  "tsx scripts/verify-chat-memoization.ts",
  "package.json must define verify:chat-memoization",
);
const verifyRunner = read("scripts/run-verify.mjs");
assert.match(
  pkg.scripts["verify:ai-exam"],
  /node scripts\/run-verify\.mjs/,
  "verify:ai-exam must run scripts/run-verify.mjs",
);
assert.match(
  verifyRunner,
  /verify:chat-memoization[\s\S]*scripts\/verify-chat-memoization\.ts/,
  "verify:ai-exam must run verify:chat-memoization",
);

// 2. Static memoization invariants in ChatMessageList.tsx.
assert.doesNotMatch(
  messageList,
  /remarkPlugins=\{\[remarkMath\]\}/,
  "ChatMessageList must not allocate inline remarkPlugins arrays",
);
assert.doesNotMatch(
  messageList,
  /rehypePlugins=\{\[rehypeKatex\]\}/,
  "ChatMessageList must not allocate inline rehypePlugins arrays",
);
assert.doesNotMatch(
  messageList,
  /components=\{\{\s*p:/,
  "ChatMessageList must not allocate inline markdown components",
);
assert.match(
  messageList,
  /<QuizText text=/,
  "QuizText must be used by the quiz renderer",
);
assert.match(
  messageList,
  /export const ChatMessageList = memo\(function ChatMessageList/,
  "ChatMessageList must be wrapped in React.memo",
);

// 3. Static memoization invariants in ChatMarkdown.tsx, QuizText.tsx, and LazyChatMarkdown.tsx.
assert.match(
  quizText,
  /const EMPTY_REMARK_PLUGINS[\s\S]*?= \[\];/,
  "QuizText empty remarkPlugins fallback must be hoisted to a module-level constant",
);
assert.match(
  quizText,
  /const EMPTY_REHYPE_PLUGINS[\s\S]*?= \[\];/,
  "QuizText empty rehypePlugins fallback must be hoisted to a module-level constant",
);
assert.match(
  quizText,
  /const QUIZ_COMPONENTS: Components = \{/,
  "QuizText components map must be hoisted to a module-level constant",
);
assert.match(
  quizText,
  /export const QuizText = memo\(function QuizText/,
  "QuizText must be wrapped in React.memo",
);
assert.match(
  quizText,
  /const remarkPlugins = useMemo\(/,
  "QuizText must memoize remarkPlugins",
);
assert.match(
  quizText,
  /const rehypePlugins = useMemo\(/,
  "QuizText must memoize rehypePlugins",
);
assert.match(
  quizText,
  /remarkPlugins=\{remarkPlugins\}/,
  "QuizText must pass the memoized remarkPlugins array",
);
assert.match(
  quizText,
  /rehypePlugins=\{rehypePlugins\}/,
  "QuizText must pass the memoized rehypePlugins array",
);
assert.match(
  quizText,
  /components=\{QUIZ_COMPONENTS\}/,
  "QuizText must pass the hoisted components map",
);
assert.doesNotMatch(
  markdown,
  /from\s+["'](?:remark-math|rehype-katex|rehype-highlight|katex\/dist\/katex\.min\.css|highlight\.js\/styles\/github\.css)["']/,
  "ChatMarkdown must not statically import KaTeX or highlight.js plugins/CSS",
);
assert.match(
  markdown,
  /const EMPTY_REHYPE_PLUGINS[\s\S]*?= \[\];/,
  "ChatMarkdown empty rehypePlugins fallback must be hoisted",
);
assert.match(
  markdown,
  /const rehypePluginsPlain = useMemo\(/,
  "ChatMarkdown plain rehypePlugins must be memoized",
);
assert.match(
  markdown,
  /const rehypePlugins = useMemo\(/,
  "ChatMarkdown highlight rehypePlugins must be memoized",
);
assert.match(
  markdown,
  /rehypePlugins=\{rehypePlugins\}/,
  "ChatMarkdown must pass the memoized rehype plugin array",
);
assert.match(
  markdown,
  /export const MemoizedMarkdownBlock = memo\(function MemoizedMarkdownBlock/,
  "ChatMarkdown must render streaming blocks through a React.memo child component",
);
assert.match(
  markdown,
  /splitStreamingMarkdownBlocks\(text\)/,
  "ChatMarkdown must partition streaming text into completed prefix blocks and tail",
);
assert.match(
  markdown,
  /key="tail"[\s\S]*?rehypePlugins=\{rehypePluginsPlain\}/,
  "ChatMarkdown must defer rehypeHighlight on the active streaming tail block",
);
assert.match(
  messageList,
  /<ChatMarkdown[\s\S]*?streaming=\{isStreamingThis\}/,
  "ChatMessageList must forward streaming={isStreamingThis} to ChatMarkdown",
);
assert.match(
  messageList,
  /const visibleMessageIds = useMemo\([\s\S]*?new Set\(/,
  "ChatMessageList must index visible message IDs in a Set",
);
assert.doesNotMatch(
  messageList,
  /props\.checkpoints\s*\.filter\(\(c\) => !props\.messages\.some\(/,
  "hiddenCheckpoints must not run an O(C * M) nested .filter()/.some() scan",
);
assert.match(
  lazyMarkdown,
  /export const ChatMarkdown = memo\(function ChatMarkdown/,
  "Lazy ChatMarkdown wrapper must be wrapped in React.memo",
);
assert.match(
  lazyMarkdown,
  /export const QuizText = memo\(function QuizText/,
  "Lazy QuizText wrapper must be wrapped in React.memo",
);

// 4. Static prop-stability invariants in ChatDesk.tsx.
assert.match(
  desk,
  /const currentId = current\?\.id;/,
  "ChatDesk must derive currentId for library memoization",
);
assert.match(
  desk,
  /\[tutor, currentId, courseHref, deskItems, deskItemsById, deskStatus, deskReady\]/,
  "library useMemo must depend on currentId instead of the full current object",
);
assert.match(
  desk,
  /const messageListActionsRef = useRef\b/,
  "ChatDesk must store message list action implementations in a ref",
);
assert.match(
  desk,
  /const useIsomorphicLayoutEffect =\s*typeof window === "undefined" \? useEffect : useLayoutEffect;/,
  "ChatDesk must use a layout effect in the browser so action refs are ready before passive effects",
);
assert.match(
  desk,
  /useIsomorphicLayoutEffect\(\(\) => \{\s*messageListActionsRef\.current = \{/,
  "messageListActionsRef must be synchronized in a layout effect",
);
assert.doesNotMatch(
  desk,
  /useEffect\(\(\) => \{\s*messageListActionsRef\.current = \{/,
  "messageListActionsRef must not wait for a passive effect after initial commit",
);

const chatMessageListCallMatch = desk.match(/<ChatMessageList[\s\S]*?\/>/);
assert.ok(chatMessageListCallMatch, "ChatDesk must render <ChatMessageList />");
const chatMessageListJsx = chatMessageListCallMatch[0];
assert.doesNotMatch(
  chatMessageListJsx,
  /=>/,
  "ChatMessageList JSX in ChatDesk must not pass inline arrow-function callbacks",
);

const expectedHandlers = [
  "onFollow={handleFollow}",
  "onAnswerChange={handleAnswerChange}",
  "onGradeQuiz={handleGradeQuiz}",
  "onDrillQuiz={handleDrillQuiz}",
  "onLoadOlder={handleLoadOlder}",
  "onStarterClick={handleStarterClick}",
  "onEdit={handleEdit}",
  "onRegenerate={handleRegenerate}",
  "onQuizFrom={handleQuizFrom}",
  "onSwitchBranch={handleSwitchBranch}",
  "onOpenCheckpoint={handleOpenCheckpoint}",
];
for (const prop of expectedHandlers) {
  assert.ok(
    chatMessageListJsx.includes(prop),
    `ChatMessageList must receive stable handler prop ${prop}`,
  );
}

// 5. Runtime check: exported components are real React.memo wrappers, not plain functions.
const styleStubHook = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source:
          "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

type MemoExport = {
  $$typeof: symbol;
  type: { name?: string };
  compare: unknown;
};

const importFromRoot = (relPath: string) =>
  import(pathToFileURL(path.join(root, relPath)).href);

let ChatMessageList: MemoExport;
let ChatMarkdown: MemoExport;
let MemoizedMarkdownBlock: MemoExport;
let QuizText: MemoExport;
try {
  const [messageListModule, markdownModule, quizTextModule] = await Promise.all([
    importFromRoot("components/chat/ChatMessageList.tsx"),
    importFromRoot("components/chat/ChatMarkdown.tsx"),
    importFromRoot("components/chat/QuizText.tsx"),
  ]);
  ChatMessageList = (messageListModule as { ChatMessageList: MemoExport })
    .ChatMessageList;
  ChatMarkdown = (markdownModule as { ChatMarkdown: MemoExport }).ChatMarkdown;
  MemoizedMarkdownBlock = (
    markdownModule as { MemoizedMarkdownBlock: MemoExport }
  ).MemoizedMarkdownBlock;
  QuizText = (quizTextModule as { QuizText: MemoExport }).QuizText;
} finally {
  styleStubHook.deregister();
}

const REACT_MEMO = Symbol.for("react.memo");
for (const [name, component] of [
  ["ChatMessageList", ChatMessageList],
  ["ChatMarkdown", ChatMarkdown],
  ["MemoizedMarkdownBlock", MemoizedMarkdownBlock],
  ["QuizText", QuizText],
] as const) {
  assert.equal(
    component.$$typeof,
    REACT_MEMO,
    `${name} must be exported as a React.memo wrapper`,
  );
  assert.equal(
    component.compare,
    null,
    `${name} must use React.memo's default shallow prop comparison`,
  );
  assert.equal(
    component.type.name,
    name,
    `${name} must wrap its named component implementation`,
  );
}

// 6. Runtime regression check: completed prefix blocks remain immutable across streaming deltas
//    so MemoizedMarkdownBlock skips re-parsing completed prefixes on subsequent frames.
const { splitStreamingMarkdownBlocks } = (await importFromRoot(
  "components/chat/markdown-blocks.ts",
)) as typeof import("../components/chat/markdown-blocks");
const prefixSnapshots: string[][] = [];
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

for (let end = 10; end <= fullDoc.length; end += 15) {
  const slice = fullDoc.slice(0, end);
  const { completed } = splitStreamingMarkdownBlocks(slice);
  prefixSnapshots.push(completed);
  for (let i = 0; i < completed.length; i += 1) {
    if (parsedCompletedKeys.get(i) !== completed[i]) {
      // A completed prefix block must never mutate once committed.
      assert.equal(
        parsedCompletedKeys.has(i),
        false,
        `Completed prefix block ${i} mutated during streaming`,
      );
      parsedCompletedKeys.set(i, completed[i]);
      completedParseCount += 1;
    }
  }
}

const finalCompleted = prefixSnapshots.at(-1) ?? [];
assert.equal(
  finalCompleted.length,
  5,
  "All 5 prefix blocks before the final tail must stabilize during streaming",
);
assert.equal(
  completedParseCount,
  finalCompleted.length,
  "Each completed prefix block must be parsed exactly once across all streaming deltas",
);

// 7. Curated lowlight highlight plugin invariants, plain-text skip, 8-language tokens, and fallback safety.
const highlightPluginSource = read("components/chat/markdown-highlight-plugins.ts");
assert.doesNotMatch(
  highlightPluginSource,
  /from\s+["']rehype-highlight["']/,
  "markdown-highlight-plugins.ts must not import rehype-highlight",
);
assert.doesNotMatch(
  highlightPluginSource,
  /\b(?:common|all)\b[\s\S]*?from\s+["']lowlight["']/,
  "markdown-highlight-plugins.ts must not import common or all from lowlight",
);
assert.match(
  highlightPluginSource,
  /import\s*\{\s*createLowlight\s*\}\s*from\s*["']lowlight["']/,
  "markdown-highlight-plugins.ts must use createLowlight from lowlight",
);
assert.match(
  highlightPluginSource,
  /import\s+["']highlight\.js\/styles\/github\.css["']/,
  "markdown-highlight-plugins.ts must keep highlight.js/styles/github.css in the deferred chunk",
);

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const markdownPluginsMod = (await importFromRoot(
  "components/chat/markdown-plugins.ts",
)) as typeof import("../components/chat/markdown-plugins");
const {
  hasHighlightableCodeBlock,
  loadHighlightPlugins,
  __setHighlightPluginsLoaderForTests,
} = markdownPluginsMod;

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
  assert.equal(
    hasHighlightableCodeBlock(sample),
    false,
    `Expected non-highlightable block to skip highlight chunk: ${sample}`,
  );
}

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

for (const [lang, snippet, shouldTriggerLoad] of highlightableLanguageSamples) {
  const fenced = `\`\`\`${lang}\n${snippet}\n\`\`\``;
  assert.equal(
    hasHighlightableCodeBlock(fenced),
    shouldTriggerLoad,
    `hasHighlightableCodeBlock mismatch for language "${lang}"`,
  );
}

// Import the real curated rehypeHighlight plugin using the CSS stub hook.
const highlightStyleStub = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: "export default {};",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
let curatedHighlightMod: typeof import("../components/chat/markdown-highlight-plugins");
try {
  curatedHighlightMod = (await importFromRoot(
    "components/chat/markdown-highlight-plugins.ts",
  )) as typeof import("../components/chat/markdown-highlight-plugins");
} finally {
  highlightStyleStub.deregister();
}

let highlightLoadCount = 0;
try {
  __setHighlightPluginsLoaderForTests(async () => {
    highlightLoadCount += 1;
    return curatedHighlightMod;
  });

  // Unlabeled and plaintext blocks must not load the highlight chunk.
  for (const plainFenced of [
    "```\nDrug | Dose\nVancomycin | 15 mg/kg\n```",
    "```plaintext\nDrug | Dose\nVancomycin | 15 mg/kg\n```",
  ]) {
    if (hasHighlightableCodeBlock(plainFenced)) {
      await loadHighlightPlugins();
    }
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown as never, {
        text: plainFenced,
        highlight: true,
      }),
    );
    assert.match(
      html,
      /<pre\b[\s\S]*<code[\s\S]*Vancomycin[\s\S]*<\/code>[\s\S]*<\/pre>/,
    );
    assert.doesNotMatch(html, /hljs-/);
  }
  assert.equal(
    highlightLoadCount,
    0,
    "Unlabeled and plaintext fenced blocks must trigger zero loadHighlightPlugins calls",
  );

  // Highlightable blocks load the plugin once and render syntax tokens for all supported languages + aliases.
  await loadHighlightPlugins();
  assert.equal(highlightLoadCount, 1);

  for (const [lang, snippet, expectHighlight] of highlightableLanguageSamples) {
    const fenced = `\`\`\`${lang}\n${snippet}\n\`\`\``;
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown as never, {
        text: fenced,
        highlight: true,
      }),
    );
    if (expectHighlight) {
      assert.match(
        html,
        /class="[^"]*\bhljs\b[^"]*"/,
        `Expected hljs class for supported language "${lang}"`,
      );
      assert.match(
        html,
        /class="hljs-[^"]+"/,
        `Expected hljs-* syntax token spans for supported language "${lang}"`,
      );
    } else {
      assert.match(
        html,
        /<pre\b[\s\S]*<code[\s\S]*<\/code>[\s\S]*<\/pre>/,
        `Expected plain <pre><code> for non-highlightable language "${lang}"`,
      );
      assert.doesNotMatch(
        html,
        /class="hljs-[^"]+"/,
        `Plain-text language "${lang}" must not emit hljs-* token spans`,
      );
    }
  }

  // Plaintext + code in the same message: python is highlighted and plaintext/txt/text render cleanly.
  const mixedDoc = [
    "```python\ndef clearance(ke, vd):\n    return ke * vd\n```",
    "```plaintext\nVancomycin 15 mg/kg q12h\n```",
    "```txt\nPlain notes\n```",
    "```text\nMore notes\n```",
  ].join("\n\n");
  const mixedHtml = renderToStaticMarkup(
    createElement(ChatMarkdown as never, {
      text: mixedDoc,
      highlight: true,
    }),
  );
  assert.match(mixedHtml, /class="hljs-keyword"/);
  assert.match(mixedHtml, /Vancomycin 15 mg\/kg q12h/);
  assert.match(mixedHtml, /Plain notes/);
  assert.match(mixedHtml, /More notes/);

  // Fallback safety: unregistered languages (e.g. rust, kotlin) and no-highlight render cleanly without throwing.
  for (const [lang, snippet] of [
    ["rust", "fn half_life(ke: f64) -> f64 { 0.693 / ke }"],
    ["kotlin", "fun clearance(ke: Double, vd: Double) = ke * vd"],
    ["no-highlight", "const untouched = 42;"],
    ["nohighlight", "const untouched2 = 43;"],
  ]) {
    const fenced = `\`\`\`${lang}\n${snippet}\n\`\`\``;
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown as never, {
        text: fenced,
        highlight: true,
      }),
    );
    assert.match(
      html,
      /<pre\b[\s\S]*<code[\s\S]*<\/code>[\s\S]*<\/pre>/,
      `Expected <pre><code> output for unregistered/disabled language "${lang}"`,
    );
    assert.doesNotMatch(
      html,
      /class="hljs-[^"]+"/,
      `Unregistered/disabled language "${lang}" must not emit hljs-* token spans`,
    );
    assert.ok(
      html.includes(snippet.split(" ")[0]),
      `Code text must be preserved for language "${lang}"`,
    );
  }
} finally {
  __setHighlightPluginsLoaderForTests(null);
}

// 8. Pending assistant turn SSR verification when streamingMessageId is null and busy is false.
{
  const noop = () => {};
  const asyncNoop = async () => {};
  const pendingHtml = renderToStaticMarkup(
    createElement(ChatMessageList as never, {
      onFollow: noop,
      messages: [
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
      ],
      branches: [],
      checkpoints: [],
      older: false,
      busy: false,
      hasActiveRun: true,
      streamingMessageId: null,
      liveReasoning: "",
      liveSummary: "",
      answers: {},
      onAnswerChange: noop,
      onGradeQuiz: asyncNoop,
      onDrillQuiz: noop,
      onLoadOlder: asyncNoop,
      onStarterClick: noop,
      onEdit: noop,
      onRegenerate: noop,
      onQuizFrom: noop,
      onSwitchBranch: noop,
      onOpenCheckpoint: noop,
    }),
  );
  assert.match(
    pendingHtml,
    /Generating response…/,
    "Empty pending assistant turn renders an active generating indicator even when streamingMessageId is null",
  );
  assert.match(
    pendingHtml,
    /chat-turn-status is-pending[^>]*>Generating…/,
    "Pending assistant turn renders a Generating status badge",
  );
  const regenerateButtons = [
    ...pendingHtml.matchAll(/<button[^>]*>[\s\S]*?<span>Regenerate<\/span><\/button>/g),
  ];
  assert.equal(regenerateButtons.length, 2, "Expected Regenerate buttons on both assistant turns");
  for (const [btn] of regenerateButtons) {
    assert.match(btn, /\bdisabled=""/, "Regenerate must be disabled while a run is active");
  }
  const quizMeMatch = pendingHtml.match(
    /<button[^>]*chat-quiz-me-pill[^>]*>[\s\S]*?<span>Quiz me<\/span><\/button>/,
  );
  assert.ok(quizMeMatch, "Expected Quiz me button on completed eligible turn");
  assert.match(
    quizMeMatch[0],
    /\bdisabled=""/,
    "Quiz me must be disabled while a run is active",
  );
}

console.log("All chat memoization invariants passed.");
