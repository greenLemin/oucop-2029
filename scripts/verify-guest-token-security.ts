import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const stubEnv = {
  FINALS_GUEST_SIGNING_KEY: "test-guest-token-security-signing-key",
};

const globalState = globalThis as unknown as {
  __verifyGuestTokenSecurityEnv?: typeof stubEnv;
};
globalState.__verifyGuestTokenSecurityEnv = stubEnv;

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
        source: "export const env = globalThis.__verifyGuestTokenSecurityEnv;",
      };
    }
    if (url.endsWith("/db/index.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source: "export const study = null; export function database() { throw new Error('unused'); }",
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
  guestSession,
  readGuestSession,
  signGuestBuild,
  signGuestExamArtifact,
  verifyGuestBuild,
  verifyGuestBuildForImportWithToken,
  verifyGuestBuildWithToken,
  verifyGuestExamArtifact,
  verifyGuestExamArtifactWithToken,
} = await import("../lib/finals/guest-ai");

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function flipTrailingBase64urlBit(encoded: string): string {
  const remainder = encoded.length % 4;
  assert.ok(remainder === 2 || remainder === 3, `expected non-zero trailing bits, got length % 4 === ${remainder}`);
  const lastIndex = B64URL.indexOf(encoded[encoded.length - 1]);
  assert.ok(lastIndex >= 0);
  // For remainder 3 (18 bits for 2 bytes = 16 bits), bit 0 and bit 1 are unused.
  // For remainder 2 (12 bits for 1 byte = 8 bits), bits 0..3 are unused.
  const mutatedIndex = lastIndex ^ 1;
  const mutated = encoded.slice(0, -1) + B64URL[mutatedIndex];
  assert.notEqual(mutated, encoded);
  return mutated;
}

async function expectFinalsErrorStatus(promise: Promise<unknown>, expectedStatus: number, label: string) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `${label}: expected rejection`);
  assert.ok(isFinalsError(caught), `${label}: expected FinalsError, got ${String(caught)}`);
  assert.equal(caught.status, expectedStatus, `${label}: expected HTTP ${expectedStatus}, got ${caught.status} (${caught.message})`);
}

async function sha256Hex(value: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function stableUuid(bytes: Uint8Array) {
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function draftId(userId: string, continuation: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(userId + "\0guest-ai-draft-v1\0" + continuation)));
  return stableUuid(digest);
}

async function importId(userId: string, token: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(userId + "\0exam\0" + token)));
  return stableUuid(digest);
}

// 1. Valid build & artifact sign/verify round-trips return exact canonicalToken.
const session = { id: "A".repeat(43), expiresAt: Date.now() + 60_000 };
const buildPayload = {
  version: 1 as const,
  id: crypto.randomUUID(),
  course: "pharmacokinetics",
  session: session.id,
  expiresAt: Date.now() + 3_600_000,
  title: "PK Canonical Check",
  state: {
    settings: {
      difficulty: "mixed" as const,
      grounded: true as const,
      total: 1,
      multipleChoice: 1,
      calculations: 0,
      mode: "exam" as const,
      focus: { kind: "all" as const },
    },
    questions: [],
    stalls: 0,
    issue: null,
  },
};

// Adjust title length if needed so bodyBytes.length % 3 !== 0 (ensuring we can test body trailing-bit malleability).
let buildToken = await signGuestBuild(buildPayload);
if (buildToken.split(".")[0].length % 4 === 0) {
  buildPayload.title += "!";
  buildToken = await signGuestBuild(buildPayload);
}
assert.notEqual(buildToken.split(".")[0].length % 4, 0, "build body has trailing base64url bits for testing");

const verifiedBuild = await verifyGuestBuildWithToken(buildToken, "pharmacokinetics", session);
assert.equal(verifiedBuild.canonicalToken, buildToken, "verified build canonicalToken matches signed token");
assert.equal(verifiedBuild.build.id, buildPayload.id);
assert.equal((await verifyGuestBuild(buildToken, "pharmacokinetics", session)).id, buildPayload.id);

const verifiedForImport = await verifyGuestBuildForImportWithToken(buildToken, "pharmacokinetics");
assert.equal(verifiedForImport.canonicalToken, buildToken, "import verification canonicalToken matches signed token");

