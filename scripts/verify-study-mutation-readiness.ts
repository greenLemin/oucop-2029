import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { isStudyRetryableError } from "../components/finals/useStudy";
import { extractHighlightQuery } from "../lib/finals/citation-navigation";
import type { StudyState } from "../components/finals/MistakeNoteControls";
import type { Library } from "../components/chat/StudyOptions";
import type { Message } from "../components/chat/types";
import type { StudyItem } from "../lib/finals/study-items";

// 1. Shared retryable-error signal classification
for (const retryableStatus of [
  "Study storage unavailable. Reload to retry.",
  "Saved locally · retry when online",
  "Could not save. Check device storage.",
  "Sync delayed",
]) {
  assert.equal(
    isStudyRetryableError(retryableStatus),
    true,
    `Expected "${retryableStatus}" to be classified as a retryable study error`,
  );
}

for (const nonRetryableStatus of [
  "",
  "Loading…",
  "Saving…",
  "Synced",
  "Saved on this device",
  "Still loading. Your changes will save when ready.",
]) {
  assert.equal(
    isStudyRetryableError(nonRetryableStatus),
    false,
    `Expected "${nonRetryableStatus}" NOT to be classified as a retryable study error`,
  );
}

// 2. Load React components with CSS module stub hook
const root = process.cwd();
const styleStubHook = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

let StudyDesk: typeof import("../components/finals/StudyDesk").default;
let NextFocusRibbon: typeof import("../components/finals/StudyDesk").NextFocusRibbon;
let MistakeNoteDrawer: typeof import("../components/finals/MistakeNoteControls").MistakeNoteDrawer;
let itemCitations: typeof import("../components/finals/StudyDesk").itemCitations;
let buildStudyCitationRequest: typeof import("../components/finals/StudyDesk").buildStudyCitationRequest;
let SaveResponse: typeof import("../components/chat/StudyOptions").SaveResponse;
let savedResponseSources: typeof import("../components/chat/StudyOptions").savedResponseSources;
let mergeQuizCitations: typeof import("../components/chat/ChatMessageList").mergeQuizCitations;

try {
  const studyDeskMod = await import(
    pathToFileURL(path.join(root, "components/finals/StudyDesk.tsx")).href
  );
  StudyDesk = studyDeskMod.default;
  NextFocusRibbon = studyDeskMod.NextFocusRibbon;
  itemCitations = studyDeskMod.itemCitations;
  buildStudyCitationRequest = studyDeskMod.buildStudyCitationRequest;

  const mistakeNoteMod = await import(
    pathToFileURL(path.join(root, "components/finals/MistakeNoteControls.tsx")).href
  );
  MistakeNoteDrawer = mistakeNoteMod.MistakeNoteDrawer;

  const studyOptionsMod = await import(
    pathToFileURL(path.join(root, "components/chat/StudyOptions.tsx")).href
  );
  SaveResponse = studyOptionsMod.SaveResponse;
  savedResponseSources = studyOptionsMod.savedResponseSources;

  const chatMessageListMod = await import(
    pathToFileURL(path.join(root, "components/chat/ChatMessageList.tsx")).href
  );
  mergeQuizCitations = chatMessageListMod.mergeQuizCitations;
} finally {
  styleStubHook.deregister();
}

const now = 1_760_000_000_000;
const sampleItems: StudyItem[] = [
  {
    id: "card-1",
    kind: "card",
    title: "What is steady-state time?",
    body: "4 to 5 half-lives.",
    updatedAt: now,
  },
  {
    id: "card-suspended",
    kind: "card",
    title: "Suspended card",
    body: "Hidden from active queue.",
    suspended: true,
    updatedAt: now,
  },
  {
    id: "guide-1",
    kind: "guide",
    title: "PK Summary Guide",
    body: "Clearance and half-life formulas.",
    updatedAt: now,
  },
  {
    id: "mistake:q-1",
    kind: "note",
    title: "Vancomycin loading dose",
    body: "Use 25-30 mg/kg for serious MRSA infections.",
    category: "Calculation",
    updatedAt: now,
  },
];

