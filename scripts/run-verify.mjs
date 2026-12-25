import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const binDir = path.join(repoRoot, "node_modules", ".bin");
const isWindows = process.platform === "win32";

function resolveBin(name) {
  if (name === "node") {
    return process.execPath;
  }
  const executable = isWindows ? `${name}.cmd` : name;
  return path.join(binDir, executable);
}

const STATIC_CHECKS = [
  {
    name: "typecheck",
    phase: "Phase 1 (static)",
    bin: "tsc",
    args: ["--noEmit"],
  },
  {
    name: "lint",
    phase: "Phase 1 (static)",
    bin: "eslint",
    args: [".", "--ignore-pattern", "dist", "--ignore-pattern", ".next", "--max-warnings=0"],
  },
];

const OFFLINE_CHECKS = [
  {
    name: "verify:contrast",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-contrast-tokens.mjs"],
  },
  {
    name: "verify:citation-drawer",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-citation-drawer.ts"],
  },
  {
    name: "verify:final-sync",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-final-exam-sync.ts"],
  },
  {
    name: "verify:exam-queue",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-exam-queue.ts"],
  },
  {
    name: "verify:pda",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-pda.ts", "data/principles-of-drug-action-ii.json"],
  },
  {
    name: "verify:guest-practice",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-guest-practice.ts"],
  },
  {
    name: "verify:pk-finals",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-pk-finals.ts"],
  },
  {
    name: "verify:public-health",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-public-health.ts"],
  },
  {
    name: "verify:guest-merge",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-guest-merge.ts"],
  },
  {
    name: "verify:guest-review-remap",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-guest-review-remap.ts"],
  },
  {
    name: "verify:question-report-polling",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-question-report-polling.ts"],
  },
  {
    name: "verify:guest-step-store",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-guest-step-store.ts"],
  },
  {
    name: "verify:chat-upload-deletion",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-upload-deletion.ts"],
  },
  {
    name: "verify:catalog-loaders",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-catalog-loaders.ts"],
  },
  {
    name: "verify:chat-runs",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-run-idempotency.ts"],
  },
  {
    name: "verify:chat-ui",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-streaming-ui.ts"],
  },
  {
    name: "verify:storage-gc",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-storage-gc.ts"],
  },
  {
    name: "verify:ai-admission-sql",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-ai-admission-sql.mjs"],
  },
  {
    name: "verify:dual-fts",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-dual-fts.ts"],
  },
  {
    name: "verify:corpus-snapshots",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-corpus-snapshots.ts"],
  },
  {
    name: "verify:chat-subrequests",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-subrequests.ts"],
  },
  {
    name: "verify:quote-quality",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-quote-quality.ts"],
  },
  {
    name: "verify:provider-transport",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-provider-transport.ts"],
  },
];

const BUILD_CHECKS = [
  {
    name: "build",
    phase: "Phase 2 (build)",
    bin: "vite",
    args: ["build"],
  },
];

const DIST_CHECKS = [
  {
    name: "verify:worker-size",
    phase: "Phase 3 (dist)",
    bin: "node",
    args: ["scripts/verify-worker-size.mjs"],
  },
  {
    name: "verify:body-caps",
    phase: "Phase 3 (dist)",
    bin: "tsx",
    args: ["scripts/verify-body-caps.ts"],
  },
  {
    name: "verify:waituntil-cleanup",
    phase: "Phase 3 (dist)",
    bin: "tsx",
    args: ["scripts/verify-waituntil-cleanup.ts"],
  },
  {
    name: "verify:guest-chat-quotas",
    phase: "Phase 3 (dist)",
    bin: "node",
    args: ["scripts/verify-guest-chat-quotas.mjs"],
  },
  {
    name: "wrangler:dry-run",
    phase: "Phase 3 (dist)",
    bin: "wrangler",
    args: ["deploy", "--dry-run"],
  },
];

const VALID_STAGES = new Set(["all", "static", "offline", "build", "dist"]);
const PHASE3_MAX_CONCURRENCY = 3;

function printUsage() {
  console.log(`Usage: node scripts/run-verify.mjs [options]

Options:
  --stage=<name>        Stage to run: all, static, offline, build, dist (default: all)
  --concurrency=<n>     Max concurrent suites (default: min(availableParallelism, 4))
  -h, --help            Show this help message

Environment:
  VERIFY_CONCURRENCY    Default concurrency override (set to 1 for serial debugging)`);
}

