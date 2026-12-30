import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
export const DEFAULT_CHECK_TIMEOUT_MS = 3 * 60 * 1000;
const activeChildren = new Set();

// Invoke local package CLIs through Node so spawning works on Windows without a
// shell (and without Node's .cmd-without-shell deprecation/EINVAL behavior).
const LOCAL_JS_BINS = new Map([
  ["tsc", ["node_modules", "typescript", "bin", "tsc"]],
  ["eslint", ["node_modules", "eslint", "bin", "eslint.js"]],
  ["tsx", ["node_modules", "tsx", "dist", "cli.mjs"]],
  ["vite", ["node_modules", "vite", "bin", "vite.js"]],
  ["wrangler", ["node_modules", "wrangler", "bin", "wrangler.js"]],
]);

function resolveCommand(check) {
  if (check.bin === "node") {
    return { command: process.execPath, args: check.args, probePath: null };
  }
  const entryParts = LOCAL_JS_BINS.get(check.bin);
  if (!entryParts) {
    throw new Error(
      `Unsupported verification binary "${check.bin}". Add its Node entry point to LOCAL_JS_BINS.`,
    );
  }
  const entryPath = path.join(repoRoot, ...entryParts);
  return { command: process.execPath, args: [entryPath, ...check.args], probePath: entryPath };
}

