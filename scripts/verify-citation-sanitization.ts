import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import {
  filterReferencedCitations,
  finalizeCitationText,
  normalizeCitationMarkers,
  stripCitationMarkers,
} from "../lib/chat/citations";

// 1. Unit tests for shared pure helpers in lib/chat/citations.ts
{
  const sourceText =
    "Clearance follows first-order kinetics [S1] and depends on Vd [s1, S2] plus GFR [S3,  s4].";
  assert.equal(
    stripCitationMarkers(sourceText),
    "Clearance follows first-order kinetics and depends on Vd plus GFR.",
    "stripCitationMarkers removes single and grouped markers case-insensitively",
  );
  assert.equal(
    stripCitationMarkers("Keep plain [brackets] and [Section 1] intact [S12]."),
    "Keep plain [brackets] and [Section 1] intact.",
    "stripCitationMarkers preserves non-citation bracketed text",
  );
  assert.equal(
    stripCitationMarkers("No markers here."),
    "No markers here.",
  );

  const candidates = [
    { id: "S1", label: "Lecture 1 · p. 2", href: "/api/finals/pk/file/l1#page=2", excerpt: "e1" },
    { id: "S2", label: "Lecture 2 · p. 4", href: "/api/finals/pk/file/l2#page=4", excerpt: "e2" },
    { id: "S3", label: "Lecture 3 · p. 6", href: "/api/finals/pk/file/l3#page=6", excerpt: "e3" },
  ] as const;

  const mixed = finalizeCitationText(
    "Half-life uses [s1, S99] and [S2] while [s42] is fabricated.",
    candidates,
  );
  assert.equal(
    mixed.text,
    "Half-life uses [S1](source unverified) and [S2] while (source unverified) is fabricated.",
    "finalizeCitationText expands grouped tags, canonicalizes valid tags to uppercase, and replaces unknown tags",
  );
  assert.deepEqual(
    mixed.citations,
    [candidates[0], candidates[1]],
    "finalizeCitationText returns only referenced candidate citations in order",
  );

  // Idempotency check
  assert.deepEqual(
    finalizeCitationText(mixed.text, candidates),
    mixed,
    "finalizeCitationText is idempotent",
  );

  // Zero candidate citations
  const zeroCandidates = finalizeCitationText(
    "Fabricated [S1] and [s2, S3] claims.",
    [],
  );
  assert.equal(
    zeroCandidates.text,
    "Fabricated (source unverified) and (source unverified)(source unverified) claims.",
    "finalizeCitationText sanitizes all tags when candidate citations are empty",
  );
  assert.deepEqual(zeroCandidates.citations, []);

  // Undefined candidate citations (e.g. client Stop before citations SSE event)
  const undefinedCandidates = finalizeCitationText(
    "Stopped early with [S1] and [s99].",
    undefined,
  );
  assert.equal(
    undefinedCandidates.text,
    "Stopped early with (source unverified) and (source unverified).",
  );
  assert.deepEqual(undefinedCandidates.citations, []);

  // Empty text
  assert.deepEqual(finalizeCitationText("", candidates), { text: "", citations: [] });

  // Lowercase candidate ID still canonicalizes cleanly
  const lowerCandidate = [{ id: "s1", label: "Doc 1", href: "/doc/1" }];
  const lowerRes = finalizeCitationText("Answer [s1]", lowerCandidate);
  assert.equal(lowerRes.text, "Answer [S1]");
  assert.deepEqual(lowerRes.citations, lowerCandidate);

  // normalizeCitationMarkers & filterReferencedCitations remain intact
  assert.equal(normalizeCitationMarkers("[S1, S2]"), "[S1][S2]");
  assert.deepEqual(filterReferencedCitations("[s2]", candidates), [candidates[1]]);
}

// 2. End-to-end offline verification of lib/chat/runs.ts paths via module hooks
type HistoryTurn = {
  id: string;
  role: "user" | "assistant";
  text: string;
  status: string;
};

type SavedState = {
  status: string;
  text: string;
  citations: Array<{ id: string; label: string; href: string; excerpt?: string }>;
};

type MockScenario = {
  history: HistoryTurn[];
  evidence: Array<{ id: string; label: string; href: string; text: string }>;
  contextHistory: string[];
  stream: (
    messages: Array<{ role: string; content: unknown }>,
    callbacks: { delta: (text: string) => Promise<void> },
    signal: AbortSignal,
  ) => Promise<{ finish: string }>;
  missingSources?: string[];
  capturedQuery?: string;
  capturedTutorPrompt?: string;
  capturedHint?: boolean;
  capturedRetrieveHistory?: HistoryTurn[];
  capturedFitHistory?: HistoryTurn[];
  capturedSystem?: string;
  capturedMessages?: Array<{ role: string; content: unknown }>;
  saved: SavedState[];
};