const artifactPayload = {
  version: 1 as const,
  kind: "p2-finals-guest-exam" as const,
  id: crypto.randomUUID(),
  course: "pharmacokinetics",
  createdAt: Date.now(),
  title: "PK Artifact Check",
  settings: {
    difficulty: "mixed" as const,
    grounded: true as const,
    total: 1,
    multipleChoice: 1,
    calculations: 0,
    mode: "exam" as const,
    focus: { kind: "all" as const },
  },
  questions: [
    {
      id: "q-1",
      number: 1,
      stem: "Which parameter determines steady-state concentration?",
      options: [
        "A. Clearance",
        "B. Volume",
        "C. Half-life",
        "D. Absorption",
      ],
      answer: "A" as const,
      rationale: "Steady-state concentration depends on dosing rate and clearance.",
      objectiveIds: ["L1-LO1"],
      sources: [],
      provenance: "general-knowledge" as const,
    },
  ],
};

let artifactToken = await signGuestExamArtifact(artifactPayload);
if (artifactToken.split(".")[0].length % 4 === 0) {
  artifactPayload.title += "!";
  artifactToken = await signGuestExamArtifact(artifactPayload);
}
assert.notEqual(artifactToken.split(".")[0].length % 4, 0, "artifact body has trailing base64url bits for testing");

const verifiedArtifact = await verifyGuestExamArtifactWithToken(artifactToken, "pharmacokinetics");
assert.equal(verifiedArtifact.canonicalToken, artifactToken, "verified artifact canonicalToken matches signed token");
assert.equal(verifiedArtifact.artifact.id, artifactPayload.id);
assert.equal((await verifyGuestExamArtifact(artifactToken, "pharmacokinetics")).id, artifactPayload.id);

// 1b. Legacy DB-ID compatibility: server-issued tokens are already canonical, so raw-token hashes from before this change match.
const legacyUserId = "legacy-user-0001";
assert.equal(verifiedForImport.canonicalToken, buildToken, "server-issued build token canonicalizes to itself");
assert.equal(
  await draftId(legacyUserId, buildToken),
  await draftId(legacyUserId, verifiedForImport.canonicalToken),
  "existing guest draftId hash is unchanged for server-issued build tokens",
);
assert.equal(verifiedArtifact.canonicalToken, artifactToken, "server-issued artifact token canonicalizes to itself");
assert.equal(
  await importId(legacyUserId, artifactToken),
  await importId(legacyUserId, verifiedArtifact.canonicalToken),
  "existing guest exam importId hash is unchanged for server-issued artifact tokens",
);

// 2. Pre-MAC DoS: depth-12000 nested JSON with invalid signature fails with HTTP 403 (not RangeError).
const deepJson = "[".repeat(12_000) + "]".repeat(12_000);
const deepBody = Buffer.from(deepJson, "utf8").toString("base64url");
const fakeSig = Buffer.alloc(32, 0xaa).toString("base64url");
const deepToken = `${deepBody}.${fakeSig}`;

await expectFinalsErrorStatus(
  verifyGuestBuildForImportWithToken(deepToken, "pharmacokinetics"),
  403,
  "depth-12000 nested JSON build token rejected before JSON.parse",
);
await expectFinalsErrorStatus(
  verifyGuestExamArtifactWithToken(deepToken, "pharmacokinetics"),
  403,
  "depth-12000 nested JSON artifact token rejected before JSON.parse",
);

// 3. Oversized decoded bodies (> maxBytes, while token.length <= maxBytes * 2) return HTTP 413 before MAC/JSON.
const oversizedBuildBody = Buffer.alloc(900_001, 0x41).toString("base64url");
const oversizedBuildToken = `${oversizedBuildBody}.${fakeSig}`;
assert.ok(oversizedBuildToken.length <= 900_000 * 2, "raw build token length stays under 2x limit to test decoded byte cap");
await expectFinalsErrorStatus(
  verifyGuestBuildForImportWithToken(oversizedBuildToken, "pharmacokinetics"),
  413,
  "oversized decoded build body rejected with 413",
);

const oversizedArtifactBody = Buffer.alloc(1_000_001, 0x41).toString("base64url");
const oversizedArtifactToken = `${oversizedArtifactBody}.${fakeSig}`;
assert.ok(oversizedArtifactToken.length <= 1_000_000 * 2, "raw artifact token length stays under 2x limit to test decoded byte cap");
await expectFinalsErrorStatus(
  verifyGuestExamArtifactWithToken(oversizedArtifactToken, "pharmacokinetics"),
  413,
  "oversized decoded artifact body rejected with 413",
);