export const STATIC_CHECKS = [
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

export const OFFLINE_CHECKS = [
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
    name: "verify:citation-sanitization",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-citation-sanitization.ts"],
  },
  {
    name: "verify:chat-grounding",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-grounding.ts"],
  },
  {
    name: "verify:final-sync",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-final-exam-sync.ts"],
  },
  {
    name: "verify:course-figures",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-course-figures.ts"],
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
    name: "verify:exam-builder",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-exam-builder.ts"],
  },
  {
    name: "verify:calculation-authoring",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-calculation-authoring.ts"],
  },
  {
    name: "verify:exam-builder-controls",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-exam-builder-controls.ts"],
  },
  {
    name: "verify:custom-exam-shared",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-custom-exam-shared.ts"],
  },
  {
    name: "verify:guest-practice",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-guest-practice.ts"],
  },
  {
    name: "verify:guest-token-security",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-guest-token-security.ts"],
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
    name: "verify:client-storage",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-client-storage-isolation.ts"],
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
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-question-report-polling.ts"],
  },
  {
    name: "verify:lease-polling",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-lease-polling.ts"],
  },
  {
    name: "verify:question-report-async",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-question-report-async.ts"],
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
    name: "verify:study-sync",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-study-sync.ts"],
  },
  {
    name: "verify:occlusion-cards",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-occlusion-cards.ts"],
  },
  {
    name: "verify:quiz-eligibility",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-quiz-eligibility.ts"],
  },
  {
    name: "verify:catalog-loaders",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-catalog-loaders.ts"],
  },
  {
    name: "verify:active-course-chat",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-active-course-chat.ts"],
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
    name: "verify:chat-memoization",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-memoization.ts"],
  },
  {
    name: "verify:exam-memoization",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-exam-memoization.ts"],
  },
  {
    name: "verify:studydesk-memoization",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-studydesk-memoization.ts"],
  },
  {
    name: "verify:chat-security-headers",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-security-headers.ts"],
  },
  {
    name: "verify:storage-gc",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-storage-gc.ts"],
  },
  {
    name: "verify:r2-lifecycle",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-r2-lifecycle.mjs"],
  },
  {
    name: "verify:ai-admission-sql",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-ai-admission-sql.mjs"],
  },
  {
    name: "verify:chat-quota-scope",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-chat-quota-scope.ts"],
  },
  {
    name: "verify:course-indexes",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-course-scoped-indexes.mjs"],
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
    name: "verify:corpus-text-quality",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-corpus-text-quality.ts"],
  },
  {
    name: "verify:finals-page-revision",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-finals-page-revision.ts"],
  },
  {
    name: "verify:chat-subrequests",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-subrequests.ts"],
  },
  {
    name: "verify:answers",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-answers.ts"],
  },
  {
    name: "verify:guest-import",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-guest-import.ts"],
  },
  {
    name: "verify:finals-rag",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-finals-rag.ts"],
  },
  {
    name: "verify:quote-quality",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-quote-quality.ts"],
  },
  {
    name: "verify:provider-transport",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-provider-transport.ts"],
  },
  {
    name: "verify:ai-telemetry",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-ai-telemetry.ts"],
  },
  {
    name: "verify:branch-protection:offline",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-branch-protection.mjs", "--offline"],
  },
  {
    name: "verify:branch-protection:test",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["--test", "scripts/verify-branch-protection.test.mjs"],
  },
  {
    name: "verify:smoke-config",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-smoke-config.mjs"],
  },
  {
    name: "verify:office-extract",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-office-extract.ts"],
  },
  {
    name: "verify:review-batching",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-review-batching.ts"],
  },
  {
    name: "verify:attempt-projection",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-attempt-summary-projection.ts"],
  },
  {
    name: "verify:attempt-review-summary",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-attempt-review-summary.ts"],
  },
  {
    name: "verify:attempt-trend",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-attempt-trend.ts"],
  },
  {
    name: "verify:study-batching",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-study-batching.ts"],
  },
  {
    name: "verify:study-rpc-coalescing",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-study-rpc-coalescing.ts"],
  },
  {
    name: "verify:exam-write-batching",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-exam-write-batching.ts"],
  },
  {
    name: "verify:chat-retrieval-concurrency",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-retrieval-concurrency.ts"],
  },
  {
    name: "verify:chat-history-pgvector",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-history-pgvector.ts"],
  },
  {
    name: "verify:finals-provider-hardening",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-finals-provider-hardening.ts"],
  },
  {
    name: "verify:builder-failover",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-builder-failover.ts"],
  },
  {
    name: "verify:exam-navigation",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-exam-navigation.ts"],
  },
  {
    name: "verify:exam-calculator",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-exam-calculator.ts"],
  },
  {
    name: "verify:hmac-secrets",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-hmac-secrets.ts"],
  },
  {
    name: "verify:auth-outage",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-auth-outage.ts"],
  },
  {
    name: "verify:auth-readiness:test",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["--test", "scripts/verify-auth-readiness.test.mjs"],
  },
  {
    name: "verify:supabase-timeouts",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-supabase-timeouts.ts"],
  },
  {
    name: "verify:narrow-corpus-retrieval",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-narrow-corpus-retrieval.ts"],
  },
  {
    name: "verify:migrations",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-migrations.mjs"],
  },
  {
    name: "verify:migration-scripts",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-migration-scripts.ts"],
  },
  {
    name: "verify:schema-parity:test",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["--test", "scripts/verify-schema-parity.test.mjs"],
  },
  {
    name: "verify:migrations:push:test",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["--test", "scripts/push-supabase-migrations.test.mjs"],
  },
  {
    name: "verify:runtime-schema-parity",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-runtime-schema-parity.ts"],
  },
  {
    name: "verify:production:live:test",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["--test", "scripts/verify-live-ai-and-parity.test.mjs"],
  },
  {
    name: "verify:chat-thread-detail",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-chat-thread-detail.ts"],
  },
  {
    name: "verify:a11y-hooks",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-a11y-hooks.ts"],
  },
  {
    name: "verify:clarity-desk",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-clarity-desk.ts"],
  },
  {
    name: "verify:today-study",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-today-study.ts"],
  },
  {
    name: "verify:mistake-notes",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-mistake-notes.ts"],
  },
  {
    name: "verify:study-export-clip",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-study-export-clip.ts"],
  },
  {
    name: "verify:study-import",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-study-import.ts"],
  },
  {
    name: "verify:study-mutation-readiness",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-study-mutation-readiness.ts"],
  },
  {
    name: "verify:study-plan",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-study-plan.ts"],
  },
  {
    name: "verify:guest-ai-observer",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-guest-ai-observer.ts"],
  },
  {
    name: "verify:lazy-ai-builders",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-lazy-ai-builders.ts"],
  },
  {
    name: "verify:finals",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-finals.ts"],
  },
  {
    name: "verify:finals-a11y",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-finals-a11y.ts"],
  },
  {
    name: "verify:lab-drawer-highlighter",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-lab-drawer-highlighter.ts"],
  },
  {
    name: "verify:custom-exams-summary",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-custom-exams-summary.ts"],
  },
  {
    name: "verify:custom-exams-dedup",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-custom-exams-dedup.ts"],
  },
  {
    name: "verify:request-observability",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-request-observability.ts"],
  },
  {
    name: "verify:sentry-worker",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-sentry-worker.ts"],
  },
  {
    name: "verify:health-and-cron-alerting",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-health-and-cron-alerting.ts"],
  },
  {
    name: "verify:embed-loop",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-embed-loop.ts"],
  },
  {
    name: "verify:embedding-isolation",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-embedding-isolation.ts"],
  },
  {
    name: "verify:corpus-retrieval-perf",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-corpus-retrieval-perf.ts"],
  },
  {
    name: "verify:speech-playback",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["scripts/verify-speech-playback.ts"],
  },
  {
    name: "verify:disconnect-cleanup",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-disconnect-cleanup.ts"],
  },
  {
    name: "verify:tutor-source-viewer",
    phase: "Phase 1 (offline)",
    bin: "tsx",
    args: ["--import", "./scripts/cloudflare-workers-shim.mjs", "scripts/verify-tutor-source-viewer.ts"],
  },
  {
    name: "verify:run-verify",
    phase: "Phase 1 (offline)",
    bin: "node",
    args: ["scripts/verify-run-verify.mjs"],
  },
];

