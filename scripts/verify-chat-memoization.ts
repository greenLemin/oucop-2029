import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React, { act, createElement, useCallback, useMemo, useState } from "react";
import { initialPreferences } from "../lib/chat/study";
import type { Checkpoint, Message, Model, Skill, Thread } from "../components/chat/types";
import {
  DRAFT_PERSIST_DEBOUNCE_MS,
  createDebouncedDraftPersister,
  persistThreadDrafts,
  restoreThreadDrafts,
  type ThreadDraft,
} from "../components/chat/drafts";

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
const sidebar = read("components/chat/ChatSidebar.tsx");
const studyOptions = read("components/chat/StudyOptions.tsx");
const composer = read("components/chat/ChatComposer.tsx");
const dialogs = read("components/chat/ChatDialogs.tsx");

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

// 8. Static memoization, debounce, and resize-listener guards for ChatDesk sibling subtrees.
assert.match(
  sidebar,
  /export const ChatSidebar = memo\(function ChatSidebar/,
  "ChatSidebar must be wrapped in React.memo",
);
assert.match(
  studyOptions,
  /export const StudyOptions = memo\(function StudyOptions/,
  "StudyOptions must be wrapped in React.memo",
);
assert.match(
  composer,
  /export const ChatComposer = memo\(function ChatComposer/,
  "ChatComposer must be wrapped in React.memo",
);
for (const dialogName of [
  "RenameThreadDialog",
  "ConfirmDialog",
  "SkillsDialog",
  "SourcesDialog",
  "FilesDialog",
  "SummaryDialog",
  "ModelStatusDialog",
]) {
  assert.match(
    dialogs,
    new RegExp(`export const ${dialogName} = memo\\(function ${dialogName}`),
    `${dialogName} must be wrapped in React.memo`,
  );
}

// ChatComposer resize listener must be mount-only and decoupled from props.text.
assert.match(
  composer,
  /const fitTextarea = useCallback\(/,
  "ChatComposer must define a stable fitTextarea callback",
);
assert.match(
  composer,
  /useEffect\(\(\) => \{\s*window\.addEventListener\("resize", fitTextarea\);\s*return \(\) => window\.removeEventListener\("resize", fitTextarea\);\s*\}, \[fitTextarea\]\);/,
  "ChatComposer must register window resize listener once on mount without depending on props.text",
);
assert.match(
  composer,
  /useEffect\(\(\) => \{\s*const frame = requestAnimationFrame\(fitTextarea\);\s*return \(\) => cancelAnimationFrame\(frame\);\s*\}, \[props\.text, fitTextarea\]\);/,
  "ChatComposer must schedule textarea height adjustment on props.text change cleanly",
);
assert.match(
  composer,
  /const activeSkills = useMemo\(/,
  "ChatComposer must memoize activeSkills",
);
assert.match(
  composer,
  /const selectedSavedFiles = useMemo\(/,
  "ChatComposer must memoize selectedSavedFiles",
);

// ChatDesk debounced draft persistence and lifecycle flush guards.
assert.match(
  desk,
  /createDebouncedDraftPersister\(\{\s*persist: \(\) => persistDraftsRef\.current\(\),\s*delayMs: DRAFT_PERSIST_DEBOUNCE_MS,/,
  "ChatDesk must use createDebouncedDraftPersister with DRAFT_PERSIST_DEBOUNCE_MS",
);
assert.match(
  desk,
  /scheduleDraftPersist\(\);/,
  "ChatDesk typing draft effect must schedule debounced draft persistence",
);
assert.match(
  desk,
  /document\.addEventListener\("visibilitychange", onVisibilityChange\)/,
  "ChatDesk must flush pending drafts on visibilitychange",
);
assert.match(
  desk,
  /window\.addEventListener\("pagehide", onPageHide\)/,
  "ChatDesk must flush pending drafts on pagehide",
);
assert.match(
  desk,
  /const lastReported = useMemo\(/,
  "ChatDesk must memoize lastReported",
);
assert.match(
  desk,
  /const contextLimit = useMemo\(/,
  "ChatDesk must memoize contextLimit",
);
assert.match(
  desk,
  /const canSend = useMemo\(/,
  "ChatDesk must memoize canSend",
);
assert.match(
  desk,
  /const hasVerifiedModel = useMemo\(/,
  "ChatDesk must memoize hasVerifiedModel",
);
assert.match(
  desk,
  /const sidebarFooter = useMemo\(/,
  "ChatDesk must memoize sidebarFooter children passed to ChatSidebar",
);
assert.match(
  desk,
  /useIsomorphicLayoutEffect\(\(\) => \{\s*deskActionsRef\.current = \{/,
  "deskActionsRef must be synchronized in a layout effect",
);

// No inline arrow-function callbacks in JSX for memoized sibling components.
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
  assert.ok(jsxMatch, `ChatDesk must render <${tag}>`);
  assert.doesNotMatch(
    jsxMatch[0],
    /=>/,
    `${tag} JSX in ChatDesk must not pass inline arrow-function callbacks`,
  );
}

// 9. Runtime check: ChatSidebar, StudyOptions, ChatComposer, and all 7 ChatDialogs are React.memo wrappers.
const siblingStyleHook = module.registerHooks({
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

let ChatSidebar: MemoExport & React.ComponentType<Record<string, unknown>>;
let StudyOptions: MemoExport & React.ComponentType<Record<string, unknown>>;
let ChatComposer: MemoExport & React.ComponentType<Record<string, unknown>>;
let RenameThreadDialog: MemoExport & React.ComponentType<Record<string, unknown>>;
let ConfirmDialog: MemoExport & React.ComponentType<Record<string, unknown>>;
let SkillsDialog: MemoExport & React.ComponentType<Record<string, unknown>>;
let SourcesDialog: MemoExport & React.ComponentType<Record<string, unknown>>;
let FilesDialog: MemoExport & React.ComponentType<Record<string, unknown>>;
let SummaryDialog: MemoExport & React.ComponentType<Record<string, unknown>>;
let ModelStatusDialog: MemoExport & React.ComponentType<Record<string, unknown>>;
try {
  const [sidebarMod, studyOptionsMod, composerMod, dialogsMod] =
    await Promise.all([
      importFromRoot("components/chat/ChatSidebar.tsx"),
      importFromRoot("components/chat/StudyOptions.tsx"),
      importFromRoot("components/chat/ChatComposer.tsx"),
      importFromRoot("components/chat/ChatDialogs.tsx"),
    ]);
  ChatSidebar = (sidebarMod as { ChatSidebar: typeof ChatSidebar }).ChatSidebar;
  StudyOptions = (studyOptionsMod as { StudyOptions: typeof StudyOptions })
    .StudyOptions;
  ChatComposer = (composerMod as { ChatComposer: typeof ChatComposer })
    .ChatComposer;
  const dm = dialogsMod as {
    RenameThreadDialog: typeof RenameThreadDialog;
    ConfirmDialog: typeof ConfirmDialog;
    SkillsDialog: typeof SkillsDialog;
    SourcesDialog: typeof SourcesDialog;
    FilesDialog: typeof FilesDialog;
    SummaryDialog: typeof SummaryDialog;
    ModelStatusDialog: typeof ModelStatusDialog;
  };
  RenameThreadDialog = dm.RenameThreadDialog;
  ConfirmDialog = dm.ConfirmDialog;
  SkillsDialog = dm.SkillsDialog;
  SourcesDialog = dm.SourcesDialog;
  FilesDialog = dm.FilesDialog;
  SummaryDialog = dm.SummaryDialog;
  ModelStatusDialog = dm.ModelStatusDialog;
} finally {
  siblingStyleHook.deregister();
}

for (const [name, component] of [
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

// 9. Before-and-after draft serialization benchmark (200 sequential text edits across 10 saved drafts).
{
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
      map.set(`thread-${i}`, makeDraft(`Saved draft for thread ${i} with pharmacology notes.`));
    }
    return map;
  };

  // Baseline: synchronous persistThreadDrafts on every keystroke.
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
    persistThreadDrafts(baselineStorage, "p2.chat.drafts.standalone", baselineDrafts);
  }
  assert.equal(
    baselineSetItemCalls,
    200,
    "Baseline synchronous persistence performs 200 sessionStorage.setItem calls for 200 edits",
  );

  // Post-fix: 300 ms debounced persister with virtual clock.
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

  // 200 sequential keystrokes at 50 ms intervals with one 350 ms thinking pause halfway through.
  for (let i = 1; i <= 200; i += 1) {
    debouncedDrafts.set("thread-0", makeDraft("A".repeat(i)));
    persister.schedule();
    advanceTime(i === 100 ? 350 : 50);
  }
  advanceTime(350);

  assert.ok(
    debouncedSetItemCalls <= 2,
    `Debounced persistence must trigger at most 2 setItem calls for 200 edits (got ${debouncedSetItemCalls})`,
  );
  const restoredAfterTyping = restoreThreadDrafts(
    debouncedStore.get("p2.chat.drafts.standalone"),
  );
  assert.equal(restoredAfterTyping.get("thread-0")?.text.length, 200);
  assert.equal(restoredAfterTyping.size, 10);

  // Thread switch synchronous flush: edit and flush immediately before 300 ms elapses.
  const callsBeforeSwitch = debouncedSetItemCalls;
  debouncedDrafts.set("thread-0", makeDraft("Latest draft before switching threads"));
  persister.schedule();
  advanceTime(40);
  assert.equal(debouncedSetItemCalls, callsBeforeSwitch, "Write stays pending before 300ms");
  persister.flush();
  assert.equal(
    debouncedSetItemCalls,
    callsBeforeSwitch + 1,
    "Thread switch flushes pending draft synchronously",
  );
  assert.equal(
    restoreThreadDrafts(debouncedStore.get("p2.chat.drafts.standalone")).get("thread-0")?.text,
    "Latest draft before switching threads",
  );
  advanceTime(400);
  assert.equal(
    debouncedSetItemCalls,
    callsBeforeSwitch + 1,
    "Cancelled debounce timer must not double-write after synchronous flush",
  );

  // pagehide synchronous flush: edit and flush immediately on pagehide.
  const callsBeforePageHide = debouncedSetItemCalls;
  debouncedDrafts.set("thread-1", makeDraft("Draft saved right before pagehide"));
  persister.schedule();
  advanceTime(25);
  persister.flush();
  assert.equal(
    debouncedSetItemCalls,
    callsBeforePageHide + 1,
    "pagehide flushes pending draft synchronously",
  );
  assert.equal(
    restoreThreadDrafts(debouncedStore.get("p2.chat.drafts.standalone")).get("thread-1")?.text,
    "Draft saved right before pagehide",
  );
}

// 10. Minimal DOM harness for real React 19 createRoot tests:
//     (a) ChatComposer resize listener regression check
//     (b) Before-and-after 60-frame streaming render-count benchmark
class FakeNode {
  nodeType: number;
  nodeName: string;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  nodeValue: string | null = null;

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  appendChild(child: FakeNode): FakeNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) return this.appendChild(child);
    child.parentNode = this;
    this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  namespaceURI: string;
  scrollHeight = 44;
  value = "";
  defaultValue = "";
  checked = false;
  defaultChecked = false;
  selected = false;
  defaultSelected = false;
  open = false;

  get options(): FakeElement[] {
    return this.childNodes.filter(
      (c): c is FakeElement => c instanceof FakeElement && c.tagName === "OPTION",
    );
  }

  constructor(tagName: string, ownerDocument: FakeDocument, ns = "http://www.w3.org/1999/xhtml") {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.namespaceURI = ns;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  setAttributeNS(_ns: string | null, name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(value: string) {
    this.attributes.set("class", value);
  }
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() {
    return true;
  }
  focus() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  querySelectorAll() {
    return [];
  }
}

class FakeText extends FakeNode {
  constructor(text: string, ownerDocument: FakeDocument) {
    super(3, "#text", ownerDocument);
    this.nodeValue = text;
  }
}

class FakeComment extends FakeNode {
  constructor(text: string, ownerDocument: FakeDocument) {
    super(8, "#comment", ownerDocument);
    this.nodeValue = text;
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  defaultView: unknown;
  activeElement: FakeElement | null = null;

  constructor() {
    super(9, "#document", null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElementNS(ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this, ns);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
  createComment(text: string): FakeComment {
    return new FakeComment(text, this);
  }
  addEventListener() {}
  removeEventListener() {}
  querySelectorAll() {
    return [];
  }
}

function installFakeDom() {
  const doc = new FakeDocument();
  let resizeAddCount = 0;
  let resizeRemoveCount = 0;
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();

  const fakeWindow = {
    document: doc,
    navigator: { userAgent: "node" },
    addEventListener(type: string) {
      if (type === "resize") resizeAddCount += 1;
    },
    removeEventListener(type: string) {
      if (type === "resize") resizeRemoveCount += 1;
    },
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
    requestAnimationFrame(cb: FrameRequestCallback) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafQueue.delete(id);
    },
    setTimeout,
    clearTimeout,
    HTMLElement: FakeElement,
    HTMLIFrameElement: class FakeIFrameElement extends FakeElement {},
    Element: FakeElement,
    Node: FakeNode,
    SVGElement: FakeElement,
    Event: class FakeEvent {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    },
  };
  doc.defaultView = fakeWindow;

  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevRaf = g.requestAnimationFrame;
  const prevCancelRaf = g.cancelAnimationFrame;
  const prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;

  g.window = fakeWindow;
  g.document = doc;
  g.requestAnimationFrame = fakeWindow.requestAnimationFrame;
  g.cancelAnimationFrame = fakeWindow.cancelAnimationFrame;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    doc,
    getResizeCounts: () => ({ add: resizeAddCount, remove: resizeRemoveCount }),
    flushRaf() {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(0);
    },
    restore() {
      g.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
      if (prevDocument === undefined) delete g.document;
      else g.document = prevDocument;
      if (prevRaf === undefined) delete g.requestAnimationFrame;
      else g.requestAnimationFrame = prevRaf;
      if (prevCancelRaf === undefined) delete g.cancelAnimationFrame;
      else g.cancelAnimationFrame = prevCancelRaf;
    },
  };
}

const domEnv = installFakeDom();
try {
  const { createRoot } = await import("react-dom/client");
  const noop = () => {};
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
    { id: "s1", name: "Mechanism", slug: "mech", description: "Steps", instructions: "Explain" },
  ];
  const sampleThreads: Thread[] = [
    { id: "t1", title: "PK Review", updatedAt: "2026-01-01T00:00:00Z" },
  ];

  // 10a. ChatComposer resize listener regression check.
  {
    const container = domEnv.doc.createElement("div");
    const rootNode = createRoot(container as unknown as Element);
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
      effort: "medium",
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

    act(() => {
      rootNode.render(createElement(ChatComposer, makeComposerProps("")));
    });
    assert.deepEqual(
      domEnv.getResizeCounts(),
      { add: 1, remove: 0 },
      "ChatComposer must register window resize listener exactly once on mount",
    );

    for (let i = 1; i <= 20; i += 1) {
      act(() => {
        rootNode.render(createElement(ChatComposer, makeComposerProps("x".repeat(i))));
      });
    }
    domEnv.flushRaf();
    assert.deepEqual(
      domEnv.getResizeCounts(),
      { add: 1, remove: 0 },
      "ChatComposer must not rebind window resize listener when props.text changes",
    );

    act(() => {
      rootNode.unmount();
    });
    assert.deepEqual(
      domEnv.getResizeCounts(),
      { add: 1, remove: 1 },
      "ChatComposer must remove window resize listener on unmount",
    );
  }

  // 10b. Before-and-after 60-frame streaming render-count benchmark.
  {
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
        comp,
        originalType: comp.type,
      }));

      // Wrap each real exported React.memo wrapper's inner render function so we observe
      // exact React.memo bailout vs. re-execution counts during streaming frames.
      if (memoized) {
        for (const entry of originals) {
          const origFn = entry.originalType as unknown as (
            p: Record<string, unknown>,
            ref: unknown,
          ) => React.ReactNode;
          const instrumented = function (
            p: Record<string, unknown>,
            ref: unknown,
          ) {
            if (tracking) counts[entry.name] += 1;
            return origFn(p, ref);
          };
          Object.defineProperty(instrumented, "name", { value: entry.name });
          (entry.comp as { type: unknown }).type = instrumented;
        }
      }

      // Unmemoized wrappers mirror pre-fix sibling components without React.memo.
      const makeUnmemoized = (
        name: (typeof trackedSubtrees)[number],
        comp: MemoExport,
      ) => {
        const inner = comp.type as unknown as React.ComponentType<Record<string, unknown>>;
        return function Unmemoized(p: Record<string, unknown>) {
          if (tracking) counts[name] += 1;
          return createElement(inner, p);
        };
      };

      const SidebarComp = memoized ? ChatSidebar : makeUnmemoized("ChatSidebar", ChatSidebar);
      const StudyComp = memoized ? StudyOptions : makeUnmemoized("StudyOptions", StudyOptions);
      const ComposerComp = memoized ? ChatComposer : makeUnmemoized("ChatComposer", ChatComposer);
      const RenameComp = memoized ? RenameThreadDialog : makeUnmemoized("RenameThreadDialog", RenameThreadDialog);
      const ConfirmComp = memoized ? ConfirmDialog : makeUnmemoized("ConfirmDialog", ConfirmDialog);
      const SkillsComp = memoized ? SkillsDialog : makeUnmemoized("SkillsDialog", SkillsDialog);
      const SourcesComp = memoized ? SourcesDialog : makeUnmemoized("SourcesDialog", SourcesDialog);
      const FilesComp = memoized ? FilesDialog : makeUnmemoized("FilesDialog", FilesDialog);
      const SummaryComp = memoized ? SummaryDialog : makeUnmemoized("SummaryDialog", SummaryDialog);
      const ModelStatusComp = memoized ? ModelStatusDialog : makeUnmemoized("ModelStatusDialog", ModelStatusDialog);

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
          createElement("div", { "data-stream-len": String(messages[1].text.length + liveSummary.length + liveReasoning.length) }),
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

      const container = domEnv.doc.createElement("div");
      const rootNode = createRoot(container as unknown as Element);
      try {
        act(() => {
          rootNode.render(createElement(StreamingHost));
        });
        tracking = true;
        for (let frame = 0; frame < 60; frame += 1) {
          act(() => {
            pushFrame?.(`tok${frame} `);
          });
        }
        tracking = false;
        act(() => {
          rootNode.unmount();
        });
      } finally {
        for (const entry of originals) {
          (entry.comp as { type: unknown }).type = entry.originalType;
        }
      }
      return counts;
    };

    const baselineCounts = runStreamingBenchmark(false);
    const memoizedCounts = runStreamingBenchmark(true);

    for (const name of trackedSubtrees) {
      assert.equal(
        baselineCounts[name],
        60,
        `Baseline unmemoized ${name} must re-render 60 times over 60 streaming frames`,
      );
      assert.equal(
        memoizedCounts[name],
        0,
        `Memoized ${name} must re-render 0 times over 60 streaming frames (got ${memoizedCounts[name]})`,
      );
    }
  }
} finally {
  domEnv.restore();
}

// 9. Pending assistant turn SSR verification when streamingMessageId is null and busy is false.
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