const g = globalThis as Record<string, unknown>;
let activeScenario: MockScenario;
g.__GET_CITATION_SCENARIO__ = () => activeScenario;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "verify-cit:cloudflare-workers", shortCircuit: true };
    }
    if (context.parentURL?.endsWith("/lib/chat/runs.ts")) {
      if (specifier === "./models") return { url: "verify-cit:models", shortCircuit: true };
      if (specifier === "./store") return { url: "verify-cit:store", shortCircuit: true };
      if (specifier === "./retrieval") return { url: "verify-cit:retrieval", shortCircuit: true };
      if (specifier === "./context") return { url: "verify-cit:context", shortCircuit: true };
      if (specifier === "./provider") return { url: "verify-cit:provider", shortCircuit: true };
      if (specifier === "@/lib/finals/ai-admission") {
        return { url: "verify-cit:ai-admission", shortCircuit: true };
      }
      if (specifier === "@/lib/worker-context") {
        return { url: "verify-cit:worker-context", shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "verify-cit:cloudflare-workers") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const env = {};",
      };
    }
    if (url === "verify-cit:ai-admission") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function admitGuestChatWrite() {}
          export async function admitTutorAccountWrite() {}
        `,
      };
    }
    if (url === "verify-cit:worker-context") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const pending = [];
          export function waitUntil(promise) { pending.push(promise); return promise; }
          export function runWithDetachedSupabaseContext(fn) { return fn(); }
          export async function settleCleanup(taskOrFactory) {
            const task =
              typeof taskOrFactory === "function"
                ? Promise.resolve().then(() => taskOrFactory())
                : Promise.resolve(taskOrFactory);
            return await task.catch(() => undefined);
          }
          export async function __drainWaitUntil() {
            while (pending.length) {
              const p = pending.shift();
              await p;
            }
          }
        `,
      };
    }
    if (url === "verify-cit:models") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function chatConfiguration() {
            return {
              key: "test-key",
              embedding: null,
              models: [{
                key: "test-model",
                alias: "test-alias",
                status: "verified",
                efforts: ["low", "medium"],
                context: 32000,
                includeUsage: false,
              }],
            };
          }
          export function auxiliaryEffort() { return "low"; }
        `,
      };
    }
    if (url === "verify-cit:store") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function beginRun(_owner, _threadId, options) {
            const s = globalThis.__GET_CITATION_SCENARIO__();
            return {
              replay: false,
              userId: "u-current",
              assistantId: "a-current",
              text: options.prompt,
              input: options,
              history: s.history,
              attachments: [],
              checkpoints: [],
              precursor: null,
              missed: null,
              skillSnapshot: [],
            };
          }
          export async function saveRun(_owner, _threadId, _runId, _assistantId, state) {
            const s = globalThis.__GET_CITATION_SCENARIO__();
            s.saved.push({
              status: state.status,
              text: state.text,
              citations: state.citations ?? [],
            });
            return { saved: true, completed: state.status === "complete", cancelled: state.status === "cancelled", rejected: false, status: state.status };
          }
          export async function runCancelled() { return false; }
          export async function getMessage() { return null; }
          export async function saveQuiz() { return null; }
          export async function snapshotRunSkills() { return true; }
        `,
      };
    }
    if (url === "verify-cit:retrieval") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function retrieveContext(input) {
            const s = globalThis.__GET_CITATION_SCENARIO__();
            s.capturedRetrieveHistory = input.history;
            s.capturedQuery = input.query;
            s.capturedTutorPrompt = input.tutorPrompt;
            s.capturedHint = input.hint;
            return {
              evidence: s.evidence,
              history: s.contextHistory,
              missingSources: s.missingSources ?? [],
              mediaParts: [],
              mediaBytes: 0,
              semantic: null,
            };
          }
          export async function indexHistory() {}
        `,
      };
    }
    if (url === "verify-cit:context") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function fitContext(input) {
            const s = globalThis.__GET_CITATION_SCENARIO__();
            s.capturedFitHistory = input.history;
            s.capturedSystem = input.system;
            return {
              messages: [
                { role: "system", content: input.system },
                ...input.history.map((turn) => ({ role: turn.role, content: turn.text })),
              ],
              estimatedInput: 100,
            };
          }
          export function jsonOutput(text) { return JSON.parse(text); }
        `,
      };
    }
    if (url === "verify-cit:provider") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export class ProviderError extends Error {
            constructor(code, status) {
              super(code);
              this.code = code;
              this.status = status;
            }
          }
          export async function streamCompletion(input) {
            const s = globalThis.__GET_CITATION_SCENARIO__();
            s.capturedMessages = input.messages;
            return await s.stream(input.messages, input.callbacks, input.signal);
          }
          export async function collectCompletion() { return "{}"; }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { startRun } = await import("../lib/chat/runs");