export const BUILD_CHECKS = [
  {
    name: "build",
    phase: "Phase 2 (build)",
    bin: "vite",
    args: ["build"],
  },
];

export const DIST_CHECKS = [
  {
    name: "verify:worker-size",
    phase: "Phase 3 (dist)",
    bin: "node",
    args: ["scripts/verify-worker-size.mjs"],
  },
  {
    name: "verify:client-bundles",
    phase: "Phase 3 (dist)",
    bin: "node",
    args: ["scripts/verify-client-bundles.mjs"],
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
    name: "verify:signout",
    phase: "Phase 3 (dist)",
    bin: "tsx",
    args: ["scripts/verify-signout-revocation.ts"],
  },
  {
    name: "verify:worker-observability",
    phase: "Phase 3 (dist)",
    bin: "tsx",
    args: ["scripts/verify-worker-observability.ts"],
  },
  {
    name: "verify:signin-errors",
    phase: "Phase 3 (dist)",
    bin: "tsx",
    args: ["scripts/verify-signin-errors.ts"],
  },
  {
    name: "verify:signin",
    phase: "Phase 3 (dist)",
    bin: "tsx",
    args: ["scripts/verify-signin.ts"],
  },
  {
    name: "wrangler:dry-run",
    phase: "Phase 3 (dist)",
    bin: "wrangler",
    args: ["deploy", "--dry-run"],
  },
];

export const ALL_VERIFY_CHECKS = [
  ...STATIC_CHECKS,
  ...OFFLINE_CHECKS,
  ...BUILD_CHECKS,
  ...DIST_CHECKS,
];

export const STAGE_VERIFY_CHECKS = {
  all: ALL_VERIFY_CHECKS,
  static: STATIC_CHECKS,
  offline: OFFLINE_CHECKS,
  build: BUILD_CHECKS,
  dist: DIST_CHECKS,
};

const VALID_STAGES = new Set(Object.keys(STAGE_VERIFY_CHECKS));
const PHASE3_MAX_CONCURRENCY = 3;

