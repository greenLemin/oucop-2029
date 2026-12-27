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

// 3. Static memoization invariants in ChatMarkdown.tsx and LazyChatMarkdown.tsx.
assert.match(
  markdown,
  /const QUIZ_REMARK_PLUGINS = \[remarkMath\];/,
  "QuizText remarkPlugins must be hoisted to a module-level constant",
);
assert.match(
  markdown,
  /const QUIZ_REHYPE_PLUGINS = \[rehypeKatex\];/,
  "QuizText rehypePlugins must be hoisted to a module-level constant",
);
assert.match(
  markdown,
  /const QUIZ_COMPONENTS: Components = \{/,
  "QuizText components map must be hoisted to a module-level constant",
);
assert.match(
  markdown,
  /export const QuizText = memo\(function QuizText/,
  "QuizText must be wrapped in React.memo",
);
assert.match(
  markdown,
  /remarkPlugins=\{QUIZ_REMARK_PLUGINS\}/,
  "QuizText must pass the hoisted remarkPlugins constant",
);
assert.match(
  markdown,
  /rehypePlugins=\{QUIZ_REHYPE_PLUGINS\}/,
  "QuizText must pass the hoisted rehypePlugins constant",
);
assert.match(
  markdown,
  /components=\{QUIZ_COMPONENTS\}/,
  "QuizText must pass the hoisted components map",
);
assert.match(
  markdown,
  /const REHYPE_PLUGINS_PLAIN = \[rehypeKatex\];/,
  "ChatMarkdown plain rehypePlugins must be hoisted",
);
assert.match(
  markdown,
  /const REHYPE_PLUGINS_HIGHLIGHT = \[rehypeKatex, rehypeHighlight\];/,
  "ChatMarkdown highlight rehypePlugins must be hoisted",
);
assert.match(
  markdown,
  /const rehypePlugins = highlight\s*\?\s*REHYPE_PLUGINS_HIGHLIGHT\s*:\s*REHYPE_PLUGINS_PLAIN;/,
  "ChatMarkdown must select hoisted rehype plugin arrays",
);
assert.match(
  markdown,
  /rehypePlugins=\{rehypePlugins\}/,
  "ChatMarkdown must pass the selected rehype plugin arrays",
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
  /key="tail"[\s\S]*?rehypePlugins=\{REHYPE_PLUGINS_PLAIN\}/,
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
try {
  const [messageListModule, markdownModule] = await Promise.all([
    importFromRoot("components/chat/ChatMessageList.tsx"),
    importFromRoot("components/chat/ChatMarkdown.tsx"),
  ]);
  ChatMessageList = (messageListModule as { ChatMessageList: MemoExport })
    .ChatMessageList;
  ChatMarkdown = (markdownModule as { ChatMarkdown: MemoExport }).ChatMarkdown;
  MemoizedMarkdownBlock = (
    markdownModule as { MemoizedMarkdownBlock: MemoExport }
  ).MemoizedMarkdownBlock;
} finally {
  styleStubHook.deregister();
}

const REACT_MEMO = Symbol.for("react.memo");
for (const [name, component] of [
  ["ChatMessageList", ChatMessageList],
  ["ChatMarkdown", ChatMarkdown],
  ["MemoizedMarkdownBlock", MemoizedMarkdownBlock],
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

console.log("All chat memoization invariants passed.");
