import assert from "node:assert/strict";
import { registerHooks } from "node:module";

type StubEnv = Record<string, unknown>;

const stubEnv: StubEnv = {};

const globalState = globalThis as unknown as {
  __verifyHmacEnv?: StubEnv;
};
globalState.__verifyHmacEnv = stubEnv;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: "stub:cloudflare-workers" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:cloudflare-workers") {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const env = globalThis.__verifyHmacEnv;",
      };
    }
    if (url.endsWith("/db/index.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source:
          "export const study = { prepare() { throw new Error('unused'); }, async batch() { throw new Error('unused'); } }; export function database() { throw new Error('unused'); }",
      };
    }
    if (url.endsWith("/app/account.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source:
          "export async function getAccount() { return null; } export async function getAccountStatus() { return { user: null, authUnavailable: false }; }",
      };
    }
    return nextLoad(url, context);
  },
});

const { isFinalsError } = await import("../lib/finals/db");
const {
  guestExamArtifact,
  guestSession,
  readGuestSession,
  signGuestBuild,
  signGuestExamArtifact,
  verifyGuestBuild,
  verifyGuestBuildForImportWithToken,
  verifyGuestExamArtifact,
} = await import("../lib/finals/guest-ai");
const { claimGuestStep } = await import("../lib/finals/guest-step-store");
const { rateLimitDigest } = await import("../lib/finals/ai-admission");
const { GET: guestAiGet } = await import("../app/api/finals/[course]/guest-ai/route");

function setEnv(values: StubEnv) {
  for (const key of Object.keys(stubEnv)) delete stubEnv[key];
  Object.assign(stubEnv, values);
}

async function expectFinalsError(fn: () => Promise<unknown>, status: number, label: string) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(isFinalsError(caught), `${label}: expected FinalsError, got ${String(caught)}`);
  assert.equal(caught.status, status, `${label}: expected HTTP ${status}, got ${caught.status}`);
}

function makeRequest(cookie?: string) {
  return new Request("https://example.test/api/finals/pharmacokinetics/guest-ai", {
    method: "GET",
    headers: {
      Origin: "https://example.test",
      "Sec-Fetch-Site": "same-origin",
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
}

function cookiePair(setCookie: string | undefined) {
  assert.ok(setCookie, "expected Set-Cookie header");
  return setCookie.split(";")[0];
}

const sampleSettings = {
  difficulty: "mixed" as const,
  grounded: true as const,
  total: 1,
  multipleChoice: 1,
  calculations: 0,
  mode: "study" as const,
  focus: { kind: "all" as const },
};

const sampleQuestion = {
  id: "q-1",
  number: 1,
  stem: "Which parameter represents clearance?",
  options: ["CL", "Vd", "t1/2", "F"],
  answer: "A" as const,
  rationale: "CL represents systemic clearance.",
  objectiveIds: ["obj-1"],
  sources: [{ documentId: "doc-1", page: 1, label: "Lecture 1" }],
  provenance: "course-evidence" as const,
};

const sampleBuildState = {
  settings: sampleSettings,
  questions: [sampleQuestion],
  stalls: 0,
  issue: null,
};

const keyA = "guest-signing-key-a-0123456789abcdef";
const keyB = "guest-signing-key-b-fedcba9876543210";
const rateLimitKey = "rate-limit-key-0123456789abcdef";
const litellmKey = "ou-litellm-bearer-secret-never-reuse";

const legacyEncoder = new TextEncoder();
function legacyCanonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(legacyCanonical).join(",") + "]";
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).filter((key) => record[key] !== undefined).sort()
      .map((key) => JSON.stringify(key) + ":" + legacyCanonical(record[key])).join(",") + "}";
  }
  throw new Error("unsupported legacy canonical value");
}
async function legacyMac(domain: string, value: string, secret: string) {
  const digest = await crypto.subtle.digest("SHA-256", legacyEncoder.encode("P2 Finals HMAC v1\0" + domain + "\0" + secret));
  const key = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, legacyEncoder.encode(value)));
}
async function legacyPayloadToken(domain: string, payload: object, secret: string) {
  const text = legacyCanonical(payload);
  const signature = await legacyMac(domain, text, secret);
  return Buffer.from(legacyEncoder.encode(text)).toString("base64url") +
    "." + Buffer.from(signature).toString("base64url");
}

// 1. Seed valid artifacts under keyA so we can test both fail-closed and rotation.
setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
  FINALS_GUEST_SIGNING_KEY: keyA,
  FINALS_RATE_LIMIT_KEY: rateLimitKey,
});

