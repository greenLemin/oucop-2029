import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  parseArgs,
  runCheck,
} from "./run-verify.mjs";

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") {
      return false;
    }
    return true;
  }
}

async function waitForProcessExit(pid, maxWaitMs = 2000) {
  const deadline = performance.now() + maxWaitMs;
  while (performance.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await delay(25);
  }
  return !isProcessAlive(pid);
}

// 1. Default per-check timeout is 3 minutes (180s).
assert.equal(DEFAULT_CHECK_TIMEOUT_MS, 3 * 60 * 1000);

// 2. parseArgs supports default, --timeout=<ms>, --timeout <ms>, and VERIFY_CHECK_TIMEOUT_MS.
assert.equal(parseArgs([], {}).timeoutMs, DEFAULT_CHECK_TIMEOUT_MS);
assert.equal(parseArgs(["--timeout=5000"], {}).timeoutMs, 5000);
assert.equal(parseArgs(["--timeout", "7500"], {}).timeoutMs, 7500);
assert.equal(
  parseArgs([], { VERIFY_CHECK_TIMEOUT_MS: "9000" }).timeoutMs,
  9000,
);
assert.equal(
  parseArgs(["--timeout=4000"], { VERIFY_CHECK_TIMEOUT_MS: "9000" }).timeoutMs,
  4000,
);
assert.equal(
  parseArgs(["--timeout", "4500"], { VERIFY_CHECK_TIMEOUT_MS: "9000" }).timeoutMs,
  4500,
);

for (const badArgs of [
  ["--timeout=0"],
  ["--timeout=-100"],
  ["--timeout=abc"],
  ["--timeout"],
  ["--timeout", "0"],
]) {
  assert.throws(
    () => parseArgs(badArgs, {}),
    Error,
    `Expected parseArgs(${JSON.stringify(badArgs)}) to throw`,
  );
}

for (const badEnv of ["0", "-5", "not-a-number"]) {
  assert.throws(
    () => parseArgs([], { VERIFY_CHECK_TIMEOUT_MS: badEnv }),
    Error,
    `Expected VERIFY_CHECK_TIMEOUT_MS="${badEnv}" to throw`,
  );
}

// 3. runCheck terminates the entire child process group on timeout and settles
// promptly even when a grandchild inherits open stdout/stderr pipes.
const childScript = [
  'const { spawn } = require("node:child_process");',
  'const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });',
  'process.stdout.write(`GRANDCHILD_PID=${grandchild.pid}\\n`);',
  "setTimeout(() => {}, 60000);",
].join(" ");

const timeoutMs = 1000;
const startedAt = performance.now();
const result = await runCheck(
  {
    name: "verify:run-verify-timeout-fixture",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["-e", childScript],
  },
  startedAt,
  timeoutMs,
);
const elapsedMs = performance.now() - startedAt;

const match = /GRANDCHILD_PID=(\d+)/.exec(result.stdout);
const grandchildPid = match ? Number.parseInt(match[1], 10) : null;

try {
  assert.equal(result.status, "FAIL", "timed-out check should fail");
  assert.equal(result.timedOut, true, "timed-out check should set timedOut=true");
  assert.equal(result.exitCode, 124, "timed-out check should exit with 124");
  assert.match(result.stderr, /Timed out after/, "stderr should mention timeout");
  assert.ok(
    elapsedMs < 10_000,
    `runCheck should settle promptly after timeout, took ${elapsedMs.toFixed(0)}ms`,
  );
  assert.ok(
    grandchildPid !== null && grandchildPid > 0,
    `expected grandchild PID in stdout, got: ${JSON.stringify(result.stdout)}`,
  );

  if (process.platform !== "win32") {
    const exited = await waitForProcessExit(grandchildPid);
    assert.equal(
      exited,
      true,
      `grandchild process ${grandchildPid} should be terminated with its process group`,
    );
  }
} finally {
  if (grandchildPid !== null && isProcessAlive(grandchildPid)) {
    try {
      process.kill(grandchildPid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

console.log("Verify runner timeout and process-group cleanup checks passed");
