import assert from "node:assert/strict";
import {
  DEFAULT_LEASE_POLL_JITTER_RATIO,
  LEASE_POLL_BACKOFF_MS,
  MAX_LEASE_POLL_VISIBLE_MS,
  createLeasePoller,
  nextLeasePollDelayMs,
} from "../components/finals/lease-polling";
import { leaseRetryAfterMs } from "../lib/finals/custom-generator";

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
      await Promise.resolve();
      await Promise.resolve();
    }
    currentTime = Math.max(currentTime, targetTime);
  };

  const setVisibility = async (next: DocumentVisibilityState) => {
    visibility = next;
    for (const listener of [...visibilityListeners]) {
      listener();
    }
    await Promise.resolve();
    await Promise.resolve();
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
  };
}

// 1. Verify backoff schedule, positive jitter bounds, and 180s visible cap
assert.deepEqual([...LEASE_POLL_BACKOFF_MS], [2_000, 4_000, 8_000, 12_000, 15_000]);
assert.equal(MAX_LEASE_POLL_VISIBLE_MS, 180_000);
assert.equal(nextLeasePollDelayMs(-1, 0, { random: () => 0 }), null);
assert.equal(nextLeasePollDelayMs(0, MAX_LEASE_POLL_VISIBLE_MS, { random: () => 0 }), null);
assert.equal(nextLeasePollDelayMs(0, 0, { random: () => 0 }), 2_000);
assert.equal(
  nextLeasePollDelayMs(0, 0, { random: () => 1 }),
  2_000 + Math.round(2_000 * DEFAULT_LEASE_POLL_JITTER_RATIO),
);
assert.equal(nextLeasePollDelayMs(1, 0, { random: () => 0 }), 4_000);
assert.equal(nextLeasePollDelayMs(2, 0, { random: () => 0 }), 8_000);
assert.equal(nextLeasePollDelayMs(3, 0, { random: () => 0 }), 12_000);
assert.equal(nextLeasePollDelayMs(4, 0, { random: () => 0 }), 15_000);
assert.equal(nextLeasePollDelayMs(9, 0, { random: () => 0 }), 15_000);
assert.equal(nextLeasePollDelayMs(4, 165_000, { random: () => 0 }), 15_000);
assert.equal(nextLeasePollDelayMs(4, 165_001, { random: () => 0 }), null);

// 2. Verify leaseRetryAfterMs bounds [2_000, 10_000]
assert.equal(leaseRetryAfterMs(105_000, 0), 10_000, "long remaining lease caps retryAfterMs at 10s");
assert.equal(leaseRetryAfterMs(6_500, 0), 6_500, "mid-range remaining lease passes through");
assert.equal(leaseRetryAfterMs(500, 0), 2_000, "short remaining lease floors retryAfterMs at 2s");
assert.equal(leaseRetryAfterMs(null, 1_000), 2_000, "missing lease_until floors retryAfterMs at 2s");
assert.equal(leaseRetryAfterMs(500, 1_000), 2_000, "expired lease_until floors retryAfterMs at 2s");

// 3. Unit benchmark: 105-second active lease (baseline vs visibility-aware backoff)
const ACTIVE_LEASE_MS = 105_000;
const baseline1sPolls = Math.floor(ACTIVE_LEASE_MS / 1_000); // 105 polls at 1s interval
const baseline2_5sPolls = Math.floor(ACTIVE_LEASE_MS / 2_500); // 42 polls at 2.5s interval
assert.ok(baseline2_5sPolls >= 42 && baseline1sPolls <= 105);

// 3a. Visible foreground tab over 105s (worst-case zero jitter)
{
  const env = createFakeClockEnv("visible");
  const controller = new AbortController();
  const poller = createLeasePoller({
    signal: controller.signal,
    now: env.now,
    random: () => 0,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
  });

  let visiblePolls = 0;
  const loop = (async () => {
    while (!controller.signal.aborted) {
      visiblePolls += 1;
      const result = await poller.waitForNextPoll();
      if (result !== "poll") break;
    }
  })();

  await env.advanceTo(ACTIVE_LEASE_MS);
  controller.abort();
  await loop;
  poller.dispose();

  assert.ok(
    visiblePolls <= 10,
    `expected <= 10 visible polls during 105s active lease, got ${visiblePolls}`,
  );
  assert.equal(env.activeTimerCount(), 0, "all timers cleaned up on abort");
  assert.equal(env.listenerCount(), 0, "visibility listener removed on abort");
  console.log(
    `105s lease benchmark: baseline=${baseline2_5sPolls}-${baseline1sPolls} polls vs visible=${visiblePolls} polls`,
  );
}

// 3b. Hidden browser tab sends 0 lease-busy polls while hidden and resumes immediately when visible
{
  const env = createFakeClockEnv("hidden");
  const controller = new AbortController();
  const poller = createLeasePoller({
    signal: controller.signal,
    now: env.now,
    random: () => 0,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
  });

  let pollsWhileHidden = 0;
  let resumedPollAt: number | null = null;
  const waitPromise = poller.waitForNextPoll().then((result) => {
    if (result === "poll") {
      if (env.getVisibilityState() === "hidden") {
        pollsWhileHidden += 1;
      } else {
        resumedPollAt = env.now();
      }
    }
    return result;
  });

  await env.advanceTo(ACTIVE_LEASE_MS);
  assert.equal(pollsWhileHidden, 0, "hidden tab must send 0 lease-busy polls while hidden");
  assert.equal(env.activeTimerCount(), 0, "hidden tab must not schedule timers");

  await env.setVisibility("visible");
  const result = await waitPromise;
  assert.equal(result, "poll", "tab returning to visible resolves immediately to poll");
  assert.equal(resumedPollAt, ACTIVE_LEASE_MS, "resumed poll fires immediately without extra delay");

  controller.abort();
  poller.dispose();
}