const initialSession = await guestSession(makeRequest());
const cookieA = cookiePair(initialSession.setCookie);
const buildA = {
  version: 1 as const,
  id: crypto.randomUUID(),
  course: "pharmacokinetics",
  session: initialSession.id,
  expiresAt: Date.now() + 60_000,
  title: "Rotation Test Build",
  state: sampleBuildState,
};
const buildTokenA = await signGuestBuild(buildA);
const artifactIdA = crypto.randomUUID();
const artifactTokenA = await signGuestExamArtifact(
  guestExamArtifact(artifactIdA, "pharmacokinetics", "Rotation Test Exam", sampleBuildState),
);

// 2. Fail closed with HTTP 503 when dedicated secrets are unset while OU_LITELLM_API_KEY is present.
setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
});

await expectFinalsError(() => guestSession(makeRequest()), 503, "guestSession without FINALS_GUEST_SIGNING_KEY");
await expectFinalsError(() => readGuestSession(makeRequest(cookieA)), 503, "readGuestSession without FINALS_GUEST_SIGNING_KEY");
await expectFinalsError(() => signGuestBuild(buildA), 503, "signGuestBuild without FINALS_GUEST_SIGNING_KEY");
await expectFinalsError(
  () => verifyGuestBuildForImportWithToken(buildTokenA, "pharmacokinetics"),
  503,
  "verifyGuestBuildForImportWithToken without FINALS_GUEST_SIGNING_KEY",
);
await expectFinalsError(
  () => verifyGuestBuild(buildTokenA, "pharmacokinetics", initialSession),
  503,
  "verifyGuestBuild without FINALS_GUEST_SIGNING_KEY",
);
await expectFinalsError(
  () => signGuestExamArtifact(guestExamArtifact(artifactIdA, "pharmacokinetics", "Rotation Test Exam", sampleBuildState)),
  503,
  "signGuestExamArtifact without FINALS_GUEST_SIGNING_KEY",
);
await expectFinalsError(
  () => verifyGuestExamArtifact(artifactTokenA, "pharmacokinetics"),
  503,
  "verifyGuestExamArtifact without FINALS_GUEST_SIGNING_KEY",
);
await expectFinalsError(
  () =>
    claimGuestStep({
      sessionId: initialSession.id,
      buildId: buildA.id,
      stepId: crypto.randomUUID(),
      operation: "advance",
      continuation: buildTokenA,
    }),
  503,
  "claimGuestStep without FINALS_GUEST_SIGNING_KEY",
);
await expectFinalsError(
  () => rateLimitDigest("user", "user-1"),
  503,
  "rateLimitDigest without FINALS_RATE_LIMIT_KEY",
);
await expectFinalsError(
  () => rateLimitDigest("guest-report-ip", "203.0.113.10", true),
  503,
  "rateLimitDigest(allowGuestSigningKey=true) without dedicated keys",
);

const unavailableResponse = await guestAiGet(makeRequest(), {
  params: Promise.resolve({ course: "pharmacokinetics" }),
});
assert.equal(unavailableResponse.status, 200);
const unavailableBody = (await unavailableResponse.json()) as { available: boolean; generationReady: boolean };
assert.equal(unavailableBody.available, false, "GET guest-ai must report available: false without FINALS_GUEST_SIGNING_KEY");
assert.equal(unavailableBody.generationReady, false, "GET guest-ai must report generationReady: false without FINALS_GUEST_SIGNING_KEY");

// 3. Setting FINALS_GUEST_SIGNING_KEY_PREVIOUS without FINALS_GUEST_SIGNING_KEY must still fail closed with 503.
setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
  FINALS_GUEST_SIGNING_KEY_PREVIOUS: keyA,
});

await expectFinalsError(() => guestSession(makeRequest(cookieA)), 503, "guestSession with only previous key");
await expectFinalsError(() => readGuestSession(makeRequest(cookieA)), 503, "readGuestSession with only previous key");
await expectFinalsError(
  () => verifyGuestBuildForImportWithToken(buildTokenA, "pharmacokinetics"),
  503,
  "verifyGuestBuildForImportWithToken with only previous key",
);
await expectFinalsError(
  () => verifyGuestExamArtifact(artifactTokenA, "pharmacokinetics"),
  503,
  "verifyGuestExamArtifact with only previous key",
);
await expectFinalsError(
  () =>
    claimGuestStep({
      sessionId: initialSession.id,
      buildId: buildA.id,
      stepId: crypto.randomUUID(),
      operation: "advance",
      continuation: buildTokenA,
    }),
  503,
  "claimGuestStep with only previous key",
);
const previousOnlyResponse = await guestAiGet(makeRequest(), {
  params: Promise.resolve({ course: "pharmacokinetics" }),
});
assert.equal(previousOnlyResponse.status, 200);
const previousOnlyBody = (await previousOnlyResponse.json()) as { available: boolean };
assert.equal(previousOnlyBody.available, false, "GET guest-ai must report available: false with only previous key");

