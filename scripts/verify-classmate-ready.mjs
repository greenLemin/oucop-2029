import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSmokeCourses, resolveTargetUrl } from "./lib/smoke-config.mjs";

/**
 * @param {readonly string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 */
export function extractOwnerTokenArgs(argv = process.argv.slice(2), env = process.env) {
  let cliToken;
  const remainingArgv = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--owner-token") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --owner-token");
      }
      cliToken = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--owner-token=")) {
      const value = arg.slice("--owner-token=".length).trim();
      if (!value) {
        throw new Error("Missing value for --owner-token");
      }
      cliToken = value;
      continue;
    }
    remainingArgv.push(arg);
  }

  const envToken =
    env?.OUCOP_OWNER_ACCESS_TOKEN?.trim() ||
    env?.OWNER_ACCESS_TOKEN?.trim() ||
    undefined;

  return {
    ownerToken: cliToken || envToken || null,
    remainingArgv,
  };
}

export async function probeSchemaParityEndpoint(
  base,
  ownerToken,
  fetchImpl = fetch,
) {
  const response = await fetchImpl(`${base}/api/finals-admin?view=schema-parity`, {
    method: "GET",
    headers: {
      Origin: base,
      Cookie: `oucop_access=${ownerToken}`,
    },
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (response.status !== 200 || !payload?.ok) {
    const details = Array.isArray(payload?.errors) && payload.errors.length > 0
      ? payload.errors.join("; ")
      : typeof payload?.error === "string"
        ? payload.error
        : `HTTP ${response.status}`;
    throw new Error(
      `Live schema parity probe failed (HTTP ${response.status}): ${details}`,
    );
  }

  return payload;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const { ownerToken, remainingArgv } = extractOwnerTokenArgs();
  const base = resolveTargetUrl({ mode: "read-only", argv: remainingArgv });
  const courses = resolveSmokeCourses();

  await Promise.all(courses.map(async course => {
    const data = JSON.parse(await readFile(new URL(`../data/${course}.json`, import.meta.url), "utf8"));
    for (const document of data.documents) {
      const response = await fetch(`${base}/api/finals/${course}/file/${document.id}`, { method: "GET" });
      assert.equal(createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex"),document.sha256);
      assert.equal(response.status, 200, `${course}/${document.id}: file is unavailable (${response.status})`);
    }
    const availability = await fetch(`${base}/api/finals/${course}/guest-ai`, {
      headers: { Origin: base },
    });
    assert.equal(availability.status, 200, `${course}: guest AI availability failed`);
    const info = await availability.json();
    assert.equal(info.available, true, `${course}: AI generation is unavailable`);
    assert.equal(info.generationReady, true, `${course}: AI generation is not ready`);
    assert.equal(info.corpusReady, true, `${course}: course corpus is not ready`);
    assert.equal(info.generationMode, "grounded", `${course}: AI generation is not grounded`);
    const page = await fetch(`${base}/courses/${course}`);
    assert.equal(page.status, 200, `${course}: course page failed`);
    const html = await page.text();
    assert.doesNotMatch(html, /source PDFs finish importing/i, `${course}: course page still reports missing PDFs`);
    console.log(`${course}: files, corpus, guest AI, and course page ready`);
  }));

  if (ownerToken) {
    const report = await probeSchemaParityEndpoint(base, ownerToken);
    const summary = report.summary ?? {};
    console.log(
      `schema parity: OK (${summary.localMigrationCount ?? "?"} migrations, ${summary.checkedRpcCount ?? "?"} RPCs, ${summary.checkedColumnCount ?? "?"} columns, ${summary.checkedIndexCount ?? "?"} indexes)`,
    );
  }
}
