import { readFileSync } from "node:fs";
import { STAGE_VERIFY_CHECKS } from "./run-verify.mjs";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const workflow = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
);

function normalizeCommand(command) {
  return command.trim().replace(/^npx\s+/, "").replace(/\s+/g, " ");
}

function expandScript(name, seen = new Set()) {
  if (seen.has(name)) {
    throw new Error(`Recursive package script: ${name}`);
  }
  const script = packageJson.scripts?.[name];
  if (typeof script !== "string") {
    throw new Error(`Unknown package script: ${name}`);
  }
  const nextSeen = new Set(seen);
  nextSeen.add(name);
  return script
    .split("&&")
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => expandCommand(part, nextSeen));
}

function expandCommand(command, seen = new Set()) {
  const match = /^npm run ([^\s]+)$/.exec(command.trim());
  if (match) {
    return expandScript(match[1], seen);
  }
  const normalized = normalizeCommand(command);
  const tokens = normalized.split(" ");
  if (tokens[0] === "node" && tokens[1] === "scripts/run-verify.mjs") {
    let stage = "all";
    for (let i = 2; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.startsWith("--stage=")) {
        stage = token.slice("--stage=".length);
      } else if (token === "--stage") {
        const next = tokens[i + 1];
        if (!next) {
          throw new Error(`Missing value for --stage in command: ${normalized}`);
        }
        stage = next;
        i += 1;
      }
    }
    if (!Object.hasOwn(STAGE_VERIFY_CHECKS, stage)) {
      throw new Error(`Unknown run-verify stage "${stage}" in command: ${normalized}`);
    }
    const checks = STAGE_VERIFY_CHECKS[stage];
    return checks.map((check) =>
      normalizeCommand([check.bin, ...check.args].join(" ")),
    );
  }
  return [normalized];
}

const expected = (packageJson.scripts?.["verify:ai-exam"] ?? "")
  .split("&&")
  .map((part) => part.trim())
  .filter(Boolean)
  .flatMap((part) => expandCommand(part));

const ciCommands = [];
const runLine = /^\s*(?:-\s*)?run:\s*(.+)$/;
for (const line of workflow.split("\n")) {
  const match = runLine.exec(line);
  if (!match) continue;
  const command = match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  if (!command || command === "|" || command === ">") {
    throw new Error("Unexpected multiline run step in ci.yml");
  }
  ciCommands.push(...expandCommand(command));
}

const covered = new Set(ciCommands);
const missing = [...new Set(expected)].filter((command) => !covered.has(command));

if (expected.length === 0) {
  throw new Error("package.json verify:ai-exam script is missing or empty");
}

if (missing.length > 0) {
  console.error("CI is missing commands from verify:ai-exam:");
  for (const command of missing) {
    console.error(`  - ${command}`);
  }
  process.exit(1);
}

console.log(
  `CI parity OK: ${new Set(expected).size} verify:ai-exam commands covered.`,
);