// 4. rateLimitDigest preserves allowGuestSigningKey for question-reports while rejecting default calls without FINALS_RATE_LIMIT_KEY.
setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
  FINALS_GUEST_SIGNING_KEY: keyA,
});

await expectFinalsError(
  () => rateLimitDigest("user", "user-1"),
  503,
  "rateLimitDigest(default) must not use FINALS_GUEST_SIGNING_KEY or OU_LITELLM_API_KEY",
);
const guestReportDigest = await rateLimitDigest("guest-report-ip", "203.0.113.10", true);
assert.match(guestReportDigest, /^[0-9a-f]{64}$/, "allowGuestSigningKey=true must hash with FINALS_GUEST_SIGNING_KEY");

const availableResponse = await guestAiGet(makeRequest(), {
  params: Promise.resolve({ course: "pharmacokinetics" }),
});
assert.equal(availableResponse.status, 200);
const availableBody = (await availableResponse.json()) as { available: boolean; generationReady: boolean };
assert.equal(availableBody.available, true, "GET guest-ai must report available: true when FINALS_GUEST_SIGNING_KEY is set");
assert.equal(availableBody.generationReady, true, "GET guest-ai must report generationReady: true when FINALS_GUEST_SIGNING_KEY is set");

// 5. Zero-downtime rotation: primary=keyB, previous=keyA.
setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
  FINALS_GUEST_SIGNING_KEY: keyB,
  FINALS_GUEST_SIGNING_KEY_PREVIOUS: keyA,
  FINALS_RATE_LIMIT_KEY: rateLimitKey,
});

const readRotatedSession = await readGuestSession(makeRequest(cookieA));
assert.ok(readRotatedSession, "readGuestSession must accept keyA cookie during rotation");
assert.equal(readRotatedSession.id, initialSession.id, "rotation must preserve guest session id");

const refreshedSession = await guestSession(makeRequest(cookieA));
assert.equal(refreshedSession.id, initialSession.id, "guestSession must preserve guest session id during rotation");
const cookieB = cookiePair(refreshedSession.setCookie);
assert.notEqual(cookieB, cookieA, "guestSession must re-sign cookie with primary keyB");

const verifiedBuildA = await verifyGuestBuild(buildTokenA, "pharmacokinetics", refreshedSession);
assert.equal(verifiedBuildA.id, buildA.id, "verifyGuestBuild must accept keyA continuation during rotation");
const { build: verifiedImportA } = await verifyGuestBuildForImportWithToken(buildTokenA, "pharmacokinetics");
assert.equal(verifiedImportA.id, buildA.id, "verifyGuestBuildForImportWithToken must accept keyA continuation during rotation");
const buildTokenB = await signGuestBuild(buildA);
assert.notEqual(buildTokenB, buildTokenA, "signGuestBuild must sign with primary keyB");

const verifiedArtifactA = await verifyGuestExamArtifact(artifactTokenA, "pharmacokinetics");
assert.equal(verifiedArtifactA.id, artifactIdA, "verifyGuestExamArtifact must accept keyA artifact during rotation");
const artifactIdB = crypto.randomUUID();
const artifactTokenB = await signGuestExamArtifact(
  guestExamArtifact(artifactIdB, "pharmacokinetics", "Rotation Test Exam B", sampleBuildState),
);

// 6. Rotation complete: primary=keyB, previous unset.
setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
  FINALS_GUEST_SIGNING_KEY: keyB,
  FINALS_RATE_LIMIT_KEY: rateLimitKey,
});

const readNewSession = await readGuestSession(makeRequest(cookieB));
assert.ok(readNewSession, "re-signed keyB cookie must verify after removing previous key");
assert.equal(readNewSession.id, initialSession.id);
assert.equal(await readGuestSession(makeRequest(cookieA)), null, "old keyA cookie must be rejected after removing previous key");

