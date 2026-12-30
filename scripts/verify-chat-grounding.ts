import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { parseFlashcardSegments } from "../components/chat/flashcards";
import {
  POST_STREAM_RESERVE,
  runWithSubrequestBudget,
  SUBREQUEST_TARGET,
  trackSubrequest,
} from "../lib/subrequest-budget";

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
  quizEligible: boolean | null;
};

type SseEvent = {
  event: string;
  data: Record<string, unknown>;
};

type MockScenario = {
  history: HistoryTurn[];
  evidence: Array<{ id: string; label: string; href: string; text: string }>;
  stream?: (
    messages: Array<{ role: string; content: unknown }>,
    callbacks: {
      delta?: (text: string) => Promise<void> | void;
      reasoning?: (text: string, summary: boolean) => Promise<void> | void;
      usage?: (u: { input: number; output: number }) => void;
    },
    signal: AbortSignal,
  ) => Promise<{ finish: string; requestId?: string; retries?: number }>;
  collect?: (
    messages: Array<{ role: string; content: unknown }>,
  ) => Promise<string>;
  saved: SavedState[];
  savedQuizzes: unknown[];
  streamCalls: number;
  collectCalls: number;
};

const g = globalThis as Record<string, unknown>;
let activeScenario: MockScenario;
g.__GET_GROUNDING_SCENARIO__ = () => activeScenario;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "verify-grounding:cloudflare-workers", shortCircuit: true };
    }
    if (context.parentURL?.endsWith("/lib/chat/runs.ts")) {
      if (specifier === "./models") return { url: "verify-grounding:models", shortCircuit: true };
      if (specifier === "./store") return { url: "verify-grounding:store", shortCircuit: true };
      if (specifier === "./retrieval") return { url: "verify-grounding:retrieval", shortCircuit: true };
      if (specifier === "./context") return { url: "verify-grounding:context", shortCircuit: true };
      if (specifier === "./provider") return { url: "verify-grounding:provider", shortCircuit: true };
      if (specifier === "@/lib/finals/ai-admission") {
        return { url: "verify-grounding:ai-admission", shortCircuit: true };
      }
      if (specifier === "@/lib/worker-context") {
        return { url: "verify-grounding:worker-context", shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "verify-grounding:cloudflare-workers") {
      return { format: "module", shortCircuit: true, source: "export const env = {};" };
    }
    if (url === "verify-grounding:ai-admission") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function admitGuestChatWrite() {}
          export async function admitTutorAccountWrite() {}
        `,
      };
    }
    if (url === "verify-grounding:worker-context") {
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
    if (url === "verify-grounding:models") {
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
    if (url === "verify-grounding:store") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function beginRun(_owner, _threadId, options) {
            const s = globalThis.__GET_GROUNDING_SCENARIO__();
            return {
              replay: false,
              userId: "u-current",
              assistantId: "a-current",
              text: options.text ?? "",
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
            const s = globalThis.__GET_GROUNDING_SCENARIO__();
            s.saved.push({
              status: state.status,
              text: state.text,
              citations: state.citations ?? [],
              quizEligible: state.quizEligible ?? null,
            });
            return { saved: true, completed: state.status === "complete", cancelled: state.status === "cancelled", rejected: false, status: state.status };
          }
          export async function runCancelled() { return false; }
          export async function getMessage() { return null; }
          export async function saveQuiz(_owner, _threadId, _assistantId, quiz) {
            const s = globalThis.__GET_GROUNDING_SCENARIO__();
            s.savedQuizzes.push(quiz);
            return { id: "quiz-1", ...quiz };
          }
          export async function snapshotRunSkills() { return true; }
        `,
      };
    }
    if (url === "verify-grounding:retrieval") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function retrieveContext() {
            const s = globalThis.__GET_GROUNDING_SCENARIO__();
            return {
              evidence: s.evidence,
              history: [],
              mediaParts: [],
              mediaBytes: 0,
              semantic: null,
            };
          }
          export async function indexHistory() {}
        `,
      };
    }
    if (url === "verify-grounding:context") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function fitContext(input) {
            return {
              messages: [
                { role: "system", content: input.system },
                ...input.history.map((turn) => ({ role: turn.role, content: turn.text })),
              ],
              estimatedInput: 100,
            };
          }
          export function jsonOutput(text) {
            return JSON.parse(
              text
                .replace(/<think>[\\s\\S]*?<\\/think>/gi, "")
                .trim()
                .replace(/^\`\`\`(?:json)?\\s*([\\s\\S]*?)\\s*\`\`\`$/i, "$1")
                .trim(),
            );
          }
        `,
      };
    }
    if (url === "verify-grounding:provider") {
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
            const s = globalThis.__GET_GROUNDING_SCENARIO__();
            s.streamCalls += 1;
            if (!s.stream) throw new Error("Unexpected streamCompletion call");
            return await s.stream(input.messages, input.callbacks, input.signal);
          }
          export async function collectCompletion(input) {
            const s = globalThis.__GET_GROUNDING_SCENARIO__();
            s.collectCalls += 1;
            if (!s.collect) throw new Error("Unexpected collectCompletion call");
            return await s.collect(input.messages);
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { startRun } = await import("../lib/chat/runs");
const workerCtx = (await import(
  "verify-grounding:worker-context" as string
)) as { __drainWaitUntil: () => Promise<void> };

async function readSseEvents(res: Response): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  const raw = await res.text();
  await workerCtx.__drainWaitUntil();
  for (const block of raw.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "";
    let data = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice(7);
      if (line.startsWith("data: ")) data = line.slice(6);
    }
    if (event && data) {
      events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
    }
  }
  return events;
}

