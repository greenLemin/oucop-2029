import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createElement, Fragment, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StatusAnnouncer } from "../components/ui/status-announcer";
import {
  ChatMarkdownFallback,
  QuizTextFallback,
} from "../components/chat/ChatMarkdownFallback";
import { ChatComposer, ChatErrorBanner } from "../components/chat/ChatComposer";
import { ComposerPlusMenu } from "../components/chat/ComposerPlusMenu";
import {
  __setChatMarkdownLoaderForTests,
  __setQuizTextLoaderForTests,
  ChatMarkdown as LazyChatMarkdown,
  MarkdownErrorBoundary,
  preloadChatMarkdown,
  preloadQuizText,
  QuizText as LazyQuizText,
} from "../components/chat/LazyChatMarkdown";
import { ChatMarkdown as DirectChatMarkdown } from "../components/chat/ChatMarkdown";
import { QuizText as DirectQuizText } from "../components/chat/QuizText";
import {
  __setHighlightPluginsLoaderForTests,
  __setMathPluginsLoaderForTests,
  hasFencedCodeBlock,
  hasHighlightableCodeBlock,
  hasMathSyntax,
  loadHighlightPlugins,
  loadMathPlugins,
} from "../components/chat/markdown-plugins";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import { chatMarkdownStubCode } from "../scripts/vite/chat-markdown-stub";
import {
  QUIZ_ELIGIBILITY_POLL_DELAYS_MS,
  applyQuizEligibility,
  directSendTitle,
  isCompactionStatus,
  mergeAttachments,
  mergeFinalizedMessage,
  patchThreadAfterDirect,
  shouldPollQuizEligibility,
  shouldReconcileDirectLocally,
  shouldReconcileWithOpen,
  upsertBranches,
  upsertThread,
} from "../components/chat/reconciliation";
import {
  shouldCaptureCitationEscape,
  shouldKeepCitationPopoverOpenOnBlur,
  shouldOpenCitationPopoverOnFocus,
} from "../components/chat/citation-interaction";
import {
  cardCitationSources,
  cardLines,
  citationIdsInText,
  parseFlashcardSegments,
} from "../components/chat/flashcards";
import {
  buildSiblingMap,
  findBranchLeaf,
  type BranchRef,
  type Message,
} from "../components/chat/types";
import {
  CHAT_AUTH_HEADER,
  CHAT_AUTH_SIGNED_IN,
  expectsSignedInChat,
} from "../lib/chat/auth";
import {
  ChatRequestError,
  chatErrorFromResponse,
  isAbortError,
  isAuthExpiredError,
  parseChatResponse,
} from "../components/chat/chat-errors";
import {
  SkillsDialog,
  SourcesDialog,
  applySourceSelectionUpdate,
  mergeSourceIds,
  removeSourceIds,
} from "../components/chat/ChatDialogs";
import { ChatSidebar } from "../components/chat/ChatSidebar";
import {
  classifyStudySyncStatus,
  resolveFollowUpAction,
} from "../components/chat/tutor-status";
import {
  CITATION_SCAN_OVERLAP,
  advanceCitationScan,
  createCitationScanState,
  filterReferencedCitations,
  filterReferencedCitationsIncremental,
  normalizeCitationMarkers,
} from "../lib/chat/citations";
import { splitStreamingMarkdownBlocks } from "../components/chat/markdown-blocks";
import { extractHighlightQuery } from "../lib/finals/citation-navigation";
import { accountSignInPath } from "../lib/account-links";
import { initialPreferences } from "../lib/chat/study";
import {
  chatSignInReturnTo,
  resolveInitialThreadId,
  sanitizeThreadId,
} from "../lib/chat/thread-return";
import {
  applySuggestedPromptDraft,
  beginEditDraft,
  cancelEditDraft,
  carryNewDraftToThread,
  hasDraftContent,
  persistThreadDrafts,
  resolveResendRunId,
  restoreThreadDrafts,
  toStoredDraft,
  type ComparablePendingSend,
  type ThreadDraft,
} from "../components/chat/drafts";
import { createThreadSkillSync } from "../components/chat/thread-skills";
import { remarkCitationLinks } from "../components/chat/citations";
import {
  decideOlderMessagesPage,
  resolvePrependScrollAnchor,
} from "../components/chat/scroll-anchor";
import {
  ACTIVE_RUN_STORAGE_PREFIX,
  ACTIVE_RUN_STORAGE_TTL_MS,
  RUN_LEASE_MS,
  activeRunStorageKey,
  buildRunAccountScope,
  buildRunOwnerScope,
  clearActiveRun,
  clearAllActiveRuns,
  findPendingAssistant,
  hasLivePendingRun,
  loadActiveRun,
  mergeRecoveredMessages,
  mergeReplayDeltaText,
  nextRecoveryPollDelayMs,
  purgeForeignActiveRuns,
  runBoundedThreadPoll,
  saveActiveRun,
  shouldFallbackToPollingAfterReplayStatus,
} from "../components/chat/run-recovery";

const root = process.cwd();
const read = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

// 1. Direct-send post-stream reconciliation keeps server finalized fields.
const streamed: Message[] = [
  { id: "u1", parentId: null, role: "user", text: "Explain PK" },
  {
    id: "a1",
    parentId: "u1",
    role: "assistant",
    text: "Partial ",
    status: "pending",
    citations: [{ id: "S9", label: "Old source", href: "/old" }],
  },
];
const finalized: Message = {
  id: "a1",
  parentId: "u1",
  role: "assistant",
  text: "Final answer with [S1]",
  status: "complete",
  reasoning: "Server reasoning",
  reasoningSummary: "Server summary",
  citations: [
    { id: "S1", label: "Lecture 1", href: "/api/finals/pk/file/lecture-1", excerpt: "quote" },
  ],
  usage: { input: 10, output: 20, context: 1000, estimated: false },
  quizEligible: false,
};
const merged = mergeFinalizedMessage(streamed, finalized, 4);
assert.equal(merged.length, 2, "finalized message replaces streamed placeholder");
const mergedAssistant = merged[1];
assert.equal(mergedAssistant.text, "Final answer with [S1]");
assert.equal(mergedAssistant.status, "complete");
assert.equal(mergedAssistant.parentId, "u1");
assert.equal(mergedAssistant.reasoning, "Server reasoning");
assert.equal(mergedAssistant.reasoningSummary, "Server summary");
assert.equal(mergedAssistant.quizEligible, false, "explicit false server field is preserved");
assert.equal(mergedAssistant.thinkingSeconds, 4, "local thinking time is preserved");
assert.deepEqual(mergedAssistant.citations, finalized.citations);
assert.deepEqual(mergedAssistant.usage, finalized.usage);

const withoutServerCitations: Message = {
  id: "a1",
  role: "assistant",
  text: "Done",
  status: "complete",
};
const fallback = mergeFinalizedMessage(
  streamed,
  { ...withoutServerCitations, citations: undefined },
);
assert.deepEqual(
  fallback[1].citations,
  streamed[1].citations,
  "streamed citations survive if finalized event omits them",
);
assert.deepEqual(
  mergeFinalizedMessage(fallback, withoutServerCitations, 7),
  [
    streamed[0],
    {
      id: "a1",
      parentId: "u1",
      role: "assistant",
      text: "Done",
      status: "complete",
      citations: streamed[1].citations,
      thinkingSeconds: 7,
    },
  ],
  "repeated reconciliation dedupes by message id and preserves server fields",
);
const appended = mergeFinalizedMessage([], finalized);
assert.equal(appended.length, 1);
assert.deepEqual(appended[0], finalized);

// Preliminary false in done must not overwrite quiz eligibility already confirmed live.
const confirmed = mergeFinalizedMessage(
  [{ ...streamed[1], quizEligible: true }],
  { ...finalized, quizEligible: false },
);
assert.equal(
  confirmed[0].quizEligible,
  true,
  "preliminary done quizEligible=false preserves live confirmed true",
);
const generatedQuiz = mergeFinalizedMessage(
  [{ ...streamed[1], quizEligible: true }],
  {
    ...finalized,
    quizEligible: false,
    quiz: { id: "quiz-1", title: "Quiz", questions: [] },
  },
);
assert.equal(
  generatedQuiz[0].quizEligible,
  false,
  "generated quiz turns are not quiz-eligible",
);

// 1b. Background quiz eligibility polling helpers.
const longAnswer = "A".repeat(90);
assert.equal(
  shouldPollQuizEligibility({
    role: "assistant",
    status: "complete",
    text: longAnswer,
    quizEligible: false,
  }),
  true,
  "normal completed long answer polls for background eligibility",
);
assert.equal(
  shouldPollQuizEligibility({
    role: "assistant",
    status: "complete",
    text: "Too short",
    quizEligible: false,
  }),
  false,
  "short answers skip eligibility polling",
);
assert.equal(
  shouldPollQuizEligibility({
    role: "assistant",
    status: "complete",
    text: longAnswer,
    quizEligible: true,
  }),
  false,
  "already eligible answers skip polling",
);
assert.equal(
  shouldPollQuizEligibility({
    role: "assistant",
    status: "complete",
    text: longAnswer,
    quizEligible: false,
    quiz: { id: "quiz-1", title: "Quiz", questions: [] },
  }),
  false,
  "generated quiz answers skip eligibility polling",
);
assert.equal(
  shouldPollQuizEligibility({
    role: "assistant",
    status: "cancelled",
    text: longAnswer,
    quizEligible: false,
  }),
  false,
  "cancelled answers skip eligibility polling",
);
assert.ok(QUIZ_ELIGIBILITY_POLL_DELAYS_MS.length >= 4);
assert.ok(QUIZ_ELIGIBILITY_POLL_DELAYS_MS.reduce((a, b) => a + b, 0) >= 9_000);
const liveMessages: Message[] = [
  { id: "u1", role: "user", text: "Explain" },
  { id: "a1", role: "assistant", text: longAnswer, status: "complete", quizEligible: false },
];
const eligibleMessages = applyQuizEligibility(liveMessages, "a1", true);
assert.equal(eligibleMessages[1].quizEligible, true);
assert.equal(applyQuizEligibility(eligibleMessages, "a1", true), eligibleMessages);
assert.equal(applyQuizEligibility(liveMessages, "missing", true), liveMessages);

// 2. Title, reconciliation decision, branch and attachment metadata refresh.
assert.equal(directSendTitle("  Explain pharmacokinetics  ", false), "Explain pharmacokinetics");
assert.equal(directSendTitle("", false), "Attachment chat");
assert.equal(directSendTitle("   ", true), "Quiz me on the current topic.");
assert.equal(
  directSendTitle("x".repeat(120), false),
  "x".repeat(75),
  "auto-title matches server 75-character cap",
);

assert.equal(shouldReconcileWithOpen(true, true, "assistant-1"), false);
assert.equal(shouldReconcileWithOpen(true, true, ""), true);
assert.equal(shouldReconcileWithOpen(true, false, "assistant-1"), true);
assert.equal(
  shouldReconcileWithOpen(false, true, "assistant-1"),
  true,
  "edit/regenerate/quiz-from always reconcile with open",
);

// Compaction creates server checkpoints/path truncation, so direct sends must open.
assert.equal(isCompactionStatus("Compacting older turns"), true);
assert.equal(isCompactionStatus("Older turns compacted"), true);
assert.equal(isCompactionStatus("Searching your courses…"), false);
assert.equal(
  shouldReconcileDirectLocally({ direct: true, editing: false, compacted: false }),
  true,
);
assert.equal(
  shouldReconcileDirectLocally({ direct: true, editing: true, compacted: false }),
  false,
);
assert.equal(
  shouldReconcileDirectLocally({ direct: true, editing: false, compacted: true }),
  false,
  "compaction disables local-only direct reconciliation",
);
assert.equal(
  shouldReconcileWithOpen(
    shouldReconcileDirectLocally({ direct: true, editing: false, compacted: true }),
    true,
    "assistant-1",
  ),
  true,
  "compacted direct send refreshes checkpoints/older via open",
);

const beforeBranches: BranchRef[] = [
  { id: "a0", parentId: "u0", role: "assistant", text: "old answer" },
  { id: "u0", parentId: null, role: "user", text: "old prompt" },
];
const directEntries: BranchRef[] = [
  { id: "a1", parentId: "u0", role: "assistant", text: "new answer" },
  { id: "u1", parentId: "u0", role: "user", text: "new prompt" },
];
const nextBranches = upsertBranches(beforeBranches, directEntries);
assert.deepEqual(nextBranches.map((branch) => branch.id), ["a1", "u1", "a0", "u0"]);
assert.deepEqual(
  upsertBranches(nextBranches, directEntries).map((branch) => branch.id),
  ["a1", "u1", "a0", "u0"],
  "direct send branch upsert does not duplicate messages",
);

const attachments = mergeAttachments(
  [
    { id: "a1", name: "Server name", status: "ready", mimeType: "application/pdf" },
  ],
  [
    { id: "a1", name: "Local name", status: "processing", mimeType: "application/pdf" },
    { id: "a2", name: "Pending local", status: "processing", mimeType: "text/plain" },
  ],
);
assert.deepEqual(attachments, [
  { id: "a1", name: "Server name", status: "ready", mimeType: "application/pdf" },
  { id: "a2", name: "Pending local", status: "processing", mimeType: "text/plain" },
]);

const thread = {
  id: "thread-1",
  title: "New chat",
  headId: "old-assistant",
  updatedAt: "1",
  pinned: 1,
};
assert.deepEqual(patchThreadAfterDirect(thread, "new-assistant", "New title"), {
  ...thread,
  headId: "new-assistant",
  title: "New title",
});
assert.deepEqual(patchThreadAfterDirect(thread, "new-assistant"), {
  ...thread,
  headId: "new-assistant",
});

// 2b. Sidebar thread upsert preserves pinned order and avoids duplicates.
const pinnedThread = {
  id: "thread-pinned",
  title: "Pinned chat",
  updatedAt: "2",
  pinned: 1,
};
const existingRecent = {
  id: "thread-recent",
  title: "Older chat",
  updatedAt: "1",
};
const createdThread = {
  id: "thread-new",
  title: "New chat",
  updatedAt: "3",
};
assert.deepEqual(upsertThread([], createdThread), [createdThread]);
assert.deepEqual(
  upsertThread([existingRecent], createdThread).map((t) => t.id),
  ["thread-new", "thread-recent"],
  "new unpinned thread is prepended when no threads are pinned",
);
assert.deepEqual(
  upsertThread([pinnedThread, existingRecent], createdThread).map((t) => t.id),
  ["thread-pinned", "thread-new", "thread-recent"],
  "new unpinned thread is inserted after pinned threads",
);
assert.deepEqual(
  upsertThread([pinnedThread], createdThread).map((t) => t.id),
  ["thread-pinned", "thread-new"],
  "new unpinned thread is appended when all existing threads are pinned",
);
const updatedRecent = upsertThread(
  [pinnedThread, existingRecent],
  { id: "thread-recent", title: "Renamed chat", updatedAt: "4" },
);
assert.equal(updatedRecent.length, 2, "upserting an existing thread does not duplicate it");
assert.equal(updatedRecent[1].title, "Renamed chat");
assert.deepEqual(
  upsertThread([pinnedThread, existingRecent], {
    id: "thread-pinned-2",
    title: "Newest pinned",
    updatedAt: "5",
    pinned: 1,
  }).map((t) => t.id),
  ["thread-pinned-2", "thread-pinned", "thread-recent"],
  "pinned thread upsert stays at the top",
);

// 3. Edit/regenerate branches become switchable immediately after open refreshes them.
const regeneratedBranches: BranchRef[] = [
  { id: "a-new", parentId: "u1", role: "assistant", text: "regenerated" },
  { id: "a-old", parentId: "u1", role: "assistant", text: "original" },
  { id: "u1", parentId: null, role: "user", text: "prompt" },
];
const regenMap = buildSiblingMap(regeneratedBranches);
assert.deepEqual(regenMap.get("a-new")?.siblings.map((branch) => branch.id), ["a-old", "a-new"]);
assert.equal(findBranchLeaf(regeneratedBranches, "a-new"), "a-new");

const editedBranches: BranchRef[] = [
  { id: "a-edit", parentId: "u-edit", role: "assistant", text: "edited answer" },
  { id: "u-edit", parentId: null, role: "user", text: "edited prompt" },
  { id: "a-original", parentId: "u-original", role: "assistant", text: "answer" },
  { id: "u-original", parentId: null, role: "user", text: "original prompt" },
];
const editMap = buildSiblingMap(editedBranches);
assert.deepEqual(editMap.get("u-edit")?.siblings.map((branch) => branch.id), ["u-original", "u-edit"]);
assert.equal(findBranchLeaf(editedBranches, "u-edit"), "a-edit");

// 4. Citation popover Escape/blur interaction helpers.
assert.equal(
  shouldCaptureCitationEscape({ key: "Escape", focusInside: false, pinned: false }),
  false,
  "hover-only preview never hijacks Escape from other UI",
);
assert.equal(
  shouldCaptureCitationEscape({ key: "Escape", focusInside: true, pinned: false }),
  true,
);
assert.equal(
  shouldCaptureCitationEscape({ key: "Escape", focusInside: false, pinned: true }),
  true,
);
assert.equal(
  shouldCaptureCitationEscape({ key: "Enter", focusInside: true, pinned: true }),
  false,
);
assert.equal(
  shouldKeepCitationPopoverOpenOnBlur({ relatedTargetInside: false, pointerInside: true }),
  true,
  "clicking non-focusable popover body keeps pinned excerpt open",
);
assert.equal(
  shouldKeepCitationPopoverOpenOnBlur({ relatedTargetInside: true, pointerInside: false }),
  true,
);
assert.equal(
  shouldKeepCitationPopoverOpenOnBlur({ relatedTargetInside: false, pointerInside: false }),
  false,
);
assert.equal(
  shouldOpenCitationPopoverOnFocus({ pointerDown: false, restoringFocus: false }),
  true,
  "next focus after Escape reopens on first Tab-away/back",
);
assert.equal(
  shouldOpenCitationPopoverOnFocus({ pointerDown: true, restoringFocus: false }),
  false,
);
assert.equal(
  shouldOpenCitationPopoverOnFocus({ pointerDown: false, restoringFocus: true }),
  false,
  "programmatic focus restore after Escape does not immediately reopen",
);

// 5. Flashcards preserve markdown/KaTeX and filter linked citation sources.
const flashMessage: Message = {
  id: "m1",
  role: "assistant",
  text: [
    "**Clearance** $CL = k_e V_d$ :: Equation with **markdown** and $C = C_0 e^{-kt}$ [S1]",
    "- Half-life :: $t_{1/2} = \\ln(2)/k_e$ [S2]",
    "1. $V_d$ :: Volume of distribution [s1, S3]",
    "Not a card line",
  ].join("\n"),
};
const cards = cardLines(flashMessage);
assert.equal(cards.length, 3);
assert.match(cards[0].title, /Clearance.*\$CL = k_e V_d\$/);
assert.match(cards[0].body, /C = C_0 e\^\{-kt\}/);
assert.match(cards[1].body, /t_\{1\/2\}/);
assert.equal(cards[2].title, "$V_d$");
assert.deepEqual(
  [...citationIdsInText("**Term** [S1] and [s4, S2] and [S1]")].sort(),
  ["S1", "S2", "S4"],
);
const citations: NonNullable<Message["citations"]> = [
  { id: "S1", label: "PK Lecture 1", href: "/api/finals/pk/file/pk-1" },
  { id: "S2", label: "PK Lecture 2", href: "/api/finals/pk/file/pk-2" },
  { id: "S3", label: "PK Lecture 3", href: "/api/finals/pk/file/pk-3" },
];
assert.deepEqual(
  cardCitationSources(cards[0], citations),
  [{ id: "S1", label: "PK Lecture 1", href: "/api/finals/pk/file/pk-1" }],
);
assert.deepEqual(
  cardCitationSources(cards[1], citations),
  [{ id: "S2", label: "PK Lecture 2", href: "/api/finals/pk/file/pk-2" }],
);
assert.deepEqual(
  cardCitationSources(cards[2], citations),
  [
    { id: "S1", label: "PK Lecture 1", href: "/api/finals/pk/file/pk-1" },
    { id: "S3", label: "PK Lecture 3", href: "/api/finals/pk/file/pk-3" },
  ],
  "case-insensitive combined markers include both matching sources",
);
assert.deepEqual(cardCitationSources(cards[0], undefined), undefined);

// Semicolon-delimited and range citations expand and preserve bounded excerpts.
assert.deepEqual(
  [...citationIdsInText("See [S1; S2] and [S3-S5] plus [S6–S7] and [5-10 mg]")].sort(),
  ["S1", "S2", "S3", "S4", "S5", "S6", "S7"],
  "citationIdsInText expands semicolon-delimited and hyphen/en-dash range markers while ignoring non-citation brackets",
);
const excerptCitations: NonNullable<Message["citations"]> = [
  {
    id: "S1",
    label: "PK Lecture 1 · p. 2",
    href: "/api/finals/pk/file/pk-1#page=2",
    excerpt: "  Clearance equals ke times Vd.  ",
  },
  {
    id: "S2",
    label: "PK Lecture 2 · p. 4",
    href: "/api/finals/pk/file/pk-2#page=4",
    excerpt: "Half-life is 0.693 divided by ke.",
  },
  {
    id: "S3",
    label: "PK Lecture 3 · p. 6",
    href: "/api/finals/pk/file/pk-3#page=6",
    excerpt: "z".repeat(1200),
  },
];
assert.deepEqual(
  cardCitationSources(
    {
      title: "Clearance and half-life [S1; S2]",
      body: "Full derivation in [S1-S3].",
    },
    excerptCitations,
  ),
  [
    {
      id: "S1",
      label: "PK Lecture 1 · p. 2",
      href: "/api/finals/pk/file/pk-1#page=2",
      excerpt: "Clearance equals ke times Vd.",
    },
    {
      id: "S2",
      label: "PK Lecture 2 · p. 4",
      href: "/api/finals/pk/file/pk-2#page=4",
      excerpt: "Half-life is 0.693 divided by ke.",
    },
    {
      id: "S3",
      label: "PK Lecture 3 · p. 6",
      href: "/api/finals/pk/file/pk-3#page=6",
      excerpt: "z".repeat(1000),
    },
  ],
  "cardCitationSources expands semicolon/range markers and preserves trimmed bounded excerpts",
);

