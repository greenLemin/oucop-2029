import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import React, { Profiler, act, createElement, useEffect, useMemo, useState } from "react";
import type { Attempt } from "../lib/finals/types";

const root = process.cwd();
const read = (relPath: string) =>
  fs.readFileSync(path.join(root, relPath), "utf8");

const pkg = JSON.parse(read("package.json")) as {
  scripts: Record<string, string>;
};
const verifyRunner = read("scripts/run-verify.mjs");
const examSource = read("components/finals/Exam.tsx");

// 1. The verifier must be wired into package.json and the offline release suite.
assert.equal(
  pkg.scripts["verify:exam-memoization"],
  "tsx scripts/verify-exam-memoization.ts",
  "package.json must define verify:exam-memoization",
);
assert.match(
  verifyRunner,
  /verify:exam-memoization[\s\S]*scripts\/verify-exam-memoization\.ts/,
  "scripts/run-verify.mjs must register verify:exam-memoization",
);

// 2. Static timer isolation & memoization invariants in components/finals/Exam.tsx.
assert.match(
  examSource,
  /import\s*\{[^}]*\bmemo\b[^}]*\buseMemo\b[^}]*\}\s*from\s*"react"/,
  "Exam.tsx must import memo and useMemo from react",
);
assert.doesNotMatch(
  examSource,
  /const\s+\[now,\s*setNow\]\s*=\s*useState/,
  "Exam.tsx must not store top-level now state",
);
assert.doesNotMatch(
  examSource,
  /window\.setInterval\(\(\)\s*=>\s*setNow\(/,
  "Exam.tsx must not schedule a top-level 250ms setNow interval",
);
assert.match(
  examSource,
  /export const ExamClock = memo\(function ExamClock/,
  "ExamClock must be wrapped in React.memo",
);
assert.match(
  examSource,
  /aria-pressed=\{timerHidden\}/,
  "ExamClock must preserve the timer visibility toggle aria-pressed state",
);
assert.match(
  examSource,
  /getTimerPresentation\(seconds, timerHidden\)/,
  "ExamClock must use getTimerPresentation for urgent/label state",
);
assert.match(
  examSource,
  /export const QuestionStem = memo\(function QuestionStem/,
  "QuestionStem must be wrapped in React.memo",
);
assert.match(
  examSource,
  /const questionIndexById = useMemo\([\s\S]*?new Map<string, number>\(\)/,
  "Exam must memoize questionIndexById as a Map<string, number>",
);
assert.match(
  examSource,
  /const flagSet = useMemo\(\(\) => new Set\(/,
  "Exam must memoize flagSet as a Set<string>",
);
assert.match(
  examSource,
  /const groups = useMemo\(\s*\(\) => \(attempt && submitted \? resultGroups\(attempt, flagSet\) : undefined\)/,
  "resultGroups must be gated behind submitted inside useMemo",
);
assert.match(
  examSource,
  /const activeMetrics = useMemo\(/,
  "Active exam counts must be computed in a single memoized pass",
);
assert.doesNotMatch(
  examSource,
  /attempt\.flags\.includes\(/,
  "Exam.tsx must not use linear attempt.flags.includes lookups",
);
assert.doesNotMatch(
  examSource,
  /attempt\.questions\.indexOf\(/,
  "Exam.tsx must not use linear attempt.questions.indexOf lookups",
);

const navigatorBlockMatch = examSource.match(
  /<div className="question-numbers">\{shown\.map\([\s\S]*?<\/div>/,
);
assert.ok(navigatorBlockMatch, "Exam.tsx must render the question navigator loop");
assert.doesNotMatch(
  navigatorBlockMatch[0],
  /\.findIndex\(/,
  "Navigator loop must not call findIndex per question",
);
assert.match(
  navigatorBlockMatch[0],
  /questionIndexById\.get\(question\.id\)/,
  "Navigator loop must use O(1) questionIndexById.get(question.id)",
);

// 3. Runtime check: exported ExamClock and QuestionStem are real React.memo wrappers.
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

type ExamModule = {
  ExamClock: MemoExport & React.ComponentType<{
    deadline: number;
    serverClock: { time: number; received: number };
    onExpire: () => void;
  }>;
  QuestionStem: MemoExport & React.ComponentType<{
    questionId: string;
    text: string;
    highlights?: Record<string, { start: number; end: number }[]>;
    onAddHighlights: (
      qid: string,
      updates: { segmentKey: string; range: { start: number; end: number }; maxLength: number }[],
    ) => void;
    onRemoveHighlights: (
      qid: string,
      updates: { segmentKey: string; range: { start: number; end: number } }[],
    ) => void;
  }>;
  computeRemainingSeconds: (
    deadline: number,
    serverClock: { time: number; received: number },
    nowMs: number,
  ) => number;
  resultGroups: (
    attempt: Attempt,
    flagSet?: ReadonlySet<string>,
  ) => {
    all: Attempt["questions"];
    missed: Attempt["questions"];
    flagged: Attempt["questions"];
    correct: Attempt["questions"];
    incorrect: Attempt["questions"];
    unanswered: Attempt["questions"];
  };
};

const importFromRoot = (relPath: string) =>
  import(pathToFileURL(path.join(root, relPath)).href);

let examMod: ExamModule;
try {
  examMod = (await importFromRoot("components/finals/Exam.tsx")) as ExamModule;
} finally {
  styleStubHook.deregister();
}

const REACT_MEMO = Symbol.for("react.memo");
for (const [name, component] of [
  ["ExamClock", examMod.ExamClock],
  ["QuestionStem", examMod.QuestionStem],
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

// 4. Build a 100-question timed attempt fixture for equivalence & React benchmarks.
function buildAttemptFixture(count: number, submitted: boolean): Attempt {
  const questions: Attempt["questions"] = [];
  const answers: Attempt["answers"] = {};
  const flags: string[] = [];
  const feedback: Attempt["feedback"] = {};
  for (let i = 0; i < count; i += 1) {
    const id = `q-${String(i + 1).padStart(3, "0")}`;
    questions.push({
      id,
      number: i + 1,
      stem: `Patient case ${i + 1}\nDrug  |  Half-life\nVancomycin  |  6 h\nGentamicin  |  2 h`,
      options: ["Option A", "Option B", "Option C", "Option D"],
    });
    if (i % 5 !== 0) {
      answers[id] = i % 2 === 0 ? "A" : "B";
    }
    if (i % 4 === 0) {
      flags.push(id);
    }
    if (submitted) {
      const answered = Boolean(answers[id]);
      feedback[id] = {
        id,
        response: answers[id] ?? "",
        correct: answered && i % 3 !== 0,
        answer: "A",
        rationale: "Explanation",
        objectiveIds: [`LO-${(i % 10) + 1}`],
        sources: [],
      };
    }
  }
  const baseServerTime = 1_700_000_000_000;
  return {
    id: "bench-attempt-100",
    version: null,
    kind: "ai",
    customExamId: "custom-100",
    title: "100-question timed benchmark",
    mode: "exam",
    createdAt: baseServerTime - 60_000,
    updatedAt: baseServerTime,
    deadline: baseServerTime + 600_000,
    submittedAt: submitted ? baseServerTime : null,
    serverTime: baseServerTime,
    revision: 1,
    answers,
    flags,
    cursor: 0,
    questions,
    feedback,
    total: count,
    answered: Object.keys(answers).length,
    score: submitted ? Object.values(feedback).filter((f) => f.correct).length : null,
    objectives: [],
  };
}

// Verify single-pass resultGroups equivalence against the original 5-filter implementation.
{
  const submittedAttempt = buildAttemptFixture(100, true);
  const naiveResultGroups = (attempt: Attempt) => {
    const all = attempt.questions;
    const missed = all.filter((q) => attempt.feedback[q.id]?.correct === false);
    const hasResp = (ans: Attempt["answers"][string] | undefined) =>
      typeof ans === "string"
        ? Boolean(ans.trim())
        : Boolean(ans && Object.values(ans).some((v) => v.trim()));
    return {
      all,
      missed,
      flagged: all.filter((q) => attempt.flags.includes(q.id)),
      correct: all.filter((q) => attempt.feedback[q.id]?.correct),
      incorrect: missed.filter((q) => hasResp(attempt.answers[q.id])),
      unanswered: all.filter((q) => !hasResp(attempt.answers[q.id])),
    };
  };
  const actual = examMod.resultGroups(submittedAttempt, new Set(submittedAttempt.flags));
  const expected = naiveResultGroups(submittedAttempt);
  assert.deepEqual(actual, expected, "Single-pass resultGroups must match naive 5-filter output");
}

// 5. Minimal DOM & fake-timer harness to run real React 19 createRoot + Profiler benchmarks.
type FakeAttrMap = Map<string, string>;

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
    if (value) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes: FakeAttrMap = new Map();
  style: Record<string, string> = {};
  namespaceURI: string;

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

  querySelectorAllByAttr(attr: string, value: string): FakeElement[] {
    const matches: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      if (node instanceof FakeElement && node.getAttribute(attr) === value) {
        matches.push(node);
      }
      for (const child of node.childNodes) walk(child);
    };
    walk(this);
    return matches;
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
}

type FakeIntervalEntry = { id: number; fn: () => void; ms: number };

function installFakeDomAndClock() {
  const doc = new FakeDocument();
  let fakeNowMs = 1_000;
  let nextIntervalId = 1;
  const intervals = new Map<number, FakeIntervalEntry>();

  const fakeWindow = {
    document: doc,
    navigator: { userAgent: "node" },
    addEventListener() {},
    removeEventListener() {},
    setInterval(fn: () => void, ms: number) {
      const id = nextIntervalId++;
      intervals.set(id, { id, fn, ms });
      return id;
    },
    clearInterval(id: number) {
      intervals.delete(id);
    },
    setTimeout,
    clearTimeout,
    performance: {
      now: () => fakeNowMs,
    },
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

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevPerfNow = globalThis.performance.now;
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;

  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.performance.now = () => fakeNowMs;

  return {
    doc,
    intervals,
    getNow: () => fakeNowMs,
    advance(ms: number) {
      fakeNowMs += ms;
      for (const entry of [...intervals.values()]) {
        if (intervals.has(entry.id)) {
          entry.fn();
        }
      }
    },
    restore() {
      globalThis.performance.now = prevPerfNow;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    },
  };
}

// 6. Before-and-after React render-count and commit-duration benchmark on 100 questions over 20 x 250ms ticks.
const realPerfNow = performance.now.bind(performance);
const activeAttempt = buildAttemptFixture(100, false);
let baselineTickRenders = 0;
let baselineTickWallMs = 0;
let optimizedExamTickRenders = 0;
let examClockTickRenders = 0;
let optimizedTickWallMs = 0;

const env = installFakeDomAndClock();
try {
  const { createRoot } = await import("react-dom/client");
  const initialServerClock = { time: activeAttempt.serverTime, received: env.getNow() };
  const deadline = activeAttempt.serverTime + 302_000; // 5:02 -> crosses 300s (5:00) into urgent!

  // Baseline component mirroring pre-change Exam.tsx (top-level 250ms `now` state + unmemoized work + O(Q^2) navigator).
  function BaselineTimedExam({
    attempt,
    serverClock,
    examDeadline,
  }: {
    attempt: Attempt;
    serverClock: { time: number; received: number };
    examDeadline: number;
  }) {
    const [now, setNow] = useState(serverClock.received);
    useEffect(() => {
      const timer = window.setInterval(() => setNow(performance.now()), 250);
      return () => window.clearInterval(timer);
    }, []);

    const serverNow = serverClock.time + Math.max(0, now - serverClock.received);
    const seconds = Math.max(0, Math.ceil((examDeadline - serverNow) / 1000));
    const hasResp = (ans: Attempt["answers"][string] | undefined) =>
      typeof ans === "string" ? Boolean(ans.trim()) : false;

    // 5 unconditional resultGroups passes + 4 active passes (matching pre-change Exam.tsx)
    const all = attempt.questions;
    const missed = all.filter((q) => attempt.feedback[q.id]?.correct === false);
    const _resFlagged = all.filter((q) => attempt.flags.includes(q.id));
    const _resCorrect = all.filter((q) => attempt.feedback[q.id]?.correct);
    const _resIncorrect = missed.filter((q) => hasResp(attempt.answers[q.id]));
    const _resUnanswered = all.filter((q) => !hasResp(attempt.answers[q.id]));
    const unanswered = all.filter((q) => !hasResp(attempt.answers[q.id]));
    const partial = all.filter((q) => hasResp(attempt.answers[q.id]) && !hasResp(attempt.answers[q.id]));
    const flagged = all.filter((q) => attempt.flags.includes(q.id));
    const answered = all.filter((q) => hasResp(attempt.answers[q.id])).length;
    void _resFlagged;
    void _resCorrect;
    void _resIncorrect;
    void _resUnanswered;
    void partial;

    return createElement(
      "div",
      null,
      createElement(
        "span",
        { className: seconds < 300 ? "timer urgent" : "timer", role: "timer" },
        `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
      ),
      createElement("span", null, `${answered}/${unanswered.length}/${flagged.length}`),
      createElement(
        "div",
        { className: "question-numbers" },
        all.map((question) => {
          const at = attempt.questions.findIndex(({ id: key }) => key === question.id);
          const isFlagged = attempt.flags.includes(question.id);
          return createElement(
            "button",
            { key: question.id, "data-flagged": String(isFlagged) },
            String(at + 1),
          );
        }),
      ),
    );
  }

  // Optimized component using the real ExamClock + QuestionStem + memoized Map/Set lookups & single-pass metrics.
  let trackingOptimizedTicks = false;

  function IsolatedTimedExam({
    attempt,
    serverClock,
    examDeadline,
    onExpire,
  }: {
    attempt: Attempt;
    serverClock: { time: number; received: number };
    examDeadline: number;
    onExpire: () => void;
  }) {
    if (trackingOptimizedTicks) {
      optimizedExamTickRenders += 1;
    }
    const questionIndexById = useMemo(() => {
      const map = new Map<string, number>();
      for (let i = 0; i < attempt.questions.length; i += 1) {
        map.set(attempt.questions[i].id, i);
      }
      return map;
    }, [attempt.questions]);

    const flagSet = useMemo(() => new Set(attempt.flags), [attempt.flags]);

    const activeMetrics = useMemo(() => {
      let unansweredCount = 0;
      let answeredCount = 0;
      let flaggedCount = 0;
      for (const q of attempt.questions) {
        const ans = attempt.answers[q.id];
        if (typeof ans === "string" && ans.trim()) answeredCount += 1;
        else unansweredCount += 1;
        if (flagSet.has(q.id)) flaggedCount += 1;
      }
      return { unansweredCount, answeredCount, flaggedCount };
    }, [attempt.questions, attempt.answers, flagSet]);

    return createElement(
      "div",
      null,
      createElement(
        Profiler,
        {
          id: "ExamClock",
          onRender: () => {
            if (trackingOptimizedTicks) {
              examClockTickRenders += 1;
            }
          },
        },
        createElement(examMod.ExamClock, {
          deadline: examDeadline,
          serverClock,
          onExpire,
        }),
      ),
      createElement(
        "span",
        null,
        `${activeMetrics.answeredCount}/${activeMetrics.unansweredCount}/${activeMetrics.flaggedCount}`,
      ),
      createElement(examMod.QuestionStem, {
        questionId: attempt.questions[0]!.id,
        text: attempt.questions[0]!.stem,
        onAddHighlights: () => {},
        onRemoveHighlights: () => {},
      }),
      createElement(
        "div",
        { className: "question-numbers" },
        attempt.questions.map((question) => {
          const at = questionIndexById.get(question.id) ?? -1;
          const isFlagged = flagSet.has(question.id);
          return createElement(
            "button",
            { key: question.id, "data-flagged": String(isFlagged) },
            String(at + 1),
          );
        }),
      ),
    );
  }

  // Run Baseline over 20 x 250ms ticks (5 seconds).
  let trackingBaselineTicks = false;
  const baselineContainer = env.doc.createElement("div");
  const baselineRoot = createRoot(baselineContainer as unknown as Element);
  act(() => {
    baselineRoot.render(
      createElement(
        Profiler,
        {
          id: "BaselineExam",
          onRender: () => {
            if (trackingBaselineTicks) {
              baselineTickRenders += 1;
            }
          },
        },
        createElement(BaselineTimedExam, {
          attempt: activeAttempt,
          serverClock: initialServerClock,
          examDeadline: deadline,
        }),
      ),
    );
  });

  trackingBaselineTicks = true;
  const baselineStart = realPerfNow();
  for (let tick = 0; tick < 20; tick += 1) {
    act(() => {
      env.advance(250);
    });
  }
  baselineTickWallMs = realPerfNow() - baselineStart;
  trackingBaselineTicks = false;
  act(() => {
    baselineRoot.unmount();
  });

  assert.equal(
    baselineTickRenders,
    20,
    "Baseline top-level timer must render Exam 20 times over 20 x 250ms ticks",
  );

  // Run Optimized (real ExamClock) over 20 x 250ms ticks (5 seconds).
  let expireCalls = 0;
  const optimizedServerClock = { time: activeAttempt.serverTime, received: env.getNow() };
  const optimizedContainer = env.doc.createElement("div");
  const optimizedRoot = createRoot(optimizedContainer as unknown as Element);

  act(() => {
    optimizedRoot.render(
      createElement(IsolatedTimedExam, {
        attempt: activeAttempt,
        serverClock: optimizedServerClock,
        examDeadline: deadline,
        onExpire: () => {
          expireCalls += 1;
        },
      }),
    );
  });

  // Initial timer badge at 5:02 (302s) must not be urgent and must pre-mount empty live regions.
  const initialBadge = optimizedContainer.querySelectorAllByAttr("aria-pressed", "false")[0];
  assert.ok(initialBadge, "ExamClock must render a timer toggle button");
  assert.equal(initialBadge.className, "timer timer-toggle", "ExamClock must use timer toggle class at >= 300s");
  assert.equal(initialBadge.textContent, "5:02", "ExamClock must display 5:02 initially");
  assert.match(initialBadge.getAttribute("aria-label") ?? "", /does not pause the server clock/i);

  const politeRegion = optimizedContainer.querySelectorAllByAttr("role", "status")[0];
  const assertiveRegion = optimizedContainer.querySelectorAllByAttr("role", "alert")[0];
  assert.ok(politeRegion, "ExamClock must pre-mount a polite role=status live region");
  assert.equal(politeRegion.getAttribute("aria-live"), "polite");
  assert.equal(politeRegion.getAttribute("aria-atomic"), "true");
  assert.equal(politeRegion.className, "sr-only");
  assert.equal(politeRegion.textContent, "", "Polite timer live region must start empty at >= 300s");
  assert.ok(assertiveRegion, "ExamClock must pre-mount an assertive role=alert live region");
  assert.equal(assertiveRegion.getAttribute("aria-live"), "assertive");
  assert.equal(assertiveRegion.getAttribute("aria-atomic"), "true");
  assert.equal(assertiveRegion.className, "sr-only");
  assert.equal(assertiveRegion.textContent, "", "Assertive timer live region must start empty before expiry");

  trackingOptimizedTicks = true;
  const optimizedStart = realPerfNow();
  for (let tick = 0; tick < 20; tick += 1) {
    act(() => {
      env.advance(250);
    });
  }
  optimizedTickWallMs = realPerfNow() - optimizedStart;
  trackingOptimizedTicks = false;

  assert.equal(
    optimizedExamTickRenders,
    0,
    "Isolated Exam parent must render 0 times during 20 timer ticks",
  );
  assert.equal(
    examClockTickRenders,
    5,
    "ExamClock leaf must render exactly 5 times across 5 seconds (20 x 250ms ticks)",
  );
  assert.equal(expireCalls, 0, "ExamClock must not fire onExpire before reaching 0:00");

  const after5sBadge = optimizedContainer.querySelectorAllByAttr("aria-pressed", "false")[0];
  assert.equal(after5sBadge?.textContent, "4:57", "ExamClock must display 4:57 after 5 seconds");
  assert.equal(after5sBadge?.className, "timer timer-toggle urgent", "ExamClock must apply urgent class below 300s");
  assert.equal(
    optimizedContainer.querySelectorAllByAttr("role", "status")[0],
    politeRegion,
    "ExamClock must keep the same polite live region DOM node across threshold transition",
  );
  assert.equal(
    politeRegion.textContent,
    "Under 5 minutes remaining.",
    "ExamClock must announce the 5-minute threshold in the polite live region",
  );
  assert.equal(
    assertiveRegion.textContent,
    "",
    "Assertive live region must remain empty before 0:00",
  );

  // Advance to deadline expiration and verify onExpire fires exactly once.
  act(() => {
    env.advance(297_000);
  });
  assert.equal(expireCalls, 1, "ExamClock must fire onExpire once when remaining seconds reach 0");
  assert.equal(
    optimizedContainer.querySelectorAllByAttr("aria-pressed", "false")[0]?.textContent,
    "0:00",
    "ExamClock must display 0:00 at expiration",
  );
  assert.equal(
    optimizedContainer.querySelectorAllByAttr("role", "alert")[0],
    assertiveRegion,
    "ExamClock must keep the same assertive live region DOM node across expiry",
  );
  assert.equal(
    politeRegion.textContent,
    "",
    "Polite 5-minute warning must clear at expiration",
  );
  assert.equal(
    assertiveRegion.textContent,
    "Time ended.",
    "ExamClock must announce expiry in the assertive live region",
  );
  // Additional ticks after expiration must not fire onExpire again or mutate announcements.
  act(() => {
    env.advance(250);
    env.advance(250);
  });
  assert.equal(expireCalls, 1, "ExamClock must not fire onExpire more than once");
  assert.equal(assertiveRegion.textContent, "Time ended.");

  act(() => {
    optimizedRoot.unmount();
  });

  // Initial expiration on load when deadline <= serverClock.time.
  let initialExpireCalls = 0;
  const expiredContainer = env.doc.createElement("div");
  const expiredRoot = createRoot(expiredContainer as unknown as Element);
  const expiredClock = { time: activeAttempt.serverTime, received: env.getNow() };
  act(() => {
    expiredRoot.render(
      createElement(examMod.ExamClock, {
        deadline: activeAttempt.serverTime,
        serverClock: expiredClock,
        onExpire: () => {
          initialExpireCalls += 1;
        },
      }),
    );
  });
  assert.equal(initialExpireCalls, 1, "ExamClock must invoke onExpire once when initially expired");
  assert.equal(
    expiredContainer.querySelectorAllByAttr("aria-pressed", "false")[0]?.textContent,
    "0:00",
    "Initially expired ExamClock must display 0:00",
  );
  assert.equal(
    expiredContainer.querySelectorAllByAttr("role", "status")[0]?.textContent,
    "",
    "Initially expired ExamClock must leave polite warning empty",
  );
  assert.equal(
    expiredContainer.querySelectorAllByAttr("role", "alert")[0]?.textContent,
    "Time ended.",
    "Initially expired ExamClock must announce Time ended. assertively",
  );
  assert.equal(env.intervals.size, 0, "Initially expired ExamClock must not schedule a ticking interval");
  act(() => {
    expiredRoot.unmount();
  });
} finally {
  env.restore();
}

// 7. Navigator lookup microbenchmark on 100 questions (O(Q^2) vs O(1)).
{
  const qList = activeAttempt.questions;
  const flagsArr = activeAttempt.flags;
  const indexMap = new Map(qList.map((q, idx) => [q.id, idx]));
  const flagsSet = new Set(flagsArr);
  const iterations = 2_000;

  let baselineComparisons = 0;
  const baselineCheck = qList.map((q) => {
    let at = -1;
    for (let i = 0; i < qList.length; i += 1) {
      baselineComparisons += 1;
      if (qList[i]!.id === q.id) {
        at = i;
        break;
      }
    }
    return `${at}:${flagsArr.includes(q.id)}`;
  });
  const optimizedCheck = qList.map((q) => `${indexMap.get(q.id) ?? -1}:${flagsSet.has(q.id)}`);
  assert.deepEqual(optimizedCheck, baselineCheck, "O(1) Map/Set navigator lookups must match O(Q^2) baseline");
  assert.equal(baselineComparisons, 5_050, "100-question linear findIndex performs 5,050 comparisons per render");

  // Warm up JIT.
  for (let i = 0; i < 100; i += 1) {
    for (const q of qList) {
      qList.findIndex(({ id }) => id === q.id);
      flagsArr.includes(q.id);
      indexMap.get(q.id);
      flagsSet.has(q.id);
    }
  }

  let baselineChecksum = 0;
  const t0 = realPerfNow();
  for (let iter = 0; iter < iterations; iter += 1) {
    for (const q of qList) {
      baselineChecksum += qList.findIndex(({ id }) => id === q.id);
      if (flagsArr.includes(q.id)) baselineChecksum += 1;
    }
  }
  const baselineLookupMs = realPerfNow() - t0;

  let optimizedChecksum = 0;
  const t1 = realPerfNow();
  for (let iter = 0; iter < iterations; iter += 1) {
    for (const q of qList) {
      optimizedChecksum += indexMap.get(q.id) ?? -1;
      if (flagsSet.has(q.id)) optimizedChecksum += 1;
    }
  }
  const optimizedLookupMs = realPerfNow() - t1;

  assert.equal(optimizedChecksum, baselineChecksum, "Benchmark checksums must match");
  assert.ok(
    optimizedLookupMs < baselineLookupMs,
    `Expected O(1) Map/Set lookup (${optimizedLookupMs.toFixed(2)}ms) to beat O(Q^2) baseline (${baselineLookupMs.toFixed(2)}ms)`,
  );

  const speedup = baselineLookupMs / Math.max(0.001, optimizedLookupMs);
  console.log(
    `All exam memoization invariants passed.\n` +
      `  Timer benchmark (100 questions, 20 x 250ms ticks):\n` +
      `    Baseline Exam renders: ${baselineTickRenders} (${baselineTickWallMs.toFixed(2)}ms)\n` +
      `    Isolated Exam renders: ${optimizedExamTickRenders}\n` +
      `    ExamClock leaf renders: ${examClockTickRenders} (${optimizedTickWallMs.toFixed(2)}ms)\n` +
      `  Navigator lookup benchmark (100 questions x ${iterations} renders):\n` +
      `    Baseline O(Q^2) findIndex+includes: ${baselineLookupMs.toFixed(2)}ms (${baselineComparisons} comparisons/render)\n` +
      `    Optimized O(1) Map.get+Set.has:     ${optimizedLookupMs.toFixed(2)}ms (100 lookups/render, ${speedup.toFixed(1)}x faster)`,
  );
}