const baseOptions = {
  id: "run-g1",
  text: "What is the vancomycin infusion duration?",
  model: "test-model",
  effort: "low" as const,
};

const sampleEvidence = [
  {
    id: "S1",
    label: "PK Lecture 1 · p. 3",
    href: "/api/finals/pk/file/pk1#page=3",
    text: "Vancomycin inhibits bacterial cell wall synthesis and should be administered as a 1-hour infusion to reduce infusion reactions.",
  },
];

// 1. evidenceOnly: true with uncited output emits NO raw uncited delta tokens, replaces with refusal, quizEligible: false
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: baseOptions.text, status: "complete" }],
    evidence: sampleEvidence,
    stream: async (_messages, callbacks) => {
      await callbacks.delta?.("Administer vancomycin as a rapid 5-minute IV push.");
      return { finish: "stop" };
    },
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/tg1/runs", { method: "POST" }),
    "owner-1",
    "tg1",
    { ...baseOptions, id: "run-g1", evidenceOnly: true },
    undefined,
  );
  const events = await readSseEvents(res);

  const deltas = events.filter((e) => e.event === "delta").map((e) => String(e.data.text ?? ""));
  assert.ok(
    deltas.every((text) => !text.includes("rapid 5-minute IV push")),
    "evidenceOnly must never emit raw uncited delta tokens",
  );
  assert.equal(deltas.length, 1, "evidenceOnly emits only the final verified/refusal delta");
  assert.match(deltas[0], /^I couldn’t verify enough cited evidence in the selected sources/);

  const statuses = events.filter((e) => e.event === "status").map((e) => String(e.data.text ?? ""));
  assert.ok(statuses.some((s) => /drafting|checking|verifying/i.test(s)), "evidenceOnly emits status updates while buffering");

  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved);
  assert.equal(lastSaved.status, "complete");
  assert.deepEqual(lastSaved.citations, []);
  assert.equal(lastSaved.quizEligible, false, "uncited evidenceOnly refusal must set quizEligible: false");
  assert.match(lastSaved.text, /^I couldn’t verify enough cited evidence in the selected sources/);

  const doneEvent = events.find((e) => e.event === "done");
  assert.ok(doneEvent);
  const doneMessage = doneEvent.data.message as Record<string, unknown>;
  assert.equal(doneMessage.quizEligible, false);
}

// 2. evidenceOnly: true with valid cited output buffers, verifies, emits citations + delta + done
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: baseOptions.text, status: "complete" }],
    evidence: sampleEvidence,
    stream: async (_messages, callbacks) => {
      await callbacks.delta?.("Vancomycin inhibits bacterial cell wall synthesis and should be administered over 1 hour to reduce infusion reactions [s1].");
      return { finish: "stop" };
    },
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/tg2/runs", { method: "POST" }),
    "owner-1",
    "tg2",
    { ...baseOptions, id: "run-g2", evidenceOnly: true },
    undefined,
  );
  const events = await readSseEvents(res);
  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved);
  assert.equal(lastSaved.status, "complete");
  assert.deepEqual(lastSaved.citations.map((c) => c.id), ["S1"]);
  assert.ok(lastSaved.text.includes("[S1]"));
  assert.equal(lastSaved.quizEligible, true);

  const deltaIdx = events.findIndex((e) => e.event === "delta");
  const citationsIdx = events.findIndex((e) => e.event === "citations");
  assert.ok(citationsIdx >= 0 && citationsIdx < deltaIdx, "verified citations emit before buffered delta");
}