// 5b. Ordered flashcard segment parsing preserves prose, skips fenced code blocks and tables.
assert.deepEqual(
  parseFlashcardSegments(
    [
      "## Renal Clearance Review",
      "",
      "Focus on these high-yield relationships before exam day:",
      "",
      "Clearance :: $CL = k_e V_d$ [S1]",
      "",
      "Half-life :: $t_{1/2} = \\ln(2)/k_e$ [S2]",
      "",
      "### Clinical caveat",
      "Adjust dosing intervals when $CrCl < 30\\text{ mL/min}$.",
      "",
      "- Loading dose :: $D_L = C_{ss} \\cdot V_d$ [S3]",
    ].join("\n"),
  ),
  [
    {
      kind: "markdown",
      text: "## Renal Clearance Review\n\nFocus on these high-yield relationships before exam day:",
    },
    {
      kind: "cards",
      cards: [
        { title: "Clearance", body: "$CL = k_e V_d$ [S1]" },
        { title: "Half-life", body: "$t_{1/2} = \\ln(2)/k_e$ [S2]" },
      ],
    },
    {
      kind: "markdown",
      text: "### Clinical caveat\nAdjust dosing intervals when $CrCl < 30\\text{ mL/min}$.",
    },
    {
      kind: "cards",
      cards: [{ title: "Loading dose", body: "$D_L = C_{ss} \\cdot V_d$ [S3]" }],
    },
  ],
  "mixed prose and cards preserve document order and strip blank-only markdown segments between cards",
);

const fencedCodeMessage: Message = {
  id: "m-fence",
  role: "assistant",
  text: [
    "Use C++ scope resolution or pseudo-syntax like this:",
    "```cpp",
    "std::cout :: not a flashcard",
    "```",
    "~~~text",
    "tilde fence :: also not a flashcard",
    "~~~",
  ].join("\n"),
};
assert.equal(
  cardLines(fencedCodeMessage).length,
  0,
  "fenced code blocks with :: do not trigger flashcard extraction",
);
assert.deepEqual(parseFlashcardSegments(fencedCodeMessage.text), [
  { kind: "markdown", text: fencedCodeMessage.text },
]);

const unclosedFenceMessage: Message = {
  id: "m-unclosed-fence",
  role: "assistant",
  text: [
    "Intro card :: Real answer",
    "",
    "```python",
    "unclosed :: stays in markdown",
    "another :: also stays in markdown",
  ].join("\n"),
};
assert.deepEqual(cardLines(unclosedFenceMessage), [
  { title: "Intro card", body: "Real answer" },
]);
assert.deepEqual(parseFlashcardSegments(unclosedFenceMessage.text), [
  { kind: "cards", cards: [{ title: "Intro card", body: "Real answer" }] },
  {
    kind: "markdown",
    text: "```python\nunclosed :: stays in markdown\nanother :: also stays in markdown",
  },
]);

const tableMessage: Message = {
  id: "m-table",
  role: "assistant",
  text: [
    "| Operator | Meaning |",
    "| --- | --- |",
    "| `a :: b` | Namespace :: separator |",
    "  | indented | row :: value |",
  ].join("\n"),
};
assert.equal(
  cardLines(tableMessage).length,
  0,
  "markdown table rows starting with | do not trigger flashcard extraction",
);
assert.deepEqual(parseFlashcardSegments(tableMessage.text), [
  { kind: "markdown", text: tableMessage.text },
]);

const pureFlashcardsText = [
  "Q1 :: Answer 1 [S1]",
  "",
  "Q2 :: Answer 2 [S2]",
  "",
  "",
  "Q3 :: Answer 3 [S3]",
].join("\n");
assert.deepEqual(
  parseFlashcardSegments(pureFlashcardsText),
  [
    {
      kind: "cards",
      cards: [
        { title: "Q1", body: "Answer 1 [S1]" },
        { title: "Q2", body: "Answer 2 [S2]" },
        { title: "Q3", body: "Answer 3 [S3]" },
      ],
    },
  ],
  "pure flashcard messages collapse into a single stacked cards segment without blank gaps",
);

// 6. Static ordering/invariant guards for ChatDesk and ChatMarkdown.
const desk = read("components/chat/ChatDesk.tsx");
const composer = read("components/chat/ChatComposer.tsx");
const markdown = read("components/chat/ChatMarkdown.tsx");
const messageList = read("components/chat/ChatMessageList.tsx");
const studyOptions = read("components/chat/StudyOptions.tsx");
const studyCss = read("components/chat/StudyOptions.module.css");
const pkg = JSON.parse(read("package.json")) as {
  scripts: Record<string, string>;
};

