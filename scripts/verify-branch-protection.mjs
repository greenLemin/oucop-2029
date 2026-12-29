import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPO = "greenLemin/oucop-2029";
export const DEFAULT_RULESET_ID = 29886711;
export const GITHUB_ACTIONS_INTEGRATION_ID = 15368;
export const AUDIT_WORKFLOW_PATH = ".github/workflows/branch-protection-audit.yml";

export const CANONICAL_REQUIRED_CHECKS = Object.freeze([
  Object.freeze({
    context: "Static & domain checks",
    integrationId: GITHUB_ACTIONS_INTEGRATION_ID,
    workflow: ".github/workflows/ci.yml",
    jobId: "checks",
    forbidPullRequestPathsFilter: false,
  }),
  Object.freeze({
    context: "Build & Worker checks",
    integrationId: GITHUB_ACTIONS_INTEGRATION_ID,
    workflow: ".github/workflows/ci.yml",
    jobId: "build",
    forbidPullRequestPathsFilter: false,
  }),
  Object.freeze({
    context: "Lint and replay migrations (PostgreSQL 17 + pgvector)",
    integrationId: GITHUB_ACTIONS_INTEGRATION_ID,
    workflow: ".github/workflows/supabase-migrations-ci.yml",
    jobId: "verify-migrations",
    forbidPullRequestPathsFilter: false,
  }),
  Object.freeze({
    context: "npm-audit",
    integrationId: GITHUB_ACTIONS_INTEGRATION_ID,
    workflow: ".github/workflows/dependency-audit.yml",
    jobId: "npm-audit",
    forbidPullRequestPathsFilter: true,
  }),
]);

const DEFAULT_REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function stripYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  const commentIndex = trimmed.search(/\s+#/);
  return (commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed).trim();
}

function getIndent(line) {
  let indent = 0;
  while (indent < line.length && line[indent] === " ") {
    indent += 1;
  }
  return indent;
}

/**
 * Extracts job IDs and their effective GitHub Actions check context names
 * (`job.name ?? jobId`) from a GitHub Actions workflow YAML string.
 */