const verifiedBuildB = await verifyGuestBuild(buildTokenB, "pharmacokinetics", readNewSession);
assert.equal(verifiedBuildB.id, buildA.id, "keyB build continuation must verify after removing previous key");
await expectFinalsError(
  () => verifyGuestBuildForImportWithToken(buildTokenA, "pharmacokinetics"),
  403,
  "old keyA build continuation must be rejected after removing previous key",
);

const verifiedArtifactB = await verifyGuestExamArtifact(artifactTokenB, "pharmacokinetics");
assert.equal(verifiedArtifactB.id, artifactIdB, "keyB exam artifact must verify after removing previous key");
await expectFinalsError(
  () => verifyGuestExamArtifact(artifactTokenA, "pharmacokinetics"),
  403,
  "old keyA exam artifact must be rejected after removing previous key",
);

const rateDigest = await rateLimitDigest("user", "user-1");
assert.match(rateDigest, /^[0-9a-f]{64}$/, "rateLimitDigest must succeed when FINALS_RATE_LIMIT_KEY is set");

// 7. First-rollout migration grace: legacy OU_LITELLM_API_KEY-derived tokens/cookies are accepted
//    when PREVIOUS is set to the prior effective key, then rejected once PREVIOUS is removed.
const legacyNonce = "L".repeat(43);
const legacyIssued = String(Date.now());
const legacySessionBody = `p2-finals-guest-session-v2:${legacyIssued}.${legacyNonce}`;
const legacyCookieSig = Buffer.from(await legacyMac("guest-session-v2", legacySessionBody, litellmKey)).toString("base64url");
const legacyCookie = `p2_finals_guest=v2.${legacyIssued}.${legacyNonce}.${legacyCookieSig}`;
const legacySession = { id: legacyNonce, expiresAt: Date.now() + 60_000 };
const legacyBuild = {
  version: 1 as const,
  id: crypto.randomUUID(),
  course: "pharmacokinetics",
  session: legacyNonce,
  expiresAt: Date.now() + 60_000,
  title: "Legacy OU Key Build",
  state: sampleBuildState,
};
const legacyBuildToken = await legacyPayloadToken("guest-continuation-v1", legacyBuild, litellmKey);
const legacyArtifactId = crypto.randomUUID();
const legacyArtifactToken = await legacyPayloadToken(
  "guest-durable-exam-artifact-v1",
  guestExamArtifact(legacyArtifactId, "pharmacokinetics", "Legacy OU Key Exam", sampleBuildState),
  litellmKey,
);

setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
  FINALS_GUEST_SIGNING_KEY: keyB,
  FINALS_GUEST_SIGNING_KEY_PREVIOUS: litellmKey,
  FINALS_RATE_LIMIT_KEY: rateLimitKey,
});
const readLegacySession = await readGuestSession(makeRequest(legacyCookie));
assert.ok(readLegacySession, "legacy OU_LITELLM_API_KEY cookie accepted when PREVIOUS holds prior effective key");
assert.equal(readLegacySession.id, legacyNonce);
const verifiedLegacyBuild = await verifyGuestBuild(legacyBuildToken, "pharmacokinetics", legacySession);
assert.equal(verifiedLegacyBuild.id, legacyBuild.id, "legacy OU_LITELLM_API_KEY continuation accepted during migration grace");
const verifiedLegacyArtifact = await verifyGuestExamArtifact(legacyArtifactToken, "pharmacokinetics");
assert.equal(verifiedLegacyArtifact.id, legacyArtifactId, "legacy OU_LITELLM_API_KEY artifact accepted during migration grace");

setEnv({
  OU_LITELLM_API_KEY: litellmKey,
  FINALS_LIVE_AI: "true",
  FINALS_GUEST_SIGNING_KEY: keyB,
  FINALS_RATE_LIMIT_KEY: rateLimitKey,
});
assert.equal(await readGuestSession(makeRequest(legacyCookie)), null, "legacy cookie rejected after migration grace ends");
await expectFinalsError(
  () => verifyGuestBuildForImportWithToken(legacyBuildToken, "pharmacokinetics"),
  403,
  "legacy continuation rejected after migration grace ends",
);
await expectFinalsError(
  () => verifyGuestExamArtifact(legacyArtifactToken, "pharmacokinetics"),
  403,
  "legacy artifact rejected after migration grace ends",
);

console.log("HMAC secret fail-closed and zero-downtime key rotation checks passed.");
