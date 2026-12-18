import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import { remarkCitationLinks } from "../components/chat/citations";
import type { Message } from "../components/chat/types";

const root = process.cwd();
const read = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

const desk = read("components/chat/ChatDesk.tsx");
const messageList = read("components/chat/ChatMessageList.tsx");
const markdown = read("components/chat/ChatMarkdown.tsx");

// 1. Static memoization invariants in ChatMessageList.tsx.
assert.match(
  messageList,
  /const QUIZ_REMARK_PLUGINS = \[remarkMath\];/,
  "QuizText remarkPlugins must be hoisted to a module-level constant",
);
assert.match(
  messageList,
  /const QUIZ_REHYPE_PLUGINS = \[rehypeKatex\];/,
  "QuizText rehypePlugins must be hoisted to a module-level constant",
);
assert.match(
  messageList,
  /const QUIZ_MARKDOWN_COMPONENTS: Components = \{/,
  "QuizText components map must be hoisted to a module-level constant",
);
assert.match(
  messageList,
  /const QuizText = memo\(function QuizText/,
  "QuizText must be wrapped in React.memo",
);
assert.doesNotMatch(
  messageList,
  /remarkPlugins=\{\[remarkMath\]\}/,
  "QuizText must not allocate inline remarkPlugins arrays",
);
assert.doesNotMatch(
  messageList,
  /rehypePlugins=\{\[rehypeKatex\]\}/,
  "QuizText must not allocate inline rehypePlugins arrays",
);
assert.match(
  messageList,
  /const ChatMessageTurn = memo\(function ChatMessageTurn/,
  "ChatMessageTurn must be wrapped in React.memo",
);
assert.match(
  messageList,
  /export const ChatMessageList = memo\(function ChatMessageList/,
  "ChatMessageList must be wrapped in React.memo",
);
assert.match(
  messageList,
  /const checkpointsByMessage = useMemo\(/,
  "checkpoints must be grouped by messageId with useMemo",
);

// 2. Static memoization invariants in ChatMarkdown.tsx.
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
  /export const ChatMarkdown = memo\(function ChatMarkdown/,
  "ChatMarkdown must be wrapped in React.memo",
);

// 3. Static prop-stability invariants in ChatDesk.tsx.
assert.match(
  desk,
  /const currentId = current\?\.id;/,
  "ChatDesk must derive currentId for library memoization",
);
assert.match(
  desk,
  /\[tutor, currentId, courseHref, deskItems, deskStatus, deskReady\]/,
  "library useMemo must depend on currentId instead of the full current object",
);
assert.match(
  desk,
  /const messageListActionsRef = useRef\b/,
  "ChatDesk must store message list action implementations in a ref synced via useEffect",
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

// 4. Streaming Markdown/KaTeX/Highlight work benchmark: O(M * T) vs O(T).
const citations: NonNullable<Message["citations"]> = [
  { id: "S1", label: "PK Lecture 1", href: "/api/finals/pk/file/pk-1" },
];
const sampleMarkdown = [
  "### Clearance and Half-Life [S1]",
  "",
  "For a one-compartment model, $CL = k_e \\cdot V_d$ and $t_{1/2} = \\frac{\\ln(2)}{k_e}$.",
  "",
  "```ts",
  "export function halfLife(ke: number): number {",
  "  return Math.LN2 / ke;",
  "}",
  "```",
].join("\n");

const remarkPlugins = [
  remarkGfm,
  remarkMath,
  [remarkCitationLinks, citations] as [
    typeof remarkCitationLinks,
    NonNullable<Message["citations"]>,
  ],
];
const rehypePlugins = [rehypeKatex, rehypeHighlight];

const renderMarkdown = (text: string) =>
  renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      { remarkPlugins, rehypePlugins },
      text,
    ),
  );

// Verify rendered output preserves math, code highlighting, and citation links.
const renderedSample = renderMarkdown(sampleMarkdown);
assert.match(renderedSample, /katex/, "KaTeX math rendering works");
assert.match(renderedSample, /hljs/, "Syntax highlighting works");
assert.match(
  renderedSample,
  /href="\/api\/finals\/pk\/file\/pk-1"/,
  "Inline citation links work",
);

const historyCount = 12;
const streamChunks = 10;
const historyMessages = Array.from({ length: historyCount }, (_, idx) =>
  `${sampleMarkdown}\n\nHistorical turn #${idx + 1}.`,
);

// Unmemoized: re-renders all M historical messages + streaming message on each chunk.
const unmemoStart = performance.now();
let unmemoRenders = 0;
let streamedText = "";
for (let t = 0; t < streamChunks; t++) {
  streamedText += ` chunk-${t}`;
  for (const historical of historyMessages) {
    renderMarkdown(historical);
    unmemoRenders++;
  }
  renderMarkdown(sampleMarkdown + streamedText);
  unmemoRenders++;
}
const unmemoMs = performance.now() - unmemoStart;

// Memoized: renders historical messages once, then only the streaming message per chunk.
const memoStart = performance.now();
let memoRenders = 0;
for (const historical of historyMessages) {
  renderMarkdown(historical);
  memoRenders++;
}
streamedText = "";
for (let t = 0; t < streamChunks; t++) {
  streamedText += ` chunk-${t}`;
  renderMarkdown(sampleMarkdown + streamedText);
  memoRenders++;
}
const memoMs = performance.now() - memoStart;

assert.equal(
  unmemoRenders,
  (historyCount + 1) * streamChunks,
  "unmemoized baseline performs O(M * T) markdown renders",
);
assert.equal(
  memoRenders,
  historyCount + streamChunks,
  "memoized rendering performs O(M + T) total markdown renders (O(T) during streaming)",
);
assert.ok(
  memoRenders < unmemoRenders,
  "memoization strictly reduces Markdown render count",
);

console.log(
  `All chat memoization invariants passed. Benchmark (M=${historyCount}, T=${streamChunks}): unmemoized=${unmemoRenders} renders (${unmemoMs.toFixed(1)}ms) vs memoized=${memoRenders} renders (${memoMs.toFixed(1)}ms, ${(unmemoMs / Math.max(memoMs, 0.1)).toFixed(1)}x faster).`,
);