export function extractWorkflowJobContexts(yamlContent) {
  const lines = yamlContent.replace(/\r\n/g, "\n").split("\n");
  const jobs = new Map();

  let inJobs = false;
  let jobIndent = null;
  let currentJobId = null;
  let currentJobPropIndent = null;
  let inJobSubblock = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = getIndent(rawLine);

    if (!inJobs) {
      if (indent === 0 && /^jobs:\s*(?:#.*)?$/.test(trimmed)) {
        inJobs = true;
      }
      continue;
    }

    if (indent === 0) {
      break;
    }

    if (jobIndent === null) {
      jobIndent = indent;
    }

    if (indent === jobIndent) {
      const jobMatch = /^([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(trimmed);
      if (jobMatch) {
        currentJobId = jobMatch[1];
        currentJobPropIndent = null;
        inJobSubblock = false;
        jobs.set(currentJobId, currentJobId);
      } else {
        currentJobId = null;
      }
      continue;
    }

    if (!currentJobId || indent < jobIndent) {
      continue;
    }

    if (currentJobPropIndent === null) {
      currentJobPropIndent = indent;
    }

    if (indent === currentJobPropIndent) {
      inJobSubblock = false;
      const nameMatch = /^name:\s*(.+)$/.exec(trimmed);
      if (nameMatch) {
        const parsedName = stripYamlScalar(nameMatch[1]);
        if (parsedName) {
          jobs.set(currentJobId, parsedName);
        }
      } else if (/^(?:steps|services|strategy|env|defaults|container|outputs):\s*(?:#.*)?$/.test(trimmed)) {
        inJobSubblock = true;
      }
    } else if (indent > currentJobPropIndent && !inJobSubblock) {
      // Nested property under another job key; ignore.
      continue;
    }
  }

  return jobs;
}

/**
 * Inspects the `on.pull_request` block of a workflow YAML string.
 */
export function inspectPullRequestTrigger(yamlContent) {
  const lines = yamlContent.replace(/\r\n/g, "\n").split("\n");
  let inOn = false;
  let inPullRequest = false;
  let prIndent = null;
  let inBranches = false;
  let branchesIndent = null;

  let hasPullRequest = false;
  let targetsMain = false;
  let hasPathsFilter = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = getIndent(rawLine);

    if (!inOn) {
      if (indent === 0 && /^on:\s*(?:#.*)?$/.test(trimmed)) {
        inOn = true;
      }
      continue;
    }

    if (indent === 0) {
      break;
    }

    if (!inPullRequest) {
      if (/^pull_request:\s*(?:#.*)?$/.test(trimmed)) {
        inPullRequest = true;
        hasPullRequest = true;
        prIndent = indent;
      }
      continue;
    }

    if (indent <= prIndent) {
      break;
    }

    if (inBranches && indent <= branchesIndent) {
      inBranches = false;
      branchesIndent = null;
    }

    if (/^paths(?:-ignore)?:\s*/.test(trimmed)) {
      hasPathsFilter = true;
      continue;
    }

    const inlineBranches = /^branches:\s*\[([^\]]*)\]/.exec(trimmed);
    if (inlineBranches) {
      const items = inlineBranches[1]
        .split(",")
        .map((item) => stripYamlScalar(item))
        .filter(Boolean);
      if (items.includes("main")) {
        targetsMain = true;
      }
      continue;
    }

    if (/^branches:\s*(?:#.*)?$/.test(trimmed)) {
      inBranches = true;
      branchesIndent = indent;
      continue;
    }

    if (inBranches) {
      const listItem = /^-\s*(.+)$/.exec(trimmed);
      if (listItem && stripYamlScalar(listItem[1]) === "main") {
        targetsMain = true;
      }
    }
  }

  return { hasPullRequest, targetsMain, hasPathsFilter };
}

/**
 * Inspects `.github/workflows/branch-protection-audit.yml` for required
 * triggers (`schedule` with cron and `workflow_dispatch`) and fail-closed
 * behavior (no `exit 0` or `continue-on-error: true` bypass).
 */
export function inspectAuditWorkflow(yamlContent) {
  const lines = yamlContent.replace(/\r\n/g, "\n").split("\n");
  let inOn = false;
  let inSchedule = false;
  let scheduleIndent = null;

  let hasSchedule = false;
  let hasCron = false;
  let hasWorkflowDispatch = false;
  let hasFailOpenExitZero = false;
  let hasContinueOnError = false;
  let invokesVerifyScript = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const indent = getIndent(rawLine);
    const withoutInlineComment = trimmed.replace(/\s+#.*$/, "");

    if (/\bexit\s+0\b/.test(withoutInlineComment)) {
      hasFailOpenExitZero = true;
    }

    if (/^continue-on-error:\s*true\b/.test(withoutInlineComment)) {
      hasContinueOnError = true;
    }

    if (/\bscripts\/verify-branch-protection\.mjs\b/.test(withoutInlineComment)) {
      invokesVerifyScript = true;
    }

    if (!inOn) {
      if (indent === 0 && /^on:\s*(?:#.*)?$/.test(trimmed)) {
        inOn = true;
      }
      continue;
    }

    if (indent === 0) {
      inOn = false;
      inSchedule = false;
      scheduleIndent = null;
      continue;
    }

    if (inSchedule && indent <= scheduleIndent) {
      inSchedule = false;
      scheduleIndent = null;
    }

    if (!inSchedule && /^schedule:\s*(?:#.*)?$/.test(trimmed)) {
      hasSchedule = true;
      inSchedule = true;
      scheduleIndent = indent;
      continue;
    }

    if (inSchedule && /^-\s*cron:\s*.+$/.test(withoutInlineComment)) {
      hasCron = true;
      continue;
    }

    if (!inSchedule && /^workflow_dispatch:\s*(?:#.*)?$/.test(trimmed)) {
      hasWorkflowDispatch = true;
    }
  }

  return {
    hasSchedule,
    hasCron,
    hasWorkflowDispatch,
    hasFailOpenExitZero,
    hasContinueOnError,
    invokesVerifyScript,
  };
}

/**
 * Validates that `.github/workflows/branch-protection-audit.yml` runs on
 * `schedule` and `workflow_dispatch` and fails closed when the audit token
 * is missing.
 */
export function validateAuditWorkflow(repoRoot = DEFAULT_REPO_ROOT) {
  const errors = [];
  const auditWorkflowPath = path.join(repoRoot, AUDIT_WORKFLOW_PATH);
  if (!existsSync(auditWorkflowPath)) {
    return [`Missing audit workflow file: ${AUDIT_WORKFLOW_PATH}`];
  }

  const content = readFileSync(auditWorkflowPath, "utf8");
  const inspection = inspectAuditWorkflow(content);

  if (!inspection.hasSchedule || !inspection.hasCron) {
    errors.push(
      `${AUDIT_WORKFLOW_PATH} must define an on.schedule trigger with a cron expression.`,
    );
  }

  if (!inspection.hasWorkflowDispatch) {
    errors.push(
      `${AUDIT_WORKFLOW_PATH} must define an on.workflow_dispatch trigger.`,
    );
  }

  if (!inspection.invokesVerifyScript) {
    errors.push(
      `${AUDIT_WORKFLOW_PATH} must invoke scripts/verify-branch-protection.mjs.`,
    );
  }

  if (inspection.hasFailOpenExitZero) {
    errors.push(
      `${AUDIT_WORKFLOW_PATH} must fail closed when BRANCH_PROTECTION_AUDIT_TOKEN is missing (found fail-open "exit 0").`,
    );
  }

  if (inspection.hasContinueOnError) {
    errors.push(
      `${AUDIT_WORKFLOW_PATH} must not set continue-on-error: true (audit must fail closed).`,
    );
  }

  return errors;
}

/**
 * Validates that every canonical required check exists in its workflow file with
 * the exact job ID, check context name, and pull_request trigger semantics.
 */
export function validateWorkflows(repoRoot = DEFAULT_REPO_ROOT) {
  const errors = [];
  const workflowCache = new Map();

  for (const check of CANONICAL_REQUIRED_CHECKS) {
    const workflowPath = path.join(repoRoot, check.workflow);
    if (!existsSync(workflowPath)) {
      errors.push(`Missing workflow file: ${check.workflow} (expected check "${check.context}")`);
      continue;
    }

    let parsed = workflowCache.get(check.workflow);
    if (!parsed) {
      const content = readFileSync(workflowPath, "utf8");
      parsed = {
        jobs: extractWorkflowJobContexts(content),
        prTrigger: inspectPullRequestTrigger(content),
      };
      workflowCache.set(check.workflow, parsed);
    }

    if (!parsed.prTrigger.hasPullRequest || !parsed.prTrigger.targetsMain) {
      errors.push(
        `${check.workflow} must trigger on pull_request targeting branch "main" (required for "${check.context}").`,
      );
    }

    if (check.forbidPullRequestPathsFilter && parsed.prTrigger.hasPathsFilter) {
      errors.push(
        `${check.workflow} must not use pull_request.paths / paths-ignore filters so "${check.context}" always reports a terminal status on PRs targeting main.`,
      );
    }

    if (!parsed.jobs.has(check.jobId)) {
      errors.push(
        `${check.workflow} is missing job "${check.jobId}" (expected check context "${check.context}").`,
      );
      continue;
    }

    const actualContext = parsed.jobs.get(check.jobId);
    if (actualContext !== check.context) {
      errors.push(
        `${check.workflow} job "${check.jobId}" produces check context "${actualContext}", expected "${check.context}".`,
      );
    }
  }

  errors.push(...validateAuditWorkflow(repoRoot));

  return errors;
}

/**
 * Extracts the `## Branch Protection & Required Status Checks (\`main\`)` section
 * from AGENTS.md and validates that it matches the canonical required checks.
 */
export function validateAgentsDoc(repoRoot = DEFAULT_REPO_ROOT) {
  const errors = [];
  const agentsPath = path.join(repoRoot, "AGENTS.md");
  if (!existsSync(agentsPath)) {
    return ["Missing AGENTS.md at repository root."];
  }

  const content = readFileSync(agentsPath, "utf8").replace(/\r\n/g, "\n");
  const lines = content.split("\n");
  const headingIndex = lines.findIndex((line) =>
    /^##\s+Branch Protection & Required Status Checks\s+\(`main`\)\s*$/.test(line),
  );

  if (headingIndex === -1) {
    return [
      'AGENTS.md is missing section "## Branch Protection & Required Status Checks (`main`)".',
    ];
  }

  let endIndex = lines.length;
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      endIndex = i;
      break;
    }
  }

  const sectionLines = lines.slice(headingIndex, endIndex);
  const sectionText = sectionLines.join("\n");

  if (!sectionText.includes(String(DEFAULT_RULESET_ID))) {
    errors.push(
      `AGENTS.md branch protection section must reference ruleset ID ${DEFAULT_RULESET_ID}.`,
    );
  }

  if (!sectionText.includes("strict_required_status_checks_policy: true")) {
    errors.push(
      'AGENTS.md branch protection section must document "strict_required_status_checks_policy: true".',
    );
  }

  // Inspect the numbered required-checks list before the first ### subsection.
  const firstSubsectionIndex = sectionLines.findIndex(
    (line, idx) => idx > 0 && /^###\s+/.test(line),
  );
  const introLines =
    firstSubsectionIndex === -1
      ? sectionLines
      : sectionLines.slice(0, firstSubsectionIndex);

  const numberedItems = [];
  for (const line of introLines) {
    const match = /^\s*\d+\.\s+`([^`]+)`(.*)$/.exec(line);
    if (match) {
      numberedItems.push({ context: match[1], rest: match[2], line });
    }
  }

  const documentedContexts = new Set(numberedItems.map((item) => item.context));
  const canonicalContexts = new Set(
    CANONICAL_REQUIRED_CHECKS.map((check) => check.context),
  );

  for (const check of CANONICAL_REQUIRED_CHECKS) {
    const item = numberedItems.find((entry) => entry.context === check.context);
    if (!item) {
      errors.push(
        `AGENTS.md branch protection list is missing required check \`${check.context}\`.`,
      );
      continue;
    }
    if (!item.rest.includes(`\`${check.workflow}\``)) {
      errors.push(
        `AGENTS.md entry for \`${check.context}\` must reference workflow \`${check.workflow}\`.`,
      );
    }
    if (!item.rest.includes(`\`${check.jobId}\``)) {
      errors.push(
        `AGENTS.md entry for \`${check.context}\` must reference job \`${check.jobId}\`.`,
      );
    }
  }

  for (const context of documentedContexts) {
    if (!canonicalContexts.has(context)) {
      errors.push(
        `AGENTS.md branch protection list contains unexpected check \`${context}\` not in CANONICAL_REQUIRED_CHECKS.`,
      );
    }
  }

  if (numberedItems.length !== CANONICAL_REQUIRED_CHECKS.length) {
    errors.push(
      `AGENTS.md branch protection list has ${numberedItems.length} numbered check entries, expected ${CANONICAL_REQUIRED_CHECKS.length}.`,
    );
  }

  return errors;
}

/**
 * Validates a live GitHub Rulesets REST API JSON response against the canonical
 * branch protection policy for ruleset 29886711.
 */
export function validateLiveRuleset(ruleset, expectedRulesetId = DEFAULT_RULESET_ID) {
  const errors = [];

  if (!ruleset || typeof ruleset !== "object") {
    return ["Live ruleset response is empty or not a JSON object."];
  }

  if (ruleset.id !== undefined && Number(ruleset.id) !== Number(expectedRulesetId)) {
    errors.push(
      `Ruleset id is ${ruleset.id}, expected ${expectedRulesetId}.`,
    );
  }

  if (ruleset.enforcement !== "active") {
    errors.push(
      `Ruleset enforcement is ${JSON.stringify(ruleset.enforcement)}, expected "active".`,
    );
  }

  if (ruleset.target !== "branch") {
    errors.push(
      `Ruleset target is ${JSON.stringify(ruleset.target)}, expected "branch".`,
    );
  }

  const includeRefs = ruleset.conditions?.ref_name?.include;
  if (!Array.isArray(includeRefs) || !includeRefs.includes("~DEFAULT_BRANCH")) {
    errors.push(
      `Ruleset conditions.ref_name.include is ${JSON.stringify(includeRefs)}, expected it to include "~DEFAULT_BRANCH".`,
    );
  }

  const rules = Array.isArray(ruleset.rules) ? ruleset.rules : [];
  const statusRule = rules.find((rule) => rule?.type === "required_status_checks");
  if (!statusRule) {
    errors.push('Ruleset is missing a "required_status_checks" rule.');
    return errors;
  }

  const params = statusRule.parameters ?? {};
  if (params.strict_required_status_checks_policy !== true) {
    errors.push(
      `required_status_checks.parameters.strict_required_status_checks_policy is ${JSON.stringify(params.strict_required_status_checks_policy)}, expected true.`,
    );
  }

  if (params.do_not_enforce_on_create !== false) {
    errors.push(
      `required_status_checks.parameters.do_not_enforce_on_create is ${JSON.stringify(params.do_not_enforce_on_create)}, expected false.`,
    );
  }

  const actualChecks = Array.isArray(params.required_status_checks)
    ? params.required_status_checks
    : null;
  if (!actualChecks) {
    errors.push(
      "required_status_checks.parameters.required_status_checks is missing or not an array.",
    );
    return errors;
  }

  const seenContexts = new Map();
  for (const entry of actualChecks) {
    const ctx = entry?.context;
    if (typeof ctx !== "string" || !ctx) {
      errors.push(`Invalid required_status_checks entry: ${JSON.stringify(entry)}`);
      continue;
    }
    if (seenContexts.has(ctx)) {
      errors.push(`Duplicate required status check context in ruleset: "${ctx}".`);
    }
    seenContexts.set(ctx, entry);
  }

  const canonicalContexts = new Set(
    CANONICAL_REQUIRED_CHECKS.map((check) => check.context),
  );

  for (const expected of CANONICAL_REQUIRED_CHECKS) {
    const actual = seenContexts.get(expected.context);
    if (!actual) {
      errors.push(
        `Missing required status check in ruleset: "${expected.context}" (integration_id: ${expected.integrationId}).`,
      );
      continue;
    }
    if (actual.integration_id !== expected.integrationId) {
      errors.push(
        `Required status check "${expected.context}" has integration_id=${JSON.stringify(actual.integration_id)}, expected ${expected.integrationId} (GitHub Actions).`,
      );
    }
  }

  for (const [ctx, entry] of seenContexts.entries()) {
    if (!canonicalContexts.has(ctx)) {
      errors.push(
        `Unexpected required status check in ruleset: "${ctx}" (integration_id: ${JSON.stringify(entry?.integration_id)}).`,
      );
    }
  }

  return errors;
}

function resolveGitHubToken(env = process.env) {
  const envToken =
    env.BRANCH_PROTECTION_AUDIT_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN;
  if (envToken && envToken.trim()) {
    return envToken.trim();
  }

  if (env.VERIFY_BRANCH_PROTECTION_NO_GH_CLI === "1") {
    return null;
  }

  try {
    const cliToken = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
    return cliToken || null;
  } catch {
    return null;
  }
}

export async function fetchLiveRuleset({
  repo = DEFAULT_REPO,
  rulesetId = DEFAULT_RULESET_ID,
  token,
  apiBaseUrl = process.env.GITHUB_API_URL || "https://api.github.com",
} = {}) {
  const base = apiBaseUrl.replace(/\/+$/, "");
  const url = `${base}/repos/${repo}/rulesets/${rulesetId}`;
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "oucop-2029-verify-branch-protection",
    },
  });

  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.json();
      if (body?.message) {
        detail = `: ${body.message}`;
      }
    } catch {
      // Ignore non-JSON error body.
    }
    const hint =
      response.status === 401 || response.status === 403 || response.status === 404
        ? ' Ensure the token has "Repository administration: Read" permission (the default GitHub Actions GITHUB_TOKEN cannot read repository rulesets).'
        : "";
    throw new Error(
      `GitHub API GET ${url} failed with HTTP ${response.status}${detail}.${hint}`,
    );
  }

  return response.json();
}