// 3. Private Chat preference.mode === "cards" filters & verifies identically to Tutor Chat, rejecting contradicted [S1] card
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Make flashcards on vancomycin", status: "complete" }],
    evidence: sampleEvidence,
    collect: async () => {
      if (activeScenario.collectCalls === 1) {
        return JSON.stringify({
          cards: [
            {
              question: "How should vancomycin be infused?",
              answer: "Over 1 hour to reduce infusion reactions",
              source: "S1",
            },
            {
              question: "Can vancomycin be given as a rapid IV push?",
              answer: "Yes, rapid IV push is preferred [S1]",
              source: "S1",
            },
          ],
        });
      }
      return JSON.stringify({
        checks: [
          {
            index: 0,
            supported: true,
            contradicted: false,
            source: "S1",
            quote: "should be administered as a 1-hour infusion to reduce infusion reactions",
          },
          {
            index: 1,
            supported: false,
            contradicted: true,
            source: "S1",
            quote: "should be administered as a 1-hour infusion to reduce infusion reactions",
          },
        ],
      });
    },
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/tg3/runs", { method: "POST" }),
    "owner-1",
    "tg3",
    {
      ...baseOptions,
      id: "run-g3",
      text: "Make flashcards on vancomycin",
      preferences: { mode: "cards", depth: "standard", count: 5, difficulty: "exam" },
    },
    undefined, // Private Chat
  );
  const events = await readSseEvents(res);
  assert.equal(activeScenario.streamCalls, 0, "Private Chat cards must not stream raw tokens");
  assert.equal(activeScenario.collectCalls, 2, "Private Chat cards must run generation + verifyFlashcards");

  const deltas = events.filter((e) => e.event === "delta").map((e) => String(e.data.text ?? ""));
  assert.equal(deltas.length, 1);
  assert.ok(!deltas[0].includes("rapid IV push"), "contradicted flashcard must never be emitted");

  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved);
  assert.equal(lastSaved.status, "complete");
  assert.equal(
    lastSaved.text,
    "How should vancomycin be infused? :: Over 1 hour to reduce infusion reactions [S1]",
  );
  assert.deepEqual(lastSaved.citations.map((c) => c.id), ["S1"]);

  const segments = parseFlashcardSegments(lastSaved.text);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].kind, "cards");
}

// 4. Private Chat flashcards where all cards fail verification -> no-linked-evidence refusal, quizEligible: false
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Make flashcards", status: "complete" }],
    evidence: sampleEvidence,
    collect: async () => {
      if (activeScenario.collectCalls === 1) {
        return JSON.stringify({
          cards: [{ question: "Wrong claim?", answer: "Give IV push", source: "S1" }],
        });
      }
      return JSON.stringify({
        checks: [{ index: 0, supported: false, contradicted: true, source: "", quote: "" }],
      });
    },
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/tg4/runs", { method: "POST" }),
    "owner-1",
    "tg4",
    {
      ...baseOptions,
      id: "run-g4",
      text: "Make flashcards",
      sourceIds: ["pk:pk1.pdf"],
      preferences: { mode: "cards", depth: "standard", count: 5, difficulty: "exam" },
    },
    undefined,
  );
  await readSseEvents(res);
  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved);
  assert.equal(
    lastSaved.text,
    "No flashcards had linked evidence. Select a different page or try a narrower topic.",
  );
  assert.deepEqual(lastSaved.citations, []);
  assert.equal(lastSaved.quizEligible, false);
}

// 5. Private Chat quiz with explicit sourceIds and empty retrieval -> empty-evidence refusal without calling provider / verifyQuiz
for (const modeCase of [
  { name: "quiz", options: { quiz: true, sourceIds: ["pk:pk1.pdf"] } },
  {
    name: "cards",
    options: {
      sourceIds: ["pk:pk1.pdf"],
      preferences: { mode: "cards" as const, depth: "standard" as const, count: 5, difficulty: "exam" as const },
    },
  },
  {
    name: "guide",
    options: {
      sourceIds: ["pk:pk1.pdf"],
      preferences: { mode: "guide" as const, depth: "standard" as const, count: 5, difficulty: "exam" as const },
    },
  },
]) {
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Quiz me on vancomycin", status: "complete" }],
    evidence: [],
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };

  const res = await startRun(
    new Request(`https://example.test/api/chat/threads/tg5-${modeCase.name}/runs`, { method: "POST" }),
    "owner-1",
    `tg5-${modeCase.name}`,
    { ...baseOptions, id: `run-g5-${modeCase.name}`, ...modeCase.options },
    undefined,
  );
  await readSseEvents(res);
  assert.equal(activeScenario.collectCalls, 0, `scoped Private Chat ${modeCase.name} with empty retrieval must not call collectCompletion`);
  assert.equal(activeScenario.streamCalls, 0, `scoped Private Chat ${modeCase.name} with empty retrieval must not call streamCompletion`);
  const lastSaved = activeScenario.saved.at(-1);
  assert.ok(lastSaved);
  assert.match(lastSaved.text, /^I couldn’t find enough evidence in the selected sources/);
  assert.equal(lastSaved.quizEligible, false);
}

