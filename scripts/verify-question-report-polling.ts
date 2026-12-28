import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { requestError } from "../components/finals/client";
import {
  MAX_POLL_ATTEMPTS,
  MAX_POLL_DURATION_MS,
  POLL_BACKOFF_MS,
  POLL_TIMEOUT_NOTICE,
  isAbortError,
  isPendingReportStatus,
  nextPollDelayMs,
  shouldStopPollingOnError,
  startQuestionReportPolling,
  type QuestionReportPollControllerRef,
  type QuestionReportPollOutcome,
} from "../components/finals/question-report-polling";

type ScheduledTimer = {
  id: number;
  fireAt: number;
  callback: () => void;
};

function createFakeClockEnv(initialVisibility: DocumentVisibilityState = "visible") {
  let currentTime = 0;
  let visibility: DocumentVisibilityState = initialVisibility;
  let nextTimerId = 1;
  const timers = new Map<number, ScheduledTimer>();
  const visibilityListeners = new Set<() => void>();

  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  const advanceTo = async (targetTime: number) => {
    while (true) {
      let earliest: ScheduledTimer | undefined;
      for (const entry of timers.values()) {
        if (entry.fireAt <= targetTime && (!earliest || entry.fireAt < earliest.fireAt)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      currentTime = earliest.fireAt;
      earliest.callback();
      await flushMicrotasks();
    }
    currentTime = Math.max(currentTime, targetTime);
  };

  const setVisibility = async (next: DocumentVisibilityState) => {
    visibility = next;
    for (const listener of [...visibilityListeners]) {
      listener();
    }
    await flushMicrotasks();
  };

  return {
    now: () => currentTime,
    getVisibilityState: () => visibility,
    addVisibilityListener: (listener: () => void) => {
      visibilityListeners.add(listener);
    },
    removeVisibilityListener: (listener: () => void) => {
      visibilityListeners.delete(listener);
    },
    setTimer: (callback: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { id, fireAt: currentTime + ms, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    },
    activeTimerCount: () => timers.size,
    listenerCount: () => visibilityListeners.size,
    advanceTo,
    setVisibility,
    flushMicrotasks,
  };
}

// 1. Verify backoff progression: 3s, 5s, 8s, 12s, capped at 15s
assert.deepEqual([...POLL_BACKOFF_MS], [3000, 5000, 8000, 12000, 15000]);
const expectedDelays = [3000, 5000, 8000, 12000, 15000, 15000, 15000, 15000];
for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
  assert.equal(
    nextPollDelayMs(attempt, 0),
    expectedDelays[attempt],
    `expected attempt ${attempt} delay to be ${expectedDelays[attempt]}ms`,
  );
}

// 2. Verify 8-attempt cap
assert.equal(MAX_POLL_ATTEMPTS, 8);
assert.equal(nextPollDelayMs(8, 0), null);
assert.equal(nextPollDelayMs(9, 0), null);
assert.equal(nextPollDelayMs(-1, 0), null);

// 3. Verify 60-second total duration cap
assert.equal(MAX_POLL_DURATION_MS, 60_000);
assert.equal(nextPollDelayMs(0, 60_000), null);
assert.equal(nextPollDelayMs(0, 65_000), null);
assert.equal(nextPollDelayMs(4, 45_000), 15_000); // 45s + 15s === 60s allowed
assert.equal(nextPollDelayMs(4, 45_001), null); // 45.001s + 15s > 60s stops

// Simulate cumulative visible elapsed time with the backoff schedule
let elapsed = 0;
let scheduled = 0;
while (true) {
  const delay = nextPollDelayMs(scheduled, elapsed);
  if (delay === null) break;
  elapsed += delay;
  scheduled += 1;
}
assert.equal(scheduled, 6, "3+5+8+12+15+15 = 58s fits within 60s; 7th poll at 73s must not schedule");
assert.equal(elapsed, 58_000);
assert.ok(elapsed <= MAX_POLL_DURATION_MS);

// 4. Verify immediate stop on 401, 403, 404 (even if retryable flag was set) and non-retryable 4xx
assert.equal(shouldStopPollingOnError(requestError("Unauthorized", 401, false)), true);
assert.equal(shouldStopPollingOnError(requestError("Sign in", 401, true)), true);
assert.equal(shouldStopPollingOnError(requestError("Forbidden", 403, false)), true);
assert.equal(shouldStopPollingOnError(requestError("Forbidden HTML", 403, true)), true);
assert.equal(shouldStopPollingOnError(requestError("Not found", 404, false)), true);
assert.equal(shouldStopPollingOnError(requestError("Not found HTML", 404, true)), true);
assert.equal(shouldStopPollingOnError(requestError("Bad request", 400, false)), true);
assert.equal(shouldStopPollingOnError(new Error("Unexpected client error")), true);

// 5. Verify continued backoff on transient network and retryable 5xx/408/429 errors
assert.equal(shouldStopPollingOnError(new TypeError("Failed to fetch")), false);
assert.equal(shouldStopPollingOnError(requestError("Internal error", 500, true)), false);
assert.equal(shouldStopPollingOnError(requestError("Bad gateway", 502, true)), false);
assert.equal(shouldStopPollingOnError(requestError("Service unavailable", 503, true)), false);
assert.equal(shouldStopPollingOnError(requestError("Request timeout", 408, true)), false);
assert.equal(shouldStopPollingOnError(requestError("Too many requests", 429, true)), false);

// 6. Verify AbortError detection and pending status helper
const abortErr = new DOMException("The operation was aborted.", "AbortError");
assert.equal(isAbortError(abortErr), true);
assert.equal(shouldStopPollingOnError(abortErr), true);
assert.equal(isAbortError(new Error("Other")), false);

assert.equal(isPendingReportStatus("pending"), true);
assert.equal(isPendingReportStatus("reviewing"), true);
assert.equal(isPendingReportStatus("corrected"), false);
assert.equal(isPendingReportStatus("no_change"), false);
assert.equal(isPendingReportStatus("needs_owner"), false);
assert.equal(isPendingReportStatus(undefined), false);

// 7. Controller backoff schedule and 60s visible duration cap
{
  const env = createFakeClockEnv("visible");
  const pollTimes: number[] = [];
  let timeouts = 0;

  const stop = startQuestionReportPolling({
    now: env.now,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
    poll: async () => {
      pollTimes.push(env.now());
      return "continue";
    },
    onTimeout: () => {
      timeouts += 1;
    },
  });

  assert.equal(env.activeTimerCount(), 1, "initial poll timer should be scheduled");
  assert.equal(env.listenerCount(), 1, "visibility listener should be registered");

  await env.advanceTo(100_000);
  assert.deepEqual(
    pollTimes,
    [3_000, 8_000, 16_000, 28_000, 43_000, 58_000],
    "polls should follow 3s, 5s, 8s, 12s, 15s, 15s backoff up to 58s",
  );
  assert.equal(timeouts, 1, "onTimeout should fire once when 60s duration cap is reached");
  assert.equal(env.activeTimerCount(), 0, "no timers should remain after timeout");

  // Visibility churn after timeout must not restart polling or re-fire onTimeout
  await env.setVisibility("hidden");
  await env.setVisibility("visible");
  await env.advanceTo(200_000);
  assert.equal(pollTimes.length, 6, "timed-out controller must stay stopped");
  assert.equal(timeouts, 1, "onTimeout must not fire again");

  stop();
  assert.equal(env.listenerCount(), 0, "cleanup should remove visibility listener");
}

// 8. Controller 8-attempt cap when visible elapsed time stays under 60s
{
  const env = createFakeClockEnv("visible");
  let attempts = 0;
  let timeouts = 0;

  const stop = startQuestionReportPolling({
    now: () => 0,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
    poll: async () => {
      attempts += 1;
      return "continue";
    },
    onTimeout: () => {
      timeouts += 1;
    },
  });

  await env.advanceTo(200_000);
  assert.equal(attempts, MAX_POLL_ATTEMPTS, "controller should stop after MAX_POLL_ATTEMPTS");
  assert.equal(timeouts, 1, "onTimeout should fire once on attempt cap");
  assert.equal(env.activeTimerCount(), 0, "no timers should remain after attempt cap");

  stop();
  assert.equal(env.listenerCount(), 0);
}

// 9. Visibility pause and resume: starting hidden and hiding mid-wait exclude hidden time from 60s cap
{
  const env = createFakeClockEnv("hidden");
  const pollTimes: number[] = [];
  let timeouts = 0;

  const stop = startQuestionReportPolling({
    now: env.now,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
    poll: async () => {
      pollTimes.push(env.now());
      return "continue";
    },
    onTimeout: () => {
      timeouts += 1;
    },
  });

  assert.equal(env.activeTimerCount(), 0, "hidden start must not schedule a timer");
  await env.advanceTo(90_000);
  assert.deepEqual(pollTimes, [], "hidden tab must not poll");
  assert.equal(timeouts, 0, "hidden time must not trigger timeout");

  // Become visible at 90s -> first poll scheduled for 93s (3s backoff)
  await env.setVisibility("visible");
  assert.equal(env.activeTimerCount(), 1, "becoming visible should schedule first poll");
  await env.advanceTo(93_000);
  assert.deepEqual(pollTimes, [93_000], "first poll should fire 3s after becoming visible");

  // Advance 2s into the 5s wait (visible elapsed = 5s), then hide for 2 minutes
  await env.advanceTo(95_000);
  await env.setVisibility("hidden");
  assert.equal(env.activeTimerCount(), 0, "hiding mid-wait must clear pending timer");

  await env.advanceTo(215_000);
  assert.deepEqual(pollTimes, [93_000], "no polls while hidden");
  assert.equal(timeouts, 0, "hidden duration must not count toward 60s cap");

  // Resume at 215s -> 5s backoff fires at 220s
  await env.setVisibility("visible");
  assert.equal(env.activeTimerCount(), 1, "resuming should schedule next poll");
  await env.advanceTo(220_000);
  assert.deepEqual(pollTimes, [93_000, 220_000], "resumed poll should fire after 5s backoff");

  stop();
  assert.equal(env.activeTimerCount(), 0);
  assert.equal(env.listenerCount(), 0);
}

// 10. Poll outcomes: "stop" halts permanently, "exit" skips rescheduling without timeout/error
{
  const env = createFakeClockEnv("visible");
  let polls = 0;
  let timeouts = 0;
  let fatalErrors = 0;

  const stopA = startQuestionReportPolling({
    now: env.now,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
    poll: async () => {
      polls += 1;
      return polls === 2 ? "stop" : "continue";
    },
    onTimeout: () => {
      timeouts += 1;
    },
    onFatalError: () => {
      fatalErrors += 1;
    },
  });

  await env.advanceTo(30_000);
  assert.equal(polls, 2, '"stop" outcome should stop further polls');
  assert.equal(env.activeTimerCount(), 0);
  await env.setVisibility("hidden");
  await env.setVisibility("visible");
  await env.advanceTo(60_000);
  assert.equal(polls, 2, '"stop" outcome must prevent visibility resume from polling again');
  assert.equal(timeouts, 0);
  assert.equal(fatalErrors, 0);
  stopA();

  const envExit = createFakeClockEnv("visible");
  let exitPolls = 0;
  let exitTimeouts = 0;
  let exitFatal = 0;
  const stopB = startQuestionReportPolling({
    now: envExit.now,
    getVisibilityState: envExit.getVisibilityState,
    addVisibilityListener: envExit.addVisibilityListener,
    removeVisibilityListener: envExit.removeVisibilityListener,
    setTimer: envExit.setTimer,
    clearTimer: envExit.clearTimer,
    poll: async () => {
      exitPolls += 1;
      return "exit";
    },
    onTimeout: () => {
      exitTimeouts += 1;
    },
    onFatalError: () => {
      exitFatal += 1;
    },
  });

  await envExit.advanceTo(30_000);
  assert.equal(exitPolls, 1, '"exit" outcome should not reschedule');
  assert.equal(envExit.activeTimerCount(), 0);
  assert.equal(exitTimeouts, 0);
  assert.equal(exitFatal, 0);
  stopB();
}

// 11. Error classification: transient errors keep polling, fatal errors stop and notify, AbortError is ignored
{
  const env = createFakeClockEnv("visible");
  const fatalSeen: unknown[] = [];
  let attempt = 0;

  const stop = startQuestionReportPolling({
    now: env.now,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
    poll: async () => {
      attempt += 1;
      if (attempt === 1) throw new TypeError("Failed to fetch");
      if (attempt === 2) throw requestError("Service unavailable", 503, true);
      if (attempt === 3) throw requestError("Forbidden", 403, true);
      return "continue";
    },
    onFatalError: (cause) => {
      fatalSeen.push(cause);
    },
  });

  await env.advanceTo(50_000);
  assert.equal(attempt, 3, "transient errors should continue backoff until fatal 403 stops polling");
  assert.equal(fatalSeen.length, 1, "onFatalError should fire once on fatal error");
  assert.equal((fatalSeen[0] as { status?: number }).status, 403);
  assert.equal(env.activeTimerCount(), 0);

  await env.setVisibility("hidden");
  await env.setVisibility("visible");
  await env.advanceTo(90_000);
  assert.equal(attempt, 3, "fatal error must keep polling stopped across visibility changes");
  stop();

  const envAbort = createFakeClockEnv("visible");
  let abortFatal = 0;
  let abortPolls = 0;
  const stopAbort = startQuestionReportPolling({
    now: envAbort.now,
    getVisibilityState: envAbort.getVisibilityState,
    addVisibilityListener: envAbort.addVisibilityListener,
    removeVisibilityListener: envAbort.removeVisibilityListener,
    setTimer: envAbort.setTimer,
    clearTimer: envAbort.clearTimer,
    poll: async () => {
      abortPolls += 1;
      throw new DOMException("Aborted", "AbortError");
    },
    onFatalError: () => {
      abortFatal += 1;
    },
  });

  await envAbort.advanceTo(20_000);
  assert.equal(abortPolls, 1);
  assert.equal(abortFatal, 0, "AbortError must not trigger onFatalError");
  assert.equal(envAbort.activeTimerCount(), 0, "AbortError must not reschedule");
  stopAbort();
}

// 12. Shared controllerRef contention and ownership-checked cleanup
{
  const env = createFakeClockEnv("visible");
  const externalController = new AbortController();
  const controllerRef: QuestionReportPollControllerRef = { current: externalController };
  let polls = 0;

  const stop = startQuestionReportPolling({
    controllerRef,
    now: env.now,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
    poll: async () => {
      polls += 1;
      return "continue";
    },
  });

  // External manual checkStatus() is in flight -> scheduled poll and visibility resume must skip
  await env.advanceTo(3_000);
  assert.equal(polls, 0, "must skip poll while controllerRef.current is occupied");
  assert.equal(controllerRef.current, externalController, "must not overwrite external controllerRef");

  await env.setVisibility("hidden");
  await env.setVisibility("visible");
  assert.equal(env.activeTimerCount(), 0, "visibility resume must not schedule while external request is in flight");

  // External request completes -> next visibility resume can schedule and run normally
  controllerRef.current = null;
  await env.setVisibility("visible");
  assert.equal(env.activeTimerCount(), 1, "visibility resume should schedule once controllerRef is free");

  await env.advanceTo(6_000);
  assert.equal(polls, 1, "poll should run once controllerRef is free");
  assert.equal(controllerRef.current, null, "poller should clear controllerRef after completion");

  stop();
  assert.equal(env.listenerCount(), 0);
}

// 13. Cleanup aborts in-flight poll, clears matching controllerRef, and suppresses late settlement
{
  const env = createFakeClockEnv("visible");
  const controllerRef: QuestionReportPollControllerRef = { current: null };
  let observedSignal: AbortSignal | null = null;
  let resolvePoll: ((outcome: QuestionReportPollOutcome) => void) | null = null;
  let fatalCalls = 0;

  const stop = startQuestionReportPolling({
    controllerRef,
    now: env.now,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
    poll: (signal) => {
      observedSignal = signal;
      return new Promise<QuestionReportPollOutcome>((resolve) => {
        resolvePoll = resolve;
      });
    },
    onFatalError: () => {
      fatalCalls += 1;
    },
  });

  await env.advanceTo(3_000);
  assert.ok(observedSignal !== null, "poll should have started");
  assert.equal((observedSignal as AbortSignal).aborted, false);
  assert.ok(controllerRef.current !== null, "controllerRef should hold active poll controller");

  stop();
  assert.equal((observedSignal as AbortSignal).aborted, true, "cleanup must abort in-flight signal");
  assert.equal(controllerRef.current, null, "cleanup must clear matching controllerRef");
  assert.equal(env.activeTimerCount(), 0, "cleanup must clear timers");
  assert.equal(env.listenerCount(), 0, "cleanup must remove visibility listener");

  // Even if the in-flight promise resolves after cleanup, no new timer is scheduled
  resolvePoll!("continue");
  await env.flushMicrotasks();
  assert.equal(env.activeTimerCount(), 0, "late resolution after cleanup must not reschedule");
  assert.equal(fatalCalls, 0);
}

// 14. Verify QuestionReportAdmin wires onTimeout, hides Dismiss report for proposals, and confirms dismissal via ConfirmDialog
{
  assert.match(POLL_TIMEOUT_NOTICE, /paused/i, "POLL_TIMEOUT_NOTICE must explain that automatic refresh paused");
  assert.match(POLL_TIMEOUT_NOTICE, /Refresh reports/, "POLL_TIMEOUT_NOTICE must instruct clicking Refresh reports");

  const adminSource = readFileSync(
    new URL("../components/finals/QuestionReportAdmin.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    adminSource,
    /startQuestionReportPolling\(\{[\s\S]*onTimeout:\s*\(\)\s*=>\s*\{\s*setMessage\(POLL_TIMEOUT_NOTICE\);/,
    "QuestionReportAdmin must pass onTimeout to startQuestionReportPolling and display POLL_TIMEOUT_NOTICE",
  );
  assert.match(
    adminSource,
    /const hasPendingProposal = Boolean\(report\.hasProposal \|\| detail\?\.proposal\);/,
    "QuestionReportAdmin must derive proposal presence from report.hasProposal before collapsing/expanding",
  );
  assert.match(
    adminSource,
    /\{report\.status === "needs_owner" && !hasPendingProposal && <button[\s\S]*onClick=\{\(\) => setDismissId\(report\.id\)\}>Dismiss report<\/button>\}/,
    "QuestionReportAdmin must hide Dismiss report when hasProposal is true and open ConfirmDialog via setDismissId",
  );
  assert.match(
    adminSource,
    /<ConfirmDialog[\s\S]*open=\{Boolean\(dismissId\)\}[\s\S]*reportAction\("reject-question-report", dismissId\)/,
    "QuestionReportAdmin must confirm Dismiss report in ConfirmDialog before calling reject-question-report",
  );
}

console.log("Question report polling policy and controller verified.");