function printUsage() {
  console.log(`Usage: node scripts/verify-branch-protection.mjs [options]

Options:
  --offline             Verify .github/workflows/ and AGENTS.md only (no network or token required)
  --repo=<owner/repo>   GitHub repository to audit in live mode (default: ${DEFAULT_REPO})
  --ruleset-id=<id>     GitHub ruleset ID to audit in live mode (default: ${DEFAULT_RULESET_ID})
  -h, --help            Show this help message

Environment (live mode):
  BRANCH_PROTECTION_AUDIT_TOKEN   Preferred fine-grained PAT / GitHub App token (Repository administration: Read)
  GH_TOKEN / GITHUB_TOKEN         Fallback GitHub token (or local "gh auth token")
  GITHUB_API_URL                  Optional GitHub REST API base URL (default: https://api.github.com)`);
}

function parseArgs(argv) {
  let offline = false;
  let repo = DEFAULT_REPO;
  let rulesetId = DEFAULT_RULESET_ID;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printUsage();
      return null;
    } else if (arg === "--offline") {
      offline = true;
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg === "--repo") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --repo.");
      }
      repo = next;
      i += 1;
    } else if (arg.startsWith("--ruleset-id=")) {
      rulesetId = arg.slice("--ruleset-id=".length);
    } else if (arg === "--ruleset-id") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --ruleset-id.");
      }
      rulesetId = next;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid --repo "${repo}". Expected "owner/repo".`);
  }
  if (!/^[1-9]\d*$/.test(String(rulesetId))) {
    throw new Error(`Invalid --ruleset-id "${rulesetId}". Expected a positive integer.`);
  }

  return { offline, repo, rulesetId: Number.parseInt(String(rulesetId), 10) };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
  if (!options) {
    return;
  }

  const offlineErrors = [
    ...validateWorkflows(DEFAULT_REPO_ROOT),
    ...validateAgentsDoc(DEFAULT_REPO_ROOT),
  ];

  if (offlineErrors.length > 0) {
    console.error("Branch protection offline parity check FAILED:");
    for (const err of offlineErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  if (options.offline) {
    console.log(
      `Branch protection offline parity OK: ${CANONICAL_REQUIRED_CHECKS.length} canonical required checks match .github/workflows/ and AGENTS.md.`,
    );
    return;
  }

  const token = resolveGitHubToken(process.env);
  if (!token) {
    console.error(
      'Branch protection live check FAILED: no GitHub token found. Set BRANCH_PROTECTION_AUDIT_TOKEN (or GH_TOKEN) to a fine-grained PAT or GitHub App token with "Repository administration: Read" permission, or run with --offline.',
    );
    process.exit(1);
  }

  let ruleset;
  try {
    ruleset = await fetchLiveRuleset({
      repo: options.repo,
      rulesetId: options.rulesetId,
      token,
    });
  } catch (error) {
    console.error(`Branch protection live check FAILED: ${error.message}`);
    process.exit(1);
  }

  const liveErrors = validateLiveRuleset(ruleset, options.rulesetId);
  if (liveErrors.length > 0) {
    console.error(
      `Branch protection live drift detected on ${options.repo} ruleset ${options.rulesetId}:`,
    );
    for (const err of liveErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `Branch protection live check OK: ${options.repo} ruleset ${options.rulesetId} is active with strict_required_status_checks_policy=true, do_not_enforce_on_create=false, and all ${CANONICAL_REQUIRED_CHECKS.length} GitHub Actions checks (integration_id=${GITHUB_ACTIONS_INTEGRATION_ID}).`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  await main();
}