const workerCtx = (await import(
  "verify-cit:worker-context" as string
)) as { __drainWaitUntil: () => Promise<void> };

async function drainResponse(res: Response) {
  const reader = res.body?.getReader();
  if (reader) {
    try {
      while (true) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      // Stream aborted on cancellation.
    }
  }
  await workerCtx.__drainWaitUntil();
}

const baseOptions = {
  id: "run-1",
  prompt: "Follow-up question",
  model: "test-model",
  effort: "low" as const,
};

// Scenario A: Multi-turn Private Chat strips [S#] from assistant rawHistory and context.history
// without mutating run.history or altering user turns.
{
  const originalUserTurn: HistoryTurn = {
    id: "u1",
    role: "user",
    text: "Does [S1] explain renal clearance?",
    status: "complete",
  };
  const originalAssistantTurn: HistoryTurn = {
    id: "a1",
    role: "assistant",
    text: "Renal clearance uses GFR [S1] and tubular secretion [S1, S2] plus [s3].",
    status: "complete",
  };
  const currentUserTurn: HistoryTurn = {
    id: "u2",
    role: "user",
    text: "What about hepatic clearance?",
    status: "complete",
  };
  const originalHistory = [originalUserTurn, originalAssistantTurn, currentUserTurn];

  activeScenario = {
    history: originalHistory,
    evidence: [
      {
        id: "S1",
        label: "Hepatic Lecture · p. 1",
        href: "/api/finals/pk/file/hep#page=1",
        text: "Hepatic clearance depends on blood flow and intrinsic clearance.",
      },
    ],
    contextHistory: [
      "Earlier answer cited [S1] and grouped [s2, S3] from a previous turn.",
    ],
    stream: async (_messages, callbacks) => {
      await callbacks.delta("Hepatic clearance depends on Qh [S1].");
      return { finish: "stop" };
    },
    saved: [],
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/t1/runs", { method: "POST" }),
    "owner-1",
    "t1",
    baseOptions,
    undefined, // Private Chat (tutor is undefined)
  );
  await drainResponse(res);

  // Verify run.history was NOT mutated in place
  assert.equal(
    originalAssistantTurn.text,
    "Renal clearance uses GFR [S1] and tubular secretion [S1, S2] plus [s3].",
    "Private Chat must not mutate run.history turn objects in place",
  );

  // Verify assistant turn in rawHistory passed to fitContext has zero [S#] markers
  const fitAssistant = activeScenario.capturedFitHistory?.find((t) => t.id === "a1");
  assert.ok(fitAssistant, "assistant turn passed to fitContext");
  assert.equal(
    fitAssistant.text,
    "Renal clearance uses GFR and tubular secretion plus.",
    "Private Chat strips single, grouped, and lowercase [S#] markers from assistant history",
  );
  assert.doesNotMatch(fitAssistant.text, /\[S\d+/i);

  // Verify user turn in rawHistory preserves user-authored text intact
  const fitUser = activeScenario.capturedFitHistory?.find((t) => t.id === "u1");
  assert.equal(
    fitUser?.text,
    "Does [S1] explain renal clearance?",
    "user-authored [S1] text in rawHistory is preserved intact",
  );

  // Verify context.history excerpts injected as `earlier` in systemPrompt have zero [S#] markers
  assert.ok(activeScenario.capturedSystem, "systemPrompt captured");
  assert.ok(
    activeScenario.capturedSystem.includes("Earlier answer cited and grouped from a previous turn."),
    "earlier excerpts in systemPrompt have [S#] markers stripped",
  );
  assert.doesNotMatch(
    activeScenario.capturedSystem.split("Potentially relevant conversation excerpts:")[1] ?? "",
    /\[S\d+/i,
    "earlier section of systemPrompt contains zero [S#] markers",
  );
}

// Scenario B: Cancelled run with [s1] and [S99] saves canonical [S1], (source unverified), and only S1
{
  const ac = new AbortController();
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Explain half-life", status: "complete" }],
    evidence: [
      {
        id: "S1",
        label: "PK Lecture 2 · p. 5",
        href: "/api/finals/pk/file/pk2#page=5",
        text: "Half-life is 0.693 / ke.",
      },
      {
        id: "S2",
        label: "PK Lecture 3 · p. 9",
        href: "/api/finals/pk/file/pk3#page=9",
        text: "Unused passage.",
      },
    ],
    contextHistory: [],
    stream: async (_messages, callbacks) => {
      await callbacks.delta("Half-life is 0.693 / ke [s1] and also see [S99]");
      ac.abort();
      throw new DOMException("Aborted", "AbortError");
    },
    saved: [],
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/t2/runs", {
      method: "POST",
      signal: ac.signal,
    }),
    "owner-1",
    "t2",
    { ...baseOptions, id: "run-2" },
    undefined,
  );
  await drainResponse(res);

  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved, "cancelled run saved partial state");
  assert.equal(lastSaved.status, "cancelled");
  assert.equal(
    lastSaved.text,
    "Half-life is 0.693 / ke [S1] and also see (source unverified)",
    "cancelled run canonicalizes [s1] to [S1] and replaces [S99] with (source unverified)",
  );
  assert.deepEqual(
    lastSaved.citations.map((c) => c.id),
    ["S1"],
    "cancelled run persists only referenced S1 citation",
  );
}