function printUsage() {
  console.log(`Usage: node scripts/run-verify.mjs [options]

Options:
  --stage=<name>        Stage to run: all, static, offline, build, dist (default: all)
  --concurrency=<n>     Max concurrent suites (default: min(availableParallelism, 4))
  --timeout=<ms>        Per-check timeout in ms (default: ${DEFAULT_CHECK_TIMEOUT_MS})
  -h, --help            Show this help message

Environment:
  VERIFY_CONCURRENCY        Default concurrency override (set to 1 for serial debugging)
  VERIFY_CHECK_TIMEOUT_MS   Per-check timeout in ms (default: ${DEFAULT_CHECK_TIMEOUT_MS})`);
}

function parsePositiveInt(raw, label) {
  if (!/^[1-9]\d*$/.test(String(raw))) {
    throw new Error(`${label} must be a positive integer, received "${raw}".`);
  }
  return Number.parseInt(String(raw), 10);
}

export function parseArgs(argv, env = process.env) {
  let stage = "all";
  let concurrencyOverride = null;
  let timeoutOverride = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      return null;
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
    } else if (arg.startsWith("--timeout=")) {
      timeoutOverride = parsePositiveInt(
        arg.slice("--timeout=".length),
        "--timeout",
      );
    } else if (arg === "--timeout") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --timeout.");
      }
      timeoutOverride = parsePositiveInt(next, "--timeout");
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
  } else if (env.VERIFY_CONCURRENCY !== undefined && env.VERIFY_CONCURRENCY !== "") {
    concurrency = parsePositiveInt(env.VERIFY_CONCURRENCY, "VERIFY_CONCURRENCY");
  }

  let timeoutMs = DEFAULT_CHECK_TIMEOUT_MS;
  if (timeoutOverride !== null) {
    timeoutMs = timeoutOverride;
  } else if (
    env.VERIFY_CHECK_TIMEOUT_MS !== undefined &&
    env.VERIFY_CHECK_TIMEOUT_MS !== ""
  ) {
    timeoutMs = parsePositiveInt(env.VERIFY_CHECK_TIMEOUT_MS, "VERIFY_CHECK_TIMEOUT_MS");
  }

  return { stage, concurrency, timeoutMs };
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

function terminateChildProcessGroup(child) {
  if (process.platform !== "win32" && typeof child.pid === "number") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error?.code !== "ESRCH") {
        try {
          child.kill("SIGKILL");
        } catch {
          // Child already exited.
        }
      }
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

export function runCheck(check, runStartMs, timeoutMs) {
  return new Promise((resolve) => {
    const startOffsetMs = performance.now() - runStartMs;
    const startedAt = performance.now();
    let commandInfo;
    try {
      commandInfo = resolveCommand(check);
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      console.log(
        `[FAIL] ${check.name} (${check.phase}) in ${formatSeconds(durationMs)} — ${error.message}`,
      );
      resolve({
        ...check,
        status: "FAIL",
        exitCode: 127,
        signal: null,
        timedOut: false,
        timeoutMs,
        startOffsetMs,
        durationMs,
        stdout: "",
        stderr: error.message,
      });
      return;
    }

    if (commandInfo.probePath && !existsSync(commandInfo.probePath)) {
      const durationMs = performance.now() - startedAt;
      const stderr = `Missing local binary: ${commandInfo.probePath}. Run "npm ci" first.`;
      console.log(
        `[FAIL] ${check.name} (${check.phase}) in ${formatSeconds(durationMs)} — binary not found`,
      );
      resolve({
        ...check,
        status: "FAIL",
        exitCode: 127,
        signal: null,
        timedOut: false,
        timeoutMs,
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
    let timedOut = false;
    let timeoutTimer = null;

    const child = spawn(commandInfo.command, commandInfo.args, {
      cwd: repoRoot,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    activeChildren.add(child);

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
      activeChildren.delete(child);
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      const durationMs = performance.now() - startedAt;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (spawnError) {
        stderr = stderr ? `${stderr}\n${spawnError.message}` : spawnError.message;
      }
      if (timedOut) {
        const timeoutMessage = `Timed out after ${formatSeconds(timeoutMs)}.`;
        stderr = stderr ? `${stderr}\n${timeoutMessage}` : timeoutMessage;
      }
      const passed = !timedOut && exitCode === 0 && signal === null && !spawnError;
      const status = passed ? "PASS" : "FAIL";
      const suffix = passed
        ? ""
        : timedOut
          ? ` (timed out after ${formatSeconds(timeoutMs)})`
          : signal
            ? ` (signal ${signal})`
            : ` (exit ${exitCode ?? 1})`;
      console.log(
        `[${status}] ${check.name} (${check.phase}) in ${formatSeconds(durationMs)}${suffix}`,
      );
      resolve({
        ...check,
        status,
        exitCode: passed ? 0 : timedOut ? 124 : (exitCode ?? 1),
        signal,
        timedOut,
        timeoutMs,
        startOffsetMs,
        durationMs,
        stdout,
        stderr,
      });
    };

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChildProcessGroup(child);
      }, timeoutMs);
    }

    child.on("error", (error) => {
      finalize(1, null, error);
    });
    child.on("close", (code, signal) => {
      finalize(code, signal, null);
    });
  });
}

async function runPool(checks, concurrency, runStartMs, timeoutMs) {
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
      results[current] = await runCheck(checks[current], runStartMs, timeoutMs);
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
      timedOut: false,
      timeoutMs: 0,
      startOffsetMs: null,
      durationMs: 0,
      stdout: "",
      stderr: reason,
    };
  });
}

