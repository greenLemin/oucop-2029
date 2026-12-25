import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  directSendTitle,
  isCompactionStatus,
  mergeAttachments,
  mergeFinalizedMessage,
  patchThreadAfterDirect,
  shouldReconcileDirectLocally,
  shouldReconcileWithOpen,
  upsertBranches,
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
  isAuthExpiredError,
  parseChatResponse,
} from "../components/chat/chat-errors";
import {
  filterReferencedCitations,
  normalizeCitationMarkers,
} from "../lib/chat/citations";
import { remarkCitationLinks } from "../components/chat/citations";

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
  [{ label: "PK Lecture 1", href: "/api/finals/pk/file/pk-1" }],
);
assert.deepEqual(
  cardCitationSources(cards[1], citations),
  [{ label: "PK Lecture 2", href: "/api/finals/pk/file/pk-2" }],
);
assert.deepEqual(
  cardCitationSources(cards[2], citations),
  [
    { label: "PK Lecture 1", href: "/api/finals/pk/file/pk-1" },
    { label: "PK Lecture 3", href: "/api/finals/pk/file/pk-3" },
  ],
  "case-insensitive combined markers include both matching sources",
);
assert.deepEqual(cardCitationSources(cards[0], undefined), undefined);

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
assert.match(
  pkg.scripts["verify:ai-exam"],
  /npm run verify:chat-ui/,
  "verify:ai-exam runs verify:chat-ui",
);
assert.match(pkg.scripts["verify:ai-exam"], /npm run verify:chat-runs/);
assert.match(pkg.scripts["verify:ai-exam"], /npm run verify:citation-drawer/);
assert.match(pkg.scripts["verify:ai-exam"], /npm run verify:guest-practice/);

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
assert.match(markdown, /remarkGfm,\s*remarkMath,\s*\[remarkCitationLinks/);
assert.match(markdown, /rehypeKatex/);
assert.match(markdown, /rehypeHighlight/);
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
assert.match(messageList, /memo\(function ChatMessageTurn/);
assert.match(messageList, /const handleOpenCitation = useCallback/);
assert.match(messageList, /const checkpointsByMessage = useMemo/);
assert.match(studyOptions, /<ChatMarkdown text=\{title\} citations=\{citations\} inline \/>/);
assert.match(studyOptions, /cardCitationSources\(c,\s*m\.citations\)/);

// 7. Citation normalization, filtering, and early inline linkification.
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

// 8. Stop flushes stream buffers locally without calling open(), and status badges render.
const stopStart = desk.indexOf("const stop = () => {");
const stopEnd = desk.indexOf("const togglePin", stopStart);
assert.ok(stopStart > 0 && stopEnd > stopStart);
const stopBody = desk.slice(stopStart, stopEnd);
assert.match(stopBody, /flushStreamBuffers\(\);/, "stop() flushes buffered frame tokens");
assert.match(stopBody, /status:\s*"cancelled"/, "stop() marks active assistant message cancelled locally");
assert.match(stopBody, /filterReferencedCitations\(/, "stop() filters unreferenced citations locally");
assert.match(stopBody, /method:\s*"DELETE"/, "stop() cancels server run in background");
assert.doesNotMatch(stopBody, /\bopen\(/, "stop() must not immediately reload the thread via open()");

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

// 9. Signed-in auth header detection, safe JSON parsing, and 401 sign-in recovery.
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

console.log(
  "All chat streaming, reconciliation, citation popover, flashcard, and auth recovery assertions passed.",
);