// Scenario C: Interrupted run with zero retrieved evidence replaces fabricated [S1] with (source unverified)
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "No evidence topic", status: "complete" }],
    evidence: [],
    contextHistory: [],
    stream: async (_messages, callbacks) => {
      await callbacks.delta("Fabricated claim [S1] and [s2, S3]");
      throw new Error("stream dropped");
    },
    saved: [],
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/t3/runs", { method: "POST" }),
    "owner-1",
    "t3",
    { ...baseOptions, id: "run-3" },
    undefined,
  );
  await drainResponse(res);

  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved, "interrupted run saved partial state");
  assert.equal(lastSaved.status, "interrupted");
  assert.equal(
    lastSaved.text,
    "Fabricated claim (source unverified) and (source unverified)(source unverified)",
    "zero-evidence interrupted run replaces fabricated [S#] tags with (source unverified)",
  );
  assert.deepEqual(lastSaved.citations, [], "zero-evidence run saves empty citations list");
}

// Scenario D: Tutor cards mode with lowercase [s1] canonicalizes to [S1] and retains the card
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Make flashcards", status: "complete" }],
    evidence: [
      {
        id: "S1",
        label: "PK Lecture 1 · p. 3",
        href: "/api/finals/pk/file/pk1#page=3",
        text: "Clearance is the volume of plasma cleared of drug per unit time.",
      },
    ],
    contextHistory: [],
    stream: async (_messages, callbacks) => {
      await callbacks.delta(
        [
          "What is clearance? :: Volume of plasma cleared per unit time [s1]",
          "Unverified card :: Should be dropped [S99]",
        ].join("\n"),
      );
      return { finish: "stop" };
    },
    saved: [],
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/t4/runs", { method: "POST" }),
    "owner-1",
    "t4",
    {
      ...baseOptions,
      id: "run-4",
      preferences: {
        mode: "cards",
        depth: "brief",
        count: 5,
        difficulty: "exam",
      },
    },
    {
      course: "pharmacokinetics",
      title: "Pharmacokinetics",
      user: "u-1",
      guest: false,
    },
  );
  await drainResponse(res);

  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved, "tutor cards run saved final state");
  assert.equal(lastSaved.status, "complete");
  assert.equal(
    lastSaved.text,
    "What is clearance? :: Volume of plasma cleared per unit time [S1]",
    "Tutor cards mode canonicalizes [s1] to [S1], keeps valid card, and drops unverified card",
  );
  assert.deepEqual(
    lastSaved.citations.map((c) => c.id),
    ["S1"],
    "Tutor cards mode retains S1 citation",
  );
}