function parsePositiveInt(raw, label) {
  if (!/^[1-9]\d*$/.test(String(raw))) {
    throw new Error(`${label} must be a positive integer, received "${raw}".`);
  }
  return Number.parseInt(String(raw), 10);
}

function parseArgs(argv) {
  let stage = "all";
  let concurrencyOverride = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith("--stage=")) {
      stage = arg.slice("--stage=".length);
    } else if (arg === "--stage") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --stage.");
      }
      stage = next;
      i += 1;
    } else if (arg.startsWith("--concurrency=")) {
      concurrencyOverride = parsePositiveInt(
        arg.slice("--concurrency=".length),
        "--concurrency",
      );
    } else if (arg === "--concurrency") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --concurrency.");
      }
      concurrencyOverride = parsePositiveInt(next, "--concurrency");
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!VALID_STAGES.has(stage)) {
    throw new Error(
      `Invalid stage "${stage}". Expected one of: ${Array.from(VALID_STAGES).join(", ")}.`,
    );
  }

  const defaultConcurrency = Math.max(1, Math.min(os.availableParallelism(), 4));
  let concurrency = defaultConcurrency;
  if (concurrencyOverride !== null) {
    concurrency = concurrencyOverride;
  } else if (process.env.VERIFY_CONCURRENCY !== undefined && process.env.VERIFY_CONCURRENCY !== "") {
    concurrency = parsePositiveInt(process.env.VERIFY_CONCURRENCY, "VERIFY_CONCURRENCY");
  }

  return { stage, concurrency };
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