function makeStudy(overrides: Partial<StudyState> = {}): StudyState {
  const status = overrides.status ?? "Synced";
  const items = overrides.items ?? sampleItems;
  return {
    items,
    itemsById: new Map(items.map((item) => [item.id, item])),
    save: () => true,
    saveMany: () => true,
    patch: () => true,
    remove: () => true,
    status,
    ready: true,
    retryableError: isStudyRetryableError(status),
    retry: () => {},
    syncRevision: 0,
    ...overrides,
  };
}

// 3. NextFocusRibbon inline retry control behavior
{
  const healthyRibbon = renderToStaticMarkup(
    React.createElement(NextFocusRibbon, {
      coverage: [],
      misses: [],
      study: makeStudy({ status: "Synced", ready: true }),
      clock: now,
    }),
  );
  assert.ok(healthyRibbon.includes("Synced"));
  assert.equal(
    healthyRibbon.includes(">Retry<"),
    false,
    "NextFocusRibbon must hide Retry button when storage is healthy",
  );

  const loadingRibbon = renderToStaticMarkup(
    React.createElement(NextFocusRibbon, {
      coverage: [],
      misses: [],
      study: makeStudy({ status: "Loading…", ready: false }),
      clock: now,
    }),
  );
  assert.ok(loadingRibbon.includes("Loading…"));
  assert.equal(
    loadingRibbon.includes(">Retry<"),
    false,
    "NextFocusRibbon must hide Retry button while loading",
  );

  const initErrorRibbon = renderToStaticMarkup(
    React.createElement(NextFocusRibbon, {
      coverage: [],
      misses: [],
      study: makeStudy({
        status: "Study storage unavailable. Reload to retry.",
        ready: false,
      }),
      clock: now,
    }),
  );
  assert.ok(initErrorRibbon.includes("Study storage unavailable. Reload to retry."));
  assert.ok(
    initErrorRibbon.includes(">Retry<"),
    "NextFocusRibbon must render inline Retry button when storage initialization fails",
  );

  const syncErrorRibbon = renderToStaticMarkup(
    React.createElement(NextFocusRibbon, {
      coverage: [],
      misses: [],
      study: makeStudy({
        status: "Saved locally · retry when online",
        ready: true,
      }),
      clock: now,
    }),
  );
  assert.ok(syncErrorRibbon.includes("Saved locally · retry when online"));
  assert.ok(
    syncErrorRibbon.includes(">Retry<"),
    "NextFocusRibbon must render inline Retry button when sync fails",
  );
}

// 4. MistakeNoteDrawer uses shared retryableError signal
{
  const loadingDrawer = renderToStaticMarkup(
    React.createElement(MistakeNoteDrawer, {
      questionId: "q-1",
      stem: "Vancomycin loading dose",
      study: makeStudy({ status: "Loading…", ready: false }),
    }),
  );
  assert.equal(
    loadingDrawer.includes("Retry loading notes"),
    false,
    "MistakeNoteDrawer must hide Retry loading notes while loading",
  );

  const errorDrawer = renderToStaticMarkup(
    React.createElement(MistakeNoteDrawer, {
      questionId: "q-1",
      stem: "Vancomycin loading dose",
      study: makeStudy({
        status: "Study storage unavailable. Reload to retry.",
        ready: false,
      }),
    }),
  );
  assert.ok(
    errorDrawer.includes("Retry loading notes"),
    "MistakeNoteDrawer must render Retry loading notes when storage fails",
  );
}