function formatFailureReason(failure) {
  if (failure.timedOut) {
    return `timed out after ${formatSeconds(failure.timeoutMs)}`;
  }
  if (failure.signal) {
    return `signal ${failure.signal}`;
  }
  return `exit code ${failure.exitCode}`;
}

function escapeGitHubCommandValue(value) {
  return String(value)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function escapeGitHubAnnotationProperty(value) {
  return escapeGitHubCommandValue(value)
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

function escapeMarkdownCell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatGitHubStepSummary(results, totalDurationMs, stage) {
  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL");
  const skipped = results.filter((r) => r.status === "SKIP").length;
  const heading = stage ? `### Verification Summary (\`${stage}\`)` : "### Verification Summary";
  const lines = [
    heading,
    "",
    `**Result:** ${failed.length === 0 ? "PASS" : "FAIL"} — ${results.length} checks | ${passed} passed | ${failed.length} failed | ${skipped} skipped | Wall time: ${formatSeconds(totalDurationMs)}`,
    "",
    "| Suite | Phase | Status | Start | Duration |",
    "| --- | --- | --- | ---: | ---: |",
  ];

  for (const result of results) {
    const startStr = result.startOffsetMs === null ? "-" : formatSeconds(result.startOffsetMs);
    const durStr = result.status === "SKIP" ? "-" : formatSeconds(result.durationMs);
    lines.push(
      `| \`${escapeMarkdownCell(result.name)}\` | ${escapeMarkdownCell(result.phase)} | ${escapeMarkdownCell(result.status)} | ${startStr} | ${durStr} |`,
    );
  }

  if (failed.length > 0) {
    lines.push("", `#### Failures (${failed.length})`, "");
    for (const failure of failed) {
      const reason = formatFailureReason(failure);
      lines.push(
        `- \`${escapeMarkdownCell(failure.name)}\` (${escapeMarkdownCell(failure.phase)}): ${escapeMarkdownCell(reason)}`,
      );
    }
  }

  return `${lines.join("\n")}\n\n`;
}

export function printSummary(results, totalDurationMs, stage = null) {
  const isGitHubActions = process.env.GITHUB_ACTIONS === "true";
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
    if (isGitHubActions) {
      console.log(`\n=== Failures (${failed.length}) ===`);
      for (const failure of failed) {
        const reason = formatFailureReason(failure);
        console.log(
          `::error title=${escapeGitHubAnnotationProperty(failure.name)}::${escapeGitHubCommandValue(reason)}`,
        );
        console.log(
          `::group::${escapeGitHubCommandValue(`${failure.name} (${failure.phase}, ${reason})`)}`,
        );
        const stdout = failure.stdout.trim();
        const stderr = failure.stderr.trim();
        if (stderr) {
          console.log("[stderr]");
          console.log(stderr);
        }
        if (stdout) {
          console.log("[stdout]");
          console.log(stdout);
        }
        if (!stdout && !stderr) {
          console.log("(no output captured)");
        }
        console.log("::endgroup::");
      }
    } else {
      console.error(`\n=== Failures (${failed.length}) ===`);
      for (const failure of failed) {
        const reason = formatFailureReason(failure);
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

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (isGitHubActions && summaryPath) {
    try {
      appendFileSync(summaryPath, formatGitHubStepSummary(results, totalDurationMs, stage), "utf8");
    } catch (error) {
      console.error(`Warning: failed to write GITHUB_STEP_SUMMARY (${summaryPath}): ${error.message}`);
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
    process.exitCode = 2;
    return;
  }
  if (options === null) {
    return;
  }

  const { stage, concurrency, timeoutMs } = options;
  const phase3Concurrency = Math.min(concurrency, PHASE3_MAX_CONCURRENCY);
  const runStartMs = performance.now();
  const allResults = [];

  let interrupted = false;
  const handleSignal = (signal) => {
    if (interrupted) {
      return;
    }
    interrupted = true;
    for (const child of activeChildren) {
      terminateChildProcessGroup(child);
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    console.log(
      `Running verification stage "${stage}" (concurrency=${concurrency}, dist concurrency=${phase3Concurrency}, check timeout=${formatSeconds(timeoutMs)})`,
    );

    if (stage === "static") {
      const [typecheck, ...restStatic] = STATIC_CHECKS;
      allResults.push(await runCheck(typecheck, runStartMs, timeoutMs));
      if (restStatic.length > 0) {
        allResults.push(...(await runPool(restStatic, concurrency, runStartMs, timeoutMs)));
      }
    } else if (stage === "offline") {
      allResults.push(...(await runPool(OFFLINE_CHECKS, concurrency, runStartMs, timeoutMs)));
    } else if (stage === "build") {
      allResults.push(...(await runPool(BUILD_CHECKS, 1, runStartMs, timeoutMs)));
    } else if (stage === "dist") {
      allResults.push(
        ...(await runPool(DIST_CHECKS, phase3Concurrency, runStartMs, timeoutMs)),
      );
    } else {
      // Phase 1: Run tsc --noEmit first at t=0 for ~7s feedback, then lint + all offline suites in parallel
      console.log("\n-- Phase 1: Static & offline checks --");
      const [typecheck, ...restStatic] = STATIC_CHECKS;
      allResults.push(await runCheck(typecheck, runStartMs, timeoutMs));
      const phase1PoolChecks = [...restStatic, ...OFFLINE_CHECKS];
      allResults.push(...(await runPool(phase1PoolChecks, concurrency, runStartMs, timeoutMs)));

      // Phase 2: Build dist/server and dist/client
      console.log("\n-- Phase 2: Build --");
      const phase2Results = await runPool(BUILD_CHECKS, 1, runStartMs, timeoutMs);
      allResults.push(...phase2Results);

      // Phase 3: Build-artifact checks (only when Phase 2 succeeded)
      console.log("\n-- Phase 3: Build-artifact (dist/) checks --");
      const buildPassed = phase2Results.every((r) => r.status === "PASS");
      if (buildPassed) {
        allResults.push(
          ...(await runPool(DIST_CHECKS, phase3Concurrency, runStartMs, timeoutMs)),
        );
      } else {
        allResults.push(
          ...makeSkippedResults(DIST_CHECKS, "Skipped because Phase 2 (build) failed"),
        );
      }
    }

    const totalDurationMs = performance.now() - runStartMs;
    printSummary(allResults, totalDurationMs, stage);

    const hasFailure = allResults.some((r) => r.status === "FAIL");
    process.exitCode = hasFailure ? 1 : 0;
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  await main();
}
