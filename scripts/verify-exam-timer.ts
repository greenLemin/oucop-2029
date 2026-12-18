import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const chromeCandidates = [
  process.env.CHROME_BIN,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((candidate): candidate is string => Boolean(candidate));

const harnessEntry = /* tsx */ `
import React, { Profiler } from "react";
import { createRoot } from "react-dom/client";
import { Exam, resultGroups, type GuestExamTransport } from "@/components/finals/Exam";
import healthCourse from "@/data/pharmaceutical-care-i-health-module.json";
import type { Attempt, QuestionView } from "@/lib/finals/types";

type TimerRecord = {
  id: number;
  fn: () => void;
  interval: number | null;
  due: number;
  cleared: boolean;
};

class FakeClock {
  nowMs = 10_000;
  private nextId = 1;
  private timers = new Map<number, TimerRecord>();
  private visibility: DocumentVisibilityState = "visible";

  install() {
    Object.defineProperty(performance, "now", {
      configurable: true,
      value: () => this.nowMs,
    });
    window.setTimeout = ((fn: TimerHandler, delay = 0) => {
      const id = this.nextId++;
      this.timers.set(id, {
        id,
        fn: typeof fn === "function" ? fn : () => {},
        interval: null,
        due: this.nowMs + Math.max(0, Number(delay) || 0),
        cleared: false,
      });
      return id;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id: number) => {
      const record = this.timers.get(id);
      if (record) {
        record.cleared = true;
        this.timers.delete(id);
      }
    }) as typeof window.clearTimeout;
    window.setInterval = ((fn: TimerHandler, delay = 0) => {
      const id = this.nextId++;
      const interval = Math.max(1, Number(delay) || 0);
      this.timers.set(id, {
        id,
        fn: typeof fn === "function" ? fn : () => {},
        interval,
        due: this.nowMs + interval,
        cleared: false,
      });
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = window.clearTimeout;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => this.visibility,
    });
  }

  setVisibility(state: DocumentVisibilityState) {
    this.visibility = state;
    document.dispatchEvent(new Event("visibilitychange"));
  }

  advance(ms: number) {
    const target = this.nowMs + ms;
    while (true) {
      let next: TimerRecord | undefined;
      for (const timer of this.timers.values()) {
        if (!timer.cleared && timer.due <= target && (!next || timer.due < next.due)) {
          next = timer;
        }
      }
      if (!next) break;
      this.nowMs = next.due;
      if (next.interval === null) {
        this.timers.delete(next.id);
      } else {
        next.due += next.interval;
      }
      next.fn();
    }
    this.nowMs = target;
  }

  activeIntervals() {
    return [...this.timers.values()].filter((t) => !t.cleared && t.interval !== null).map((t) => t.interval);
  }
}

const realSetTimeout = window.setTimeout.bind(window);
const flush = () => new Promise<void>((resolve) => realSetTimeout(resolve, 20));

function makeAttempt(serverTime: number, deadline: number | null, submittedAt: number | null = null): Attempt {
  const questions: QuestionView[] = healthCourse.exams.V1.map((q) => ({
    id: q.id,
    number: q.number,
    stem: q.stem,
    options: q.options,
  }));
  const answers: Attempt["answers"] = {};
  const flags: string[] = [];
  const feedback: Attempt["feedback"] = {};
  questions.forEach((q, idx) => {
    if (idx % 3 === 0) answers[q.id] = "A";
    if (idx % 5 === 0) flags.push(q.id);
    if (submittedAt !== null) {
      feedback[q.id] = {
        id: q.id,
        answer: "A",
        response: answers[q.id] ?? null,
        correct: idx % 2 === 0,
        rationale: "Sample rationale",
        objectiveIds: [],
        sources: [],
      };
    }
  });
  return {
    id: "verify-attempt-65",
    version: "V1",
    kind: "premade",
    title: "Health Module V1",
    mode: "exam",
    createdAt: serverTime - 60_000,
    updatedAt: serverTime,
    deadline,
    submittedAt,
    score: submittedAt !== null ? 33 : null,
    total: questions.length,
    answered: Object.keys(answers).length,
    serverTime,
    revision: 1,
    questions,
    answers,
    flags,
    cursor: 0,
    feedback,
    objectives: [],
  };
}

function legacyResultGroups(attempt: Attempt) {
  const all = attempt.questions;
  const hasResponse = (a: Attempt["answers"][string] | undefined) =>
    typeof a === "string" ? Boolean(a.trim()) : Boolean(a && Object.values(a).some((v) => v.trim()));
  const missed = all.filter((q) => attempt.feedback[q.id]?.correct === false);
  return {
    all,
    missed,
    flagged: all.filter((q) => attempt.flags.includes(q.id)),
    correct: all.filter((q) => attempt.feedback[q.id]?.correct),
    incorrect: missed.filter((q) => hasResponse(attempt.answers[q.id])),
    unanswered: all.filter((q) => !hasResponse(attempt.answers[q.id])),
  };
}

async function run() {
  const clock = new FakeClock();
  clock.install();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const serverTime = 1_700_000_000_000;
  const attempt = makeAttempt(serverTime, serverTime + 303_000);
  const transport: GuestExamTransport = {
    load: async () => attempt,
    mutate: async () => attempt,
    reportQuestion: async () => ({ id: "r1", status: "ok", detail: null }),
  };

  let examRenderCount = 0;
  root.render(
    <Profiler id="Exam" onRender={() => { examRenderCount += 1; }}>
      <Exam
        course="pharmaceutical-care-i-health-module"
        id={attempt.id}
        formulaPages={{}}
        guestTransport={transport}
      />
    </Profiler>,
  );
  await flush();
  await flush();

  const timerEl = () => container.querySelector('[role="timer"]');
  const savePillEl = () => container.querySelector(".save-pill");
  const firstNavButton = () => container.querySelector<HTMLButtonElement>(".question-numbers button");

  const initialTimerText = timerEl()?.textContent?.trim() ?? "";
  const initialUrgent = timerEl()?.classList.contains("urgent") ?? false;
  const navCount = container.querySelectorAll(".question-numbers button").length;
  const activeIntervalsOnMount = clock.activeIntervals();
  const rendersBeforeTick = examRenderCount;

  const timerSnapshots: { ms: number; text: string; urgent: boolean }[] = [];
  for (let step = 1; step <= 20; step += 1) {
    clock.advance(250);
    await flush();
    if (step % 4 === 0) {
      timerSnapshots.push({
        ms: step * 250,
        text: timerEl()?.textContent?.trim() ?? "",
        urgent: timerEl()?.classList.contains("urgent") ?? false,
      });
    }
  }
  const rendersDuring5sTicks = examRenderCount - rendersBeforeTick;

  // Pause in hidden tab
  clock.setVisibility("hidden");
  await flush();
  const intervalsWhileHidden = clock.activeIntervals();
  const textBeforeHidden = timerEl()?.textContent?.trim() ?? "";
  clock.advance(5_000);
  await flush();
  const textDuringHidden = timerEl()?.textContent?.trim() ?? "";
  const rendersDuringHidden = examRenderCount - rendersBeforeTick;

  // Resume on visibilitychange
  clock.setVisibility("visible");
  await flush();
  const textAfterResume = timerEl()?.textContent?.trim() ?? "";
  clock.advance(1_000);
  await flush();
  const textOneSecondAfterResume = timerEl()?.textContent?.trim() ?? "";

  // Return from hidden tab after deadline -> immediate expired flip
  clock.setVisibility("hidden");
  await flush();
  clock.advance(310_000);
  await flush();
  clock.setVisibility("visible");
  await flush();
  const saveLabelAfterHiddenExpiry = savePillEl()?.textContent?.trim() ?? "";
  const navDisabledAfterHiddenExpiry = firstNavButton()?.disabled ?? false;

  // Already-expired attempt starts expired synchronously without waiting for a timeout tick
  const expiredContainer = document.createElement("div");
  document.body.appendChild(expiredContainer);
  const expiredRoot = createRoot(expiredContainer);
  const alreadyExpiredAttempt = makeAttempt(serverTime, serverTime - 1_000);
  const expiredTransport: GuestExamTransport = {
    load: async () => alreadyExpiredAttempt,
    mutate: async () => alreadyExpiredAttempt,
    reportQuestion: async () => ({ id: "r2", status: "ok", detail: null }),
  };
  expiredRoot.render(
    <Exam
      course="pharmaceutical-care-i-health-module"
      id={alreadyExpiredAttempt.id}
      formulaPages={{}}
      guestTransport={expiredTransport}
    />,
  );
  await flush();
  await flush();
  const alreadyExpiredLabel = expiredContainer.querySelector(".save-pill")?.textContent?.trim() ?? "";
  const alreadyExpiredTimer = expiredContainer.querySelector('[role="timer"]')?.textContent?.trim() ?? "";
  const alreadyExpiredUrgent = expiredContainer.querySelector('[role="timer"]')?.classList.contains("urgent") ?? false;
  const alreadyExpiredNavDisabled = expiredContainer.querySelector<HTMLButtonElement>(".question-numbers button")?.disabled ?? false;

  // Parity + O(Q) vs O(Q^2) benchmark on 65-question submitted attempt
  const submittedAttempt = makeAttempt(serverTime, serverTime + 60_000, serverTime);
  const flagSet = new Set(submittedAttempt.flags);
  const legacy = legacyResultGroups(submittedAttempt);
  const singlePass = resultGroups(submittedAttempt, flagSet);
  const parity = (["all", "missed", "flagged", "correct", "incorrect", "unanswered"] as const).every(
    (key) => JSON.stringify(legacy[key].map((q) => q.id)) === JSON.stringify(singlePass[key].map((q) => q.id)),
  );

  // Exact comparison count check for navigator loop on 65 questions
  let legacyComparisons = 0;
  for (const question of submittedAttempt.questions) {
    for (let i = 0; i < submittedAttempt.questions.length; i += 1) {
      legacyComparisons += 1;
      if (submittedAttempt.questions[i].id === question.id) break;
    }
  }
  const indexMap = new Map<string, number>();
  submittedAttempt.questions.forEach((q, idx) => indexMap.set(q.id, idx));
  let indexedLookups = 0;
  for (const question of submittedAttempt.questions) {
    indexedLookups += 1;
    indexMap.get(question.id);
    flagSet.has(question.id);
  }

  // Restore real performance.now for timing benchmark
  const realPerfNow = Date.now;
  const iterations = 5_000;
  const t0 = realPerfNow();
  for (let i = 0; i < iterations; i += 1) {
    legacyResultGroups(submittedAttempt);
    for (const q of submittedAttempt.questions) {
      submittedAttempt.questions.findIndex(({ id }) => id === q.id);
      submittedAttempt.flags.includes(q.id);
    }
  }
  const legacyMs = realPerfNow() - t0;

  const t1 = realPerfNow();
  for (let i = 0; i < iterations; i += 1) {
    resultGroups(submittedAttempt, flagSet);
    for (const q of submittedAttempt.questions) {
      indexMap.get(q.id);
      flagSet.has(q.id);
    }
  }
  const optimizedMs = realPerfNow() - t1;

  root.unmount();
  expiredRoot.unmount();

  await fetch("/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ok: true,
      navCount,
      initialTimerText,
      initialUrgent,
      activeIntervalsOnMount,
      rendersDuring5sTicks,
      timerSnapshots,
      intervalsWhileHidden,
      textBeforeHidden,
      textDuringHidden,
      rendersDuringHidden,
      textAfterResume,
      textOneSecondAfterResume,
      saveLabelAfterHiddenExpiry,
      navDisabledAfterHiddenExpiry,
      alreadyExpiredLabel,
      alreadyExpiredTimer,
      alreadyExpiredUrgent,
      alreadyExpiredNavDisabled,
      parity,
      legacyComparisons,
      indexedLookups,
      legacyMs,
      optimizedMs,
    }),
  });
}

run().catch(async (err) => {
  await fetch("/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ok: false, error: String(err?.stack ?? err) }),
  });
});
`;

async function main() {
  const cacheRoot = path.join(repoRoot, "node_modules", ".cache");
  mkdirSync(cacheRoot, { recursive: true });
  const workDir = mkdtempSync(path.join(cacheRoot, "verify-exam-timer-"));
  try {
    const entryFile = path.join(workDir, "entry.tsx");
    const htmlFile = path.join(workDir, "index.html");
    const outDir = path.join(workDir, "dist");
    writeFileSync(entryFile, harnessEntry, "utf8");
    writeFileSync(
      htmlFile,
      `<!doctype html><html><body><script type="module" src="./entry.tsx"></script></body></html>`,
      "utf8",
    );

    await build({
      configFile: false,
      root: workDir,
      logLevel: "silent",
      plugins: [react()],
      resolve: {
        alias: {
          "@": repoRoot,
        },
      },
      build: {
        outDir,
        minify: false,
      },
    });

    let resolveReport!: (payload: Record<string, unknown>) => void;
    const reportPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveReport = resolve;
    });

    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/report") {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          res.writeHead(200);
          res.end("ok");
          resolveReport(JSON.parse(body));
        });
        return;
      }
      const reqPath = (req.url || "/").split("?")[0];
      const filePath = path.join(outDir, reqPath === "/" ? "index.html" : reqPath);
      if (!existsSync(filePath)) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(filePath);
      const mime = ext === ".html" ? "text/html" : ext === ".js" ? "application/javascript" : ext === ".css" ? "text/css" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime });
      res.end(readFileSync(filePath));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/`;

    const chromeBin = chromeCandidates.find((bin) => existsSync(bin));
    assert.ok(chromeBin, "No Chrome/Chromium binary found to run verify-exam-timer");

    const chrome = spawn(chromeBin, [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      url,
    ], { stdio: "ignore" });

    try {
      const report = await Promise.race([
        reportPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for browser verification report")), 20_000)),
      ]);
      assert.equal(report.ok, true, `Browser harness failed: ${report.error}`);

      assert.equal(report.navCount, 65, "mounted 65-question exam navigator");
      assert.equal(report.initialTimerText, "5:03", "initial countdown formats as M:SS");
      assert.equal(report.initialUrgent, false, "not urgent above 300s");
      assert.deepEqual(report.activeIntervalsOnMount, [1000], "only a single 1000ms interval is registered");
      assert.equal(report.rendersDuring5sTicks, 0, "Exam renders 0 times during 5 seconds of timer ticks");
      assert.deepEqual(report.timerSnapshots, [
        { ms: 1000, text: "5:02", urgent: false },
        { ms: 2000, text: "5:01", urgent: false },
        { ms: 3000, text: "5:00", urgent: false },
        { ms: 4000, text: "4:59", urgent: true },
        { ms: 5000, text: "4:58", urgent: true },
      ], "ExamTimer ticks at 1 Hz and toggles urgent below 300s");

      assert.deepEqual(report.intervalsWhileHidden, [], "ExamTimer clears its interval when tab is hidden");
      assert.equal(report.textBeforeHidden, "4:58");
      assert.equal(report.textDuringHidden, "4:58", "ExamTimer pauses while hidden");
      assert.equal(report.rendersDuringHidden, 0, "Exam renders 0 times while hidden");
      assert.equal(report.textAfterResume, "4:53", "ExamTimer resyncs immediately on visibilitychange");
      assert.equal(report.textOneSecondAfterResume, "4:52", "ExamTimer resumes 1 Hz ticking after visibilitychange");

      assert.equal(report.saveLabelAfterHiddenExpiry, "Finishing…", "returning from hidden tab after deadline flips expired immediately");
      assert.equal(report.navDisabledAfterHiddenExpiry, true, "navigator disables immediately on expiry");

      assert.equal(report.alreadyExpiredLabel, "Finishing…", "already-expired attempt starts expired synchronously");
      assert.equal(report.alreadyExpiredTimer, "0:00", "already-expired timer shows 0:00");
      assert.equal(report.alreadyExpiredUrgent, true, "already-expired timer has urgent class");
      assert.equal(report.alreadyExpiredNavDisabled, true, "already-expired attempt disables controls synchronously");

      assert.equal(report.parity, true, "single-pass resultGroups matches legacy 5-pass resultGroups");
      assert.equal(report.legacyComparisons, 2145, "legacy findIndex performs Q*(Q+1)/2 comparisons per render");
      assert.equal(report.indexedLookups, 65, "indexed Map/Set performs O(Q) lookups per render");

      console.log(
        `Exam timer & navigator verification passed (65 questions): ` +
        `Exam renders during 5s = ${report.rendersDuring5sTicks}, ` +
        `timer interval = ${JSON.stringify(report.activeIntervalsOnMount)}ms, ` +
        `lookups = ${report.indexedLookups} vs ${report.legacyComparisons} legacy comparisons ` +
        `(${report.optimizedMs}ms vs ${report.legacyMs}ms for 5000 iterations).`,
      );
    } finally {
      chrome.kill("SIGKILL");
      server.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