// Scenario E: tutor turn handling through the active startRun path.
{
  const tutor = { course: "pharmacokinetics", title: "Pharmacokinetics", user: "u-1", guest: false };
  const lecture = { id: "S1", label: "Lecture 1 · p. 3", href: "/api/finals/pharmacokinetics/file/l1-slides#page=3", text: "Clearance equals dose over AUC." };
  const turn = async (prompt: string, extra: Partial<MockScenario> = {}, options: Record<string, unknown> = {}) => {
    let calls = 0;
    activeScenario = {
      history: [{ id: "u9", role: "user", text: prompt, status: "complete" }],
      evidence: [lecture],
      contextHistory: [],
      stream: async (_messages, callbacks) => {
        calls++;
        await callbacks.delta("Clearance is dose over AUC [S1].");
        return { finish: "stop" };
      },
      saved: [],
      ...extra,
    };
    const input = { ...baseOptions, prompt, ...options };
    const res = await startRun(new Request("https://example.test/runs", { method: "POST" }), "owner-1", "t1", input, tutor);
    await drainResponse(res);
    return { calls, scenario: activeScenario, saved: activeScenario.saved.at(-1) };
  };

  const ambiguous = await turn("What is the answer key for question 4?");
  assert.equal(ambiguous.calls, 0);
  assert.match(ambiguous.saved!.text, /Which exam and version/);

  const absent = await turn("What is the answer to question 4 on practice exam V2?");
  assert.equal(absent.calls, 0);
  assert.match(absent.saved!.text, /matching answer key/);

  const present = await turn("What is the answer to question 4 on practice exam V2?", {
    evidence: [{ ...lecture, href: "/api/finals/pharmacokinetics/file/practice-v2-key#page=2" }],
  });
  assert.equal(present.calls, 1);

  const handoff = "Here is the specific material I am asking about:\nQuestion 3: Which unit?\nStudent response: B\nCorrect answer: A — L/h\nRationale: hidden reason\nObjectives: Clearance\n\nMy request about this exact material:\nDon't tell me the answer";
  const hinted = await turn("Don't tell me the answer", { history: [{ id: "u9", role: "user", text: handoff, status: "complete" }] });
  assert.equal(hinted.scenario.capturedHint, true);

  const afterHint = await turn("Show me the answer", {
    history: [
      { id: "u1", role: "user", text: "Give me a hint for question 3 on mock exam version 2", status: "complete" },
      { id: "a1", role: "assistant", text: "Think about units.", status: "complete" },
      { id: "u9", role: "user", text: "Show me the answer", status: "complete" },
    ],
    evidence: [{ ...lecture, href: "/api/finals/pharmacokinetics/file/mock-v2-key#page=2" }],
  });
  assert.equal(afterHint.scenario.capturedHint, false);
  assert.equal(afterHint.scenario.capturedTutorPrompt, "Mock exam V2 question 3 answer key");
  assert.equal(afterHint.calls, 1);
  assert.doesNotMatch(JSON.stringify(hinted.scenario.capturedMessages), /hidden reason/);

  const partial = await turn("Compare these lectures", { missingSources: ["Lecture 2"] },
    { sourceIds: ["pharmacokinetics:l1-slides", "pharmacokinetics:l2-slides"] });
  assert.equal(partial.calls, 1);
  assert.match(partial.saved!.text, /No passage was available from Lecture 2/);
  assert.match(partial.scenario.capturedSystem!, /Lecture 2/);

  const follow = await turn("Why?", { history: [
    { id: "u1", role: "user", text: "Explain clearance", status: "complete" },
    { id: "a1", role: "assistant", text: "Because [S1]", status: "complete" },
    { id: "u9", role: "user", text: "Why?", status: "complete" },
  ] });
  assert.match(follow.scenario.capturedQuery!, /Explain clearance/);
}

// 3. Client Stop & purity guardrails
{
  const citationsSource = readFileSync(
    new URL("../lib/chat/citations.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    citationsSource,
    /^\s*import\s+/m,
    "lib/chat/citations.ts remains pure with zero imports",
  );

  const deskSource = readFileSync(
    new URL("../components/chat/ChatDesk.tsx", import.meta.url),
    "utf8",
  );
  const stopIndex = deskSource.indexOf("const stop = () => {");
  assert.ok(stopIndex > 0, "stop handler found in ChatDesk.tsx");
  const stopBody = deskSource.slice(stopIndex, stopIndex + 1200);
  assert.match(
    stopBody,
    /finalizeCitationText\(x\.text,\s*x\.citations\)/,
    "ChatDesk stop handler reuses finalizeCitationText to sanitize unknown tags before reload",
  );
}

console.log(
  "Citation sanitization OK: stripCitationMarkers, finalizeCitationText, Private Chat history/earlier stripping, partial cancellation/interruption (with and without evidence), Tutor lowercase flashcards, and client Stop verified.",
);