// Flashcard layout/CSS invariants.
assert.doesNotMatch(
  studyCss,
  /\.saved\s*>\s*div\s*\{/,
  "broad .saved > div rule must not override .cardList layout",
);
assert.match(
  studyCss,
  /\.cardList\s*\{[^}]*display:\s*block;[^}]*width:\s*100%;/,
  ".cardList stays a full-width stacked block container",
);
assert.match(
  studyOptions,
  /parseFlashcardSegments\(m\.text\)/,
  "SaveResponse parses ordered markdown and flashcard segments",
);
assert.match(
  studyOptions,
  /segment\.kind === "markdown"[\s\S]*?<ChatMarkdown[\s\S]*?text=\{segment\.text\}[\s\S]*?citations=\{m\.citations\}[\s\S]*?highlight[\s\S]*?className="chat-markdown"/,
  "SaveResponse renders non-card markdown segments via ChatMarkdown with citations and highlight",
);
assert.match(
  studyOptions,
  /defaultOpen=\{segmentIndex === firstCardSegmentIndex && i === 0\}/,
  "SaveResponse opens only the first flashcard in the message by default",
);
assert.match(studyCss, /\.saved\s*\{[^}]*flex-direction:\s*column;/);
assert.match(studyCss, /\.tools,\s*\.actions\s*\{[^}]*display:\s*flex;/);
assert.match(studyCss, /\.modeGroup\s*\{/);
assert.match(studyCss, /\.modeLabel\s*\{/);
assert.match(studyCss, /\.ocrLabel\s*\{/);
assert.match(
  studyCss,
  /@media \(max-width: 767px\)\s*\{[^}]*\.tools select,[^}]*\.ocrLabel\s*\{[^}]*min-height:\s*44px;/,
  "mobile 44px targets remain",
);
const verifyRunner = read("scripts/run-verify.mjs");
assert.match(
  pkg.scripts["verify:ai-exam"],
  /node scripts\/run-verify\.mjs/,
  "verify:ai-exam runs scripts/run-verify.mjs",
);
assert.match(
  verifyRunner,
  /verify:chat-ui[\s\S]*scripts\/verify-chat-streaming-ui\.ts/,
  "verify:ai-exam runs verify:chat-ui",
);
assert.match(
  verifyRunner,
  /verify:chat-runs[\s\S]*scripts\/verify-chat-run-idempotency\.ts/,
);
assert.match(
  verifyRunner,
  /verify:citation-drawer[\s\S]*scripts\/verify-citation-drawer\.ts/,
);
assert.match(
  verifyRunner,
  /verify:guest-practice[\s\S]*scripts\/verify-guest-practice\.ts/,
);
assert.match(
  verifyRunner,
  /verify:provider-transport[\s\S]*scripts\/verify-provider-transport\.ts/,
);
for (const studyScript of [
  "verify-pk-finals.ts",
  "verify-public-health.ts",
  "verify-guest-merge.ts",
  "verify-guest-review-remap.ts",
  "verify-question-report-polling.ts",
  "verify-guest-step-store.ts",
  "verify-chat-upload-deletion.ts",
  "verify-study-sync.ts",
  "verify-quiz-eligibility.ts",
]) {
  assert.ok(
    verifyRunner.includes(`scripts/${studyScript}`),
    `verify:ai-exam runs ${studyScript} from verify:study`,
  );
}
assert.match(
  verifyRunner,
  /--max-warnings=0/,
  "verify:ai-exam enforces zero ESLint warnings",
);
assert.match(
  verifyRunner,
  /VERIFY_CHECK_TIMEOUT_MS/,
  "verify:ai-exam exposes a per-check timeout override",
);

assert.match(desk, /deltaBufferRef\.current \+= d\.text;\s*scheduleStreamFlush\(\);/);
assert.match(desk, /summaryBufferRef\.current \+= d\.text;\s*else reasoningBufferRef\.current \+= d\.text;\s*scheduleStreamFlush\(\);/);
assert.match(desk, /setStatus\(\(s\) => \(s \? "" : s\)\);/);
const citationsIndex = desk.indexOf('if (event === "citations")');
assert.ok(citationsIndex > 0);
const citationsFlush = desk.indexOf("flushStreamBuffers();", citationsIndex);
const citationsWrite = desk.indexOf("d.citations", citationsIndex);
assert.ok(citationsFlush > citationsIndex && citationsFlush < citationsWrite, "citations flush before hydration");
const errorDoneFlush = desk.indexOf('if (event === "error" || event === "done")');
assert.ok(errorDoneFlush > 0);
assert.ok(
  desk.indexOf("flushStreamBuffers();", errorDoneFlush) > errorDoneFlush,
  "synchronous flush before error/done events",
);
assert.match(desk, /const completed = d\.message as Message;\s*setMessages\(\(m\) =>\s*mergeFinalizedMessage\(m, completed, secs\)/);
assert.match(desk, /if \(shouldPollQuizEligibility\(completed\)\) \{\s*void pollQuizEligibility\(threadId, completed\.id\);/);
assert.match(
  desk,
  /"\/threads\/" \+ threadId \+ "\/messages\/" \+ messageId/,
  "background quiz eligibility polling uses the lightweight message check",
);
assert.match(desk, /applyQuizEligibility\(list, messageId, true\)/);
assert.match(desk, /mergeFinalizedMessage/);
assert.match(desk, /patchThreadAfterDirect/);
assert.match(desk, /upsertBranches/);
assert.match(desk, /const isEdit = Boolean\(pending\.editing \|\| pending\.extra\.editId\);/);
assert.match(desk, /let compacted = false;/);
assert.match(desk, /const localReconcile = \(\) =>\s*shouldReconcileDirectLocally\(/);
assert.match(desk, /if \(isCompactionStatus\(d\.text\)\) compacted = true;/);
assert.match(desk, /if \(localReconcile\(\)\) \{/);
assert.match(desk, /shouldReconcileWithOpen\(\s*localReconcile\(\),/);
assert.match(
  desk,
  /setCheckpoints\(d\.checkpoints \|\| \[\]\)/,
  "thread open refreshes checkpoints",
);
assert.match(
  desk,
  /setOlder\(Boolean\(d\.older\)\)/,
  "thread open refreshes older/truncation state",
);
assert.match(desk, /hasCompacted=\{checkpoints\.length > 0\}/);
assert.match(composer, /props\.hasCompacted/);
assert.match(
  composer,
  /Earlier messages were automatically summarized so you can keep going\./,
  "hasCompacted updates the memory popover copy",
);
assert.match(messageList, /msgCheckpoints\?\.map/);
assert.match(
  messageList,
  /Earlier messages summarized/,
  "refreshed checkpoints render the compaction divider",
);
assert.match(desk, /mergeAttachments/);
assert.match(desk, /cancelAnimationFrame\(streamFrameRef\.current\)/);
assert.match(desk, /activeAssistantIdRef\.current = d\.assistantId/);
assert.match(desk, /const library = useMemo\(/);
assert.match(desk, /ready: deskReady/);
assert.match(desk, /retry: \(\) => deskRef\.current\.retry\(\)/);

const escapeHandler = markdown.indexOf("const onEscape");
const escapeHelper = markdown.indexOf("shouldCaptureCitationEscape", escapeHandler);
const preventDefault = markdown.indexOf("event.preventDefault()", escapeHelper);
const stopPropagation = markdown.indexOf("event.stopPropagation()", escapeHelper);
assert.ok(escapeHandler > 0);
assert.ok(escapeHelper > escapeHandler && preventDefault > escapeHelper && stopPropagation > escapeHelper);
assert.match(markdown, /pointerInsideRef/);
assert.match(markdown, /shouldKeepCitationPopoverOpenOnBlur/);
assert.match(
  markdown,
  /dismissedRef\.current = false;[\s\S]*?closeAll\(\);[\s\S]*?restoringFocusRef\.current = true;[\s\S]*?triggerRef\.current\?\.focus\(\);[\s\S]*?restoringFocusRef\.current = false;/,
  "captured Escape clears dismissal around focus restore",
);
assert.match(
  markdown,
  /!shouldOpenCitationPopoverOnFocus\(\{[\s\S]*?pointerDown: pointerDownRef\.current,[\s\S]*?restoringFocus: restoringFocusRef\.current,/,
  "focus handler allows first Tab-away/back after Escape",
);
assert.doesNotMatch(
  markdown,
  /if \(dismissedRef\.current\) \{\s*dismissedRef\.current = false;\s*return;/,
  "focus handler no longer consumes dismissed state",
);
assert.match(markdown, /remarkGfm/);
assert.match(markdown, /remarkCitationLinks/);
assert.match(markdown, /useMathPlugins\(hasMathSyntax\(text\)\)/);
assert.match(markdown, /useHighlightPlugins\(\s*highlight && hasHighlightableCodeBlock\(text\)/);
assert.doesNotMatch(
  markdown,
  /import\s+["'](?:katex\/dist\/katex\.min\.css|highlight\.js\/styles\/github\.css)["']/,
  "ChatMarkdown must not statically import KaTeX or highlight.js CSS",
);
assert.match(markdown, /formatCitationLabel\(/);
assert.match(
  markdown,
  /import\s*\{\s*StatusAnnouncer\s*\}\s*from\s*["']@\/components\/ui\/status-announcer["']/,
  "ChatMarkdown imports StatusAnnouncer",
);
const copyableBlockStart = markdown.indexOf("function CopyableCodeBlock");
const copyableBlockEnd = markdown.indexOf("function extractText", copyableBlockStart);
assert.ok(copyableBlockStart > 0 && copyableBlockEnd > copyableBlockStart);
const copyableBlock = markdown.slice(copyableBlockStart, copyableBlockEnd);
assert.match(
  copyableBlock,
  /<StatusAnnouncer\s+srOnly\b/,
  "CopyableCodeBlock renders StatusAnnouncer srOnly",
);
assert.match(
  copyableBlock,
  /navigator\.clipboard\?\.writeText/,
  "CopyableCodeBlock guards navigator.clipboard.writeText availability",
);
assert.match(
  copyableBlock,
  /try\s*\{[\s\S]*?await\s+navigator\.clipboard\.writeText\([\s\S]*?\}\s*catch\s*\{/,
  "CopyableCodeBlock awaits clipboard write and catches failures",
);
assert.match(
  copyableBlock,
  /Code copied/,
  "CopyableCodeBlock announces copy success",
);
assert.match(
  copyableBlock,
  /Couldn't copy code/,
  "CopyableCodeBlock announces copy failure",
);
assert.match(
  copyableBlock,
  /window\.clearTimeout\(timerRef\.current\)/,
  "CopyableCodeBlock clears reset timer on repeat clicks and unmount",
);
assert.match(
  copyableBlock,
  /useEffect\(\(\) => \{\s*mountedRef\.current = true;/,
  "CopyableCodeBlock restores mountedRef in StrictMode effect setup",
);
const copyButtonStart = messageList.indexOf("function CopyButton");
const copyButtonEnd = messageList.indexOf("function BranchSwitcher", copyButtonStart);
assert.ok(copyButtonStart > 0 && copyButtonEnd > copyButtonStart);
const copyButton = messageList.slice(copyButtonStart, copyButtonEnd);
assert.match(
  copyButton,
  /useEffect\(\(\) => \{\s*mountedRef\.current = true;/,
  "CopyButton restores mountedRef in StrictMode effect setup",
);
assert.match(copyButton, /Copy failed/, "CopyButton shows clipboard failure feedback");

const chatDialogs = read("components/chat/ChatDialogs.tsx");
const skillsStart = chatDialogs.indexOf("export const SkillsDialog = memo(function SkillsDialog");
const skillsEnd = chatDialogs.indexOf("export const SourcesDialog = memo(function SourcesDialog", skillsStart);
assert.ok(skillsStart > 0 && skillsEnd > skillsStart);
const skillsDialog = chatDialogs.slice(skillsStart, skillsEnd);
assert.match(skillsDialog, /value=\{name\}\s+disabled=\{saving\}/);
assert.match(skillsDialog, /value=\{slug\}\s+disabled=\{saving\}/);
assert.match(skillsDialog, /value=\{description\}\s+disabled=\{saving\}/);
assert.match(skillsDialog, /value=\{instructions\}\s+disabled=\{saving\}/);
assert.match(
  skillsDialog,
  /<NativeModalDialog[\s\S]*?open=\{open\}[\s\S]*?title="Skills"[\s\S]*?locked=\{saving\}/,
  "SkillsDialog locks the modal while saving",
);

const filesStart = chatDialogs.indexOf("export const FilesDialog = memo(function FilesDialog");
const filesEnd = chatDialogs.indexOf("export const SummaryDialog = memo(function SummaryDialog", filesStart);
assert.ok(filesStart > 0 && filesEnd > filesStart);
const filesDialog = chatDialogs.slice(filesStart, filesEnd);
assert.match(
  filesDialog,
  /retryingIdsRef = useRef<Set<string>>\(new Set\(\)\)/,
  "FilesDialog tracks pending retries in a ref for same-tick clicks",
);
assert.match(
  filesDialog,
  /if \(retryingIdsRef\.current\.has\(attachment\.id\)\) return;[\s\S]*?retryingIdsRef\.current\.add\(attachment\.id\)/,
  "FilesDialog claims the ref lock before awaiting onRetryExtraction",
);
assert.match(messageList, /memo\(function ChatMessageTurn/);
assert.match(messageList, /const handleOpenCitation = useCallback/);
assert.match(messageList, /const checkpointsByMessage = useMemo/);
assert.match(studyOptions, /<ChatMarkdown text=\{title\} citations=\{citations\} inline \/>/);
assert.match(studyOptions, /cardCitationSources\(c,\s*m\.citations\)/);

// 7. Signed-in auth header detection, safe JSON parsing, and 401 sign-in recovery.
async function verifyAuthAndResponseParsing() {
  assert.equal(
    expectsSignedInChat(
      new Request("https://app.local/api/finals/pk/tutor-chat/threads", {
        headers: { [CHAT_AUTH_HEADER]: CHAT_AUTH_SIGNED_IN },
      }),
    ),
    true,
  );
  assert.equal(
    expectsSignedInChat(
      new Request("https://app.local/api/finals/pk/tutor-chat/threads", {
        headers: { "x-chat-auth": " SIGNED-IN " },
      }),
    ),
    true,
  );
  assert.equal(
    expectsSignedInChat(
      new Request("https://app.local/api/finals/pk/tutor-chat/threads"),
    ),
    false,
  );

  // 204 No Content returns empty object without parsing JSON.
  assert.deepEqual(
    await parseChatResponse(new Response(null, { status: 204 })),
    {},
  );

  // Valid JSON 200 returns parsed payload.
  assert.deepEqual(
    await parseChatResponse(
      new Response(JSON.stringify({ threads: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
    { threads: [] },
  );

  // 401 JSON produces ChatRequestError with authExpired=true.
  await assert.rejects(
    () =>
      parseChatResponse(
        new Response(
          JSON.stringify({ error: "Your session expired. Sign in to continue." }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
      ),
    (err: unknown) => {
      assert.ok(err instanceof ChatRequestError);
      assert.equal(err.status, 401);
      assert.equal(isAuthExpiredError(err), true);
      assert.match(err.message, /session expired/i);
      return true;
    },
  );

  // 502 and 503 HTML gateway responses never throw SyntaxError.
  for (const status of [502, 503]) {
    await assert.rejects(
      () =>
        parseChatResponse(
          new Response("<html><body><h1>502 Bad Gateway</h1></body></html>", {
            status,
            headers: { "Content-Type": "text/html" },
          }),
        ),
      (err: unknown) => {
        assert.ok(err instanceof ChatRequestError);
        assert.notEqual((err as Error).name, "SyntaxError");
        assert.equal(err.status, status);
        assert.equal(isAuthExpiredError(err), false);
        assert.match(err.message, new RegExp(`temporarily unavailable \\(${status}\\)`));
        return true;
      },
    );
  }

  // Non-JSON 200 response produces readable error instead of SyntaxError.
  await assert.rejects(
    () =>
      parseChatResponse(
        new Response("<html>unexpected proxy page</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      ),
    (err: unknown) => {
      assert.ok(err instanceof ChatRequestError);
      assert.notEqual((err as Error).name, "SyntaxError");
      assert.match(err.message, /unreadable response/i);
      return true;
    },
  );

  // Streaming error helper preserves 401 status and guards HTML bodies.
  const stream401 = await chatErrorFromResponse(
    new Response(JSON.stringify({ error: "Your session expired. Sign in to continue." }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    }),
    "Could not start response",
  );
  assert.equal(stream401.status, 401);
  assert.equal(isAuthExpiredError(stream401), true);

  const stream503 = await chatErrorFromResponse(
    new Response("<html>503 Service Unavailable</html>", {
      status: 503,
      headers: { "Content-Type": "text/html" },
    }),
    "Could not start response",
  );
  assert.equal(stream503.status, 503);
  assert.equal(isAuthExpiredError(stream503), false);
  assert.match(stream503.message, /temporarily unavailable \(503\)/);
}

await verifyAuthAndResponseParsing();

const tutorRoute = read("app/api/finals/[course]/tutor-chat/[...path]/route.ts");
const chatAccess = read("lib/chat/access.ts");
assert.match(tutorRoute, /if \(!account && expectsSignedInChat\(request\)\)/);
assert.ok(
  tutorRoute.indexOf("expectsSignedInChat(request)") <
    tutorRoute.indexOf("guestSession(request)"),
  "tutor-chat checks signed-in header before falling back to guestSession",
);
assert.match(chatAccess, /config\.FINALS_PRIVATE_CHAT === "true" && expectsSignedInChat\(request\)/);
assert.match(desk, /CHAT_AUTH_HEADER/);
assert.match(desk, /parseChatResponse\(r\)/);
assert.match(desk, /chatErrorFromResponse\(r,/);
assert.match(desk, /markSessionExpired/);
assert.match(desk, /signInHref=\{errorState\?\.authExpired \? signInHref : undefined\}/);
assert.match(composer, /props\.signInHref \?/);
assert.match(composer, /chat-error-signin/);

// 7b. Tutor study sync banner, guarded follow-ups, and unified citations.
assert.deepEqual(classifyStudySyncStatus(""), {
  visible: false,
  retryable: false,
  tone: "idle",
});
assert.deepEqual(classifyStudySyncStatus("Loading…"), {
  visible: false,
  retryable: false,
  tone: "idle",
});
assert.deepEqual(classifyStudySyncStatus("Synced"), {
  visible: false,
  retryable: false,
  tone: "idle",
});
assert.deepEqual(classifyStudySyncStatus("Saved on this device"), {
  visible: false,
  retryable: false,
  tone: "idle",
});
assert.deepEqual(classifyStudySyncStatus("Saving…"), {
  visible: true,
  retryable: false,
  tone: "active",
});
assert.deepEqual(
  classifyStudySyncStatus("Still loading. Your changes will save when ready."),
  {
    visible: true,
    retryable: false,
    tone: "active",
  },
);
assert.deepEqual(classifyStudySyncStatus("Saved locally · retry when online"), {
  visible: true,
  retryable: true,
  tone: "caution",
});
assert.deepEqual(
  classifyStudySyncStatus("Could not save. Check device storage."),
  {
    visible: true,
    retryable: false,
    tone: "error",
  },
  "local IndexedDB save failures do not offer Retry sync",
);
assert.deepEqual(
  classifyStudySyncStatus("Study storage unavailable. Reload to retry."),
  {
    visible: true,
    retryable: false,
    tone: "error",
  },
  "unavailable device storage tells the student to reload rather than Retry sync",
);

assert.equal(
  resolveFollowUpAction("", "Show me a worked example using the same concept."),
  "insert",
);
assert.equal(
  resolveFollowUpAction("   ", "Show me a worked example using the same concept."),
  "insert",
);
assert.equal(
  resolveFollowUpAction(
    "Show me a worked example using the same concept.",
    "Show me a worked example using the same concept.",
  ),
  "insert",
);
assert.equal(
  resolveFollowUpAction(
    "My unsent pharmacology question",
    "Show me a worked example using the same concept.",
  ),
  "confirm",
);

assert.doesNotMatch(
  studyOptions,
  /library\.status/,
  "SaveResponse must not repeat course-level library.status under each assistant turn",
);
assert.doesNotMatch(
  studyOptions,
  /target="_blank"/,
  "SaveResponse must not render duplicate target=_blank cited passages",
);
assert.match(
  studyOptions,
  /!m\.citations\?\.length&&!m\.quiz&&library/,
  "SaveResponse keeps no-passage verification notice when an answer has no citations",
);
assert.match(
  desk,
  /chat-study-sync-banner[\s\S]*?role="status"[\s\S]*?onClick=\{desk\.retry\}[\s\S]*?Retry sync/,
  "ChatDesk renders a single polite study sync status banner with Retry sync wired to desk.retry",
);
assert.doesNotMatch(
  desk,
  /onFollow(?::\s*|=\s*\{)\(prompt\) => \{[\s\S]*?setPreferences\(initialPreferences\(\)\)/,
  "onFollow preserves the student's current study preferences",
);
assert.match(
  desk,
  /onFollow(?::\s*|=\s*\{)\(prompt\) => \{[\s\S]*?resolveFollowUpAction\(text, prompt\)[\s\S]*?setFocusSignal\(\(n\) => n \+ 1\)/,
  "onFollow guards unsent drafts and focuses the composer",
);
assert.match(
  desk,
  /onFollow(?::\s*|=\s*\{)\(prompt\) => \{[\s\S]*?applySuggestedPromptDraft\([\s\S]*?setEditing\(next\.editing\)[\s\S]*?setEditStash\(next\.editStash\)[\s\S]*?setStudyContext\(next\.studyContext\)/,
  "onFollow clears edit mode via applySuggestedPromptDraft",
);
assert.match(
  desk,
  /onStarterClick(?::\s*|=\s*\{)\(prompt\) => \{[\s\S]*?resolveFollowUpAction\(text, prompt\)\s*===\s*"confirm"[\s\S]*?setPendingFollowPrompt\(prompt\)[\s\S]*?applySuggestedPromptDraft\([\s\S]*?setEditing\(next\.editing\)[\s\S]*?setEditStash\(next\.editStash\)[\s\S]*?setFocusSignal\(\(n\) => n \+ 1\)/,
  "onStarterClick guards unsent drafts and clears edit mode via applySuggestedPromptDraft",
);
assert.match(
  desk,
  /className="chat-follow-confirm"[\s\S]*?editing \?[\s\S]*?applySuggestedPromptDraft\([\s\S]*?setEditing\(next\.editing\)[\s\S]*?setEditStash\(next\.editStash\)[\s\S]*?Replace draft/,
  "follow-up confirmation bar shows edit-aware copy and clears edit mode when replacing draft",
);
const citationTriggerStart = messageList.indexOf("function CitationTrigger");
const citationTriggerEnd = messageList.indexOf("type TurnProps", citationTriggerStart);
assert.ok(citationTriggerStart > 0 && citationTriggerEnd > citationTriggerStart);
const citationTriggerSource = messageList.slice(
  citationTriggerStart,
  citationTriggerEnd,
);
assert.match(
  citationTriggerSource,
  /parseCoursePdfHref\(c\.href\)[\s\S]*?if \(parsedPdf\)[\s\S]*?onOpenCitation\([\s\S]*?highlightQuery: extractHighlightQuery\(c\.excerpt\)/,
  "CitationTrigger routes course PDFs through CitationDrawer with an excerpt-derived highlightQuery",
);
assert.match(
  messageList,
  /const displayedCitations = useMemo\([\s\S]*?filterReferencedCitationsIncremental\(m\.id, m\.text, m\.citations\)/,
  "streaming citations preserve referenced-citation filtering via incremental delta scanning",
);
const citationGroupStart = messageList.indexOf('<div className="chat-citations"');
const citationGroupEnd = messageList.indexOf("{m.quiz &&", citationGroupStart);
assert.ok(citationGroupStart > 0 && citationGroupEnd > citationGroupStart);
const citationGroupSource = messageList.slice(
  citationGroupStart,
  citationGroupEnd,
);
assert.doesNotMatch(
  citationGroupSource,
  /m\.citations/,
  "citation pills and passages render displayedCitations, not raw m.citations",
);
assert.match(
  citationGroupSource,
  /chat-citation-pills[\s\S]*?<CitationTrigger[\s\S]*?className="chat-citation-pill"[\s\S]*?onOpenCitation=\{onOpenCitation\}/,
  "citation pills render via shared CitationTrigger wired to onOpenCitation",
);
assert.match(
  citationGroupSource,
  /displayedCitations\.some\(\(c\) => c\.excerpt\)[\s\S]*?displayedCitations[\s\S]*?filter\(\(c\) => c\.excerpt\)/,
  "passages are filtered from displayedCitations with excerpts",
);
assert.match(
  citationGroupSource,
  /chat-citation-passages[\s\S]*?Inspect cited passages[\s\S]*?<CitationTrigger[\s\S]*?className="chat-citation-passage-link"[\s\S]*?showIdPrefix[\s\S]*?onOpenCitation=\{onOpenCitation\}/,
  "ChatMessageList unifies cited passages inside div.chat-citations via shared CitationTrigger",
);
assert.equal(
  extractHighlightQuery("“Verbatim excerpt 1”"),
  "Verbatim excerpt 1",
  "excerpt quote punctuation is stripped for page-text highlighting",
);
assert.equal(
  extractHighlightQuery("   "),
  undefined,
  "blank excerpts do not produce highlight queries",
);

// 7c. Standalone /chat?thread=<id> forwarding, opening, draft recovery, and sign-in returnTo.
assert.equal(sanitizeThreadId("thread_123-abc"), "thread_123-abc");
assert.equal(sanitizeThreadId("../other"), undefined);
assert.equal(sanitizeThreadId("a".repeat(101)), undefined);
assert.equal(sanitizeThreadId(["thread-1"]), undefined);
assert.equal(sanitizeThreadId(undefined), undefined);
assert.equal(
  resolveInitialThreadId({ initialThread: "standalone-thread" }),
  "standalone-thread",
  "standalone /chat?thread accepts a valid initial thread id",
);
assert.equal(
  resolveInitialThreadId({ tutorThread: "tutor-thread", initialThread: "standalone-thread" }),
  "tutor-thread",
  "embedded tutor thread wins over a standalone prop",
);
assert.equal(
  resolveInitialThreadId({ tutorThread: "../bad", initialThread: "standalone-thread" }),
  "standalone-thread",
  "invalid tutor thread falls back to a valid initial thread",
);

const chatPage = read("app/chat/page.tsx");
assert.match(
  chatPage,
  /searchParams:\s*Promise<Record<string, string \| string\[\] \| undefined>>/,
  "standalone /chat page reads Next searchParams",
);
assert.match(chatPage, /await searchParams/);
assert.match(chatPage, /sanitizeThreadId\(search\.thread\)/);
assert.match(
  chatPage,
  /<ChatDesk[\s\S]*?initialThread=\{initialThread\}/,
  "standalone /chat page forwards the validated thread id to ChatDesk",
);

const initialOpenStart = desk.indexOf("if (!draftsReady || !initialThreadId) return;");
const initialOpenEnd = desk.indexOf("}, [draftsReady, initialThreadId]);", initialOpenStart);
assert.ok(initialOpenStart > 0 && initialOpenEnd > initialOpenStart);
const initialOpenBody = desk.slice(initialOpenStart, initialOpenEnd);
assert.match(
  initialOpenBody,
  /void openSaved\(initialThreadId\)/,
  "ChatDesk opens initialThread after drafts load",
);
assert.match(
  desk,
  /const initialThreadId = resolveInitialThreadId\(\{[\s\S]*?tutorThread: tutor\?\.thread,[\s\S]*?initialThread,[\s\S]*?\}\);/,
  "ChatDesk resolves tutor and standalone initial thread ids",
);

// Draft persistence used by 401 recovery saves the current thread's draft and restores it.
const draftPrefs = initialPreferences();
const sampleDraft: ThreadDraft = {
  text: "Unsent pharmacology draft",
  files: [],
  preferences: draftPrefs,
  studyContext: { label: "Earlier tutor chat", context: "Renal dosing" },
  editing: null,
  skillIds: ["skill-1"],
  sourceIds: [],
  evidenceOnly: false,
  selectedAttachments: ["att-1"],
};
assert.equal(hasDraftContent(sampleDraft), true);
assert.equal(
  hasDraftContent({ ...sampleDraft, text: "   ", studyContext: undefined, skillIds: [], selectedAttachments: [] }),
  false,
  "blank default drafts are not persisted",
);
const draftStorage = new Map<string, string>();
const fakeStorage = {
  getItem: (key: string) => draftStorage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    draftStorage.set(key, value);
  },
  removeItem: (key: string) => {
    draftStorage.delete(key);
  },
};
const draftStorageKey = "p2.chat.drafts.standalone";
const liveDrafts = new Map<string, ThreadDraft>([["thread-1", sampleDraft]]);
persistThreadDrafts(fakeStorage, draftStorageKey, liveDrafts);
const savedRaw = fakeStorage.getItem(draftStorageKey);
assert.ok(savedRaw, "401 recovery writes current draft to sessionStorage");
const restoredDrafts = restoreThreadDrafts(savedRaw);
assert.equal(restoredDrafts.get("thread-1")?.text, "Unsent pharmacology draft");
assert.deepEqual(restoredDrafts.get("thread-1")?.studyContext, {
  label: "Earlier tutor chat",
  context: "Renal dosing",
});
assert.deepEqual(restoredDrafts.get("thread-1")?.skillIds, ["skill-1"]);
assert.deepEqual(restoredDrafts.get("thread-1")?.selectedAttachments, ["att-1"]);
assert.deepEqual(restoredDrafts.get("thread-1")?.files, []);
persistThreadDrafts(fakeStorage, draftStorageKey, new Map());
assert.equal(fakeStorage.getItem(draftStorageKey), null, "clearing drafts removes sessionStorage entry");
assert.equal(restoreThreadDrafts("{not-json").size, 0, "malformed draft storage is ignored");
persistThreadDrafts(
  {
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {
      throw new Error("quota");
    },
  },
  draftStorageKey,
  liveDrafts,
);
const markExpiredStart = desk.indexOf("const markSessionExpired =");
const markExpiredEnd = desk.indexOf("const reportCaughtError", markExpiredStart);
assert.ok(markExpiredStart > 0 && markExpiredEnd > markExpiredStart);
const markExpiredBody = desk.slice(markExpiredStart, markExpiredEnd);
assert.ok(
  markExpiredBody.indexOf("saveCurrentDraftRef.current()") > 0 &&
    markExpiredBody.indexOf("saveCurrentDraftRef.current()") <
      markExpiredBody.indexOf("setSessionExpired(true)"),
  "markSessionExpired saves the current draft before expiring the session",
);
assert.match(
  desk,
  /saveCurrentDraftRef\.current = \(\) => \{\s*saveDraftFor\(draftKey\(currentRef\.current\?\.id\)\);\s*draftDirtyRef\.current = false;\s*\};/,
  "saveCurrentDraftRef persists the latest composer draft for the open thread",
);
assert.match(
  desk,
  /const persistDrafts = \(\) => \{\s*persistThreadDrafts\(sessionStorage, draftStorageKey, draftsRef\.current\);\s*\};/,
  "ChatDesk persists drafts through the tested storage helper",
);

const standaloneReturn = chatSignInReturnTo({ currentThreadId: "thread-abc" });
assert.equal(standaloneReturn, "/chat?thread=thread-abc");
assert.equal(
  chatSignInReturnTo({ initialThreadId: "thread-abc" }),
  "/chat?thread=thread-abc",
  "standalone returnTo preserves initial thread before thread API load",
);
const standaloneSignIn = accountSignInPath(standaloneReturn);
const standaloneSignInUrl = new URL(standaloneSignIn, "https://app.local");
assert.equal(standaloneSignInUrl.pathname, "/signin");
assert.equal(
  standaloneSignInUrl.searchParams.get("return_to"),
  "/chat?thread=thread-abc",
  "standalone sign-in return_to round-trips /chat?thread=<id>",
);
assert.equal(
  chatSignInReturnTo({
    returnTo: "/courses/pk?view=tutor",
    currentThreadId: "tutor-thread",
  }),
  "/courses/pk?view=tutor&thread=tutor-thread",
  "tutor sign-in returnTo preserves the open thread",
);
assert.equal(
  chatSignInReturnTo({
    returnTo: "/courses/pk?view=tutor",
    currentThreadId: "new-thread",
    initialThreadId: "old-thread",
  }),
  "/courses/pk?view=tutor&thread=new-thread",
  "open thread overrides initial thread in sign-in returnTo",
);
assert.equal(
  chatSignInReturnTo({
    returnTo: "/courses/pk?view=tutor",
    initialThreadId: "tutor-thread",
  }),
  "/courses/pk?view=tutor&thread=tutor-thread",
  "tutor sign-in returnTo preserves initial thread after 401 before load",
);
assert.equal(
  chatSignInReturnTo({ returnTo: "/courses/pk?view=tutor" }),
  "/courses/pk?view=tutor",
);
assert.equal(
  chatSignInReturnTo({ currentThreadId: "bad thread" }),
  "/chat",
  "invalid thread ids are not added to sign-in returnTo",
);
for (const unsafe of ["https://evil.example/chat", "//evil.example/chat"]) {
  const safeReturn = chatSignInReturnTo({
    returnTo: unsafe,
    currentThreadId: "thread-abc",
  });
  assert.ok(safeReturn.startsWith("/") && !safeReturn.startsWith("//"));
  assert.doesNotMatch(safeReturn, /evil\.example/);
}
assert.match(
  desk,
  /const signInReturnTo = chatSignInReturnTo\(\{[\s\S]*?currentThreadId: current\?\.id,[\s\S]*?initialThreadId,[\s\S]*?\}\);/,
  "ChatDesk uses tested sign-in returnTo helper with current and initial thread",
);
assert.match(
  desk,
  /const signInHref = accountSignInPath\(signInReturnTo\);/,
);

// 8. Citation normalization, filtering, and early inline linkification.
assert.equal(
  normalizeCitationMarkers("Dose per [S1, S2] and [s3,  S4]."),
  "Dose per [S1][S2] and [s3][S4].",
  "grouped citation markers expand into individual clickable tokens",
);
const candidateSources = [
  { id: "S1", label: "Lecture 1", href: "/api/finals/pk/file/l1#page=2", excerpt: "Verbatim excerpt 1" },
  { id: "S2", label: "Lecture 2", href: "/api/finals/pk/file/l2#page=4", excerpt: "Verbatim excerpt 2" },
  { id: "S3", label: "Lecture 3", href: "/api/finals/pk/file/l3#page=6", excerpt: "Verbatim excerpt 3" },
];
assert.deepEqual(
  filterReferencedCitations("Dosing rule [S1, S3] applies.", candidateSources),
  [candidateSources[0], candidateSources[2]],
  "filterReferencedCitations keeps only referenced sources with verbatim excerpts",
);
assert.deepEqual(
  filterReferencedCitations("No markers yet", candidateSources),
  [],
  "unreferenced candidate sources are excluded",
);
const mdTree = {
  type: "root" as const,
  children: [
    {
      type: "paragraph" as const,
      children: [{ type: "text" as const, value: "See [S1] for trough dosing." }],
    },
  ],
};
remarkCitationLinks(candidateSources)(mdTree);
assert.equal(
  (mdTree.children[0].children[1] as { type: string; url?: string }).type,
  "link",
  "remarkCitationLinks converts [S1] to a link as soon as citations are available",
);
assert.equal(
  (mdTree.children[0].children[1] as { type: string; url?: string }).url,
  "/api/finals/pk/file/l1#page=2",
);

// 8b. Streaming Markdown block splitter unit tests (fences, math, tables, lists).
{
  // Backtick fenced code block with internal blank lines stays intact.
  const backtickDoc = [
    "Intro paragraph.",
    "",
    "```ts",
    "function calc(x: number) {",
    "",
    "  return x * 2;",
    "}",
    "```",
    "",
    "Tail paragraph.",
  ].join("\n");
  const splitBacktick = splitStreamingMarkdownBlocks(backtickDoc);
  assert.deepEqual(splitBacktick.completed, [
    "Intro paragraph.",
    "```ts\nfunction calc(x: number) {\n\n  return x * 2;\n}\n```",
  ]);
  assert.equal(splitBacktick.tail, "Tail paragraph.");

  // Unclosed backtick fence with blank lines remains in tail without splitting.
  const unclosedFence = "Header\n\n```py\ndef f():\n\n    return 1\n\n    # still open";
  const splitUnclosed = splitStreamingMarkdownBlocks(unclosedFence);
  assert.deepEqual(splitUnclosed.completed, ["Header"]);
  assert.equal(
    splitUnclosed.tail,
    "```py\ndef f():\n\n    return 1\n\n    # still open",
  );

  // Tilde fence containing backticks stays intact.
  const tildeDoc = [
    "Before tilde.",
    "",
    "~~~~md",
    "```js",
    "",
    "console.log(1);",
    "```",
    "~~~~",
    "",
    "After tilde.",
  ].join("\n");
  const splitTilde = splitStreamingMarkdownBlocks(tildeDoc);
  assert.deepEqual(splitTilde.completed, [
    "Before tilde.",
    "~~~~md\n```js\n\nconsole.log(1);\n```\n~~~~",
  ]);
  assert.equal(splitTilde.tail, "After tilde.");

  // Multi-line $$ KaTeX block with internal blank lines stays intact; single-line $$ splits normally.
  const mathDoc = [
    "Single-line math:",
    "",
    "$$E = mc^2$$",
    "",
    "$$",
    "CL = k_e \\cdot V_d",
    "",
    "t_{1/2} = \\frac{\\ln 2}{k_e}",
    "$$",
    "",
    "Post-math text.",
  ].join("\n");
  const splitMath = splitStreamingMarkdownBlocks(mathDoc);
  assert.deepEqual(splitMath.completed, [
    "Single-line math:",
    "$$E = mc^2$$",
    "$$\nCL = k_e \\cdot V_d\n\nt_{1/2} = \\frac{\\ln 2}{k_e}\n$$",
  ]);
  assert.equal(splitMath.tail, "Post-math text.");

  // Unclosed $$ math block with blank lines stays in tail.
  const unclosedMath = "Intro\n\n$$\na = 1\n\nb = 2";
  const splitUnclosedMath = splitStreamingMarkdownBlocks(unclosedMath);
  assert.deepEqual(splitUnclosedMath.completed, ["Intro"]);
  assert.equal(splitUnclosedMath.tail, "$$\na = 1\n\nb = 2");

  // GFM table stays intact and commits once followed by blank line + next block.
  const tableDoc = [
    "Summary table:",
    "",
    "| Drug | Route | Half-life |",
    "| --- | --- | --- |",
    "| Vancomycin | IV | 6 h |",
    "| Gentamicin | IV | 2 h |",
    "",
    "Clinical note.",
  ].join("\n");
  const splitTable = splitStreamingMarkdownBlocks(tableDoc);
  assert.deepEqual(splitTable.completed, [
    "Summary table:",
    "| Drug | Route | Half-life |\n| --- | --- | --- |\n| Vancomycin | IV | 6 h |\n| Gentamicin | IV | 2 h |",
  ]);
  assert.equal(splitTable.tail, "Clinical note.");

  // Lists with indented continuation paragraphs stay attached to their item
  // and loose-list sibling items remain part of the same list block.
  const listDoc = [
    "- First item",
    "",
    "  Indented continuation of first item.",
    "",
    "- Second item",
    "",
    "Closing paragraph.",
  ].join("\n");
  const splitList = splitStreamingMarkdownBlocks(listDoc);
  assert.deepEqual(splitList.completed, [
    "- First item\n\n  Indented continuation of first item.\n\n- Second item",
  ]);
  assert.equal(splitList.tail, "Closing paragraph.");

  // Loose ordered lists keep blank-line-separated items in one block.
  const looseOrdered = [
    "1. First point",
    "",
    "2. Second point",
    "",
    "3. Third point",
    "",
    "After list.",
  ].join("\n");
  const splitLooseOrdered = splitStreamingMarkdownBlocks(looseOrdered);
  assert.deepEqual(splitLooseOrdered.completed, [
    "1. First point\n\n2. Second point\n\n3. Third point",
  ]);
  assert.equal(splitLooseOrdered.tail, "After list.");

  // Repeated `1.` numbering stays in one list block while streaming.
  const repeatedOrdered = [
    "1. First",
    "",
    "1. Second",
    "",
    "1. Third",
    "",
    "After list.",
  ].join("\n");
  const splitRepeatedOrdered = splitStreamingMarkdownBlocks(repeatedOrdered);
  assert.deepEqual(splitRepeatedOrdered.completed, [
    "1. First\n\n1. Second\n\n1. Third",
  ]);
  assert.equal(splitRepeatedOrdered.tail, "After list.");

  // Loose unordered lists and multi-paragraph items stay grouped.
  const looseUnordered = [
    "- one",
    "",
    "- two",
    "",
    "- three",
    "",
    "After list.",
  ].join("\n");
  const splitLooseUnordered = splitStreamingMarkdownBlocks(looseUnordered);
  assert.deepEqual(splitLooseUnordered.completed, [
    "- one\n\n- two\n\n- three",
  ]);
  assert.equal(splitLooseUnordered.tail, "After list.");

  const multiParagraphList = [
    "- one",
    "",
    "  more detail",
    "",
    "- two",
    "",
    "After list.",
  ].join("\n");
  const splitMultiParagraphList =
    splitStreamingMarkdownBlocks(multiParagraphList);
  assert.deepEqual(splitMultiParagraphList.completed, [
    "- one\n\n  more detail\n\n- two",
  ]);
  assert.equal(splitMultiParagraphList.tail, "After list.");

  // `$$...$$` with trailing prose/punctuation is a closed single-line math
  // block, not an unclosed multi-line math opener.
  const inlineDollarProse = "$$E = mc^2$$ where m is mass.\n\nNext block.";
  const splitInlineDollarProse =
    splitStreamingMarkdownBlocks(inlineDollarProse);
  assert.deepEqual(splitInlineDollarProse.completed, [
    "$$E = mc^2$$ where m is mass.",
  ]);
  assert.equal(splitInlineDollarProse.tail, "Next block.");
  assert.deepEqual(
    splitStreamingMarkdownBlocks("$$E = mc^2$$.\n\nNext block.").completed,
    ["$$E = mc^2$$."],
  );

  // Indented code blocks with internal blank lines stay intact.
  const indentedCode = "    code1\n\n    code2\n\nnext";
  const splitIndentedCode = splitStreamingMarkdownBlocks(indentedCode);
  assert.deepEqual(splitIndentedCode.completed, [
    "    code1\n\n    code2",
  ]);
  assert.equal(splitIndentedCode.tail, "next");

  // Fenced code nested under list indentation (4+ spaces) stays intact.
  const nestedFence = [
    "- item",
    "",
    "    ```ts",
    "    const a = 1;",
    "",
    "    const b = 2;",
    "    ```",
    "",
    "After.",
  ].join("\n");
  const splitNestedFence = splitStreamingMarkdownBlocks(nestedFence);
  assert.deepEqual(splitNestedFence.completed, [
    "- item\n\n    ```ts\n    const a = 1;\n\n    const b = 2;\n    ```",
  ]);
  assert.equal(splitNestedFence.tail, "After.");
}

// 8c. Incremental citation scanner unit & complexity regression tests.
{
  // Split grouped citation `[S1, S2]` across chunk boundaries.
  const scanKey = "test-stream-split-citation";
  const chunk1 = "Loading dose calculation follows standard guidelines [S1, ";
  const chunk2 = chunk1 + "S2] and trough monitoring [s3].";
  assert.deepEqual(
    filterReferencedCitationsIncremental(scanKey, chunk1, candidateSources),
    [],
    "incomplete grouped citation is not prematurely matched",
  );
  assert.deepEqual(
    filterReferencedCitationsIncremental(scanKey, chunk2, candidateSources),
    candidateSources,
    "grouped citation split across streaming boundary is detected via overlap window",
  );

  // Linear O(N) total scanned characters across 300 streaming frames (not O(F * N)).
  const scanState = createCitationScanState();
  const baseParagraph = "Pharmacokinetic dosing review with steady-state kinetics. ";
  const totalFrames = 300;
  let accumulated = "";
  let totalScannedChars = 0;
  for (let frame = 0; frame < totalFrames; frame += 1) {
    const marker = frame === 150 ? " [S1, S3]" : "";
    accumulated += baseParagraph + marker;
    const { scannedChars } = advanceCitationScan(scanState, accumulated);
    totalScannedChars += scannedChars;
  }
  const quadraticCost = (totalFrames * accumulated.length) / 2;
  assert.ok(
    totalScannedChars <= accumulated.length + totalFrames * CITATION_SCAN_OVERLAP,
    `incremental scanner must stay linear O(N + F*overlap), scanned ${totalScannedChars} chars`,
  );
  assert.ok(
    totalScannedChars < quadraticCost * 0.05,
    `incremental scanner scanned ${totalScannedChars} vs quadratic ${quadraticCost}`,
  );
  assert.deepEqual([...scanState.referencedIds].sort(), ["S1", "S3"]);

  // Reset/replacement falls back cleanly to full scan.
  advanceCitationScan(scanState, "Replaced answer citing only [S2].");
  assert.deepEqual([...scanState.referencedIds], ["S2"]);

  // Empty text clears cached scan state so unrelated reused keys cannot leak IDs.
  {
    const resetKey = "test-stream-empty-reset";
    const resetPrefix = "a".repeat(40);
    const resetSuffix = "b".repeat(140);
    const resetFirst = resetPrefix + "[S1]" + "c".repeat(40) + resetSuffix;
    const resetSecond =
      resetPrefix + "d".repeat(46) + resetSuffix + " [S2]";
    assert.deepEqual(
      filterReferencedCitationsIncremental(
        resetKey,
        resetFirst,
        candidateSources,
      ),
      [candidateSources[0]],
    );
    assert.deepEqual(
      filterReferencedCitationsIncremental(resetKey, "", candidateSources),
      [],
    );
    assert.deepEqual(
      filterReferencedCitationsIncremental(
        resetKey,
        resetSecond,
        candidateSources,
      ),
      [candidateSources[1]],
      "empty text must clear cached citation IDs for that key",
    );
  }

  // Same-length middle replacement must invalidate the incremental cache.
  {
    const replacementKey = "test-stream-same-length-replacement";
    const replacementHead = "h".repeat(40);
    const replacementMid = "m".repeat(40);
    const replacementTail = "t".repeat(140);
    const replacementS1 = replacementHead + "[S1]" + replacementMid + replacementTail;
    const replacementS2 = replacementHead + "[S2]" + replacementMid + replacementTail;
    assert.equal(replacementS1.length, replacementS2.length);
    assert.deepEqual(
      filterReferencedCitationsIncremental(
        replacementKey,
        replacementS1,
        candidateSources,
      ),
      [candidateSources[0]],
    );
    assert.deepEqual(
      filterReferencedCitationsIncremental(
        replacementKey,
        replacementS2,
        candidateSources,
      ),
      [candidateSources[1]],
      "same-length middle replacement must not reuse stale citation IDs",
    );
  }

  // A partial citation marker longer than CITATION_SCAN_OVERLAP must still be
  // included when its closing chunk arrives.
  {
    const longPartialState = createCitationScanState();
    const longPartialBase =
      "Intro text ".repeat(5) + "[S1," + " ".repeat(160);
    advanceCitationScan(longPartialState, longPartialBase);
    assert.deepEqual([...longPartialState.referencedIds], []);
    advanceCitationScan(longPartialState, longPartialBase + "S2]");
    assert.deepEqual(
      [...longPartialState.referencedIds].sort(),
      ["S1", "S2"],
      "partial citation marker beyond the overlap window extends the rescan boundary",
    );
  }

  assert.doesNotMatch(
    messageList,
    /const lastAssistantId = props\.messages\.at\(-1\)\?\.id;/,
    "ChatMessageList must not infer streaming state from the last assistant message",
  );
  assert.match(
    messageList,
    /const isStreamingThis =\s*props\.busy &&\s*m\.role === "assistant" &&\s*m\.id === props\.streamingMessageId;/,
    "ChatMessageList streams only the explicitly tracked streaming message id",
  );
  assert.match(
    desk,
    /const \[streamingAssistantId, setStreamingAssistantId\] = useState<[\s\S]*?>\(null\);/,
    "ChatDesk tracks the active streaming assistant id explicitly",
  );
  assert.match(
    desk,
    /streamingMessageId=\{streamingAssistantId\}/,
    "ChatDesk passes the active streaming assistant id to ChatMessageList",
  );
  assert.match(
    desk,
    /if \(event === "start"\) \{[\s\S]{0,220}setStreamingAssistantId\(d\.assistantId\);/,
    "ChatDesk sets the streaming assistant id on the stream start event",
  );
  assert.match(
    desk,
    /if \(event === "error" \|\| event === "done"\) \{[\s\S]{0,160}setStreamingAssistantId\(null\);/,
    "ChatDesk clears the streaming assistant id on done or error events",
  );
  assert.match(
    desk,
    /setBusy\(false\);\s*setStreamingAssistantId\(null\);\s*setStatus\(""\);/,
    "ChatDesk clears the streaming assistant id on every stream completion or abort",
  );

  // Verify hiddenCheckpoints uses visibleMessageIdKey + Set<string> (not nested .some()).
  assert.match(
    messageList,
    /const visibleMessageIdKey = props\.messages\.map\(\(m\) => m\.id\)\.join\("\\0"\);/,
    "ChatMessageList derives a stable message-ID key independent of streaming text",
  );
  assert.match(
    messageList,
    /const hiddenCheckpoints = useMemo\([\s\S]*?!visibleMessageIds\.has\(c\.messageId\)[\s\S]*?\[props\.checkpoints, visibleMessageIds\]/,
    "hiddenCheckpoints uses Set.has() and depends only on checkpoints and visibleMessageIds",
  );
}

// 9. Stop flushes stream buffers locally without calling open(), and status badges render.
const stopStart = desk.indexOf("const stop = () => {");
const stopEnd = desk.indexOf("const togglePin", stopStart);
assert.ok(stopStart > 0 && stopEnd > stopStart);
const stopBody = desk.slice(stopStart, stopEnd);
assert.match(stopBody, /flushStreamBuffers\(\);/, "stop() flushes buffered frame tokens");
assert.match(stopBody, /status:\s*"cancelled"/, "stop() marks active assistant message cancelled locally");
assert.match(stopBody, /finalizeCitationText\(/, "stop() sanitizes and filters unreferenced citations locally");
assert.match(stopBody, /method:\s*"DELETE"/, "stop() cancels server run in background");
assert.match(
  stopBody,
  /\.finally\(\(\) => \{\s*if \(mountedRef\.current\) void refresh\(\);\s*\}\)/,
  "stop() refreshes sidebar history after DELETE settles when mounted",
);
assert.match(
  stopBody,
  /else if \(threadId && mountedRef\.current\) \{\s*void refresh\(\);\s*\}/,
  "stop() refreshes sidebar history directly when runId is absent",
);
assert.doesNotMatch(stopBody, /\bopen\(/, "stop() must not immediately reload the thread via open()");

// 9b. executeSend inserts newly created threads into sidebar state when search is empty.
const createThreadStart = desk.indexOf('api<CreateThreadResponse>("/threads"');
const createThreadEnd = desk.indexOf("const threadId = pending.threadId;", createThreadStart);
assert.ok(createThreadStart > 0 && createThreadEnd > createThreadStart);
const createThreadBody = desk.slice(createThreadStart, createThreadEnd);
assert.match(
  createThreadBody,
  /if \(!searchRef\.current\.trim\(\)\) \{\s*setThreads\(\(prev\) => upsertThread\(prev, created\)\);\s*\}/,
  "executeSend upserts newly created thread into sidebar state when search filter is empty",
);

// 9c. onCancelEdit restores stashed draft and preserves active filters, skills, and attachments.
const cancelEditStart = desk.indexOf("onCancelEdit: () => {\n");
const cancelEditEnd = desk.indexOf("onRemoveSkill:", cancelEditStart);
assert.ok(cancelEditStart > 0 && cancelEditEnd > cancelEditStart);
const cancelEditBody = desk.slice(cancelEditStart, cancelEditEnd);
assert.match(cancelEditBody, /setPendingFollowPrompt\(null\);/);
assert.match(cancelEditBody, /markDraftEdited\(\);/);
assert.match(cancelEditBody, /cancelEditDraft\(editStash\)/);
assert.match(cancelEditBody, /setEditing\(restored\.editing\);/);
assert.match(cancelEditBody, /setEditStash\(restored\.editStash\);/);
assert.match(cancelEditBody, /setStudyContext\(restored\.studyContext\);/);
assert.match(cancelEditBody, /setText\(restored\.text\);/);
for (const forbidden of [
  "clearDraftFor",
  "setFiles",
  "setSelectedAttachments",
  "setSkillIds",
  "setSourceIds",
  "setEvidenceOnly",
]) {
  assert.ok(
    !cancelEditBody.includes(forbidden),
    `onCancelEdit must not call ${forbidden}`,
  );
}

const finallyEnd = desk.indexOf("useEffect(() => {\n    executeSendRef.current = executeSend;");
const finallyStart = desk.lastIndexOf("} finally {", finallyEnd);
assert.ok(finallyStart > 0 && finallyEnd > finallyStart);
const finallyBody = desk.slice(finallyStart, finallyEnd);
assert.ok(
  finallyBody.indexOf("flushStreamBuffers();") > 0 &&
    finallyBody.indexOf("flushStreamBuffers();") < finallyBody.indexOf('deltaBufferRef.current = ""'),
  "executeSend finally flushes buffered tokens before clearing buffers",
);

assert.match(messageList, /m\.status === "cancelled" \? "Stopped" : "Interrupted"/);
assert.match(messageList, /m\.quizEligible && !m\.quiz && m\.status === "complete"/);

// 9. Lazy ChatMarkdown SSR stubs render the same fallback DOM as the client.
const lazyMarkdown = read("components/chat/LazyChatMarkdown.tsx");
const viteConfig = read("vite.config.ts");
const fallbackModulePath = path.join(
  root,
  "components/chat/ChatMarkdownFallback.tsx",
);
const blockFallbackMarkup = renderToStaticMarkup(
  createElement(ChatMarkdownFallback, {
    text: "Line 1\nLine 2",
    className: "chat-body",
  }),
);
const inlineFallbackMarkup = renderToStaticMarkup(
  createElement(ChatMarkdownFallback, {
    text: "Inline answer",
    inline: true,
    className: "chat-inline",
  }),
);
const quizFallbackMarkup = renderToStaticMarkup(
  createElement(QuizTextFallback, { text: "Quiz prompt" }),
);

assert.equal(
  blockFallbackMarkup,
  '<div class="chat-body" style="white-space:pre-wrap">Line 1\nLine 2</div>',
  "block fallback retains wrapper, class, pre-wrap style, and text",
);
assert.equal(
  inlineFallbackMarkup,
  '<span class="chat-inline">Inline answer</span>',
  "inline fallback retains span wrapper, class, and text",
);
assert.equal(
  quizFallbackMarkup,
  "<span>Quiz prompt</span>",
  "QuizText fallback retains span wrapper and text",
);
assert.match(
  lazyMarkdown,
  /<ChatMarkdownFallback[\s\S]*?text=\{props\.text\}[\s\S]*?inline=\{props\.inline\}[\s\S]*?className=\{props\.className\}/,
  "client ChatMarkdown fallback uses the shared fallback component",
);
assert.match(
  lazyMarkdown,
  /<QuizTextFallback text=\{text\} \/>/,
  "client QuizText fallback uses the shared fallback component",
);
const stubCode = chatMarkdownStubCode(fallbackModulePath);
assert.equal(
  stubCode,
  `export { ChatMarkdownFallback as ChatMarkdown, QuizTextFallback as QuizText } from ${JSON.stringify(fallbackModulePath)};\n`,
  "SSR ChatMarkdown stub re-exports the shared fallback components",
);
assert.match(
  viteConfig,
  /code:\s*chatMarkdownStubCode\(CHAT_MARKDOWN_FALLBACK_MODULE_PATH\)/,
  "virtual ChatMarkdown SSR module uses the shared fallback stub code",
);

// 10. Thread-fetch cancellation guards, loading states, and dialog retry states.
assert.equal(
  isAbortError(new DOMException("Aborted", "AbortError")),
  true,
  "DOMException AbortError is detected",
);
assert.equal(
  isAbortError(Object.assign(new Error("Aborted"), { name: "AbortError" })),
  true,
  "Error with name AbortError is detected",
);
assert.equal(isAbortError(new Error("Network failed")), false);
assert.equal(isAbortError(null), false);

const noop = () => {};
const noopAsync = async () => {};

const skillsLoadingMarkup = renderToStaticMarkup(
  createElement(SkillsDialog, {
    open: true,
    onClose: noop,
    skills: [],
    status: "loading",
    skillIds: [],
    threadSkillIds: [],
    onToggleSkill: noop,
    onToggleThreadSkill: noop,
    onSaveSkill: noopAsync,
    onDeleteSkill: noop,
  }),
);
assert.match(skillsLoadingMarkup, /Loading custom skills…/);
assert.match(skillsLoadingMarkup, /role="status"/);
assert.doesNotMatch(
  skillsLoadingMarkup,
  /No custom skills yet\./,
  "SkillsDialog does not show empty-library copy while loading",
);

const skillsErrorMarkup = renderToStaticMarkup(
  createElement(SkillsDialog, {
    open: true,
    onClose: noop,
    skills: [],
    status: "error",
    error: "Could not reach skills service.",
    onRetry: noop,
    skillIds: [],
    threadSkillIds: [],
    onToggleSkill: noop,
    onToggleThreadSkill: noop,
    onSaveSkill: noopAsync,
    onDeleteSkill: noop,
  }),
);
assert.match(skillsErrorMarkup, /role="alert"/);
assert.match(skillsErrorMarkup, /Could not reach skills service\./);
assert.match(skillsErrorMarkup, />Retry</);
assert.doesNotMatch(
  skillsErrorMarkup,
  /No custom skills yet\./,
  "SkillsDialog does not show empty-library copy on error",
);

const skillsEmptyMarkup = renderToStaticMarkup(
  createElement(SkillsDialog, {
    open: true,
    onClose: noop,
    skills: [],
    status: "ready",
    skillIds: [],
    threadSkillIds: [],
    onToggleSkill: noop,
    onToggleThreadSkill: noop,
    onSaveSkill: noopAsync,
    onDeleteSkill: noop,
  }),
);
assert.match(skillsEmptyMarkup, /No custom skills yet\./);

const sourcesLoadingMarkup = renderToStaticMarkup(
  createElement(SourcesDialog, {
    open: true,
    onClose: noop,
    sources: [],
    status: "loading",
    sourceIds: [],
    evidenceOnly: false,
    onToggleSource: noop,
    onToggleEvidenceOnly: noop,
    onClear: noop,
  }),
);
assert.match(sourcesLoadingMarkup, /Loading course materials…/);
assert.match(sourcesLoadingMarkup, /role="status"/);
assert.doesNotMatch(
  sourcesLoadingMarkup,
  /No course materials available\./,
  "SourcesDialog does not show empty-library copy while loading",
);
assert.doesNotMatch(
  sourcesLoadingMarkup,
  /Select visible/,
  "SourcesDialog hides bulk action bar while loading",
);

const sourcesErrorMarkup = renderToStaticMarkup(
  createElement(SourcesDialog, {
    open: true,
    onClose: noop,
    sources: [],
    status: "error",
    error: "Could not reach course materials.",
    onRetry: noop,
    sourceIds: [],
    evidenceOnly: false,
    onToggleSource: noop,
    onToggleEvidenceOnly: noop,
    onClear: noop,
  }),
);
assert.match(sourcesErrorMarkup, /role="alert"/);
assert.match(sourcesErrorMarkup, /Could not reach course materials\./);
assert.match(sourcesErrorMarkup, />Retry</);
assert.doesNotMatch(
  sourcesErrorMarkup,
  /No course materials available\./,
  "SourcesDialog does not show empty-library copy on error",
);
assert.doesNotMatch(
  sourcesErrorMarkup,
  /Select visible/,
  "SourcesDialog hides bulk action bar on error",
);

const sourcesEmptyMarkup = renderToStaticMarkup(
  createElement(SourcesDialog, {
    open: true,
    onClose: noop,
    sources: [],
    status: "ready",
    sourceIds: [],
    evidenceOnly: false,
    onToggleSource: noop,
    onToggleEvidenceOnly: noop,
    onClear: noop,
  }),
);
assert.match(sourcesEmptyMarkup, /No course materials available\./);
assert.doesNotMatch(
  sourcesEmptyMarkup,
  /Select visible/,
  "SourcesDialog hides bulk action bar when there are no sources",
);

const sampleSources = [
  { id: "src-pk-1", label: "Lecture 1: Clearance", course: "Pharmacokinetics" },
  { id: "src-pk-2", label: "Lecture 2: Half-life", course: "Pharmacokinetics" },
  { id: "src-pda-1", label: "Beta-lactams", course: "PDA II" },
];

const sourcesReadyNoneSelectedMarkup = renderToStaticMarkup(
  createElement(SourcesDialog, {
    open: true,
    onClose: noop,
    sources: sampleSources,
    status: "ready",
    sourceIds: [],
    evidenceOnly: false,
    onToggleSource: noop,
    onSetSourceIds: noop,
    onToggleEvidenceOnly: noop,
    onClear: noop,
  }),
);
assert.match(sourcesReadyNoneSelectedMarkup, /role="toolbar"/);
assert.match(sourcesReadyNoneSelectedMarkup, /0 of 3 visible selected/);
assert.match(
  sourcesReadyNoneSelectedMarkup,
  /<button[^>]*>Select visible<\/button>/,
);
assert.doesNotMatch(
  sourcesReadyNoneSelectedMarkup,
  /<button[^>]*disabled=""[^>]*>Select visible<\/button>/,
  "Select visible is enabled when none are selected",
);
assert.match(
  sourcesReadyNoneSelectedMarkup,
  /<button[^>]*disabled=""[^>]*>Clear visible<\/button>/,
  "Clear visible is disabled when none are selected",
);
assert.match(
  sourcesReadyNoneSelectedMarkup,
  /aria-label="Select all sources in Pharmacokinetics"/,
);
assert.match(
  sourcesReadyNoneSelectedMarkup,
  /aria-label="Clear sources in Pharmacokinetics"/,
);
assert.match(
  sourcesReadyNoneSelectedMarkup,
  /aria-label="Select all sources in PDA II"/,
);
assert.match(
  sourcesReadyNoneSelectedMarkup,
  /aria-label="Clear sources in PDA II"/,
);
assert.equal(
  (sourcesReadyNoneSelectedMarkup.match(/role="status"/g) ?? []).length,
  2,
  "SourcesDialog renders separate polite live regions for filter status and bulk selection",
);

const sourcesReadyPartialMarkup = renderToStaticMarkup(
  createElement(SourcesDialog, {
    open: true,
    onClose: noop,
    sources: sampleSources,
    status: "ready",
    sourceIds: ["src-pda-1"],
    evidenceOnly: true,
    onToggleSource: noop,
    onSetSourceIds: noop,
    onToggleEvidenceOnly: noop,
    onClear: noop,
  }),
);
assert.match(sourcesReadyPartialMarkup, /1 of 3 visible selected/);
assert.doesNotMatch(
  sourcesReadyPartialMarkup,
  /<button[^>]*disabled=""[^>]*>Select visible<\/button>/,
  "Select visible is enabled when partially selected",
);
assert.doesNotMatch(
  sourcesReadyPartialMarkup,
  /<button[^>]*disabled=""[^>]*>Clear visible<\/button>/,
  "Clear visible is enabled when partially selected",
);
assert.match(
  sourcesReadyPartialMarkup,
  /<button[^>]*aria-label="Select all sources in PDA II"[^>]*disabled=""[^>]*>Select all<\/button>/,
  "Course Select all is disabled when all sources in that course are selected",
);
assert.match(
  sourcesReadyPartialMarkup,
  /<button[^>]*aria-label="Clear sources in Pharmacokinetics"[^>]*disabled=""[^>]*>Clear<\/button>/,
  "Course Clear is disabled when no sources in that course are selected",
);

const sourcesReadyAllSelectedMarkup = renderToStaticMarkup(
  createElement(SourcesDialog, {
    open: true,
    onClose: noop,
    sources: sampleSources,
    status: "ready",
    sourceIds: ["src-pk-1", "src-pk-2", "src-pda-1"],
    evidenceOnly: false,
    onToggleSource: noop,
    onSetSourceIds: noop,
    onToggleEvidenceOnly: noop,
    onClear: noop,
  }),
);
assert.match(sourcesReadyAllSelectedMarkup, /3 of 3 visible selected/);
assert.match(
  sourcesReadyAllSelectedMarkup,
  /<button[^>]*disabled=""[^>]*>Select visible<\/button>/,
  "Select visible is disabled when all visible sources are selected",
);
assert.doesNotMatch(
  sourcesReadyAllSelectedMarkup,
  /<button[^>]*disabled=""[^>]*>Clear visible<\/button>/,
  "Clear visible is enabled when all visible sources are selected",
);

const singleCourseSources = [
  { id: "src-pk-1", label: "Lecture 1: Clearance", course: "Pharmacokinetics" },
  { id: "src-pk-2", label: "Lecture 2: Half-life", course: "Pharmacokinetics" },
];

const sourcesSingleCourseMarkup = renderToStaticMarkup(
  createElement(SourcesDialog, {
    courseTitle: "Pharmacokinetics",
    open: true,
    onClose: noop,
    sources: singleCourseSources,
    status: "ready",
    sourceIds: [],
    evidenceOnly: false,
    onToggleSource: noop,
    onSetSourceIds: noop,
    onToggleEvidenceOnly: noop,
    onClear: noop,
  }),
);
assert.match(sourcesSingleCourseMarkup, /role="toolbar"/);
assert.match(sourcesSingleCourseMarkup, /0 of 2 visible selected/);
assert.match(
  sourcesSingleCourseMarkup,
  /<button[^>]*>Select visible<\/button>/,
  "Single-course SourcesDialog keeps top Select visible button",
);
assert.match(
  sourcesSingleCourseMarkup,
  /<button[^>]*disabled=""[^>]*>Clear visible<\/button>/,
  "Single-course SourcesDialog keeps top Clear visible button",
);
assert.match(
  sourcesSingleCourseMarkup,
  /<h3>Pharmacokinetics<\/h3>/,
  "Single-course SourcesDialog keeps course heading",
);
assert.doesNotMatch(
  sourcesSingleCourseMarkup,
  /aria-label="Select all sources in Pharmacokinetics"/,
  "Single-course SourcesDialog hides duplicate per-course Select all button",
);
assert.doesNotMatch(
  sourcesSingleCourseMarkup,
  /aria-label="Clear sources in Pharmacokinetics"/,
  "Single-course SourcesDialog hides duplicate per-course Clear button",
);

// Close-reset behavior in SkillsDialog and SourcesDialog
assert.match(
  skillsDialog,
  /const clearErrorTimer = \(\) => \{[\s\S]*?errorTimerRef\.current !== null[\s\S]*?window\.clearTimeout\(errorTimerRef\.current\)[\s\S]*?errorTimerRef\.current = null;/,
  "SkillsDialog provides a helper that cancels pending error timers",
);
assert.match(
  skillsDialog,
  /const resetEditorFields = \(\) => \{[\s\S]*?setEditing\(null\)[\s\S]*?setName\(""\)[\s\S]*?setSlug\(""\)[\s\S]*?setDescription\(""\)[\s\S]*?setInstructions\(""\)[\s\S]*?setFormError\(""\)[\s\S]*?setInvalidFields\(\{\}\)/,
  "SkillsDialog resets all transient editor fields and validation state",
);
assert.match(
  skillsDialog,
  /const handleClose = \(\) => \{\s*if \(saving\) return;\s*resetEditor\(\);\s*onClose\(\);\s*\};/,
  "SkillsDialog handleClose resets editor state and stays locked while saving",
);
assert.match(
  skillsDialog,
  /<NativeModalDialog[\s\S]*?title="Skills"[\s\S]*?locked=\{saving\}[\s\S]*?onClose=\{handleClose\}/,
  "SkillsDialog passes handleClose to NativeModalDialog",
);
assert.match(
  skillsDialog,
  /if \(prevOpen !== open\) \{\s*setPrevOpen\(open\);\s*if \(!open && !saving\) \{\s*resetEditorFields\(\);\s*\}\s*\}/,
  "SkillsDialog resets transient editor fields when open transitions to false while not saving",
);
assert.match(
  skillsDialog,
  /useEffect\(\(\) => \{\s*if \(!open && !saving && errorTimerRef\.current !== null\) \{[\s\S]*?window\.clearTimeout\(errorTimerRef\.current\);[\s\S]*?errorTimerRef\.current = null;[\s\S]*?\}\s*\}, \[open, saving\]\);/,
  "SkillsDialog clears pending error timer when closed programmatically while not saving",
);

const sourcesStart = chatDialogs.indexOf("export const SourcesDialog = memo(function SourcesDialog");
const sourcesEnd = chatDialogs.indexOf("export function mergeSourceIds", sourcesStart);
assert.ok(sourcesStart > 0 && sourcesEnd > sourcesStart);
const sourcesDialog = chatDialogs.slice(sourcesStart, sourcesEnd);
assert.match(
  sourcesDialog,
  /const handleClose = \(\) => \{\s*setQuery\(""\);\s*setBulkStatus\(""\);\s*onClose\(\);\s*\};/,
  "SourcesDialog handleClose clears query and bulkStatus before closing",
);
assert.match(
  sourcesDialog,
  /if \(prevOpen !== open\) \{\s*setPrevOpen\(open\);\s*if \(!open\) \{\s*setQuery\(""\);\s*setBulkStatus\(""\);\s*\}\s*\}/,
  "SourcesDialog clears query and bulkStatus when closed programmatically",
);
assert.match(
  sourcesDialog,
  /\{grouped\.length > 1 && \(\s*<div className="chat-source-bulk-actions">/,
  "SourcesDialog gates per-course bulk actions on grouped.length > 1",
);

// Bulk selection helper logic: deduplication, preserving out-of-scope selections, and fallback toggling
assert.deepEqual(
  mergeSourceIds(["src-other", "src-pk-1"], ["src-pk-1", "src-pk-2", "src-pk-2"]),
  ["src-other", "src-pk-1", "src-pk-2"],
  "mergeSourceIds deduplicates IDs and preserves existing selections outside the current group/filter",
);
assert.deepEqual(
  removeSourceIds(["src-other", "src-pk-1", "src-pk-2"], ["src-pk-1", "src-pk-2"]),
  ["src-other"],
  "removeSourceIds removes only target IDs and preserves selections outside the current group/filter",
);

let setIdsResult: string[] | null = null;
const toggledWhenSetProvided: string[] = [];
applySourceSelectionUpdate({
  currentIds: ["src-pk-1"],
  nextIds: ["src-pk-1", "src-pk-2", "src-pk-2"],
  onSetSourceIds: (ids) => {
    setIdsResult = ids;
  },
  onToggleSource: (id) => {
    toggledWhenSetProvided.push(id);
  },
});
assert.deepEqual(setIdsResult, ["src-pk-1", "src-pk-2"]);
assert.deepEqual(toggledWhenSetProvided, []);

const toggledFallbackAdd: string[] = [];
applySourceSelectionUpdate({
  currentIds: ["src-other", "src-pk-1"],
  nextIds: mergeSourceIds(["src-other", "src-pk-1"], ["src-pk-1", "src-pk-2", "src-pda-1"]),
  onToggleSource: (id) => {
    toggledFallbackAdd.push(id);
  },
});
assert.deepEqual(
  toggledFallbackAdd,
  ["src-pk-2", "src-pda-1"],
  "Fallback calls onToggleSource only for newly added IDs when onSetSourceIds is absent",
);

const toggledFallbackRemove: string[] = [];
applySourceSelectionUpdate({
  currentIds: ["src-other", "src-pk-1", "src-pk-2"],
  nextIds: removeSourceIds(["src-other", "src-pk-1", "src-pk-2"], ["src-pk-1", "src-pk-2", "src-unselected"]),
  onToggleSource: (id) => {
    toggledFallbackRemove.push(id);
  },
});
assert.deepEqual(
  toggledFallbackRemove,
  ["src-pk-1", "src-pk-2"],
  "Fallback calls onToggleSource only for removed IDs when onSetSourceIds is absent",
);

const sidebarLoadingMarkup = renderToStaticMarkup(
  createElement(ChatSidebar, {
    busy: false,
    loadingThreads: false,
    loadingThreadId: "t2",
    open: true,
    mobileOpen: false,
    onClose: noop,
    threads: [
      { id: "t1", title: "Thread A", updatedAt: "1" },
      { id: "t2", title: "Thread B", updatedAt: "2" },
    ],
    currentId: "t1",
    search: "",
    onSearchChange: noop,
    onNewChat: noop,
    onOpenThread: noop,
    onPin: noop,
    onRequestRename: noop,
    onRequestDelete: noop,
    owner: false,
    models: [],
    onOpenModelStatus: noop,
  }),
);
assert.match(sidebarLoadingMarkup, /chat-thread-row is-loading/);
assert.match(sidebarLoadingMarkup, /aria-busy="true"/);
assert.match(sidebarLoadingMarkup, /Loading chat…/);
assert.doesNotMatch(
  sidebarLoadingMarkup,
  /class="chat-new-btn"[^>]*disabled/,
  "New chat remains clickable while a thread fetch is loading",
);
assert.doesNotMatch(
  sidebarLoadingMarkup,
  /class="chat-thread-open"[^>]*disabled/,
  "Thread buttons remain clickable while a thread fetch is loading",
);

const openStart = desk.indexOf("const open = async (");
const openEnd = desk.indexOf("useEffect(() => {\n    openRef.current = open;", openStart);
assert.ok(openStart > 0 && openEnd > openStart);
const openBody = desk.slice(openStart, openEnd);
assert.match(openBody, /threadLoadAbortRef\.current\?\.abort\(\)/);
assert.match(openBody, /const controller = new AbortController\(\)/);
assert.match(openBody, /const seq = \+\+threadLoadSeqRef\.current/);
assert.match(openBody, /signal:\s*controller\.signal/);
assert.match(openBody, /seq !== threadLoadSeqRef\.current/);
assert.match(openBody, /isAbortError\(e\)/);
assert.match(openBody, /setLoadingThreadId\(switching \? id : null\)/);

const createStart = desk.indexOf("const create = (archived?: string) => {");
const createEnd = desk.indexOf("const executeSend = async", createStart);
assert.ok(createStart > 0 && createEnd > createStart);
const createBody = desk.slice(createStart, createEnd);
assert.match(
  createBody,
  /invalidateThreadLoad\(\)/,
  "create() cancels any pending thread fetch",
);

const retryInitialStart = desk.indexOf("const retryInitial = async () => {");
const retryInitialEnd = desk.indexOf("useEffect(() => {\n    retryInitialRef.current = retryInitial;", retryInitialStart);
assert.ok(retryInitialStart > 0 && retryInitialEnd > retryInitialStart);
const retryInitialBody = desk.slice(retryInitialStart, retryInitialEnd);
assert.match(
  retryInitialBody,
  /sourcesStatusRef\.current === "error"[\s\S]*?loadSources\(\)/,
  "retryInitial() retries failed /sources loads",
);
assert.match(
  retryInitialBody,
  /skillsStatusRef\.current === "error"[\s\S]*?loadSkills\(\)/,
  "retryInitial() retries failed /skills loads",
);
assert.doesNotMatch(
  desk,
  /readInitial<SourcesResponse>\("\/sources"\)[\s\S]{0,120}\.catch\(\(\) => \{\}\)/,
  "ChatDesk no longer silently swallows /sources errors",
);
assert.doesNotMatch(
  desk,
  /readInitial<SkillsResponse>\("\/skills"\)[\s\S]{0,120}\.catch\(\(\) => \{\}\)/,
  "ChatDesk no longer silently swallows /skills errors",
);
assert.match(
  messageList,
  /props\.loadingThread \?[\s\S]*?chat-thread-loading[\s\S]*?role="status"[\s\S]*?Loading chat…/,
  "ChatMessageList renders an accessible loading state while switching threads",
);
// 10. Prepend scroll anchor restoration and stale/empty older-page guards.
const anchor = {
  scrollHeight: 1200,
  scrollTop: 48,
  firstId: "m10",
  lastId: "m20",
};
assert.deepEqual(
  resolvePrependScrollAnchor({
    anchor,
    firstId: "m10",
    lastId: "m20",
    scrollHeight: 1200,
    loadingOlder: true,
  }),
  { action: "keep" },
  "in-flight load keeps pending prepend anchor",
);
assert.deepEqual(
  resolvePrependScrollAnchor({
    anchor,
    firstId: "m1",
    lastId: "m20",
    scrollHeight: 2600,
    loadingOlder: false,
  }),
  { action: "restore", scrollTop: 1448 },
  "prepended messages shift scrollTop by scrollHeight delta",
);
assert.deepEqual(
  resolvePrependScrollAnchor({
    anchor: { scrollHeight: 400, scrollTop: 0, firstId: "m10", lastId: "m20" },
    firstId: "m9",
    lastId: "m20",
    scrollHeight: 360,
    loadingOlder: false,
  }),
  { action: "restore", scrollTop: 0 },
  "short byte-capped prepend clamps restored scrollTop at 0",
);
assert.deepEqual(
  resolvePrependScrollAnchor({
    anchor,
    firstId: "m10",
    lastId: "m20",
    scrollHeight: 1200,
    loadingOlder: false,
  }),
  { action: "clear" },
  "empty or failed older-page load clears pending anchor without scrolling",
);
assert.deepEqual(
  resolvePrependScrollAnchor({
    anchor,
    firstId: "t2-m1",
    lastId: "t2-m5",
    scrollHeight: 900,
    loadingOlder: true,
  }),
  { action: "clear" },
  "thread switch or appended message discards pending prepend anchor",
);
assert.deepEqual(
  resolvePrependScrollAnchor({
    anchor: null,
    firstId: "m1",
    lastId: "m20",
    scrollHeight: 2600,
    loadingOlder: false,
  }),
  { action: "keep" },
  "no-op when no prepend anchor is pending",
);

assert.equal(
  decideOlderMessagesPage({
    requestedThreadId: "thread-a",
    activeThreadId: "thread-a",
    incomingCount: 12,
  }),
  "prepend",
  "matching thread with older messages prepends",
);
assert.equal(
  decideOlderMessagesPage({
    requestedThreadId: "thread-a",
    activeThreadId: "thread-a",
    incomingCount: 0,
  }),
  "metadata-only",
  "empty older page skips setMessages while updating older metadata",
);
assert.equal(
  decideOlderMessagesPage({
    requestedThreadId: "thread-a",
    activeThreadId: "thread-b",
    incomingCount: 12,
  }),
  "ignore",
  "stale older page after thread switch is ignored",
);
assert.equal(
  decideOlderMessagesPage({
    requestedThreadId: "thread-a",
    activeThreadId: undefined,
    incomingCount: 5,
  }),
  "ignore",
  "stale older page after clearing active thread is ignored",
);

const chatCss = read("components/chat/chat.css");
assert.match(
  chatCss,
  /\.chat-scroll-region\s*\{[^}]*overflow-anchor:\s*none;/,
  ".chat-scroll-region disables native browser scroll anchoring",
);
assert.match(
  messageList,
  /useLayoutEffect/,
  "ChatMessageList imports useLayoutEffect for synchronous scroll restoration",
);
assert.match(
  messageList,
  /resolvePrependScrollAnchor\(/,
  "ChatMessageList restores prepend scroll offset via resolvePrependScrollAnchor",
);
assert.match(
  messageList,
  /following\.current = false;/,
  "ChatMessageList disables auto-follow when loading earlier messages",
);
assert.match(
  desk,
  /decideOlderMessagesPage\(/,
  "ChatDesk guards older-message prepends against stale threads and empty pages",
);

// 11. Shared modal error banner, serialized attachment retries, and selection preservation.
const modalErrorMarkup = renderToStaticMarkup(
  createElement(ChatErrorBanner, {
    error: "Extraction timed out",
    onDismissError: () => {},
  }),
);
assert.match(
  modalErrorMarkup,
  /role="alert"/,
  "ChatErrorBanner renders an alert region",
);
assert.match(
  modalErrorMarkup,
  /Extraction timed out/,
  "ChatErrorBanner renders the error message",
);
assert.match(
  modalErrorMarkup,
  />Dismiss</,
  "ChatErrorBanner renders a Dismiss button",
);
assert.doesNotMatch(
  modalErrorMarkup,
  /chat-error-signin/,
  "ChatErrorBanner omits Sign in link when signInHref is absent",
);
const authExpiredModalMarkup = renderToStaticMarkup(
  createElement(ChatErrorBanner, {
    error: "Your session expired. Sign in to continue.",
    signInHref: "/account?next=%2Fchat",
    onDismissError: () => {},
  }),
);
assert.match(
  authExpiredModalMarkup,
  /class="chat-error-retry chat-error-signin"/,
  "ChatErrorBanner renders the Sign in link when signInHref is set",
);
assert.match(
  authExpiredModalMarkup,
  /href="\/account\?next=%2Fchat"/,
  "ChatErrorBanner links to signInHref",
);
assert.equal(
  renderToStaticMarkup(
    createElement(ChatErrorBanner, {
      error: "",
      onDismissError: () => {},
    }),
  ),
  "",
  "ChatErrorBanner renders nothing when error is empty",
);

const modelStatusStart = chatDialogs.indexOf("export const ModelStatusDialog = memo(function ModelStatusDialog");
assert.ok(modelStatusStart > 0);
const modelStatusDialog = chatDialogs.slice(modelStatusStart);
assert.match(
  filesDialog,
  /<ChatErrorBanner[\s\S]*?error=\{error\}[\s\S]*?signInHref=\{signInHref\}[\s\S]*?onDismissError=\{onDismissError\}/,
  "FilesDialog renders shared ChatErrorBanner inline",
);
assert.match(
  filesDialog,
  /a\.status === "uploaded"\s*\?\s*"Not extracted yet"/,
  "FilesDialog labels non-active uploaded attachments as unextracted instead of Processing",
);
assert.match(
  filesDialog,
  /const retryDisabled = Boolean\(busy\) \|\| retryingIds\.length > 0;/,
  "FilesDialog disables all retry buttons while busy or any retry is active",
);
assert.match(
  filesDialog,
  /if \(busy \|\| retryingIdsRef\.current\.size > 0\) return;/,
  "FilesDialog blocks same-tick concurrent retries across rows",
);
assert.match(
  modelStatusDialog,
  /<ChatErrorBanner[\s\S]*?error=\{error\}[\s\S]*?signInHref=\{signInHref\}[\s\S]*?onDismissError=\{onDismissError\}/,
  "ModelStatusDialog renders shared ChatErrorBanner inline",
);
assert.match(
  desk,
  /let extractingAttachmentId: string \| null = null;/,
  "executeSend tracks active extractingAttachmentId across try/catch",
);
assert.match(
  desk,
  /item\.id === failedId\s*\?\s*\{ \.\.\.item, status: aborted \? "uploaded" : "failed" \}/,
  "executeSend catch marks failed send-time extraction attachments as failed",
);
assert.match(
  desk,
  /const indexAttachmentInBackground = \(/,
  "ChatDesk defines shared background indexing helper",
);
assert.match(
  desk,
  /onRetryExtraction: async \(a\) => \{\s*if \(!current \|\| busyRef\.current\) return;\s*busyRef\.current = true;/,
  "onRetryExtraction guards against concurrent execution with busyRef.current",
);
assert.match(
  desk,
  /indexAttachmentInBackground\(threadId, a\.id, controller\.signal\);\s*const opened = await open\(threadId, false, true\);/,
  "onRetryExtraction runs background indexing and preserves checked selections on reload",
);
const retryExtractionStart = desk.indexOf("onRetryExtraction: async (a) => {");
const retryExtractionBlock = desk.slice(
  retryExtractionStart,
  desk.indexOf("onProbeModel:", retryExtractionStart),
);
assert.doesNotMatch(
  retryExtractionBlock,
  /status: "ready"/,
  "onRetryExtraction does not optimistically mark attachments ready before server refresh",
);
assert.match(
  retryExtractionBlock,
  /const opened = await open\(threadId, false, true\);/,
  "onRetryExtraction refreshes attachment status from the server via open()",
);
assert.match(
  desk,
  /clearErrorFor\("grade"\);\s*await openRef\.current\(thread\.id, false, true\);/,
  "quiz grading preserves valid selectedAttachments",
);
assert.match(
  desk,
  /clearErrorFor\("branch"\);\s*await openRef\.current\(thread\.id, false, true\);/,
  "branch switching preserves valid selectedAttachments",
);
assert.match(
  desk,
  /if \(current\?\.id === id\) await open\(id, false, true\);/,
  "thread rename preserves valid selectedAttachments",
);
assert.match(
  desk,
  /if \(keepSelection\) \{\s*const validIds = new Set\(nextAttachments\.map\(\(a\) => a\.id\)\);\s*setSelectedAttachments\(\(prev\) =>\s*prev\.filter\(\(attachmentId\) => validIds\.has\(attachmentId\)\),\s*\);/,
  "open() filters deleted attachment IDs when keepSelection is true",
);

// 11. Local markdown error boundary, inline fallback guardrails, preload rejection safety, and retry recovery.
assert.match(
  lazyMarkdown,
  /import\("\.\/ChatMarkdown"\)/,
  "LazyChatMarkdown must keep dynamic import('./ChatMarkdown') for the Vite SSR stub plugin",
);
assert.match(
  lazyMarkdown,
  /import\("\.\/QuizText"\)/,
  "LazyChatMarkdown must lazy-load QuizText from ./QuizText independently",
);
assert.match(
  lazyMarkdown,
  /<MarkdownErrorBoundary fallback=\{fallback\} allowRetry=\{!props\.inline\}>/,
  "ChatMarkdown wraps Suspense in MarkdownErrorBoundary with retry disabled for inline contexts",
);
assert.match(
  lazyMarkdown,
  /<MarkdownErrorBoundary fallback=\{fallback\} allowRetry=\{false\}>/,
  "QuizText wraps Suspense in MarkdownErrorBoundary with retry disabled",
);
assert.match(
  messageList,
  /void preloadChatMarkdown\(\)\.catch\(\(\) => \{\}\);/,
  "ChatMessageList guards background preloadChatMarkdown against unhandled rejections",
);

// Verify error boundary degraded markup for block vs inline contexts.
// Simulate a chunk-load failure so retry is available for the block fallback.
__setChatMarkdownLoaderForTests(async () => {
  throw new Error("Simulated markdown chunk failure");
});
await preloadChatMarkdown();
const chunkFailureState = MarkdownErrorBoundary.getDerivedStateFromError();
__setChatMarkdownLoaderForTests(null);
assert.equal(
  chunkFailureState.canRetry,
  true,
  "chunk-load failures expose the Retry formatting control",
);
assert.equal(
  chunkFailureState.statusMessage,
  "",
  "getDerivedStateFromError clears stale status before re-announcing",
);

const blockBoundary = new MarkdownErrorBoundary({
  fallback: createElement(ChatMarkdownFallback, {
    text: "Line 1\nLine 2",
    inline: false,
    className: "chat-markdown",
  }),
  allowRetry: true,
  children: createElement("div", null, "rich"),
});
Object.assign(blockBoundary.state, chunkFailureState);
const blockDegradedHtml = renderToStaticMarkup(
  blockBoundary.render() as React.ReactElement,
);
assert.match(
  blockDegradedHtml,
  /<div class="chat-markdown" style="white-space:pre-wrap">Line 1\nLine 2<\/div>/,
  "block error fallback preserves plain-text pre-wrap layout",
);
assert.match(
  blockDegradedHtml,
  /<button[^>]*class="chat-markdown-retry-btn"[^>]*>Retry formatting<\/button>/,
  "block error fallback renders an accessible inline Retry formatting button",
);
assert.match(
  blockDegradedHtml,
  /role="status"[^>]*aria-live="polite"/,
  "block error fallback includes a polite status announcer",
);

// Verify MarkdownErrorBoundary keeps one StatusAnnouncer at the same Fragment child index across
// initial, error, and recovery transitions so the DOM live region node never unmounts/remounts.
{
  const persistentBoundary = new MarkdownErrorBoundary({
    fallback: createElement(ChatMarkdownFallback, {
      text: "Line 1",
      inline: false,
      className: "chat-markdown",
    }),
    allowRetry: true,
    children: createElement("div", { className: "rich" }, "rich"),
  });

  const assertPersistentAnnouncer = (expectedMessage: string, label: string) => {
    const rendered = persistentBoundary.render();
    assert.ok(isValidElement(rendered), `${label}: renders a React element`);
    assert.equal(rendered.type, Fragment, `${label}: renders a stable Fragment wrapper`);
    const children = (rendered.props as { children: unknown[] }).children;
    assert.equal(children.length, 2, `${label}: Fragment keeps 2 positional children`);
    const announcer = children[1];
    assert.ok(isValidElement(announcer), `${label}: second child is a React element`);
    assert.equal(
      announcer.type,
      StatusAnnouncer,
      `${label}: second child is always StatusAnnouncer`,
    );
    assert.equal(
      (announcer.props as { srOnly?: boolean; message?: string }).srOnly,
      true,
      `${label}: StatusAnnouncer is srOnly`,
    );
    assert.equal(
      (announcer.props as { srOnly?: boolean; message?: string }).message,
      expectedMessage,
      `${label}: StatusAnnouncer message matches state`,
    );
  };

  assertPersistentAnnouncer("", "initial mount");
  Object.assign(persistentBoundary.state, {
    hasError: true,
    canRetry: true,
    retrying: false,
    retryFailed: false,
    statusMessage: "Rich formatting unavailable. Showing plain text.",
  });
  assertPersistentAnnouncer(
    "Rich formatting unavailable. Showing plain text.",
    "degraded error state",
  );
  Object.assign(persistentBoundary.state, {
    hasError: false,
    canRetry: false,
    retrying: false,
    retryFailed: false,
    statusMessage: "Rich formatting restored.",
  });
  assertPersistentAnnouncer("Rich formatting restored.", "recovered state");
  const restoredHtml = renderToStaticMarkup(
    persistentBoundary.render() as React.ReactElement,
  );
  assert.match(
    restoredHtml,
    /<span role="status" aria-live="polite" aria-atomic="true" class="sr-only">Rich formatting restored\.<\/span>/,
    "recovered state populates the persistent live region with 'Rich formatting restored.'",
  );
}

// Render errors after the module has loaded must not advertise a futile retry.
const renderErrorBoundary = new MarkdownErrorBoundary({
  fallback: createElement(ChatMarkdownFallback, {
    text: "Broken **markdown**",
    inline: false,
    className: "chat-markdown",
  }),
  allowRetry: true,
  children: createElement("div", null, "rich"),
});
Object.assign(
  renderErrorBoundary.state,
  MarkdownErrorBoundary.getDerivedStateFromError(),
);
const renderErrorHtml = renderToStaticMarkup(
  renderErrorBoundary.render() as React.ReactElement,
);
assert.match(
  renderErrorHtml,
  /Rich formatting unavailable\./,
  "render errors show the unavailable notice",
);
assert.doesNotMatch(
  renderErrorHtml,
  /chat-markdown-retry-btn/,
  "render errors after module load hide the futile Retry formatting button",
);

const inlineBoundary = new MarkdownErrorBoundary({
  fallback: createElement(ChatMarkdownFallback, {
    text: "Flashcard front",
    inline: true,
    className: "chat-inline",
  }),
  allowRetry: false,
  children: createElement("span", null, "rich"),
});
Object.assign(inlineBoundary.state, MarkdownErrorBoundary.getDerivedStateFromError());
const inlineDegradedHtml = renderToStaticMarkup(
  inlineBoundary.render() as React.ReactElement,
);
assert.equal(
  inlineDegradedHtml,
  '<span class="chat-inline">Flashcard front</span>',
  "inline error fallback renders plain span without nested buttons",
);
assert.doesNotMatch(
  inlineDegradedHtml,
  /<button\b/i,
  "inline error fallback must never render interactive buttons inside summary/legend/label",
);

// Verify preloadChatMarkdown suppresses unhandled rejections and allows subsequent retry recovery.
async function verifyLazyMarkdownRetryRecovery() {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let attempts = 0;
    const mockRichModule = {
      ChatMarkdown: ({ text }: { text: string }) =>
        createElement("div", { className: "rich-md-recovered" }, `RICH:${text}`),
    } as unknown as typeof import("../components/chat/ChatMarkdown");
    const mockQuizModule = {
      QuizText: ({ text }: { text: string }) =>
        createElement("span", { className: "rich-quiz-recovered" }, `QUIZ:${text}`),
    } as unknown as typeof import("../components/chat/QuizText");

    __setChatMarkdownLoaderForTests(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Simulated chunk network failure");
      }
      return mockRichModule;
    });
    let quizAttempts = 0;
    __setQuizTextLoaderForTests(async () => {
      quizAttempts += 1;
      return mockQuizModule;
    });

    const firstAttempt = await preloadChatMarkdown();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
      firstAttempt,
      null,
      "preloadChatMarkdown returns null instead of rejecting on chunk failure",
    );
    assert.equal(
      unhandled.length,
      0,
      "preloadChatMarkdown produces zero unhandled promise rejections on chunk failure",
    );

    const secondAttempt = await preloadChatMarkdown();
    assert.equal(
      attempts,
      2,
      "subsequent load after chunk failure re-attempts the dynamic import",
    );
    assert.equal(
      secondAttempt,
      mockRichModule,
      "subsequent load resolves the recovered markdown module",
    );
    assert.equal(
      quizAttempts,
      0,
      "preloadChatMarkdown must not preload the separate QuizText chunk",
    );

    const recoveredBlockHtml = renderToStaticMarkup(
      createElement(LazyChatMarkdown, { text: "**Recovered**" }),
    );
    assert.equal(
      recoveredBlockHtml,
      '<div class="rich-md-recovered">RICH:**Recovered**</div><span role="status" aria-live="polite" aria-atomic="true" class="sr-only"></span>',
      "ChatMarkdown renders rich markdown with pre-mounted persistent StatusAnnouncer after recovery",
    );

    const loadedQuiz = await preloadQuizText();
    assert.equal(loadedQuiz, mockQuizModule);
    assert.equal(quizAttempts, 1);

    const recoveredQuizHtml = renderToStaticMarkup(
      createElement(LazyQuizText, { text: "$t_{1/2}$" }),
    );
    assert.equal(
      recoveredQuizHtml,
      '<span class="rich-quiz-recovered">QUIZ:$t_{1/2}$</span>',
      "QuizText renders rich math after independent load",
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
    __setChatMarkdownLoaderForTests(null);
    __setQuizTextLoaderForTests(null);
  }
}

// 12. Content-gated dynamic math and highlight.js plugin loading.
async function verifyContentGatedMarkdownPlugins() {
  // Pure math detection predicates.
  assert.equal(hasMathSyntax(""), false);
  assert.equal(
    hasMathSyntax("Vancomycin has a half-life of 6 hours and costs $25 per vial."),
    false,
    "plain pharmacy prose and lone currency values do not trigger KaTeX",
  );
  assert.equal(
    hasMathSyntax("Range is \\$25 to \\$50 per refill."),
    false,
    "escaped dollar signs do not trigger KaTeX",
  );
  assert.equal(hasMathSyntax("where $k$ is elimination rate"), true);
  assert.equal(hasMathSyntax("Half-life: $t_{1/2} = \\frac{0.693}{k}$"), true);
  assert.equal(hasMathSyntax("$$\nC(t) = C_0 e^{-k_e t}\n$$"), true);
  assert.equal(hasMathSyntax("Inline \\(CL = k_e V_d\\)"), true);
  assert.equal(hasMathSyntax("Display \\[AUC = \\frac{Dose}{CL}\\]"), true);

  // Pure fenced code block detection predicates.
  assert.equal(hasFencedCodeBlock(""), false);
  assert.equal(
    hasFencedCodeBlock("Use `vancomycin` or ``double backticks`` inline."),
    false,
    "inline code spans do not trigger highlight.js",
  );
  assert.equal(
    hasFencedCodeBlock("```ts\nconst halfLife = (ke: number) => Math.LN2 / ke;\n```"),
    true,
  );
  assert.equal(hasFencedCodeBlock("Example:\n\n~~~sql\nSELECT 1;\n~~~"), true);
  assert.equal(hasFencedCodeBlock("- Step:\n  ```js\n  foo()\n  ```"), true);

  assert.equal(hasHighlightableCodeBlock(""), false);
  assert.equal(
    hasHighlightableCodeBlock("```\nDrug | Dose\nVancomycin | 15 mg/kg\n```"),
    false,
    "unlabeled fenced code blocks must not trigger highlight plugin load",
  );
  assert.equal(
    hasHighlightableCodeBlock("```plaintext\nDrug | Dose\n```"),
    false,
    "plaintext fenced code blocks must not trigger highlight plugin load",
  );
  assert.equal(
    hasHighlightableCodeBlock("```text\nDrug | Dose\n```"),
    false,
    "text fenced code blocks must not trigger highlight plugin load",
  );
  assert.equal(
    hasHighlightableCodeBlock("```txt\nDrug | Dose\n```"),
    false,
    "txt fenced code blocks must not trigger highlight plugin load",
  );
  assert.equal(
    hasHighlightableCodeBlock("```python\ndef half_life(ke):\n    return 0.693 / ke\n```"),
    true,
  );
  assert.equal(
    hasHighlightableCodeBlock("Example:\n\n~~~sql\nSELECT 1;\n~~~"),
    true,
  );

  let mathLoadCalls = 0;
  let highlightLoadCalls = 0;
  try {
    __setMathPluginsLoaderForTests(async () => {
      mathLoadCalls += 1;
      return { remarkMath, rehypeKatex };
    });
    __setHighlightPluginsLoaderForTests(async () => {
      highlightLoadCalls += 1;
      return { rehypeHighlight };
    });

    // Plain-text rendering works immediately and triggers zero optional plugin loads.
    const plainChatHtml = renderToStaticMarkup(
      createElement(DirectChatMarkdown, {
        text: "## Clearance\n\nVancomycin is renally eliminated (`t1/2` ~ 6 h).",
        highlight: true,
      }),
    );
    assert.match(plainChatHtml, /<h2>Clearance<\/h2>/);
    assert.match(plainChatHtml, /<code>t1\/2<\/code>/);
    assert.equal(mathLoadCalls, 0, "plain-text ChatMarkdown must not load KaTeX");
    assert.equal(
      highlightLoadCalls,
      0,
      "plain-text ChatMarkdown must not load highlight.js",
    );

    const plainQuizHtml = renderToStaticMarkup(
      createElement(DirectQuizText, {
        text: "Which antibiotic covers **MRSA**?",
      }),
    );
    assert.match(plainQuizHtml, /<strong>MRSA<\/strong>/);
    assert.equal(mathLoadCalls, 0, "plain-text QuizText must not load KaTeX");

    // Math content renders immediately before plugin resolution, then renders KaTeX once loaded.
    const mathText = "Half-life $t_{1/2} = \\frac{0.693}{k}$";
    assert.equal(hasMathSyntax(mathText), true);
    assert.equal(hasFencedCodeBlock(mathText), false);
    const preMathHtml = renderToStaticMarkup(
      createElement(DirectChatMarkdown, { text: mathText, highlight: true }),
    );
    assert.match(preMathHtml, /Half-life/);

    await loadMathPlugins();
    await loadMathPlugins();
    assert.equal(mathLoadCalls, 1, "math plugin promise must be cached after first load");
    assert.equal(highlightLoadCalls, 0, "math message must not load highlight.js");

    const postMathChatHtml = renderToStaticMarkup(
      createElement(DirectChatMarkdown, { text: mathText, highlight: true }),
    );
    assert.match(
      postMathChatHtml,
      /class="katex"/,
      "ChatMarkdown must render KaTeX markup once math plugins resolve",
    );

    const postMathQuizHtml = renderToStaticMarkup(
      createElement(DirectQuizText, { text: mathText }),
    );
    assert.match(
      postMathQuizHtml,
      /class="katex"/,
      "QuizText must render KaTeX markup once math plugins resolve",
    );

    // Fenced code blocks render highlighted markup when highlight=true and skip highlight when highlight=false.
    const codeText = "```javascript\nconst doseMg = 500;\n```";
    assert.equal(hasFencedCodeBlock(codeText), true);
    assert.equal(hasMathSyntax(codeText), false);

    const unhighlightedHtml = renderToStaticMarkup(
      createElement(DirectChatMarkdown, { text: codeText, highlight: false }),
    );
    assert.doesNotMatch(
      unhighlightedHtml,
      /hljs-/,
      "ChatMarkdown with highlight=false must not apply syntax highlighting",
    );
    assert.equal(
      highlightLoadCalls,
      0,
      "highlight=false must not load highlight.js",
    );

    await loadHighlightPlugins();
    await loadHighlightPlugins();
    assert.equal(
      highlightLoadCalls,
      1,
      "highlight plugin promise must be cached after first load",
    );

    const highlightedHtml = renderToStaticMarkup(
      createElement(DirectChatMarkdown, { text: codeText, highlight: true }),
    );
    assert.match(
      highlightedHtml,
      /class="[^"]*\bhljs\b[^"]*"/,
      "ChatMarkdown with highlight=true must render highlighted code markup once highlight plugin resolves",
    );
  } finally {
    __setMathPluginsLoaderForTests(null);
    __setHighlightPluginsLoaderForTests(null);
  }
}

await verifyLazyMarkdownRetryRecovery();
await verifyContentGatedMarkdownPlugins();

// Debounced abortable sidebar search & inline error recovery assertions.
{
  const sampleThreads = [
    { id: "t1", title: "Pharmacology Review", updatedAt: "2026-12-27T00:00:00Z" },
    { id: "t2", title: "Kinetics Summary", updatedAt: "2026-12-26T00:00:00Z" },
  ];
  const baseSidebarProps = {
    busy: false,
    open: true,
    mobileOpen: false,
    onClose: noop,
    onSearchChange: noop,
    onNewChat: noop,
    onOpenThread: noop,
    onPin: noop,
    onRequestRename: noop,
    onRequestDelete: noop,
    owner: false,
    models: [],
    onOpenModelStatus: noop,
  };

  // 1. Cold load renders full-list skeleton only when threads are empty.
  const coldLoadMarkup = renderToStaticMarkup(
    createElement(ChatSidebar, {
      ...baseSidebarProps,
      threadsStatus: "loading",
      searchingThreads: false,
      threads: [],
      search: "",
    }),
  );
  assert.match(
    coldLoadMarkup,
    /chat-sidebar-skeleton/,
    "ChatSidebar renders skeleton during initial empty cold load",
  );

  // 2. Active search keeps existing threads visible with subtle search spinner and no skeleton.
  const searchingMarkup = renderToStaticMarkup(
    createElement(ChatSidebar, {
      ...baseSidebarProps,
      threadsStatus: "ready",
      searchingThreads: true,
      threads: sampleThreads,
      currentId: "t1",
      search: "pharmacology",
    }),
  );
  assert.doesNotMatch(
    searchingMarkup,
    /chat-sidebar-skeleton/,
    "ChatSidebar does not flash full-list skeletons while searching",
  );
  assert.match(
    searchingMarkup,
    /chat-search-wrap is-searching[\s\S]*?chat-search-spinner[\s\S]*?Searching chats/,
    "ChatSidebar renders subtle search spinner inside .chat-search-wrap",
  );
  assert.match(
    searchingMarkup,
    /Pharmacology Review[\s\S]*?Kinetics Summary/,
    "ChatSidebar keeps prior threads visible while search is in flight",
  );

  // 3. Initial load error renders inline role=alert + Retry instead of empty-state copy.
  const coldErrorMarkup = renderToStaticMarkup(
    createElement(ChatSidebar, {
      ...baseSidebarProps,
      mobileOpen: true,
      threadsStatus: "error",
      threadsError: "The server encountered an error (500). Retry to try again.",
      threads: [],
      search: "",
      onRetryThreads: noop,
    }),
  );
  assert.match(
    coldErrorMarkup,
    /role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?chat-sidebar-error-state" role="alert"/,
    "ChatSidebar renders inline role=alert error state inside mobile drawer",
  );
  assert.match(
    coldErrorMarkup,
    /The server encountered an error \(500\)\. Retry to try again\./,
    "ChatSidebar shows the server error message inline",
  );
  assert.match(
    coldErrorMarkup,
    /class="chat-sidebar-retry"[\s\S]*?Retry/,
    "ChatSidebar renders an inline Retry button on load failure",
  );
  assert.doesNotMatch(
    coldErrorMarkup,
    /No saved chats yet\.|No matching chats\./,
    "ChatSidebar never masks a load failure as an empty list",
  );

  // 4. Search failure with existing threads renders compact banner above the list.
  const searchErrorWithThreadsMarkup = renderToStaticMarkup(
    createElement(ChatSidebar, {
      ...baseSidebarProps,
      threadsStatus: "error",
      threadsError: "Search failed (503).",
      threads: sampleThreads,
      currentId: "t1",
      search: "pharmacology",
      onRetryThreads: noop,
    }),
  );
  const bannerIdx = searchErrorWithThreadsMarkup.indexOf('chat-sidebar-error-banner" role="alert"');
  const firstThreadIdx = searchErrorWithThreadsMarkup.indexOf("Pharmacology Review");
  assert.ok(
    bannerIdx > 0 && firstThreadIdx > bannerIdx,
    "ChatSidebar renders compact inline error banner above existing threads on search failure",
  );
  assert.match(
    searchErrorWithThreadsMarkup,
    /Search failed \(503\)\.[\s\S]*?class="chat-sidebar-retry"[\s\S]*?Retry/,
    "Compact search error banner includes error text and Retry button",
  );

  // 5. Source invariants for debounce, abort, sequence guard, and announcer suppression.
  const sidebarSource = fs.readFileSync(
    path.resolve("components/chat/ChatSidebar.tsx"),
    "utf8",
  );
  const chatCssSource = fs.readFileSync(
    path.resolve("components/chat/chat.css"),
    "utf8",
  );
  assert.match(
    sidebarSource,
    /useFilterStatusAnnouncement\(\{[\s\S]*?loading:\s*showInitialSkeleton \|\| searchingThreads[\s\S]*?enabled:\s*!hasThreadsError/,
    "ChatSidebar suppresses filter status announcements on thread error and while searching",
  );
  assert.match(
    desk,
    /const THREAD_SEARCH_DEBOUNCE_MS = 250;/,
    "ChatDesk debounces sidebar search by 250 ms",
  );
  const loadThreadsStart = desk.indexOf("const loadThreads = async (");
  const loadThreadsEnd = desk.indexOf("const refresh = async () => {", loadThreadsStart);
  assert.ok(loadThreadsStart > 0 && loadThreadsEnd > loadThreadsStart);
  const loadThreadsBody = desk.slice(loadThreadsStart, loadThreadsEnd);
  assert.match(loadThreadsBody, /threadsAbortRef\.current\?\.abort\(\)/);
  assert.match(loadThreadsBody, /const controller = new AbortController\(\)/);
  assert.match(loadThreadsBody, /const seq = \+\+threadsSeqRef\.current/);
  assert.match(loadThreadsBody, /signal:\s*controller\.signal/);
  assert.match(loadThreadsBody, /seq !== threadsSeqRef\.current/);
  assert.match(loadThreadsBody, /isAbortError\(e\)/);
  assert.match(
    desk,
    /if \(search === ""\) \{[\s\S]*?runThreadsSearch\("", threadsLoadedRef\.current\)[\s\S]*?\} else \{[\s\S]*?setTimeout\([\s\S]*?THREAD_SEARCH_DEBOUNCE_MS/,
    "ChatDesk debounces non-empty searches and immediately fetches unfiltered threads when cleared",
  );
  assert.doesNotMatch(
    desk,
    /onSearchChange=\{\(value\) => \{[\s\S]{0,120}setLoadingThreads\(true\)/,
    "onSearchChange no longer triggers full-list loading state synchronously",
  );
  assert.match(
    chatCssSource,
    /\.chat-sidebar-retry\s*\{[\s\S]*?min-height:\s*var\(--target-min,\s*2\.75rem\)/,
    "Sidebar Retry button meets --target-min touch target size",
  );
}

// 13. Edit-mode draft stashing, reload serialization, and "new" threadSkillIds draft persistence.
{
  const originalContext = {
    label: "PK Question 4",
    context: "Loading dose calculation for vancomycin",
  };
  const msgA = {
    id: "msg-a",
    text: "Earlier message A",
    studyContext: { label: "Earlier context A", context: "Context A" },
  };
  const msgB = {
    id: "msg-b",
    text: "Earlier message B",
    studyContext: undefined,
  };

  // Starting edit stashes unsent text and studyContext.
  const editA = beginEditDraft(
    {
      editing: null,
      editStash: undefined,
      text: "My unsent follow-up question",
      studyContext: originalContext,
    },
    msgA,
  );
  assert.equal(editA.editing, "msg-a");
  assert.equal(editA.text, "Earlier message A");
  assert.deepEqual(editA.studyContext, msgA.studyContext);
  assert.deepEqual(editA.editStash, {
    text: "My unsent follow-up question",
    studyContext: originalContext,
  });

  // Switching to edit a second message while already editing preserves the original stash.
  const editB = beginEditDraft(editA, msgB);
  assert.equal(editB.editing, "msg-b");
  assert.equal(editB.text, "Earlier message B");
  assert.equal(editB.studyContext, undefined);
  assert.deepEqual(
    editB.editStash,
    {
      text: "My unsent follow-up question",
      studyContext: originalContext,
    },
    "switching edit target preserves original stashed draft",
  );

  // Canceling edit restores original text and studyContext and clears editing/stash.
  const restored = cancelEditDraft(editB.editStash);
  assert.equal(restored.editing, null);
  assert.equal(restored.editStash, undefined);
  assert.equal(restored.text, "My unsent follow-up question");
  assert.deepEqual(restored.studyContext, originalContext);

  // Applying a suggested prompt during a non-edit handoff preserves attached studyContext.
  const handoffPrompt = applySuggestedPromptDraft(
    {
      editing: null,
      editStash: undefined,
      studyContext: originalContext,
    },
    "Give me a hint",
  );
  assert.equal(handoffPrompt.editing, null);
  assert.equal(handoffPrompt.editStash, undefined);
  assert.equal(handoffPrompt.text, "Give me a hint");
  assert.deepEqual(
    handoffPrompt.studyContext,
    originalContext,
    "applySuggestedPromptDraft preserves studyContext when not editing",
  );

  // Applying a suggested prompt while editing exits edit mode and restores stashed studyContext.
  const followDuringEdit = applySuggestedPromptDraft(
    {
      editing: editA.editing,
      editStash: editA.editStash,
      studyContext: editA.studyContext,
    },
    "Show me a worked example using the same concept.",
  );
  assert.equal(followDuringEdit.editing, null);
  assert.equal(followDuringEdit.editStash, undefined);
  assert.equal(
    followDuringEdit.text,
    "Show me a worked example using the same concept.",
  );
  assert.deepEqual(
    followDuringEdit.studyContext,
    originalContext,
    "applySuggestedPromptDraft restores editStash studyContext when exiting edit mode",
  );

  // Applying a suggested prompt while editing with no stashed studyContext drops the edited message context.
  const followDuringEmptyStashEdit = applySuggestedPromptDraft(
    {
      editing: msgA.id,
      editStash: { text: "", studyContext: undefined },
      studyContext: msgA.studyContext,
    },
    "Check my understanding with 1 quick question.",
  );
  assert.equal(followDuringEmptyStashEdit.editing, null);
  assert.equal(followDuringEmptyStashEdit.editStash, undefined);
  assert.equal(
    followDuringEmptyStashEdit.text,
    "Check my understanding with 1 quick question.",
  );
  assert.equal(
    followDuringEmptyStashEdit.studyContext,
    undefined,
    "applySuggestedPromptDraft drops edited message studyContext when stash had none",
  );

  // Serializing during active edit preserves the active edit text, editing ID, and editStash.
  const activeEditDraft: ThreadDraft = {
    text: "Revised version of " + editB.text,
    files: [],
    preferences: initialPreferences(),
    studyContext: editB.studyContext,
    editing: editB.editing,
    editStash: editB.editStash,
    skillIds: ["skill-msg"],
    sourceIds: [],
    evidenceOnly: false,
    selectedAttachments: [],
  };
  const storedDuringEdit = toStoredDraft(activeEditDraft);
  assert.equal(
    storedDuringEdit.text,
    "Revised version of " + editB.text,
    "toStoredDraft serializes active edit text during edit mode",
  );
  assert.equal(
    storedDuringEdit.editing,
    editB.editing,
    "toStoredDraft serializes editing message ID during edit mode",
  );
  assert.deepEqual(
    storedDuringEdit.editStash,
    {
      text: "My unsent follow-up question",
      studyContext: originalContext,
    },
    "toStoredDraft serializes editStash during edit mode",
  );

  const editStorageMap = new Map<string, string>();
  const editStorage = {
    getItem: (k: string) => editStorageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      editStorageMap.set(k, v);
    },
    removeItem: (k: string) => {
      editStorageMap.delete(k);
    },
  };
  persistThreadDrafts(
    editStorage,
    "p2.chat.drafts.edit-test",
    new Map([["thread-1", activeEditDraft]]),
  );
  const afterReload = restoreThreadDrafts(
    editStorage.getItem("p2.chat.drafts.edit-test"),
  );
  assert.equal(
    afterReload.get("thread-1")?.text,
    "Revised version of " + editB.text,
    "reload during edit restores active edit text",
  );
  assert.equal(
    afterReload.get("thread-1")?.editing,
    editB.editing,
    "reload during edit restores editing target ID",
  );
  assert.deepEqual(
    afterReload.get("thread-1")?.editStash,
    {
      text: "My unsent follow-up question",
      studyContext: originalContext,
    },
    "reload during edit restores stashed composer text and studyContext",
  );
  // Canceling edit after reload still recovers the stashed composer text.
  const canceledAfterReload = cancelEditDraft(afterReload.get("thread-1")?.editStash);
  assert.equal(canceledAfterReload.text, "My unsent follow-up question");
  assert.deepEqual(canceledAfterReload.studyContext, originalContext);

  // Editing with an empty prior draft still persists the active edit session across reload.
  const emptyEdit = beginEditDraft(
    { editing: null, editStash: undefined, text: "", studyContext: undefined },
    msgA,
  );
  const emptyEditDraft: ThreadDraft = {
    text: "Updated prompt from empty stash",
    files: [],
    preferences: initialPreferences(),
    studyContext: emptyEdit.studyContext,
    editing: emptyEdit.editing,
    editStash: emptyEdit.editStash,
    skillIds: [],
    sourceIds: [],
    evidenceOnly: false,
    selectedAttachments: [],
  };
  persistThreadDrafts(
    editStorage,
    "p2.chat.drafts.empty-edit",
    new Map([["thread-1", emptyEditDraft]]),
  );
  const restoredEmptyStashEdit = restoreThreadDrafts(
    editStorage.getItem("p2.chat.drafts.empty-edit"),
  );
  assert.equal(
    restoredEmptyStashEdit.get("thread-1")?.text,
    "Updated prompt from empty stash",
    "reload during edit with empty stash preserves active edit text",
  );
  assert.equal(
    restoredEmptyStashEdit.get("thread-1")?.editing,
    msgA.id,
    "reload during edit with empty stash preserves editing message ID",
  );
  assert.deepEqual(
    restoredEmptyStashEdit.get("thread-1")?.editStash,
    { text: "" },
    "reload during edit with empty stash preserves empty stash object",
  );

  // Unsent "new" chat threadSkillIds survives persistence and reload even with empty text.
  const newChatSkillsDraft: ThreadDraft = {
    text: "",
    files: [],
    preferences: initialPreferences(),
    studyContext: undefined,
    editing: null,
    skillIds: [],
    threadSkillIds: ["skill-chat-1", "skill-chat-2"],
    sourceIds: [],
    evidenceOnly: false,
    selectedAttachments: [],
  };
  assert.equal(
    hasDraftContent(newChatSkillsDraft),
    true,
    "threadSkillIds counts as draft content for unsent new chats",
  );
  persistThreadDrafts(
    editStorage,
    "p2.chat.drafts.new-skills",
    new Map([["new", newChatSkillsDraft]]),
  );
  const restoredNew = restoreThreadDrafts(
    editStorage.getItem("p2.chat.drafts.new-skills"),
  );
  assert.deepEqual(
    restoredNew.get("new")?.threadSkillIds,
    ["skill-chat-1", "skill-chat-2"],
    "new chat threadSkillIds survives sessionStorage round-trip",
  );
}

// 14. Serialized thread-skill PATCH sync handles rapid clicks, rollback, and retry.
{
  const sync = createThreadSkillSync();
  const threadId = "thread-sync-1";
  sync.syncConfirmed(threadId, ["skill-0"]);

  const sentPayloads: string[][] = [];
  const resolvers: Array<{
    resolve: (thread: { id: string; title: string; updatedAt: string; threadSkillIds: string[] }) => void;
    reject: (err: Error) => void;
  }> = [];
  const successes: Array<{ ids: string[]; isLatest: boolean }> = [];
  const rollbacks: Array<{ confirmed: string[]; retryIds: string[]; message: string }> = [];

  const callbacks = {
    patch: (_id: string, ids: string[]) => {
      sentPayloads.push([...ids]);
      return new Promise<{ id: string; title: string; updatedAt: string; threadSkillIds: string[] }>(
        (resolve, reject) => {
          resolvers.push({ resolve, reject });
        },
      );
    },
    onSuccess: (
      _id: string,
      t: { threadSkillIds?: string[] },
      isLatest: boolean,
    ) => {
      successes.push({ ids: t.threadSkillIds ?? [], isLatest });
    },
    onRollback: (
      _id: string,
      confirmed: string[],
      error: unknown,
      retryIds: string[],
    ) => {
      rollbacks.push({
        confirmed,
        retryIds,
        message: error instanceof Error ? error.message : String(error),
      });
    },
  };

  // Three rapid toggles while PATCH #1 is in flight coalesce into PATCH #1 followed by final state PATCH #2.
  const p1 = sync.update(threadId, ["skill-0", "skill-1"], callbacks);
  const p2 = sync.update(threadId, ["skill-0", "skill-1", "skill-2"], callbacks);
  const p3 = sync.update(threadId, ["skill-0", "skill-2"], callbacks);
  assert.equal(sentPayloads.length, 1, "only one PATCH is in flight at a time");
  assert.deepEqual(sentPayloads[0], ["skill-0", "skill-1"]);
  assert.equal(sync.hasPending(threadId), true);

  resolvers[0].resolve({
    id: threadId,
    title: "T",
    updatedAt: "1",
    threadSkillIds: ["skill-0", "skill-1"],
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sentPayloads.length, 2, "queued latest toggle runs after first PATCH settles");
  assert.deepEqual(
    sentPayloads[1],
    ["skill-0", "skill-2"],
    "intermediate rapid toggle is coalesced into latest desired list",
  );
  assert.equal(successes[0]?.isLatest, false, "superseded response is marked non-latest");

  // Simulate failure on the latest PATCH -> rolls back to last server-confirmed list (["skill-0", "skill-1"]).
  resolvers[1].reject(new Error("Server busy"));
  await Promise.all([p1, p2, p3]);
  assert.equal(sync.hasPending(threadId), false);
  assert.equal(rollbacks.length, 1);
  assert.deepEqual(rollbacks[0].confirmed, ["skill-0", "skill-1"]);
  assert.deepEqual(rollbacks[0].retryIds, ["skill-0", "skill-2"]);
  assert.equal(rollbacks[0].message, "Server busy");

  // Retry succeeds and updates confirmed list.
  const retryPromise = sync.update(threadId, rollbacks[0].retryIds, callbacks);
  assert.equal(sentPayloads.length, 3);
  resolvers[2].resolve({
    id: threadId,
    title: "T",
    updatedAt: "2",
    threadSkillIds: ["skill-0", "skill-2"],
  });
  await retryPromise;
  assert.deepEqual(sync.getConfirmed(threadId), ["skill-0", "skill-2"]);
  assert.equal(successes[1]?.isLatest, true);
}

// 15. ChatDesk source wiring checks for edit stash and threadSkillIds PATCH persistence.
assert.match(desk, /beginEditDraft\(/, "ChatDesk onEdit uses beginEditDraft");
assert.match(
  desk,
  /if \(pending\.editing\) \{\s*setEditStash\(undefined\);\s*\}/,
  "ChatDesk clears editStash once an edit run starts",
);
assert.match(
  desk,
  /jsonReq\(\{ threadSkillIds: skillIdsToSave \}\)[\s\S]*method: "PATCH"/,
  "ChatDesk persists threadSkillIds via PATCH /threads/:id",
);
assert.match(
  desk,
  /tag: "thread-skills"/,
  "ChatDesk reports thread-skill PATCH failures with retry tag",
);
assert.match(
  messageList,
  /<ChatMarkdown[\s\S]{0,220}text=\{result\.rationale\}[\s\S]{0,220}citations=\{mergeQuizCitations\(/,
  "ChatMessageList renders graded quiz rationales via ChatMarkdown with merged quiz citations",
);
assert.doesNotMatch(
  messageList,
  /stripCitationMarkers\(result\.rationale\)/,
  "ChatMessageList must not strip inline citation markers from graded quiz rationales",
);

// 16. Detached run recovery: owner-scoped storage, non-regressing merges, bounded polling, and UI wiring.
{
  const createMemoryStorage = () => {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      key(index: number) {
        return [...map.keys()][index] ?? null;
      },
      getItem(key: string) {
        return map.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        map.set(key, value);
      },
      removeItem(key: string) {
        map.delete(key);
      },
      keys: () => [...map.keys()],
    };
  };

  // 16a. Thread.activeRunId cleared by patchThreadAfterDirect when present.
  const patchedWithActive = patchThreadAfterDirect(
    { id: "t-active", title: "New chat", updatedAt: "1", activeRunId: "run-1" },
    "a-1",
    "Pharmacology",
  );
  assert.equal(patchedWithActive.activeRunId, null);
  assert.equal(patchedWithActive.headId, "a-1");
  assert.equal(patchedWithActive.title, "Pharmacology");

  // 16b. Owner-scoped sessionStorage isolation across student-a, student-b, and guest.
  const storage = createMemoryStorage();
  const studentAScope = buildRunOwnerScope({
    accountId: "student-a",
    expectsSignedIn: true,
  });
  const studentBScope = buildRunOwnerScope({
    accountId: "student-b",
    expectsSignedIn: true,
  });
  const guestScope = buildRunOwnerScope({
    expectsSignedIn: false,
    tutorId: "pk",
  });
  assert.notEqual(studentAScope, studentBScope);
  assert.notEqual(studentAScope, guestScope);

  saveActiveRun(storage, studentAScope, {
    threadId: "thread-1",
    runId: "run-a",
    assistantId: "asst-a",
    payload: { id: "run-a", text: "Student A secret question", model: "m1", effort: "low" },
    savedAt: 1_000,
  });
  saveActiveRun(storage, guestScope, {
    threadId: "thread-1",
    runId: "run-guest",
    assistantId: "asst-g",
    payload: { id: "run-guest", text: "Guest question", model: "m1", effort: "off" },
    savedAt: 1_000,
  });

  assert.equal(
    loadActiveRun(storage, studentBScope, "thread-1", 2_000),
    null,
    "student-b must never read student-a active run metadata",
  );
  const loadedA = loadActiveRun(storage, studentAScope, "thread-1", 2_000);
  assert.equal(loadedA?.runId, "run-a");
  assert.equal(loadedA?.payload.text, "Student A secret question");
  const loadedGuest = loadActiveRun(storage, guestScope, "thread-1", 2_000);
  assert.equal(loadedGuest?.runId, "run-guest");

  // TTL expiry prunes stale entries.
  assert.equal(
    loadActiveRun(storage, studentAScope, "thread-1", 1_000 + ACTIVE_RUN_STORAGE_TTL_MS + 1),
    null,
    "expired active run entry is pruned on read",
  );
  assert.equal(storage.getItem(activeRunStorageKey(studentAScope, "thread-1")), null);

  // purgeForeignActiveRuns removes other accounts' entries on user switch.
  saveActiveRun(storage, studentAScope, {
    threadId: "thread-2",
    runId: "run-a2",
    payload: { id: "run-a2" },
    savedAt: 5_000,
  });
  saveActiveRun(storage, studentBScope, {
    threadId: "thread-3",
    runId: "run-b3",
    payload: { id: "run-b3" },
    savedAt: 5_000,
  });
  purgeForeignActiveRuns(
    storage,
    buildRunAccountScope({ accountId: "student-b", expectsSignedIn: true }),
  );
  assert.equal(loadActiveRun(storage, studentAScope, "thread-2", 6_000), null);
  assert.equal(loadActiveRun(storage, guestScope, "thread-1", 6_000), null);
  assert.equal(loadActiveRun(storage, studentBScope, "thread-3", 6_000)?.runId, "run-b3");

  // clearActiveRun and clearAllActiveRuns (sign-out).
  storage.setItem("unrelated.key", "keep-me");
  clearAllActiveRuns(storage);
  assert.equal(
    storage.keys().filter((k) => k.startsWith(ACTIVE_RUN_STORAGE_PREFIX)).length,
    0,
    "sign-out clears all active run replay entries",
  );
  assert.equal(storage.getItem("unrelated.key"), "keep-me");
  clearActiveRun(storage, studentBScope, "thread-3");

  // 16c. Non-regressing replay delta merge & pending message recovery merge.
  assert.equal(
    mergeReplayDeltaText("Already streamed partial text", "Already"),
    "Already streamed partial text",
    "shorter replay prefix must not overwrite newer streamed text",
  );
  assert.equal(
    mergeReplayDeltaText(
      "Already streamed partial text",
      "Already streamed partial text and more!",
    ),
    "Already streamed partial text and more!",
    "longer replay text resumes seamlessly without duplicating prefix",
  );

  const localMessages: Message[] = [
    { id: "u1", role: "user", text: "Explain half-life" },
    {
      id: "a1",
      parentId: "u1",
      role: "assistant",
      text: "Half-life is the time required for plasma concentration to drop by 50%",
      status: "pending",
      reasoning: "Longer local reasoning",
      citations: [{ id: "S1", label: "PK Lecture", href: "/pk" }],
      thinkingSeconds: 3,
    },
  ];
  const shorterPendingFromServer: Message[] = [
    { id: "u1", role: "user", text: "Explain half-life" },
    { id: "a1", parentId: "u1", role: "assistant", text: "", status: "pending" },
  ];
  const mergedPending = mergeRecoveredMessages(localMessages, shorterPendingFromServer);
  assert.equal(
    mergedPending[1].text,
    localMessages[1].text,
    "GET /threads/:id empty pending row must not wipe already-streamed partial text",
  );
  assert.equal(mergedPending[1].reasoning, "Longer local reasoning");
  assert.deepEqual(mergedPending[1].citations, localMessages[1].citations);
  assert.equal(mergedPending[1].thinkingSeconds, 3);

  const finalizedFromServer: Message[] = [
    { id: "u1", role: "user", text: "Explain half-life" },
    {
      id: "a1",
      parentId: "u1",
      role: "assistant",
      text: "Final concise answer.",
      status: "complete",
    },
  ];
  const mergedFinal = mergeRecoveredMessages(localMessages, finalizedFromServer);
  assert.equal(mergedFinal[1].status, "complete");
  assert.equal(mergedFinal[1].text, "Final concise answer.");
  assert.equal(mergedFinal[1].thinkingSeconds, 3);

  // 16d. Replay fallback status classification & live pending detection.
  assert.equal(shouldFallbackToPollingAfterReplayStatus(409), true);
  assert.equal(shouldFallbackToPollingAfterReplayStatus(429), true);
  assert.equal(shouldFallbackToPollingAfterReplayStatus(503), true);
  assert.equal(shouldFallbackToPollingAfterReplayStatus(401), false);
  assert.equal(hasLivePendingRun({ activeRunId: "run-1" }, []), true);
  assert.equal(
    hasLivePendingRun({ activeRunId: null }, [
      { role: "assistant", status: "pending" },
    ]),
    true,
  );
  assert.equal(
    hasLivePendingRun({ activeRunId: null }, [
      { role: "assistant", status: "complete" },
    ]),
    false,
  );
  assert.equal(findPendingAssistant(localMessages)?.id, "a1");

  // 16e. Deterministic bounded polling: completes on terminal status, respects 125s lease + 1 final fetch, handles 401, and aborts cleanly.
  assert.equal(RUN_LEASE_MS, 125_000);
  assert.equal(nextRecoveryPollDelayMs(0, 0), 1_500);
  assert.equal(nextRecoveryPollDelayMs(0, RUN_LEASE_MS), null);

  // Case 1: Recovers after transient error and finishes on 3rd poll.
  {
    let clock = 0;
    let calls = 0;
    const updates: string[] = [];
    const controller = new AbortController();
    const res = await runBoundedThreadPoll({
      signal: controller.signal,
      now: () => clock,
      sleep: async (ms, sig) => {
        if (sig.aborted) return false;
        clock += ms;
        return true;
      },
      fetchDetail: async () => {
        calls++;
        if (calls === 1) throw new Error("network blip");
        if (calls === 2) {
          return {
            thread: { id: "t1", title: "T", updatedAt: "1", activeRunId: "r1" },
            messages: [{ id: "a1", role: "assistant", text: "Halfway", status: "pending" }],
          };
        }
        return {
          thread: { id: "t1", title: "T", updatedAt: "2", activeRunId: null },
          messages: [{ id: "a1", role: "assistant", text: "Completed!", status: "complete" }],
        };
      },
      onUpdate: (detail) => updates.push(detail.messages[0]?.status ?? ""),
    });
    assert.equal(res.status, "completed");
    assert.equal(calls, 3);
    assert.deepEqual(updates, ["pending", "complete"]);
  }

  // Case 2: Abandoned run stops after 125s lease window + exactly 1 final reconciliation fetch.
  {
    let clock = 0;
    let calls = 0;
    const controller = new AbortController();
    const res = await runBoundedThreadPoll({
      signal: controller.signal,
      now: () => clock,
      sleep: async (ms, sig) => {
        if (sig.aborted) return false;
        clock += ms;
        return true;
      },
      fetchDetail: async () => {
        calls++;
        return {
          thread: { id: "t1", title: "T", updatedAt: "1", activeRunId: "r-stalled" },
          messages: [{ id: "a1", role: "assistant", text: "", status: "pending" }],
        };
      },
    });
    assert.equal(res.status, "timed-out");
    assert.ok(clock >= RUN_LEASE_MS, "polling ran through the 125s lease window");
    assert.ok(calls >= 2 && calls <= 25, `bounded poll count (${calls}) stops cleanly`);
  }

  // Case 3: HTTP 401 session expiration stops polling immediately without deleting server state.
  {
    let clock = 0;
    let calls = 0;
    const controller = new AbortController();
    const res = await runBoundedThreadPoll({
      signal: controller.signal,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        return true;
      },
      fetchDetail: async () => {
        calls++;
        throw new ChatRequestError("Your session expired. Sign in to continue.", 401);
      },
    });
    assert.equal(res.status, "auth-expired");
    assert.equal(calls, 1, "401 stops recovery immediately on first auth failure");
  }

  // Case 4: Thread switch / unmount aborts polling immediately with zero stale updates.
  {
    let clock = 0;
    let updates = 0;
    const controller = new AbortController();
    const res = await runBoundedThreadPoll({
      signal: controller.signal,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        controller.abort();
        return false;
      },
      fetchDetail: async () => ({
        thread: { id: "t1", title: "T", updatedAt: "1", activeRunId: null },
        messages: [{ id: "a1", role: "assistant", text: "Stale", status: "complete" }],
      }),
      onUpdate: () => {
        updates++;
      },
    });
    assert.equal(res.status, "aborted");
    assert.equal(updates, 0, "aborted poll never emits stale thread updates");
  }

  // 16f. Source wiring checks for ChatDesk.tsx, ChatMessageList.tsx, and Shell.tsx.
  const shell = read("components/finals/Shell.tsx");
  assert.match(
    desk,
    /saveActiveRun\(getSessionStorage\(\), runOwnerScope/,
    "ChatDesk stores owner-scoped active run metadata on event: start",
  );
  assert.match(
    desk,
    /if \(!ended && activeAssistantId\) \{[\s\S]{0,220}runRecoveryLoop\(/,
    "ChatDesk reattaches via runRecoveryLoop on mid-stream disconnect before done",
  );
  assert.match(
    desk,
    /if \(hasLivePendingRun\(d\.thread, d\.messages\)\) \{[\s\S]{0,220}startStandaloneRecoveryRef\.current\(/,
    "ChatDesk open() automatically enters recovery when thread has activeRunId or pending assistant row",
  );
  assert.match(
    desk,
    /runRef\.current \?\?\s*currentRef\.current\?\.activeRunId \?\?\s*current\?\.activeRunId/,
    "ChatDesk stop() binds to thread.activeRunId when runRef.current is empty after reload",
  );
  assert.match(
    shell,
    /clearAllActiveRuns\(window\.sessionStorage\)/,
    "Shell.tsx clears active run replay entries from sessionStorage on sign-out",
  );
  assert.match(
    messageList,
    /const isPendingAssistant = m\.role === "assistant" && m\.status === "pending";/,
    "ChatMessageList detects pending assistant turns even when streamingMessageId is null",
  );
  assert.match(
    messageList,
    /const actionsDisabled = busy \|\| isPendingAssistant \|\| hasActiveRun;/,
    "ChatMessageList disables Regenerate and Quiz me while a run is active",
  );
}

// 17. Direct run start clears sent one-message skillIds without clearing threadSkillIds,
// and ChatComposer distinguishes one-message vs whole-chat skill pills.
{
  const startEventIdx = desk.indexOf('if (event === "start") {');
  const directBranchStart = desk.indexOf("if (pending.direct) {", startEventIdx);
  const directBranchEnd = desk.indexOf("setMessages((m) => {", directBranchStart);
  assert.ok(
    startEventIdx > 0 && directBranchStart > startEventIdx && directBranchEnd > directBranchStart,
    "Found event === start direct-send branch in ChatDesk",
  );
  const directBranchBody = desk.slice(directBranchStart, directBranchEnd);
  assert.match(
    directBranchBody,
    /const snapshotSkills = new Set\(pending\.skillIds\);/,
    "event === start direct branch snapshots pending.skillIds",
  );
  assert.match(
    directBranchBody,
    /setSkillIds\(\(prev\) =>\s*prev\.filter\(\(id\) => !snapshotSkills\.has\(id\)\),\s*\);/,
    "event === start direct branch clears only sent one-message skillIds",
  );
  assert.doesNotMatch(
    directBranchBody,
    /setThreadSkillIds\(/,
    "event === start direct branch preserves whole-chat threadSkillIds",
  );

  const composerMarkup = renderToStaticMarkup(
    createElement(ChatComposer, {
      text: "",
      onTextChange: () => {},
      onSend: () => {},
      onStop: () => {},
      busy: false,
      status: "",
      error: "",
      onRetryError: () => {},
      onDismissError: () => {},
      canSend: true,
      editing: false,
      onCancelEdit: () => {},
      models: [],
      model: "gpt-5",
      effort: "medium",
      onSelectModel: () => {},
      skills: [
        { id: "s-msg", slug: "flashcards", name: "Flashcards", description: "", instructions: "" },
        { id: "s-chat", slug: "soap-notes", name: "SOAP Notes", description: "", instructions: "" },
        { id: "s-both", slug: "mnemonics", name: "Mnemonics", description: "", instructions: "" },
      ],
      skillIds: ["s-msg", "s-both"],
      threadSkillIds: ["s-chat", "s-both"],
      onRemoveSkill: () => {},
      onActivateSkill: () => {},
      sourceIds: [],
      evidenceOnly: false,
      onClearSources: () => {},
      files: [],
      onAddFiles: () => {},
      onRemoveFile: () => {},
      attachments: [],
      selectedAttachments: [],
      onToggleAttachment: () => {},
      onOpenSkills: () => {},
      onOpenSources: () => {},
      onOpenFiles: () => {},
      contextPercent: 12,
      hasCompacted: false,
      focusSignal: 0,
    }),
  );

  assert.match(
    composerMarkup,
    /<span class="chat-pill is-skill is-skill-message"><span class="chat-pill-name">@flashcards<\/span><span class="chat-pill-scope">This message<\/span><button[^>]*aria-label="Remove this message skill Flashcards"/,
    "ChatComposer renders one-message skill pill with is-skill-message class, This message label, and scoped aria-label",
  );
  assert.match(
    composerMarkup,
    /<span class="chat-pill is-skill is-skill-thread"><span class="chat-pill-name">@soap-notes<\/span><span class="chat-pill-scope">This chat<\/span><button[^>]*aria-label="Remove this chat skill SOAP Notes"/,
    "ChatComposer renders whole-chat skill pill with is-skill-thread class, This chat label, and scoped aria-label",
  );
  assert.match(
    composerMarkup,
    /<span class="chat-pill is-skill is-skill-thread"><span class="chat-pill-name">@mnemonics<\/span><span class="chat-pill-scope">This chat<\/span><button[^>]*aria-label="Remove this chat skill Mnemonics"/,
    "Skill enabled in both scopes renders as This chat pill",
  );
  assert.equal(
    (composerMarkup.match(/@mnemonics/g) ?? []).length,
    1,
    "Skill enabled in both scopes renders only a single pill",
  );
  assert.match(
    chatCss,
    /\.chat-pill\.is-skill-thread\s*\{/,
    "chat.css styles whole-chat skill pills",
  );
  assert.match(
    chatCss,
    /\.chat-pill\.is-skill-message\s*\{/,
    "chat.css styles one-message skill pills",
  );
}

// 17. ChatComposer source pill and ComposerPlusMenu badge render all four combinations of sourceIds and evidenceOnly.
{
  const baseComposerProps = {
    text: "",
    onTextChange: noop,
    onSend: noop,
    onStop: noop,
    busy: false,
    status: "",
    error: "",
    onRetryError: noop,
    onDismissError: noop,
    canSend: false,
    editing: false,
    onCancelEdit: noop,
    models: [],
    model: "",
    effort: "medium",
    onSelectModel: noop,
    skills: [],
    skillIds: [],
    threadSkillIds: [],
    onRemoveSkill: noop,
    onActivateSkill: noop,
    onClearSources: noop,
    files: [],
    onAddFiles: noop,
    onRemoveFile: noop,
    attachments: [],
    selectedAttachments: [],
    onToggleAttachment: noop,
    onOpenSkills: noop,
    onOpenSources: noop,
    onOpenFiles: noop,
    contextPercent: 0,
    hasCompacted: false,
    focusSignal: 0,
  };

  const baseMenuProps = {
    activeSkillCount: 0,
    threadFileCount: 0,
    onAttachClick: noop,
    onOpenSkills: noop,
    onOpenSources: noop,
    onOpenFiles: noop,
  };

  // (a) No sources, evidenceOnly = false -> pill and badge omitted.
  const composerNone = renderToStaticMarkup(
    createElement(ChatComposer, {
      ...baseComposerProps,
      sourceIds: [],
      evidenceOnly: false,
    }),
  );
  assert.doesNotMatch(
    composerNone,
    /chat-pill is-source/,
    "ChatComposer omits source pill when no sources are selected and evidenceOnly is false",
  );
  assert.doesNotMatch(
    composerNone,
    /chat-menu-badge/,
    "ChatComposer plus menu omits source badge when no sources are selected and evidenceOnly is false",
  );

  const menuNone = renderToStaticMarkup(
    createElement(ComposerPlusMenu, {
      ...baseMenuProps,
      focusedSourceCount: 0,
      evidenceOnly: false,
    }),
  );
  assert.doesNotMatch(
    menuNone,
    /chat-menu-badge/,
    "ComposerPlusMenu omits badge when focusedSourceCount is 0 and evidenceOnly is false",
  );

  // (b) No sources, evidenceOnly = true -> "Sources only" pill and "Only" badge.
  const composerOnly = renderToStaticMarkup(
    createElement(ChatComposer, {
      ...baseComposerProps,
      sourceIds: [],
      evidenceOnly: true,
    }),
  );
  assert.match(
    composerOnly,
    /class="chat-pill-label-btn"><span class="chat-pill-name">Sources only<\/span><\/button>/,
    "ChatComposer shows Sources only pill when evidenceOnly is true with no selected sources",
  );
  assert.match(
    composerOnly,
    /aria-label="Reset source focus"/,
    "ChatComposer keeps Reset source focus button when evidenceOnly is true",
  );

  const menuOnly = renderToStaticMarkup(
    createElement(ComposerPlusMenu, {
      ...baseMenuProps,
      focusedSourceCount: 0,
      evidenceOnly: true,
    }),
  );
  assert.match(
    menuOnly,
    /<span class="chat-menu-badge">Only<\/span>/,
    "ComposerPlusMenu shows Only badge when focusedSourceCount is 0 and evidenceOnly is true",
  );

  // (c) Selected sources (singular & plural), evidenceOnly = false -> count only.
  const composerOne = renderToStaticMarkup(
    createElement(ChatComposer, {
      ...baseComposerProps,
      sourceIds: ["src-1"],
      evidenceOnly: false,
    }),
  );
  assert.match(
    composerOne,
    /class="chat-pill-label-btn"><span class="chat-pill-name">1 source<\/span><\/button>/,
    "ChatComposer uses singular grammar for 1 source without evidenceOnly",
  );

  const composerThree = renderToStaticMarkup(
    createElement(ChatComposer, {
      ...baseComposerProps,
      sourceIds: ["src-1", "src-2", "src-3"],
      evidenceOnly: false,
    }),
  );
  assert.match(
    composerThree,
    /class="chat-pill-label-btn"><span class="chat-pill-name">3 sources<\/span><\/button>/,
    "ChatComposer uses plural grammar for 3 sources without evidenceOnly",
  );

  const menuThree = renderToStaticMarkup(
    createElement(ComposerPlusMenu, {
      ...baseMenuProps,
      focusedSourceCount: 3,
      evidenceOnly: false,
    }),
  );
  assert.match(
    menuThree,
    /<span class="chat-menu-badge">3<\/span>/,
    "ComposerPlusMenu shows count badge when focusedSourceCount > 0 and evidenceOnly is false",
  );

  // (d) Selected sources (singular & plural), evidenceOnly = true -> combined count + strict label/badge.
  const composerOneStrict = renderToStaticMarkup(
    createElement(ChatComposer, {
      ...baseComposerProps,
      sourceIds: ["src-1"],
      evidenceOnly: true,
    }),
  );
  assert.match(
    composerOneStrict,
    /class="chat-pill-label-btn"><span class="chat-pill-name">1 source · Sources only<\/span><\/button>/,
    "ChatComposer shows singular source count alongside Sources only",
  );
  assert.match(
    composerOneStrict,
    /<span class="chat-menu-badge">1 · Only<\/span>/,
    "ChatComposer plus menu shows 1 · Only badge when 1 source and evidenceOnly are active",
  );

  const composerThreeStrict = renderToStaticMarkup(
    createElement(ChatComposer, {
      ...baseComposerProps,
      sourceIds: ["src-1", "src-2", "src-3"],
      evidenceOnly: true,
    }),
  );
  assert.match(
    composerThreeStrict,
    /class="chat-pill-label-btn"><span class="chat-pill-name">3 sources · Sources only<\/span><\/button>/,
    "ChatComposer shows plural source count alongside Sources only",
  );
  assert.match(
    composerThreeStrict,
    /<span class="chat-menu-badge">3 · Only<\/span>/,
    "ChatComposer plus menu shows 3 · Only badge when 3 sources and evidenceOnly are active",
  );

  const menuOneStrict = renderToStaticMarkup(
    createElement(ComposerPlusMenu, {
      ...baseMenuProps,
      focusedSourceCount: 1,
      evidenceOnly: true,
    }),
  );
  assert.match(
    menuOneStrict,
    /<span class="chat-menu-badge">1 · Only<\/span>/,
    "ComposerPlusMenu shows 1 · Only badge when focusedSourceCount is 1 and evidenceOnly is true",
  );

  const menuThreeStrict = renderToStaticMarkup(
    createElement(ComposerPlusMenu, {
      ...baseMenuProps,
      focusedSourceCount: 3,
      evidenceOnly: true,
    }),
  );
  assert.match(
    menuThreeStrict,
    /<span class="chat-menu-badge">3 · Only<\/span>/,
    "ComposerPlusMenu shows 3 · Only badge when focusedSourceCount is 3 and evidenceOnly is true",
  );
}

// 18. Composer resend runId idempotency and post-POST /threads "new" draft cleanup.
{
  const samePayload: Omit<ComparablePendingSend, "runId"> = {
    prompt: "Explain first-pass metabolism.",
    direct: true,
    editing: "msg-user-1",
    extra: { editId: "msg-user-1" },
    studyContext: { label: "Lecture 4", context: "PK" },
    model: "deepseek",
    effort: "off",
    study: true,
    quiz: false,
    preferences: initialPreferences(),
    skillIds: ["skill-1"],
    threadSkillIds: ["tskill-1"],
    sourceIds: ["src-1"],
    evidenceOnly: false,
    ocr: false,
    selectedAttachmentIds: ["att-1"],
    threadId: "thread-1",
    uploadSignatures: [],
  };
  const failedPending: ComparablePendingSend = {
    runId: "run-failed-123",
    ...samePayload,
  };
  assert.equal(
    resolveResendRunId(failedPending, samePayload, () => "run-fresh"),
    "run-failed-123",
    "resending identical failed composer payload reuses pendingSendRef.current.runId",
  );
  assert.equal(
    resolveResendRunId(failedPending, { ...samePayload, prompt: "Changed prompt" }, () => "run-fresh"),
    "run-fresh",
    "changing prompt generates a fresh runId",
  );
  assert.equal(
    resolveResendRunId(failedPending, { ...samePayload, threadId: "thread-2" }, () => "run-fresh"),
    "run-fresh",
    "switching thread generates a fresh runId",
  );
  assert.equal(
    resolveResendRunId(failedPending, { ...samePayload, editing: "msg-user-2", extra: { editId: "msg-user-2" } }, () => "run-fresh"),
    "run-fresh",
    "changing edit target generates a fresh runId",
  );
  assert.equal(
    resolveResendRunId(failedPending, { ...samePayload, effort: "high" }, () => "run-fresh"),
    "run-fresh",
    "changing options generates a fresh runId",
  );
  assert.equal(
    resolveResendRunId(null, samePayload, () => "run-fresh"),
    "run-fresh",
    "no prior failed send generates a fresh runId",
  );

  // Simulate POST /threads succeeding followed by HTTP 401 on POST /runs:
  // deleting "new" immediately after thread creation ensures zero "new" drafts and one created-thread draft.
  const postCreateMap = new Map<string, ThreadDraft>([
    [
      "new",
      {
        text: "Draft before 401",
        files: [],
        preferences: initialPreferences(),
        editing: null,
        skillIds: [],
        sourceIds: [],
        evidenceOnly: false,
        selectedAttachments: [],
      },
    ],
  ]);
  const postCreateStorageMap = new Map<string, string>();
  const postCreateStorage = {
    getItem: (k: string) => postCreateStorageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      postCreateStorageMap.set(k, v);
    },
    removeItem: (k: string) => {
      postCreateStorageMap.delete(k);
    },
  };
  persistThreadDrafts(postCreateStorage, "p2.chat.drafts.post-create", postCreateMap);
  // Thread created -> carryNewDraftToThread moves "new" onto the created thread.
  assert.equal(
    carryNewDraftToThread(postCreateMap, "thread-created-99"),
    true,
    'thread creation carries the unsent "new" draft onto the created thread',
  );
  persistThreadDrafts(postCreateStorage, "p2.chat.drafts.post-create", postCreateMap);
  // Non-401 failure after thread creation (HTTP 500 / dropped connection): the prompt must
  // survive under the created thread instead of being dropped with the "new" key.
  const afterNon401Failure = restoreThreadDrafts(
    postCreateStorage.getItem("p2.chat.drafts.post-create"),
  );
  assert.equal(afterNon401Failure.has("new"), false, 'thread creation leaves zero draft entries under "new"');
  assert.equal(afterNon401Failure.size, 1, "non-401 run failure leaves exactly one draft entry");
  assert.equal(afterNon401Failure.get("thread-created-99")?.text, "Draft before 401");
  // HTTP 401 -> markSessionExpired saves draft under created.id (already carried).
  persistThreadDrafts(postCreateStorage, "p2.chat.drafts.post-create", postCreateMap);
  const after401 = restoreThreadDrafts(postCreateStorage.getItem("p2.chat.drafts.post-create"));
  assert.equal(after401.has("new"), false, 'post-creation HTTP 401 leaves zero draft entries under "new"');
  assert.equal(after401.size, 1, "post-creation HTTP 401 leaves exactly one draft entry");
  assert.equal(after401.get("thread-created-99")?.text, "Draft before 401");

  // carryNewDraftToThread: empty drafts are dropped without leaving a "new" key behind, and a
  // composer snapshot that never reached the draft map is still carried.
  const carryEmpty = new Map<string, ThreadDraft>([
    [
      "new",
      {
        text: "   ",
        files: [],
        preferences: initialPreferences(),
        editing: null,
        skillIds: [],
        sourceIds: [],
        evidenceOnly: false,
        selectedAttachments: [],
      },
    ],
  ]);
  assert.equal(
    carryNewDraftToThread(carryEmpty, "thread-a"),
    false,
    'carryNewDraftToThread ignores a content-free "new" draft',
  );
  assert.equal(carryEmpty.has("new"), false, 'carryNewDraftToThread always removes the "new" key');
  assert.equal(carryEmpty.size, 0, "carryNewDraftToThread leaves no entry for a content-free draft");

  const carryLive = new Map<string, ThreadDraft>();
  assert.equal(
    carryNewDraftToThread(carryLive, "thread-b", {
      text: "Live composer text",
      files: [],
      preferences: initialPreferences(),
      editing: null,
      skillIds: [],
      sourceIds: [],
      evidenceOnly: false,
      selectedAttachments: [],
    }),
    true,
    "carryNewDraftToThread falls back to the live composer snapshot",
  );
  assert.equal(carryLive.get("thread-b")?.text, "Live composer text");
  assert.equal(carryLive.has("new"), false, "live-snapshot carry leaves no entry under \"new\"");

  // ChatDesk.tsx source wiring checks.
  assert.match(
    desk,
    /draftBaselineRef\.current = created\.id;\s*draftDirtyRef\.current = false;[\s\S]{0,400}carryNewDraftToThread\(/,
    'ChatDesk hands the "new" draft to the created thread after POST /threads returns created.id',
  );
  assert.doesNotMatch(
    desk,
    /draftBaselineRef\.current = created\.id;\s*draftDirtyRef\.current = false;\s*clearDraftFor\("new"\);/,
    'ChatDesk must not discard the "new" draft on thread creation',
  );
  assert.match(
    desk,
    /resolveResendRunId\(previousComparable, nextCandidate\)/,
    "ChatDesk send reuses pendingSendRef.current.runId via resolveResendRunId",
  );
}

console.log(
  "All chat streaming, reconciliation, citation popover, flashcard, tutor status, auth recovery, edit-stash, thread-skill PATCH, markdown error boundary, content-gated plugin, sidebar search/error recovery, and detached run recovery assertions passed.",
);