// 6. Unscoped Private Chat quiz with empty retrieval preserves general-knowledge quiz behavior
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "/quiz vancomycin", status: "complete" }],
    evidence: [],
    collect: async () => {
      if (activeScenario.collectCalls === 1) {
        return JSON.stringify({
          title: "Vancomycin Quick Quiz",
          questions: [{
            prompt: "What is the primary mechanism of action of vancomycin?",
            choices: [
              "Inhibits bacterial cell wall synthesis",
              "Inhibits 30S ribosomal subunit",
              "Inhibits DNA gyrase",
              "Inhibits folate synthesis",
            ],
            answer: 0,
            rationale: "Vancomycin binds D-Ala-D-Ala to inhibit peptidoglycan cross-linking.",
          }],
        });
      }
      return JSON.stringify({
        checks: [{
          index: 0,
          answer: 0,
          unambiguous: true,
          rationaleAligned: true,
          source: "",
          quote: "",
        }],
      });
    },
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };

  const res = await startRun(
    new Request("https://example.test/api/chat/threads/tg6/runs", { method: "POST" }),
    "owner-1",
    "tg6",
    { ...baseOptions, id: "run-g6", text: "/quiz vancomycin", quiz: true },
    undefined,
  );
  await readSseEvents(res);
  assert.equal(activeScenario.collectCalls, 2, "unscoped Private Chat quiz still generates and verifies via general knowledge");
  assert.equal(activeScenario.savedQuizzes.length, 1);
}

// 7. Flashcard subrequest budget guard blocks generation (< 2 remaining) and verification (< 1 remaining)
{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Make flashcards", status: "complete" }],
    evidence: sampleEvidence,
    collect: async () => {
      throw new Error("Should not call provider when budget < 2");
    },
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };
  const events = await runWithSubrequestBudget(async () => {
    trackSubrequest(SUBREQUEST_TARGET - POST_STREAM_RESERVE - 1); // only 1 remaining above reserve
    const res = await startRun(
      new Request("https://example.test/api/chat/threads/tg7a/runs", { method: "POST" }),
      "owner-1",
      "tg7a",
      {
        ...baseOptions,
        id: "run-g7a",
        text: "Make flashcards",
        preferences: { mode: "cards", depth: "standard", count: 5, difficulty: "exam" },
      },
      { course: "pk", title: "PK", user: "u1", guest: false },
    );
    return readSseEvents(res);
  });
  assert.equal(activeScenario.collectCalls, 0, "flashcard generation must not start when remainingSubrequests(reserve) < 2");
  const errEvent = events.find((e) => e.event === "error");
  assert.ok(errEvent && String(errEvent.data.error).includes("low on request budget"));
}

{
  activeScenario = {
    history: [{ id: "u1", role: "user", text: "Make flashcards", status: "complete" }],
    evidence: sampleEvidence,
    collect: async () => {
      // Simulate generation consuming the last 2 subrequests above reserve
      trackSubrequest(2);
      return JSON.stringify({
        cards: [{ question: "How should vancomycin be infused?", answer: "Over 1 hour", source: "S1" }],
      });
    },
    saved: [],
    savedQuizzes: [],
    streamCalls: 0,
    collectCalls: 0,
  };
  const events = await runWithSubrequestBudget(async () => {
    trackSubrequest(SUBREQUEST_TARGET - POST_STREAM_RESERVE - 2); // 2 remaining before gen -> 0 after gen
    const res = await startRun(
      new Request("https://example.test/api/chat/threads/tg7b/runs", { method: "POST" }),
      "owner-1",
      "tg7b",
      {
        ...baseOptions,
        id: "run-g7b",
        text: "Make flashcards",
        preferences: { mode: "cards", depth: "standard", count: 5, difficulty: "exam" },
      },
      { course: "pk", title: "PK", user: "u1", guest: false },
    );
    return readSseEvents(res);
  });
  assert.equal(activeScenario.collectCalls, 1, "verifyFlashcards must not start when remainingSubrequests(reserve) < 1");
  const errEvent = events.find((e) => e.event === "error");
  assert.ok(errEvent && String(errEvent.data.error).includes("low on request budget"));
}

console.log(
  "Chat grounding checks passed: evidenceOnly buffering/refusal, Private Chat & Tutor flashcard verification, scoped empty-evidence refusals, unscoped quiz preservation, and subrequest budget guards verified.",
);