// 4. Malformed base64url lengths (length % 4 === 1) and dot framing return HTTP 400.
await expectFinalsErrorStatus(
  verifyGuestBuildForImportWithToken(`A.${fakeSig}`, "pharmacokinetics"),
  400,
  "malformed base64url body length % 4 === 1 rejected with 400",
);
await expectFinalsErrorStatus(
  verifyGuestBuildForImportWithToken(`${buildToken.split(".")[0]}.AAAAA`, "pharmacokinetics"),
  400,
  "malformed base64url signature length % 4 === 1 rejected with 400",
);
await expectFinalsErrorStatus(
  verifyGuestBuildForImportWithToken("no-dot-token", "pharmacokinetics"),
  400,
  "missing dot separator rejected with 400",
);

// 4b. Signature length is bounded to 43 base64url chars / 32 bytes before decode and WebCrypto verify.
const oversizedSignature = "A".repeat(1_000_000);
const oversizedBuildSignatureToken = `${buildToken.split(".")[0]}.${oversizedSignature}`;
assert.ok(oversizedBuildSignatureToken.length <= 900_000 * 2, "oversized build signature stays under 2x token limit");
await expectFinalsErrorStatus(
  verifyGuestBuildForImportWithToken(oversizedBuildSignatureToken, "pharmacokinetics"),
  400,
  "oversized build signature rejected with 400 before decode",
);
const oversizedArtifactSignatureToken = `${artifactToken.split(".")[0]}.${oversizedSignature}`;
assert.ok(oversizedArtifactSignatureToken.length <= 1_000_000 * 2, "oversized artifact signature stays under 2x token limit");
await expectFinalsErrorStatus(
  verifyGuestExamArtifactWithToken(oversizedArtifactSignatureToken, "pharmacokinetics"),
  400,
  "oversized artifact signature rejected with 400 before decode",
);
for (const badLength of [42, 44]) {
  await expectFinalsErrorStatus(
    verifyGuestBuildForImportWithToken(`${buildToken.split(".")[0]}.${"A".repeat(badLength)}`, "pharmacokinetics"),
    400,
    `signature length ${badLength} rejected with 400`,
  );
}
await expectFinalsErrorStatus(
  verifyGuestBuildForImportWithToken(`${buildToken.split(".")[0]}.${"A".repeat(43)}`, "pharmacokinetics"),
  403,
  "well-formed wrong 32-byte signature rejected with 403",
);

// 5. Wire malleability variants on signed build and artifact fail verification and cannot yield distinct IDs.
function makeMalleableVariants(signedToken: string) {
  const [bodyB64, sigB64] = signedToken.split(".");
  const canonicalJson = Buffer.from(bodyB64, "base64url").toString("utf8");
  const parsed = JSON.parse(canonicalJson) as Record<string, unknown>;

  // (a) Whitespace edit
  const whitespaceJson = canonicalJson.replace(":", ": ");
  assert.notEqual(whitespaceJson, canonicalJson);
  const whitespaceToken = `${Buffer.from(whitespaceJson, "utf8").toString("base64url")}.${sigB64}`;

  // (b) Reordered object keys (reverse top-level key order)
  const reorderedObj: Record<string, unknown> = {};
  for (const key of Object.keys(parsed).reverse()) {
    reorderedObj[key] = parsed[key];
  }
  const reorderedJson = JSON.stringify(reorderedObj);
  assert.notEqual(reorderedJson, canonicalJson);
  const reorderedToken = `${Buffer.from(reorderedJson, "utf8").toString("base64url")}.${sigB64}`;

  // (c) Unicode escape in a string value
  const unicodeJson = canonicalJson.replace("PK", "\\u0050K");
  assert.notEqual(unicodeJson, canonicalJson);
  const unicodeToken = `${Buffer.from(unicodeJson, "utf8").toString("base64url")}.${sigB64}`;

  // (d) Non-canonical base64url trailing bits on body
  const nonCanonicalBodyToken = `${flipTrailingBase64urlBit(bodyB64)}.${sigB64}`;

  // (e) Non-canonical base64url trailing bits on signature
  const nonCanonicalSigToken = `${bodyB64}.${flipTrailingBase64urlBit(sigB64)}`;

  return [
    { name: "whitespace edit", token: whitespaceToken, expectedStatus: 403 },
    { name: "reordered keys", token: reorderedToken, expectedStatus: 403 },
    { name: "unicode escape", token: unicodeToken, expectedStatus: 403 },
    { name: "non-canonical body trailing bits", token: nonCanonicalBodyToken, expectedStatus: 400 },
    { name: "non-canonical signature trailing bits", token: nonCanonicalSigToken, expectedStatus: 400 },
  ];
}