// 5. StudyDesk disables write controls when unready and shows loading vs retryable error
{
  const loadingDesk = renderToStaticMarkup(
    React.createElement(StudyDesk, {
      course: "pharmacokinetics",
      coverage: [],
      misses: [],
      initialOpenSections: { suspended: true, saved: true },
      study: makeStudy({ status: "Loading…", ready: false }),
    }),
  );
  assert.ok(
    loadingDesk.includes("Loading…"),
    "StudyDesk must indicate loading status when storage is loading",
  );
  assert.equal(
    loadingDesk.includes(">Retry<"),
    false,
    "StudyDesk must not show Retry button while loading",
  );
  assert.match(
    loadingDesk,
    /<button[^>]*disabled=""[^>]*>Reset plan<\/button>/,
    "StudyDesk must disable Reset plan when storage is unready",
  );
  assert.match(
    loadingDesk,
    /<button[^>]*disabled=""[^>]*>Suspend<\/button>/,
    "StudyDesk must disable Suspend when storage is unready",
  );
  assert.match(
    loadingDesk,
    /<button[^>]*disabled=""[^>]*>\+ New card<\/button>/,
    "StudyDesk must disable + New card when storage is unready",
  );
  assert.match(
    loadingDesk,
    /<button[^>]*disabled=""[^>]*>Resume<\/button>/,
    "StudyDesk must disable Resume when storage is unready",
  );
  assert.match(
    loadingDesk,
    /<button[^>]*disabled=""[^>]*>Delete<\/button>/,
    "StudyDesk must disable Delete triggers when storage is unready",
  );

  const errorDesk = renderToStaticMarkup(
    React.createElement(StudyDesk, {
      course: "pharmacokinetics",
      coverage: [],
      misses: [],
      study: makeStudy({
        status: "Study storage unavailable. Reload to retry.",
        ready: false,
      }),
    }),
  );
  assert.ok(
    errorDesk.includes('role="alert"'),
    "StudyDesk must render an alert region when storage initialization fails",
  );
  assert.ok(
    errorDesk.includes(">Retry<"),
    "StudyDesk must render an inline Retry button when storage initialization fails",
  );

  const healthyDesk = renderToStaticMarkup(
    React.createElement(StudyDesk, {
      course: "pharmacokinetics",
      coverage: [],
      misses: [],
      study: makeStudy({ status: "Synced", ready: true }),
    }),
  );
  assert.equal(
    healthyDesk.includes("storageErrorRow"),
    false,
    "StudyDesk must not render storage error banner when storage is healthy",
  );
  assert.equal(
    healthyDesk.includes("storageLoadingRow"),
    false,
    "StudyDesk must not render storage loading banner when storage is healthy",
  );
  assert.doesNotMatch(
    healthyDesk,
    /<button[^>]*disabled=""[^>]*>Reset plan<\/button>/,
    "StudyDesk must enable Reset plan when storage is ready",
  );
  assert.doesNotMatch(
    healthyDesk,
    /<button[^>]*disabled=""[^>]*>Suspend<\/button>/,
    "StudyDesk must enable Suspend when storage is ready",
  );
}

// 6. SaveResponse gates on library.ready and shows inline error + Retry on failure
function makeLibrary(overrides: Partial<Library> = {}): Library {
  const status = overrides.status ?? "Synced";
  return {
    items: [],
    itemsById: new Map(),
    save: () => true,
    saveMany: () => true,
    remove: () => true,
    status,
    ready: true,
    retryableError: isStudyRetryableError(status),
    retry: () => {},
    href: "/courses/pharmacokinetics?view=tutor&thread=t-1",
    review: "/courses/pharmacokinetics?view=review&section=desk",
    ...overrides,
  };
}

const guideMessage: Message = {
  id: "m-guide",
  role: "assistant",
  text: "Clearance determines maintenance dose rate.",
};

const cardMessage: Message = {
  id: "m-cards",
  role: "assistant",
  text: "Q: What determines maintenance dose rate?\nA: Clearance (CL).",
};

{
  const healthyGuide = renderToStaticMarkup(
    React.createElement(SaveResponse, {
      m: guideMessage,
      library: makeLibrary({ ready: true, status: "Synced" }),
      follow: () => {},
    }),
  );
  assert.match(healthyGuide, /<button type="button">Save guide<\/button>/);
  assert.equal(healthyGuide.includes('role="alert"'), false);
  assert.equal(healthyGuide.includes(">Retry<"), false);

  const loadingGuide = renderToStaticMarkup(
    React.createElement(SaveResponse, {
      m: guideMessage,
      library: makeLibrary({ ready: false, status: "Loading…" }),
      follow: () => {},
    }),
  );
  assert.match(
    loadingGuide,
    /<button type="button" disabled="">Loading study desk…<\/button>/,
    "SaveResponse must disable Save guide and indicate loading when storage is loading",
  );
  assert.equal(
    loadingGuide.includes(">Retry<"),
    false,
    "SaveResponse must hide Retry button while loading",
  );

  const errorGuide = renderToStaticMarkup(
    React.createElement(SaveResponse, {
      m: guideMessage,
      library: makeLibrary({
        ready: false,
        status: "Study storage unavailable. Reload to retry.",
      }),
      follow: () => {},
    }),
  );
  assert.match(
    errorGuide,
    /<button type="button" disabled="">Save guide<\/button>/,
    "SaveResponse must disable Save guide when storage is unavailable",
  );
  assert.ok(
    errorGuide.includes('role="alert"'),
    "SaveResponse must render an alert when storage is unavailable",
  );
  assert.ok(
    errorGuide.includes("Study storage unavailable. Retry to save."),
    "SaveResponse must show plain user-facing unavailable message",
  );
  assert.ok(
    errorGuide.includes(">Retry<"),
    "SaveResponse must render inline Retry button when storage is unavailable",
  );

  const loadingCards = renderToStaticMarkup(
    React.createElement(SaveResponse, {
      m: cardMessage,
      library: makeLibrary({ ready: false, status: "Loading…" }),
      follow: () => {},
    }),
  );
  assert.match(
    loadingCards,
    /<button type="button" disabled="">Loading study desk…<\/button>/,
    "SaveResponse must disable Save cards to Review when storage is loading",
  );
}

