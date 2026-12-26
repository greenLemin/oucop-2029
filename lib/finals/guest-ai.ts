import { assertSameOrigin, config, FinalsError, isFinalsError } from "./db";
import type { BuildState } from "./custom-store";
import type { CustomSettings } from "./custom-types";
import type { Question } from "./types";

export const GUEST_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const LEGACY_GUEST_TTL_MS = 24 * 60 * 60 * 1000;
const cookieName = "p2_finals_guest";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const keyCache = new Map<string, Promise<CryptoKey>>();
const SIGNATURE_BYTES = 32;
const SIGNATURE_B64URL_LENGTH = 43;

export type GuestSession = { id: string; expiresAt: number; setCookie?: string };
export type GuestBuild = {
  version: 1;
  id: string;
  course: string;
  session: string;
  expiresAt: number;
  title: string;
  state: BuildState;
};
export type GuestExamArtifact = {
  version: 1;
  kind: "p2-finals-guest-exam";
  id: string;
  course: string;
  createdAt: number;
  title: string;
  settings: CustomSettings;
  questions: Question[];
};

function base64url(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64url(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1)
    throw new FinalsError("This guest continuation is invalid: base64url", 400);
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (base64url(bytes) !== value)
    throw new FinalsError("This guest continuation is invalid: base64url", 400);
  return bytes;
}

function signatureBytes(signature: string) {
  if (signature.length !== SIGNATURE_B64URL_LENGTH)
    throw new FinalsError("This guest data is invalid.", 400);
  const bytes = fromBase64url(signature);
  if (bytes.byteLength !== SIGNATURE_BYTES)
    throw new FinalsError("This guest data is invalid.", 400);
  return bytes;
}

function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).filter((key) => record[key] !== undefined).sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
  }
  throw new FinalsError("This guest continuation is invalid: canonical", 400);
}

function deriveKey(slot: "primary" | "previous", domain: string, secret: string) {
  const cacheKey = `${slot}\0${domain}\0${secret}`;
  const existing = keyCache.get(cacheKey);
  if (existing) return existing;
  const pending = crypto.subtle.digest("SHA-256", encoder.encode("P2 Finals HMAC v1\0" + domain + "\0" + secret))
    .then((digest) => crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  keyCache.set(cacheKey, pending);
  return pending;
}

function key(domain: string) {
  const secret = config.FINALS_GUEST_SIGNING_KEY?.trim();
  if (!secret) throw new FinalsError("Anonymous AI is temporarily unavailable.", 503);
  return deriveKey("primary", domain, secret);
}

function previousKey(domain: string) {
  const primary = config.FINALS_GUEST_SIGNING_KEY?.trim();
  const previous = config.FINALS_GUEST_SIGNING_KEY_PREVIOUS?.trim();
  if (!previous || previous === primary) return null;
  return deriveKey("previous", domain, previous);
}

async function mac(domain: string, value: string) {
  return new Uint8Array(await crypto.subtle.sign("HMAC", await key(domain), encoder.encode(value)));
}

async function verifyWithKey(hmacKey: CryptoKey, value: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>) {
  try {
    return await crypto.subtle.verify("HMAC", hmacKey, signature, value);
  } catch {
    return false;
  }
}

// Shared raw-byte verifier: tries the primary signing key first, then the previous key during rotation.
async function verifyMac(domain: string, value: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>) {
  const primaryKey = await key(domain);
  if (await verifyWithKey(primaryKey, value, signature)) return true;
  const rotatedKey = await previousKey(domain);
  return rotatedKey ? verifyWithKey(rotatedKey, value, signature) : false;
}

async function verified(domain: string, value: string, signature: string) {
  let parsedSignature: Uint8Array<ArrayBuffer>;
  try {
    parsedSignature = signatureBytes(signature);
  } catch {
    return false;
  }
  return verifyMac(domain, encoder.encode(value), parsedSignature);
}

function cookie(request: Request) {
  const all = request.headers.get("Cookie") ?? "";
  const found = all.split(";").map((part) => part.trim()).find((part) => part.startsWith(cookieName + "="));
  return found?.slice(cookieName.length + 1);
}

export async function readGuestSession(request: Request): Promise<GuestSession | null> {
  const value = cookie(request);
  if (!value) return null;
  const parts = value.split(".");
  const modern = parts[0] === "v2";
  const [issued, nonce, signature, extra] = modern ? parts.slice(1) : parts;
  const issuedAt = Number(issued);
  const now = Date.now();
  const domain = modern ? "guest-session-v2" : "guest-session-v1";
  const body = `p2-finals-guest-session-${modern ? "v2" : "v1"}:${issued}.${nonce}`;
  const ttl = modern ? GUEST_TTL_MS : LEGACY_GUEST_TTL_MS;
  const valid = !extra && Number.isSafeInteger(issuedAt) && issuedAt <= now + 60_000 && now < issuedAt + ttl &&
    /^[A-Za-z0-9_-]{43}$/.test(nonce ?? "") && await verified(domain, body, signature ?? "");
  return valid ? { id: nonce!, expiresAt: issuedAt + ttl } : null;
}

export async function guestSession(request: Request): Promise<GuestSession> {
  const existing = await readGuestSession(request);
  const now = Date.now();
  const id = existing ? existing.id : base64url(crypto.getRandomValues(new Uint8Array(32)));
  const freshIssued = String(now);
  const freshBody = `p2-finals-guest-session-v2:${freshIssued}.${id}`;
  const freshSignature = base64url(await mac("guest-session-v2", freshBody));
  return { id, expiresAt: now + GUEST_TTL_MS,
    setCookie: `${cookieName}=v2.${freshIssued}.${id}.${freshSignature}; Path=/api/finals/; Max-Age=${GUEST_TTL_MS / 1000}; HttpOnly; Secure; SameSite=Strict` };
}

export function requireGuestSameOrigin(request: Request) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    assertSameOrigin(request);
    return;
  }
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if ((origin !== null && origin !== url.origin) || fetchSite === "cross-site")
    throw new FinalsError("Open this action from P2 Finals Launcher.", 403);
}

