import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";

const server = process.env.P2_V95_SERVER;
if (!server)
  throw new Error(
    "Set P2_V95_SERVER to the extracted v95 dist/server directory.",
  );
const signingSecret = "v95-rollback-signing-secret";
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: resolve(server, file),
  })),
  modulesRoot: server,
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "v95-rollback" },
  r2Buckets: ["BUCKET"],
  bindings: {
    STUDY_AI_API_KEY: "rollback-provider-key",
    FINALS_GUEST_SIGNING_KEY: signingSecret,
    GUIDED_LEARNING_TEXT_MODEL: "rollback-model",
  },
});

const canonical = (value) =>
  value === null || typeof value !== "object"
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? "[" + value.map(canonical).join(",") + "]"
      : "{" +
        Object.keys(value)
          .filter((key) => value[key] !== undefined)
          .sort()
          .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
          .join(",") +
        "}";
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const mac = async (domain, text) => {
  const key = createHash("sha256")
    .update(`P2 Finals HMAC v1\0${domain}\0${signingSecret}`)
    .digest();
  return new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      await crypto.subtle.importKey(
        "raw",
        key,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
      new TextEncoder().encode(text),
    ),
  );
};

try {
  const database = await worker.getD1Database("DB");
  for (const name of (await readdir(new URL("../drizzle/", import.meta.url)))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name))
    .sort()) {
    const sql = await readFile(
      new URL("../drizzle/" + name, import.meta.url),
      "utf8",
    );
    await database.batch(
      sql
        .split("--> statement-breakpoint")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => database.prepare(part)),
    );
  }
  const origin = "http://localhost";
  const endpoint = origin + "/api/finals/pharmacokinetics/guest-ai";
  const availability = await worker.dispatchFetch(endpoint);
  assert.equal(availability.status, 200);
  const info = await availability.json();
  const objectiveId = info.calculationObjectives[0];
  assert.ok(objectiveId);

  const issuedAt = Date.now();
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const sessionText = `p2-finals-guest-session-v2:${issuedAt}.${nonce}`;
  const cookie = `p2_finals_guest=v2.${issuedAt}.${nonce}.${b64url(await mac("guest-session-v2", sessionText))}`;
  const build = {
    version: 1,
    id: crypto.randomUUID(),
    course: "pharmacokinetics",
    session: nonce,
    expiresAt: issuedAt + 60 * 60 * 1000,
    title: "V95 rollback continuation",
    state: {
      settings: {
        total: 1,
        multipleChoice: 0,
        calculations: 1,
        mode: "study",
        focus: { kind: "objectives", ids: [objectiveId] },
      },
      questions: [],
      stalls: 0,
      issue: null,
      stateVersion: 2,
      recovery: {
        batchId: "v96-extra",
        stage: "course-proposal",
        objectiveId,
        requestedCount: 1,
        verifiedCount: 0,
        singleItem: true,
        outputLimitCount: 1,
        malformedCount: 0,
      },
    },
  };
  const text = canonical(build);
  const continuation =
    b64url(new TextEncoder().encode(text)) +
    "." +
    b64url(await mac("guest-continuation-v1", text));
  const response = await worker.dispatchFetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      Cookie: cookie,
    },
    body: JSON.stringify({ action: "advance", continuation }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body.slice(0, 500));
  const result = JSON.parse(body);
  assert.equal(
    result.build.status,
    "ready",
    "v95 should ignore v96 recovery fields and finish the calculation-only continuation",
  );
  assert.ok(result.artifact);
  console.log(
    "V95 rollback accepted a v96-shaped guest continuation and produced a signed artifact while ignoring additive state fields.",
  );
} finally {
  await worker.dispose();
}