const buildIds = new Set<string>([await sha256Hex(verifiedForImport.canonicalToken)]);
for (const variant of makeMalleableVariants(buildToken)) {
  await expectFinalsErrorStatus(
    verifyGuestBuildForImportWithToken(variant.token, "pharmacokinetics"),
    variant.expectedStatus,
    `build ${variant.name}`,
  );
  await expectFinalsErrorStatus(
    verifyGuestBuildWithToken(variant.token, "pharmacokinetics", session),
    variant.expectedStatus,
    `session build ${variant.name}`,
  );
}
assert.equal(buildIds.size, 1, "only the single canonical build token verifies and yields an import ID");

const artifactIds = new Set<string>([await sha256Hex(verifiedArtifact.canonicalToken)]);
for (const variant of makeMalleableVariants(artifactToken)) {
  await expectFinalsErrorStatus(
    verifyGuestExamArtifactWithToken(variant.token, "pharmacokinetics"),
    variant.expectedStatus,
    `artifact ${variant.name}`,
  );
}
assert.equal(artifactIds.size, 1, "only the single canonical artifact token verifies and yields an import ID");

// 6. Session cookie non-canonical signature trailing bits are also rejected.
const minted = await guestSession(new Request("https://example.com/api/finals/pharmacokinetics/guest-ai"));
assert.ok(minted.setCookie, "guestSession sets cookie");
const cookiePair = minted.setCookie.split(";")[0];
const validSession = await readGuestSession(new Request("https://example.com/api/finals/pharmacokinetics/guest-ai", {
  headers: { Cookie: cookiePair },
}));
assert.equal(validSession?.id, minted.id, "valid guest session cookie verifies");

const cookieParts = cookiePair.slice("p2_finals_guest=".length).split(".");
const oversizedCookie = `p2_finals_guest=${cookieParts.slice(0, 3).join(".")}.${"A".repeat(100_000)}`;
const oversizedCookieSession = await readGuestSession(new Request("https://example.com/api/finals/pharmacokinetics/guest-ai", {
  headers: { Cookie: oversizedCookie },
}));
assert.equal(oversizedCookieSession, null, "oversized session cookie signature rejected before decode");
cookieParts[3] = flipTrailingBase64urlBit(cookieParts[3]);
const nonCanonicalCookie = `p2_finals_guest=${cookieParts.join(".")}`;
const invalidSession = await readGuestSession(new Request("https://example.com/api/finals/pharmacokinetics/guest-ai", {
  headers: { Cookie: nonCanonicalCookie },
}));
assert.equal(invalidSession, null, "non-canonical base64url trailing bits in session cookie signature are rejected");

const v1Issued = String(Date.now() - 60_000);
const v1Nonce = minted.id;
const v1Digest = await crypto.subtle.digest(
  "SHA-256",
  new TextEncoder().encode(`P2 Finals HMAC v1\0guest-session-v1\0${stubEnv.FINALS_GUEST_SIGNING_KEY}`),
);
const v1Key = await crypto.subtle.importKey("raw", v1Digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const v1Sig = Buffer.from(
  await crypto.subtle.sign("HMAC", v1Key, new TextEncoder().encode(`p2-finals-guest-session-v1:${v1Issued}.${v1Nonce}`)),
).toString("base64url");
const v1Cookie = `p2_finals_guest=${v1Issued}.${v1Nonce}.${v1Sig}`;
const v1Session = await readGuestSession(new Request("https://example.com/api/finals/pharmacokinetics/guest-ai", {
  headers: { Cookie: v1Cookie },
}));
assert.equal(v1Session, null, "obsolete 3-part v1 session cookie is rejected");

console.log("Guest token wire-HMAC, pre-MAC DoS, and canonical base64url checks passed.");