// 7. Source guardrails across useStudy, Review, StudyDesk, Exam, and StudyOptions
const useStudySource = fs.readFileSync(path.join(root, "components/finals/useStudy.ts"), "utf8");
assert.match(
  useStudySource,
  /function remove\(id:string\):boolean/,
  "useStudy.remove must return boolean",
);
assert.match(
  useStudySource,
  /export function isStudyRetryableError\(status:string\):boolean/,
  "useStudy must export isStudyRetryableError",
);
assert.match(
  useStudySource,
  /return \{items,itemsById,save,saveMany,patch,remove,status,ready,retryableError,retry,syncRevision\};/,
  "useStudy must expose retryableError",
);

const reviewSource = fs.readFileSync(path.join(root, "components/finals/Review.tsx"), "utf8");
assert.match(
  reviewSource,
  /const studySyncFailed = study\.retryableError;/,
  "Review.tsx must use shared study.retryableError instead of hardcoded status comparisons",
);
assert.doesNotMatch(
  reviewSource,
  /study\.status === "Study storage unavailable\. Reload to retry\."/,
  "Review.tsx must not repeat hardcoded storage error status strings",
);

const studyDeskSource = fs.readFileSync(path.join(root, "components/finals/StudyDesk.tsx"), "utf8");
assert.match(
  studyDeskSource,
  /if \(!activeCard \|\| !study\.ready\) return;[\s\S]*?if \(!ok\) \{[\s\S]*?return;[\s\S]*?setUndoSnapshot/,
  "StudyDesk.gradeActiveCard must verify update() before setting undoSnapshot or clearing state",
);
assert.match(
  studyDeskSource,
  /if \(!undoSnapshot \|\| !study\.ready\) return;[\s\S]*?if \(!save\(\{ \.\.\.restored, updatedAt: timestamp\(\) \}\)\) \{[\s\S]*?return;[\s\S]*?setUndoSnapshot\(null\)/,
  "StudyDesk.handleUndo must verify save() before clearing undoSnapshot",
);
assert.match(
  studyDeskSource,
  /if \(!front \|\| !back \|\| !study\.ready\) return;[\s\S]*?if \(!save\(created\)\) \{[\s\S]*?return;[\s\S]*?setNewCardFront\(''\)/,
  "StudyDesk.handleCreateCard must verify save() before clearing drafts or closing composer",
);
assert.match(
  studyDeskSource,
  /if \(!study\.ready \|\| !save\(nextItem\)\) \{[\s\S]*?setNoteSaveError\([\s\S]*?return;[\s\S]*?setEditingNoteQuestionId\(null\)/,
  "StudyDesk inline Save note must preserve editor and show error when save() fails",
);
assert.match(
  studyDeskSource,
  /confirmDisabled=\{!study\.ready\}[\s\S]*?if \(!allRemoved\) \{[\s\S]*?throw new Error\([\s\S]*?if \(!remove\(deleteTarget\.id\)\) \{[\s\S]*?throw new Error\(/,
  "StudyDesk ConfirmDialog must gate on study.ready and check remove() return values",
);

const examSource = fs.readFileSync(path.join(root, "components/finals/Exam.tsx"), "utf8");
assert.match(
  examSource,
  /handleClipToNote = \(excerpt: string\) => \{[\s\S]*?if \(!ready \|\| !save\(nextItem\)\) \{[\s\S]*?error: true,[\s\S]*?return;[\s\S]*?clearTextSelection\(\);[\s\S]*?Clipped explanation to mistake note\./,
  "Exam.handleClipToNote must verify ready and save() before clearing selection or announcing success",
);
assert.match(
  examSource,
  /handleClipToCard = \(excerpt: string\) => \{[\s\S]*?if \(!ready \|\| !save\(cardItem\)\) \{[\s\S]*?error: true,[\s\S]*?return;[\s\S]*?clearTextSelection\(\);[\s\S]*?Saved flashcard to Study desk\./,
  "Exam.handleClipToCard must verify ready and save() before clearing selection or announcing success",
);
assert.match(
  examSource,
  /if \(!remove\(confidenceId\)\) \{[\s\S]*?return;[\s\S]*?if \(!save\(\{ kind: "note", id: confidenceId/,
  "Exam.handleConfidenceSelect must verify remove() and save() return values",
);
assert.match(
  examSource,
  /showClipRetry && \([\s\S]*?onClick=\{\(\) => \{[\s\S]*?retry\(\);/,
  "Exam clip flow must render an inline Retry button calling retry()",
);

const studyOptionsSource = fs.readFileSync(
  path.join(root, "components/chat/StudyOptions.tsx"),
  "utf8",
);
assert.match(
  studyOptionsSource,
  /disabled=\{!library\.ready \|\| allCardsSaved\}/,
  "SaveResponse must disable Save cards to Review when !library.ready",
);
assert.match(
  studyOptionsSource,
  /disabled=\{!library\.ready \|\| body\.length>65000\}/,
  "SaveResponse must disable Save guide/quiz when !library.ready",
);
assert.match(
  studyOptionsSource,
  /library\.retry\(\)/,
  "SaveResponse must wire inline Retry button to library.retry()",
);

// 8. End-to-end citation ID & excerpt preservation across StudyOptions, StudyDesk, and ChatMessageList
{
  const quizExcerpt =
    "Half-life equals 0.693 divided by the elimination rate constant ke.";
  const quizMessageWithResultSources: Pick<Message, "quiz" | "citations"> = {
    citations: [
      {
        id: "S2",
        label: "Fallback Lecture · p. 9",
        href: "/api/finals/pharmacokinetics/file/doc-2#page=9",
        excerpt: "Fallback excerpt from message citations.",
      },
    ],
    quiz: {
      id: "quiz-1",
      title: "PK Quiz",
      questions: [{ id: "q1", prompt: "What is t1/2?", choices: ["0.693/ke", "ke/0.693"] }],
      attempt: {
        answers: { q1: 0 },
        score: 1,
        total: 1,
        results: [
          {
            id: "q1",
            correct: true,
            answer: 0,
            rationale: "Because t1/2 = 0.693 / ke [S1].",
            source: {
              id: "S1",
              label: "PK Lecture 1 · p. 4",
              href: "/api/finals/pharmacokinetics/file/doc-1#page=4",
              excerpt: `  ${quizExcerpt}  `,
            },
          },
        ],
      },
    },
  };
  assert.deepEqual(
    savedResponseSources(quizMessageWithResultSources),
    [
      {
        id: "S1",
        label: "PK Lecture 1 · p. 4",
        href: "/api/finals/pharmacokinetics/file/doc-1#page=4",
        excerpt: quizExcerpt,
      },
    ],
    "StudyOptions savedResponseSources preserves quiz result source id and trimmed excerpt",
  );

  // Fallback to m.citations when attempt results have no source entries
  const quizMessageWithoutResultSources: Pick<Message, "quiz" | "citations"> = {
    citations: [
      {
        id: "S1",
        label: "PK Lecture 2 · p. 7",
        href: "/api/finals/pharmacokinetics/file/doc-2#page=7",
        excerpt: "Clearance is constant for first-order elimination.",
      },
    ],
    quiz: {
      id: "quiz-2",
      title: "PK Quiz 2",
      questions: [{ id: "q1", prompt: "Order?", choices: ["First", "Zero"] }],
      attempt: {
        answers: { q1: 0 },
        score: 1,
        total: 1,
        results: [
          {
            id: "q1",
            correct: true,
            answer: 0,
            rationale: "First-order clearance is constant [S1].",
          },
        ],
      },
    },
  };
  assert.deepEqual(
    savedResponseSources(quizMessageWithoutResultSources),
    [
      {
        id: "S1",
        label: "PK Lecture 2 · p. 7",
        href: "/api/finals/pharmacokinetics/file/doc-2#page=7",
        excerpt: "Clearance is constant for first-order elimination.",
      },
    ],
    "StudyOptions savedResponseSources falls back to m.citations when attempt results produce an empty source array",
  );

  // StudyDesk itemCitations retains excerpt and buildStudyCitationRequest forwards excerpt + highlightQuery
  const savedItem: StudyItem = {
    id: "answer-quiz-1",
    kind: "quiz",
    title: "PK Quiz",
    body: "1. What is t1/2?\nCorrect answer: 0.693/ke — Because t1/2 = 0.693 / ke [S1].",
    sources: [
      {
        id: "S1",
        label: "PK Lecture 1 · p. 4",
        href: "/api/finals/pharmacokinetics/file/doc-1#page=4",
        excerpt: quizExcerpt,
      },
      {
        label: "Legacy pill without id",
        href: "/api/finals/pharmacokinetics/file/doc-3#page=8",
      },
    ],
    updatedAt: now,
  };
  assert.deepEqual(
    itemCitations(savedItem),
    [
      {
        id: "S1",
        label: "PK Lecture 1 · p. 4",
        href: "/api/finals/pharmacokinetics/file/doc-1#page=4",
        excerpt: quizExcerpt,
      },
    ],
    "StudyDesk itemCitations retains id and excerpt for inline ChatMarkdown citations",
  );

  assert.deepEqual(
    buildStudyCitationRequest(
      "/api/finals/pharmacokinetics/file/doc-1#page=4",
      "PK Lecture 1 · p. 4",
      `  ${quizExcerpt}  `,
    ),
    {
      course: "pharmacokinetics",
      documentId: "doc-1",
      page: 4,
      label: "PK Lecture 1 · p. 4",
      excerpt: quizExcerpt,
      highlightQuery: extractHighlightQuery(quizExcerpt),
    },
    "StudyDesk buildStudyCitationRequest passes trimmed excerpt and extractHighlightQuery(excerpt) to openCitation",
  );
  assert.deepEqual(
    buildStudyCitationRequest(
      "/api/finals/pharmacokinetics/file/doc-3#page=8",
      "Legacy pill without excerpt",
      undefined,
    ),
    {
      course: "pharmacokinetics",
      documentId: "doc-3",
      page: 8,
      label: "Legacy pill without excerpt",
      excerpt: undefined,
      highlightQuery: undefined,
    },
    "StudyDesk buildStudyCitationRequest keeps legacy sources without excerpt working",
  );
  assert.equal(
    buildStudyCitationRequest("/courses/pharmacokinetics", "Course home", quizExcerpt),
    null,
  );

  // ChatMessageList mergeQuizCitations prioritizes result.source for its id and merges m.citations
  const merged = mergeQuizCitations(
    quizMessageWithResultSources.quiz!.attempt!.results[0]!.source,
    quizMessageWithResultSources.quiz!.attempt!.results,
    [
      {
        id: "S1",
        label: "Generic S1",
        href: "/api/finals/pharmacokinetics/file/doc-1#page=4",
        excerpt: "Generic message excerpt.",
      },
      {
        id: "S2",
        label: "Fallback Lecture · p. 9",
        href: "/api/finals/pharmacokinetics/file/doc-2#page=9",
        excerpt: "Fallback excerpt from message citations.",
      },
    ],
  );
  assert.deepEqual(
    merged,
    [
      {
        id: "S1",
        label: "PK Lecture 1 · p. 4",
        href: "/api/finals/pharmacokinetics/file/doc-1#page=4",
        excerpt: quizExcerpt,
      },
      {
        id: "S2",
        label: "Fallback Lecture · p. 9",
        href: "/api/finals/pharmacokinetics/file/doc-2#page=9",
        excerpt: "Fallback excerpt from message citations.",
      },
    ],
    "mergeQuizCitations prioritizes question-specific verified source excerpt and merges message citations",
  );
}

console.log("Study mutation readiness & inline retry verification passed.");