function runCheck(check, runStartMs) {
  return new Promise((resolve) => {
    const startOffsetMs = performance.now() - runStartMs;
    const startedAt = performance.now();
    const commandPath = resolveBin(check.bin);

    if (check.bin !== "node" && !existsSync(commandPath)) {
      const durationMs = performance.now() - startedAt;
      const stderr = `Missing local binary: ${commandPath}. Run "npm ci" first.`;
      console.log(
        `[FAIL] ${check.name} (${check.phase}) in ${formatSeconds(durationMs)} — binary not found`,
      );
      resolve({
        ...check,
        status: "FAIL",
        exitCode: 127,
        signal: null,
        startOffsetMs,
        durationMs,
        stdout: "",
        stderr,
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const child = spawn(commandPath, check.args, {
      cwd: repoRoot,
      env: process.env,
      shell: isWindows && check.bin !== "node",
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderrChunks.push(chunk);
    });

    const finalize = (exitCode, signal, spawnError) => {
      if (settled) {
        return;
      }
      settled = true;
      const durationMs = performance.now() - startedAt;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (spawnError) {
        stderr = stderr ? `${stderr}\n${spawnError.message}` : spawnError.message;
      }
      const passed = exitCode === 0 && signal === null && !spawnError;
      const status = passed ? "PASS" : "FAIL";
      const suffix = passed
        ? ""
        : signal
          ? ` (signal ${signal})`
          : ` (exit ${exitCode ?? 1})`;
      console.log(
        `[${status}] ${check.name} (${check.phase}) in ${formatSeconds(durationMs)}${suffix}`,
      );
      resolve({
        ...check,
        status,
        exitCode: passed ? 0 : (exitCode ?? 1),
        signal,
        startOffsetMs,
        durationMs,
        stdout,
        stderr,
      });
    };

    child.on("error", (error) => {
      finalize(1, null, error);
    });
    child.on("close", (code, signal) => {
      finalize(code, signal, null);
    });
  });
}

async function runPool(checks, concurrency, runStartMs) {
  const results = new Array(checks.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, checks.length);

  async function worker() {
    while (true) {
      const current = nextIndex;
      if (current >= checks.length) {
        return;
      }
      nextIndex += 1;
      results[current] = await runCheck(checks[current], runStartMs);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

function makeSkippedResults(checks, reason) {
  return checks.map((check) => {
    console.log(`[SKIP] ${check.name} (${check.phase}) — ${reason}`);
    return {
      ...check,
      status: "SKIP",
      exitCode: null,
      signal: null,
      startOffsetMs: null,
      durationMs: 0,
      stdout: "",
      stderr: reason,
    };
  });
}

function printSummary(results, totalDurationMs) {
  const nameWidth = Math.max("Suite".length, ...results.map((r) => r.name.length));
  const phaseWidth = Math.max("Phase".length, ...results.map((r) => r.phase.length));

  console.log("\n=== Verification Summary ===");
  const header = [
    "Suite".padEnd(nameWidth),
    "Phase".padEnd(phaseWidth),
    "Status".padEnd(6),
    "Start".padStart(8),
    "Duration".padStart(9),
  ].join("  ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const result of results) {
    const startStr = result.startOffsetMs === null ? "-" : formatSeconds(result.startOffsetMs);
    const durStr = result.status === "SKIP" ? "-" : formatSeconds(result.durationMs);
    console.log(
      [
        result.name.padEnd(nameWidth),
        result.phase.padEnd(phaseWidth),
        result.status.padEnd(6),
        startStr.padStart(8),
        durStr.padStart(9),
      ].join("  "),
    );
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL");
  const skipped = results.filter((r) => r.status === "SKIP").length;

  console.log("-".repeat(header.length));
  console.log(
    `Total: ${results.length} checks | ${passed} passed | ${failed.length} failed | ${skipped} skipped | Wall time: ${formatSeconds(totalDurationMs)}`,
  );

  if (failed.length > 0) {
    console.error(`\n=== Failures (${failed.length}) ===`);
    for (const failure of failed) {
      const reason = failure.signal
        ? `signal ${failure.signal}`
        : `exit code ${failure.exitCode}`;
      console.error(`\n--- ${failure.name} (${failure.phase}, ${reason}) ---`);
      const stdout = failure.stdout.trim();
      const stderr = failure.stderr.trim();
      if (stderr) {
        console.error("[stderr]");
        console.error(stderr);
      }
      if (stdout) {
        console.error("[stdout]");
        console.error(stdout);
      }
      if (!stdout && !stderr) {
        console.error("(no output captured)");
      }
    }
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    printUsage();
    process.exit(2);
  }

  const { stage, concurrency } = options;
  const phase3Concurrency = Math.min(concurrency, PHASE3_MAX_CONCURRENCY);
  const runStartMs = performance.now();
  const allResults = [];

  console.log(
    `Running verification stage "${stage}" (concurrency=${concurrency}, dist concurrency=${phase3Concurrency})`,
  );

  if (stage === "static") {
    const [typecheck, ...restStatic] = STATIC_CHECKS;
    allResults.push(await runCheck(typecheck, runStartMs));
    if (restStatic.length > 0) {
      allResults.push(...(await runPool(restStatic, concurrency, runStartMs)));
    }
  } else if (stage === "offline") {
    allResults.push(...(await runPool(OFFLINE_CHECKS, concurrency, runStartMs)));
  } else if (stage === "build") {
    allResults.push(...(await runPool(BUILD_CHECKS, 1, runStartMs)));
  } else if (stage === "dist") {
    allResults.push(...(await runPool(DIST_CHECKS, phase3Concurrency, runStartMs)));
  } else {
    // Phase 1: Run tsc --noEmit first at t=0 for ~7s feedback, then lint + all offline suites in parallel
    console.log("\n-- Phase 1: Static & offline checks --");
    const [typecheck, ...restStatic] = STATIC_CHECKS;
    allResults.push(await runCheck(typecheck, runStartMs));
    const phase1PoolChecks = [...restStatic, ...OFFLINE_CHECKS];
    allResults.push(...(await runPool(phase1PoolChecks, concurrency, runStartMs)));

    // Phase 2: Build dist/server and dist/client
    console.log("\n-- Phase 2: Build --");
    const phase2Results = await runPool(BUILD_CHECKS, 1, runStartMs);
    allResults.push(...phase2Results);

    // Phase 3: Build-artifact checks (only when Phase 2 succeeded)
    console.log("\n-- Phase 3: Build-artifact (dist/) checks --");
    const buildPassed = phase2Results.every((r) => r.status === "PASS");
    if (buildPassed) {
      allResults.push(...(await runPool(DIST_CHECKS, phase3Concurrency, runStartMs)));
    } else {
      allResults.push(
        ...makeSkippedResults(DIST_CHECKS, "Skipped because Phase 2 (build) failed"),
      );
    }
  }

  const totalDurationMs = performance.now() - runStartMs;
  printSummary(allResults, totalDurationMs);

  const hasFailure = allResults.some((r) => r.status === "FAIL");
  process.exit(hasFailure ? 1 : 0);
}

await main();
