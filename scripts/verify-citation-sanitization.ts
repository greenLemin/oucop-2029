import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import {
  advanceCitationScan,
  createCitationScanState,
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

  // Unified spacing, delimiter, padding, and range normalization
  assert.equal(normalizeCitationMarkers("[ S99 ]"), "[S99]");
  assert.equal(normalizeCitationMarkers("[S99 , S100]"), "[S99][S100]");
  assert.equal(normalizeCitationMarkers("[S1; S99]"), "[S1][S99]");
  assert.equal(normalizeCitationMarkers("[S1-S3]"), "[S1][S2][S3]");
  assert.equal(normalizeCitationMarkers("[S1–S3]"), "[S1][S2][S3]");
  assert.equal(normalizeCitationMarkers("[S1 - S3]"), "[S1][S2][S3]");
  assert.equal(normalizeCitationMarkers("[S1-S99]"), "[S1][S99]");
  assert.equal(normalizeCitationMarkers("[S1-S99999]"), "[S1][S99999]");
  assert.equal(normalizeCitationMarkers("[S3-S1]"), "[S3][S1]");
  assert.equal(normalizeCitationMarkers("[S2-S2]"), "[S2]");
  assert.equal(normalizeCitationMarkers("[S1 , S2]"), "[S1][S2]");
  assert.equal(
    normalizeCitationMarkers("Keep [Section 1] and [5-10 mg] intact."),
    "Keep [Section 1] and [5-10 mg] intact.",
  );

  // Unified stripCitationMarkers coverage
  assert.equal(
    stripCitationMarkers(
      "A [ S99 ] B [S99 , S100] C [S1; S99] D [S1-S3] E [S1–S3] F [S1-S99] G [S1 , S2] H [5-10 mg] I [Section 1].",
    ),
    "A B C D E F G H [5-10 mg] I [Section 1].",
    "stripCitationMarkers removes padded, semicolon, space-padded comma, and range markers while keeping non-citation brackets",
  );

  // Unified finalizeCitationText coverage
  const paddedUnknown = finalizeCitationText("Claim [ S99 ] here.", candidates);
  assert.equal(paddedUnknown.text, "Claim (source unverified) here.");
  assert.deepEqual(paddedUnknown.citations, []);

  const spacedCommaUnknown = finalizeCitationText("Claim [S99 , S100].", candidates);
  assert.equal(
    spacedCommaUnknown.text,
    "Claim (source unverified)(source unverified).",
  );
  assert.deepEqual(spacedCommaUnknown.citations, []);

  const semicolonMixed = finalizeCitationText("Claim [S1; S99].", candidates);
  assert.equal(semicolonMixed.text, "Claim [S1](source unverified).");
  assert.deepEqual(semicolonMixed.citations, [candidates[0]]);

  const validRange = finalizeCitationText("Claim [S1-S3] and [S1–S3].", candidates);
  assert.equal(validRange.text, "Claim [S1][S2][S3] and [S1][S2][S3].");
  assert.deepEqual(validRange.citations, [...candidates]);

  const oversizedRange = finalizeCitationText("Claim [S1-S99].", candidates);
  assert.equal(oversizedRange.text, "Claim [S1](source unverified).");
  assert.deepEqual(oversizedRange.citations, [candidates[0]]);

  const spacedCommaValid = finalizeCitationText("Claim [S1 , S2].", candidates);
  assert.equal(spacedCommaValid.text, "Claim [S1][S2].");
  assert.deepEqual(spacedCommaValid.citations, [candidates[0], candidates[1]]);
  assert.deepEqual(
    finalizeCitationText(spacedCommaValid.text, candidates),
    spacedCommaValid,
    "finalizeCitationText remains idempotent for unified markers",
  );

  // Incremental partial marker scanning with padding, semicolons, and ranges
  for (const [prefix, suffix, expected] of [
    ["[ S1;", "S2 ]", ["S1", "S2"]],
    ["[S1 -", "S3]", ["S1", "S2", "S3"]],
    ["[S1–", "S3]", ["S1", "S2", "S3"]],
  ] as const) {
    const partialState = createCitationScanState();
    const base = "Intro ".repeat(5) + prefix + " ".repeat(160);
    advanceCitationScan(partialState, base);
    assert.deepEqual([...partialState.referencedIds], []);
    advanceCitationScan(partialState, base + suffix);
    assert.deepEqual(
      [...partialState.referencedIds].sort(),
      [...expected],
      `partial citation marker ${prefix}...${suffix} extends rescan boundary`,
    );
  }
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
  precursor?: {
    text: string;
    citations?: Array<{ id: string; label: string; href: string }>;
  } | null;
  stream: (
    messages: Array<{ role: string; content: unknown }>,
    callbacks: { delta: (text: string) => Promise<void> },
    signal: AbortSignal,
  ) => Promise<{ finish: string }>;
  collect?: (
    messages: Array<{ role: string; content: unknown }>,
  ) => Promise<string>;
  capturedRetrieveHistory?: HistoryTurn[];
  capturedRetrieveQuery?: string;
  capturedFitHistory?: HistoryTurn[];
  capturedSystem?: string;
  capturedMessages?: Array<{ role: string; content: unknown }>;
  cancelled?: boolean;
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
              precursor: s.precursor ?? null,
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
            return { saved: true, completed: state.status === "complete", cancelled: Boolean(s.cancelled) || state.status === "cancelled", rejected: false, status: state.status };
          }
          export async function runCancelled() { return Boolean(globalThis.__GET_CITATION_SCENARIO__().cancelled); }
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
            s.capturedRetrieveQuery = input.query;
            return {
              evidence: s.evidence,
              history: s.contextHistory,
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
          export async function collectCompletion(input) {
            const s = globalThis.__GET_CITATION_SCENARIO__();
            if (s.collect) return await s.collect(input.messages);
            return "{}";
          }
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
    cancelled: false,
    stream: async (_messages, callbacks, signal) => {
      await callbacks.delta("Half-life is 0.693 / ke [s1] and also see [S99]");
      activeScenario.cancelled = true;
      return await new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    },
    saved: [],
  };

  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (typeof timeout === "number" && timeout >= 4_000) {
      return realSetTimeout(handler as (...values: unknown[]) => void, 10, ...args);
    }
    return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
  }) as unknown as typeof setTimeout;
  try {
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
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }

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
  let collectCall = 0;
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
    stream: async () => {
      throw new Error("Tutor cards mode should use buffered collectCompletion, not streamCompletion");
    },
    collect: async () => {
      collectCall += 1;
      if (collectCall === 1) {
        return [
          "What is clearance? :: Volume of plasma cleared per unit time [s1]",
          "Unverified card :: Should be dropped [S99]",
        ].join("\n");
      }
      return JSON.stringify({
        checks: [
          {
            index: 0,
            supported: true,
            contradicted: false,
            source: "s1",
            quote: "Clearance is the volume of plasma cleared of drug per unit time.",
          },
          {
            index: 1,
            supported: true,
            contradicted: false,
            source: "S1",
            quote: "Clearance is the volume of plasma cleared of drug per unit time.",
          },
        ],
      });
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

// Scenario E: quizFromId strips stale [S#] markers from precursor.text in both
// the retrieval query and systemPrompt focus without mutating precursor.text.
{
  const originalPrecursor = {
    text: "Clearance equals ke * Vd [S1] while half-life is 0.693 / ke [S1, S2] and dosing [5-10 mg] uses [ S3 ] plus [S4; S5] and [S6-S8].",
    citations: [],
  };
  let collectCall = 0;
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Quiz me on that answer", status: "complete" }],
    evidence: [
      {
        id: "S1",
        label: "PK Lecture 4 · p. 2",
        href: "/api/finals/pk/file/pk4#page=2",
        text: "Half-life is 0.693 divided by the elimination rate constant ke.",
      },
    ],
    contextHistory: [],
    precursor: originalPrecursor,
    stream: async () => ({ finish: "stop" }),
    collect: async () => {
      collectCall += 1;
      if (collectCall === 1) {
        return JSON.stringify({
          title: "Half-life quiz",
          questions: [
            {
              prompt: "How is elimination half-life calculated?",
              choices: ["0.693 / ke", "ke / 0.693"],
              answer: 0,
              rationale: "Half-life equals 0.693 divided by ke [S1].",
            },
          ],
        });
      }
      return JSON.stringify({
        checks: [
          {
            index: 0,
            answer: 0,
            unambiguous: true,
            rationaleAligned: true,
            source: "S1",
            quote: "Half-life is 0.693 divided by the elimination rate constant ke.",
          },
        ],
      });
    },
    saved: [],
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/t5/runs", { method: "POST" }),
    "owner-1",
    "t5",
    {
      ...baseOptions,
      id: "run-5",
      quizFromId: "a-prev",
    },
    undefined,
  );
  await drainResponse(res);

  const expectedCleanedPrecursor =
    "Clearance equals ke * Vd while half-life is 0.693 / ke and dosing [5-10 mg] uses plus and.";

  assert.equal(
    originalPrecursor.text,
    "Clearance equals ke * Vd [S1] while half-life is 0.693 / ke [S1, S2] and dosing [5-10 mg] uses [ S3 ] plus [S4; S5] and [S6-S8].",
    "quizFromId must not mutate precursor.text in place",
  );
  assert.equal(
    activeScenario.capturedRetrieveQuery,
    expectedCleanedPrecursor,
    "quizFromId strips stale [S#] markers from precursor.text before retrieval query",
  );
  assert.ok(activeScenario.capturedSystem, "quizFromId captured systemPrompt");
  const focusSection =
    activeScenario.capturedSystem.split("Make a quiz based on this finished answer:\n")[1] ?? "";
  assert.ok(
    focusSection.includes(expectedCleanedPrecursor),
    "quizFromId systemPrompt focus contains stripped precursor.text",
  );
  assert.doesNotMatch(
    focusSection,
    /\[S\d+/i,
    "quizFromId systemPrompt focus contains zero prior [S#] tags",
  );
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
