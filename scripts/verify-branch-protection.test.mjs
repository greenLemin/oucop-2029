import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AUDIT_WORKFLOW_PATH,
  CANONICAL_REQUIRED_CHECKS,
  DEFAULT_RULESET_ID,
  GITHUB_ACTIONS_INTEGRATION_ID,
  validateAgentsDoc,
  validateAuditWorkflow,
  validateLiveRuleset,
  validateWorkflows,
} from "./verify-branch-protection.mjs";

const scriptPath = fileURLToPath(
  new URL("./verify-branch-protection.mjs", import.meta.url),
);
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function buildCanonicalRuleset(overrides = {}) {
  const {
    strictRequiredStatusChecksPolicy = true,
    doNotEnforceOnCreate = false,
    requiredStatusChecks = CANONICAL_REQUIRED_CHECKS.map((check) => ({
      context: check.context,
      integration_id: check.integrationId,
    })),
    ...topLevelOverrides
  } = overrides;

  return {
    id: DEFAULT_RULESET_ID,
    name: "Copilot review for default branch",
    target: "branch",
    enforcement: "active",
    conditions: {
      ref_name: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: strictRequiredStatusChecksPolicy,
          do_not_enforce_on_create: doNotEnforceOnCreate,
          required_status_checks: requiredStatusChecks,
        },
      },
    ],
    ...topLevelOverrides,
  };
}

function withTempAuditWorkflow(yamlContent, fn) {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "oucop-branch-protection-"));
  try {
    const workflowPath = path.join(tempDir, AUDIT_WORKFLOW_PATH);
    mkdirSync(path.dirname(workflowPath), { recursive: true });
    writeFileSync(workflowPath, yamlContent, "utf8");
    return fn(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

test("validateLiveRuleset accepts the canonical four-check ruleset payload", () => {
  const errors = validateLiveRuleset(buildCanonicalRuleset(), DEFAULT_RULESET_ID);
  assert.deepEqual(errors, []);
});

test("validateLiveRuleset rejects strict_required_status_checks_policy: false", () => {
  const errors = validateLiveRuleset(
    buildCanonicalRuleset({ strictRequiredStatusChecksPolicy: false }),
    DEFAULT_RULESET_ID,
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /strict_required_status_checks_policy.*false.*expected true/);
});

test("validateLiveRuleset rejects missing checks, wrong integration_id, and non-strict creation policy", () => {
  const missingCheckErrors = validateLiveRuleset(
    buildCanonicalRuleset({
      requiredStatusChecks: CANONICAL_REQUIRED_CHECKS.slice(0, 3).map((check) => ({
        context: check.context,
        integration_id: check.integrationId,
      })),
    }),
    DEFAULT_RULESET_ID,
  );
  assert.ok(
    missingCheckErrors.some((err) => err.includes("Missing required status check")),
  );

  const wrongIntegrationErrors = validateLiveRuleset(
    buildCanonicalRuleset({
      requiredStatusChecks: CANONICAL_REQUIRED_CHECKS.map((check, idx) => ({
        context: check.context,
        integration_id: idx === 0 ? 99999 : GITHUB_ACTIONS_INTEGRATION_ID,
      })),
    }),
    DEFAULT_RULESET_ID,
  );
  assert.ok(
    wrongIntegrationErrors.some((err) => err.includes("integration_id=99999")),
  );

  const createPolicyErrors = validateLiveRuleset(
    buildCanonicalRuleset({ doNotEnforceOnCreate: true }),
    DEFAULT_RULESET_ID,
  );
  assert.ok(
    createPolicyErrors.some((err) => err.includes("do_not_enforce_on_create")),
  );
});

test("offline workflow and AGENTS.md validation pass on repository root", () => {
  assert.deepEqual(validateWorkflows(repoRoot), []);
  assert.deepEqual(validateAuditWorkflow(repoRoot), []);
  assert.deepEqual(validateAgentsDoc(repoRoot), []);
});

test("validateAuditWorkflow fails when audit workflow contains a fail-open exit 0 token guard", () => {
  const failOpenYaml = `name: Branch Protection Audit

on:
  schedule:
    - cron: "0 14 * * *"
  workflow_dispatch:

jobs:
  audit-ruleset:
    runs-on: ubuntu-latest
    steps:
      - name: Verify live GitHub ruleset 29886711
        run: |
          if [ -z "\${BRANCH_PROTECTION_AUDIT_TOKEN:-}" ]; then
            echo "::warning::skipping audit"
            exit 0
          fi
          node scripts/verify-branch-protection.mjs
`;

  const errors = withTempAuditWorkflow(failOpenYaml, (tempDir) =>
    validateAuditWorkflow(tempDir),
  );
  assert.ok(
    errors.some((err) => err.includes("fail closed") && err.includes("exit 0")),
    `Expected fail-open exit 0 error, got: ${JSON.stringify(errors)}`,
  );
});

test("validateAuditWorkflow fails when schedule or workflow_dispatch trigger is missing", () => {
  const missingTriggersYaml = `name: Branch Protection Audit

on:
  push:
    branches: [main]

jobs:
  audit-ruleset:
    runs-on: ubuntu-latest
    steps:
      - run: node scripts/verify-branch-protection.mjs
`;

  const errors = withTempAuditWorkflow(missingTriggersYaml, (tempDir) =>
    validateAuditWorkflow(tempDir),
  );
  assert.ok(
    errors.some((err) => err.includes("on.schedule")),
    `Expected missing schedule error, got: ${JSON.stringify(errors)}`,
  );
  assert.ok(
    errors.some((err) => err.includes("on.workflow_dispatch")),
    `Expected missing workflow_dispatch error, got: ${JSON.stringify(errors)}`,
  );
});

test("CLI --offline exits 0 and live mode without a token fails closed with exit 1", async () => {
  const offlineResult = await runCli(["--offline"], {
    ...process.env,
    BRANCH_PROTECTION_AUDIT_TOKEN: "",
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    VERIFY_BRANCH_PROTECTION_NO_GH_CLI: "1",
  });
  assert.equal(offlineResult.status, 0, offlineResult.stderr);
  assert.match(offlineResult.stdout, /offline parity OK/);

  const liveNoTokenResult = await runCli([], {
    ...process.env,
    BRANCH_PROTECTION_AUDIT_TOKEN: "",
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    VERIFY_BRANCH_PROTECTION_NO_GH_CLI: "1",
  });
  assert.equal(liveNoTokenResult.status, 1);
  assert.match(liveNoTokenResult.stderr, /no GitHub token found/);
});
