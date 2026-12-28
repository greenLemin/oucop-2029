import { DEFAULT_EMBEDDING_MODEL } from "@/lib/finals/corpus";
import { config, db, FinalsError } from "@/lib/finals/db";
import { configuredProfiles, type MediaKind } from "./provider";
import { probeEmbedding, probeModel } from "./probe";

type VerifiedModel = {
  efforts: string[];
  media: MediaKind[];
  usage: boolean;
  reason?: string;
};
export type VerifiedEmbedding = {
  alias?: string;
  media: MediaKind[];
  reason?: string;
};
type Scope = { key: string; fingerprint: string };
type CapabilityRow = {
  key: string;
  fingerprint: string;
  payload: string;
};
const embeddingKey = "embeddings";
const capabilityCacheTtlMs = 60_000;

type ChatConfigurationResult = {
  models: {
    readonly key: string;
    readonly alias: string;
    readonly label: string;
    readonly context: number;
    readonly efforts: string[];
    readonly defaultEffort: string;
    readonly status: "verified" | "unavailable" | "unverified";
    readonly reason: string | undefined;
    readonly media: MediaKind[];
    readonly includeUsage: boolean;
  }[];
  embedding: VerifiedEmbedding | undefined;
  key: string;
};

let capabilityCache:
  | { cacheKey: string; expiresAt: number; value: ChatConfigurationResult }
  | undefined;

export function clearCapabilityCache() {
  capabilityCache = undefined;
}

function cloneConfiguration(
  value: ChatConfigurationResult,
): ChatConfigurationResult {
  return {
    models: value.models.map((model) => ({
      ...model,
      efforts: [...model.efforts],
      media: [...model.media],
    })),
    embedding: value.embedding
      ? { ...value.embedding, media: [...value.embedding.media] }
      : undefined,
    key: value.key,
  };
}

export function embeddingAliases() {
  const corpusDefault =
    config.FINALS_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
  return [
    ...new Set([
      config.FINALS_CHAT_EMBEDDING_MODEL?.trim() || corpusDefault,
      config.FINALS_CHAT_EMBEDDING_FALLBACK?.trim() || corpusDefault,
    ]),
  ];
}

async function fingerprint(parts: string[]) {
  const data = new TextEncoder().encode(
    JSON.stringify([config.OU_LITELLM_API_KEY?.trim(), ...parts]),
  );
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function lookupAll(scopes: Scope[]) {
  if (!scopes.length) return new Map<string, unknown>();
  const placeholders = scopes.map(() => "?").join(",");
  const { results } = await db()
    .prepare(
      `SELECT key,fingerprint,payload FROM chat_capabilities WHERE key IN (${placeholders})`,
    )
    .bind(...scopes.map((scope) => scope.key))
    .all<CapabilityRow>();
  const expected = new Map(scopes.map((scope) => [scope.key, scope.fingerprint]));
  const matched = new Map<string, unknown>();
  for (const row of results) {
    if (expected.get(row.key) !== row.fingerprint || !row.payload) continue;
    try {
      matched.set(row.key, JSON.parse(row.payload));
    } catch {
      /* ignore malformed payload */
    }
  }
  return matched;
}

export async function chatConfiguration(): Promise<ChatConfigurationResult> {
  const key = config.OU_LITELLM_API_KEY?.trim() ?? "";
  const profiles = configuredProfiles(config.FINALS_CHAT_MODEL_ALIASES);
  const aliases = embeddingAliases();
  const digests = await Promise.all([
    ...profiles.map((profile) => fingerprint([profile.alias])),
    fingerprint(aliases),
  ]);
  const scopes: Scope[] = [
    ...profiles.map((profile, index) => ({
      key: profile.key,
      fingerprint: digests[index],
    })),
    { key: embeddingKey, fingerprint: digests[profiles.length] },
  ];
  const cacheKey = JSON.stringify([key, scopes]);
  if (
    capabilityCache &&
    capabilityCache.cacheKey === cacheKey &&
    capabilityCache.expiresAt > Date.now()
  ) {
    return cloneConfiguration(capabilityCache.value);
  }
  const records = await lookupAll(scopes);
  const models = profiles.map((profile) => {
    const verified = records.get(profile.key) as VerifiedModel | undefined;
    const efforts = profile.efforts.filter((effort) =>
      verified?.efforts.includes(effort),
    );
    return {
      key: profile.key,
      alias: profile.alias,
      label: profile.label,
      context: profile.context,
      efforts,
      defaultEffort: efforts.includes(profile.defaultEffort)
        ? profile.defaultEffort
        : (efforts.at(-1) ?? profile.defaultEffort),
      status: efforts.length
        ? "verified"
        : verified
          ? "unavailable"
          : "unverified",
      reason:
        verified?.reason ??
        (!verified
          ? "Run the owner verification to check this model."
          : undefined),
      media: profile.media.filter((kind) => verified?.media.includes(kind)),
      includeUsage: Boolean(verified?.usage),
    } as const;
  });
  const embedding = records.get(embeddingKey) as VerifiedEmbedding | undefined;
  const configuration: ChatConfigurationResult = { models, embedding, key };
  if (
    models.some((model) => model.status === "verified") ||
    Boolean(embedding?.alias)
  ) {
    capabilityCache = {
      cacheKey,
      expiresAt: Date.now() + capabilityCacheTtlMs,
      value: cloneConfiguration(configuration),
    };
  }
  return configuration;
}

export type ChatModel = Awaited<
  ReturnType<typeof chatConfiguration>
>["models"][number];

export function auxiliaryEffort(model: ChatModel) {
  return model.efforts.includes("off")
    ? "off"
    : (model.efforts[0] ?? model.defaultEffort);
}

export async function runProbe(key: string, signal: AbortSignal) {
  const credential = config.OU_LITELLM_API_KEY?.trim();
  if (!credential)
    throw new FinalsError("The hosted OU API credential is unavailable.", 503);
  const aliases = embeddingAliases();
  const profile = configuredProfiles(config.FINALS_CHAT_MODEL_ALIASES).find(
    (model) => model.key === key,
  );
  if (key !== embeddingKey && !profile)
    throw new FinalsError("Unknown model.", 404);
  const timestamp = Date.now();
  const digest = await fingerprint(profile ? [profile.alias] : aliases);
  const result = profile
    ? await probeModel(
        credential,
        profile,
        AbortSignal.any([signal, AbortSignal.timeout(210_000)]),
      )
    : await probeEmbedding(
        credential,
        aliases,
        AbortSignal.any([signal, AbortSignal.timeout(55_000)]),
      );
  signal.throwIfAborted();
  await db()
    .prepare(
      `INSERT INTO chat_capabilities(key,fingerprint,payload,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET fingerprint=excluded.fingerprint,payload=excluded.payload,updated_at=excluded.updated_at
    WHERE excluded.updated_at >= chat_capabilities.updated_at`,
    )
    .bind(key, digest, JSON.stringify(result), timestamp)
    .run();
  clearCapabilityCache();
  return result;
}