// 4. Hidden mid-wait pauses timer, excludes hidden time from 180s visible cap, and resumes immediately
{
  const env = createFakeClockEnv("visible");
  const controller = new AbortController();
  const poller = createLeasePoller({
    signal: controller.signal,
    now: env.now,
    random: () => 0,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
  });

  const firstWait = poller.waitForNextPoll();
  // Advance 1s into the 2s wait, then hide the tab for 10 minutes (exceeds 180s wall time).
  await env.advanceTo(1_000);
  await env.setVisibility("hidden");
  assert.equal(env.activeTimerCount(), 0, "hiding mid-wait clears pending timer");

  await env.advanceTo(601_000);
  await env.setVisibility("visible");
  assert.equal(await firstWait, "poll", "returning to visible resolves immediately");

  // Visible elapsed is only 1_000 ms, so the next poll (4_000 ms) must still be scheduled, not capped!
  const secondWait = poller.waitForNextPoll();
  assert.equal(env.activeTimerCount(), 1, "visible cap excludes hidden time");
  await env.advanceTo(605_000);
  assert.equal(await secondWait, "poll");

  controller.abort();
  poller.dispose();
}

// 5. Backoff resets when a step advances and caps cleanly after 180s visible time
{
  const env = createFakeClockEnv("visible");
  const controller = new AbortController();
  const poller = createLeasePoller({
    signal: controller.signal,
    now: env.now,
    random: () => 0,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
  });

  // Backoff 2s then 4s, then reset as if a step advanced
  const w1 = poller.waitForNextPoll();
  await env.advanceTo(2_000);
  assert.equal(await w1, "poll");

  const w2 = poller.waitForNextPoll();
  await env.advanceTo(6_000);
  assert.equal(await w2, "poll");

  poller.reset();

  // After reset, delay restarts at 2s and eventually hits "capped" at 180s visible time
  const delays: number[] = [];
  let capped = false;
  while (true) {
    const start = env.now();
    let firedAt = start;
    const waitPromise = poller.waitForNextPoll().then((result) => {
      firedAt = env.now();
      return result;
    });
    await env.advanceTo(start + 20_000);
    const result = await waitPromise;
    if (result === "capped") {
      capped = true;
      break;
    }
    assert.equal(result, "poll");
    delays.push(firedAt - start);
  }
  assert.equal(capped, true, "poller caps after 180s visible elapsed time");
  assert.deepEqual(delays.slice(0, 5), [2_000, 4_000, 8_000, 12_000, 15_000], "reset restarts backoff at 2s");
  assert.ok(delays.reduce((sum, d) => sum + d, 0) <= MAX_LEASE_POLL_VISIBLE_MS);

  poller.dispose();
}

// 6. yieldOnHidden releases WebLock polling loops immediately when hidden
{
  const env = createFakeClockEnv("hidden");
  const controller = new AbortController();
  const poller = createLeasePoller({
    signal: controller.signal,
    now: env.now,
    random: () => 0,
    yieldOnHidden: true,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
  });
  assert.equal(await poller.waitForNextPoll(), "hidden", "hidden tab yields immediately when configured");
  await env.setVisibility("visible");
  const pending = poller.waitForNextPoll();
  await env.advanceTo(1_000);
  await env.setVisibility("hidden");
  assert.equal(await pending, "hidden", "hiding mid-wait yields a hidden result");
  poller.dispose();
  assert.equal(env.listenerCount(), 0, "yieldOnHidden poller removes listeners on dispose");
  controller.abort();
}

// 7. dispose during an active wait settles the promise and cleans up timers/listeners
{
  const env = createFakeClockEnv("visible");
  const controller = new AbortController();
  const poller = createLeasePoller({
    signal: controller.signal,
    now: env.now,
    random: () => 0,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
  });
  const pending = poller.waitForNextPoll();
  assert.equal(env.activeTimerCount(), 1, "wait schedules a timer");
  poller.dispose();
  assert.equal(await pending, "aborted", "dispose settles a pending wait as aborted");
  assert.equal(env.activeTimerCount(), 0, "dispose clears pending timer");
  assert.equal(env.listenerCount(), 0, "dispose removes visibility listeners");
  controller.abort();
}

// 8. Hidden time between waits is excluded from visible elapsed time
{
  const env = createFakeClockEnv("visible");
  const controller = new AbortController();
  const poller = createLeasePoller({
    signal: controller.signal,
    now: env.now,
    random: () => 0,
    getVisibilityState: env.getVisibilityState,
    addVisibilityListener: env.addVisibilityListener,
    removeVisibilityListener: env.removeVisibilityListener,
    setTimer: env.setTimer,
    clearTimer: env.clearTimer,
  });
  const first = poller.waitForNextPoll();
  await env.advanceTo(2_000);
  assert.equal(await first, "poll");
  await env.setVisibility("hidden");
  await env.advanceTo(202_000);
  await env.setVisibility("visible");
  const next = poller.waitForNextPoll();
  assert.equal(env.activeTimerCount(), 1, "hidden gap between waits must not immediately cap visible time");
  await env.advanceTo(206_000);
  assert.equal(await next, "poll");
  poller.dispose();
  controller.abort();
}

console.log("Lease polling backoff, visibility pause/resume, and retryAfterMs bounds verified.");