function safeParseJson(bytes: Uint8Array) {
  try { return JSON.parse(decoder.decode(bytes)) as Record<string, unknown>; }
  catch { throw new FinalsError("This guest continuation is invalid.", 400); }
}

async function signPayload<T extends object>(domain: string, payload: T, maxBytes: number) {
  const text = canonical(payload);
  if (encoder.encode(text).byteLength > maxBytes) throw new FinalsError("This guest data is too large to sign.", 413);
  const signature = base64url(await mac(domain, text));
  return base64url(encoder.encode(text)) + "." + signature;
}

type VerifiedPayload<T extends object> = {
  payload: T;
  canonicalToken: string;
};

async function verifyPayload<T extends object>(domain: string, token: string, maxBytes: number): Promise<VerifiedPayload<T>> {
  if (token.length > maxBytes * 2)
    throw new FinalsError("This guest data is too large.", 413);
  const parts = token.split(".");
  if (parts.length !== 2)
    throw new FinalsError("This guest data is invalid.", 400);
  const [body, signature] = parts;
  const parsedSignature = signatureBytes(signature);
  const bodyBytes = fromBase64url(body);
  if (bodyBytes.byteLength > maxBytes)
    throw new FinalsError("This guest data is too large.", 413);
  if (!await verifyMac(domain, bodyBytes, parsedSignature))
    throw new FinalsError("This guest data could not be verified.", 403);
  let parsed: Record<string, unknown>;
  try { parsed = safeParseJson(bodyBytes); }
  catch (error) {
    if (isFinalsError(error)) throw error;
    throw new FinalsError("This guest data is invalid.", 400);
  }
  return {
    payload: parsed as T,
    canonicalToken: `${base64url(bodyBytes)}.${base64url(parsedSignature)}`,
  };
}

export function guestQuotaId(session: GuestSession) {
  return "p2guest:v1:" + session.id;
}

export async function signGuestBuild(build: GuestBuild) {
  return signPayload("guest-continuation-v1", build, 900_000);
}

export async function verifyGuestBuildForImportWithToken(token: string, course: string) {
  const { payload: build, canonicalToken } = await verifyPayload<GuestBuild>("guest-continuation-v1", token, 900_000);
  if (build.version !== 1 || build.course !== course || Date.now() >= build.expiresAt ||
    !build.state || typeof build.title !== "string")
    throw new FinalsError("This guest draft expired or is invalid.", 403);
  return { build, canonicalToken };
}

export async function verifyGuestBuildForImport(token: string, course: string) {
  return (await verifyGuestBuildForImportWithToken(token, course)).build;
}

export async function verifyGuestBuildWithToken(token: string, course: string, session: GuestSession) {
  const verifiedBuild = await verifyGuestBuildForImportWithToken(token, course);
  if (verifiedBuild.build.session !== session.id)
    throw new FinalsError("This guest draft belongs to another session.", 403);
  return verifiedBuild;
}

export async function verifyGuestBuild(token: string, course: string, session: GuestSession) {
  return (await verifyGuestBuildWithToken(token, course, session)).build;
}

export async function signGuestExamArtifact(artifact: GuestExamArtifact) {
  return signPayload("guest-durable-exam-artifact-v1", artifact, 1_000_000);
}

export async function verifyGuestExamArtifactWithToken(token: string, course?: string) {
  const { payload: artifact, canonicalToken } = await verifyPayload<GuestExamArtifact>("guest-durable-exam-artifact-v1", token, 1_000_000);
  const calculations = artifact.questions?.filter((question) => question.fields?.length).length ?? -1;
  const multipleChoice = artifact.questions ? artifact.questions.length - calculations : -1;
  if (artifact.version !== 1 || artifact.kind !== "p2-finals-guest-exam" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(artifact.id) ||
    (course && artifact.course !== course) || !Array.isArray(artifact.questions) ||
    artifact.questions.length !== artifact.settings?.total ||
    artifact.settings.multipleChoice + artifact.settings.calculations !== artifact.questions.length ||
    multipleChoice !== artifact.settings.multipleChoice ||
    calculations !== artifact.settings.calculations ||
    new Set(artifact.questions.map(({ id }) => id)).size !== artifact.questions.length ||
    artifact.questions.some((question) =>
      (question.provenance === "general-knowledge" && question.sources.length !== 0) ||
      (question.provenance === "course-evidence" && question.sources.length === 0) ||
      (question.provenance !== undefined && question.provenance !== "general-knowledge" && question.provenance !== "course-evidence")) ||
    !artifact.title || artifact.title.length > 80)
    throw new FinalsError("This guest exam artifact is invalid.", 400);
  return { artifact, canonicalToken };
}

export async function verifyGuestExamArtifact(token: string, course?: string) {
  return (await verifyGuestExamArtifactWithToken(token, course)).artifact;
}

export function guestExamArtifact(id: string, course: string, title: string, state: BuildState): GuestExamArtifact {
  if (state.questions.length !== state.settings.total)
    throw new FinalsError("Finish building this exam before saving it.", 409);
  return { version: 1, kind: "p2-finals-guest-exam", id, course, createdAt: Date.now(), title,
    settings: state.settings, questions: state.questions };
}
