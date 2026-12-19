import assert from "node:assert/strict";
import { requestError } from "../components/finals/client";
import {
  MAX_POLL_ATTEMPTS,
  MAX_POLL_DURATION_MS,
  POLL_BACKOFF_MS,
  isAbortError,
  isPendingReportStatus,
  nextPollDelayMs,
  shouldStopPollingOnError,
} from "../components/finals/question-report-polling";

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
assert.equal(
  scheduled,
  6,
  "3+5+8+12+15+15 = 58s fits within 60s; 7th poll at 73s must not schedule",
);
assert.equal(elapsed, 58_000);
assert.ok(elapsed <= MAX_POLL_DURATION_MS);

// 4. Verify immediate stop on 401, 403, 404 (even if retryable flag was set) and non-retryable 4xx
assert.equal(
  shouldStopPollingOnError(requestError("Unauthorized", 401, false)),
  true,
);
assert.equal(
  shouldStopPollingOnError(requestError("Sign in", 401, true)),
  true,
);
assert.equal(
  shouldStopPollingOnError(requestError("Forbidden", 403, false)),
  true,
);
assert.equal(
  shouldStopPollingOnError(requestError("Forbidden HTML", 403, true)),
  true,
);
assert.equal(
  shouldStopPollingOnError(requestError("Not found", 404, false)),
  true,
);
assert.equal(
  shouldStopPollingOnError(requestError("Not found HTML", 404, true)),
  true,
);
assert.equal(
  shouldStopPollingOnError(requestError("Bad request", 400, false)),
  true,
);
assert.equal(
  shouldStopPollingOnError(new Error("Unexpected client error")),
  true,
);

// 5. Verify continued backoff on transient network and retryable 5xx/408/429 errors
assert.equal(shouldStopPollingOnError(new TypeError("Failed to fetch")), false);
assert.equal(
  shouldStopPollingOnError(requestError("Internal error", 500, true)),
  false,
);
assert.equal(
  shouldStopPollingOnError(requestError("Bad gateway", 502, true)),
  false,
);
assert.equal(
  shouldStopPollingOnError(requestError("Service unavailable", 503, true)),
  false,
);
assert.equal(
  shouldStopPollingOnError(requestError("Request timeout", 408, true)),
  false,
);
assert.equal(
  shouldStopPollingOnError(requestError("Too many requests", 429, true)),
  false,
);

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

console.log("Question report polling policy verified.");
