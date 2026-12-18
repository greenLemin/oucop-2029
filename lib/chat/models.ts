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
const embeddingKey = "embeddings";

export function embeddingAliases() {
  const primary =
    config.FINALS_CHAT_EMBEDDING_MODEL?.trim() ||
    config.FINALS_EMBEDDING_MODEL?.trim() ||
    DEFAULT_EMBEDDING_MODEL;
  const fallback =
    config.FINALS_CHAT_EMBEDDING_FALLBACK?.trim() || DEFAULT_EMBEDDING_MODEL;
  return [...new Set([primary, fallback].filter(Boolean))];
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

async function lookup<T>(scope: Scope) {
  const result = await db()
    .prepare(
      "SELECT payload FROM chat_capabilities WHERE key=? AND fingerprint=?",
    )
    .bind(scope.key, scope.fingerprint)
    .first<string>("payload");
  return result ? (JSON.parse(result) as T) : undefined;
}

export async function chatConfiguration() {
  const profiles = configuredProfiles(config.FINALS_CHAT_MODEL_ALIASES);
  const models = await Promise.all(
    profiles.map(async (profile) => {
      const verified = await lookup<VerifiedModel>({
        key: profile.key,
        fingerprint: await fingerprint([profile.alias]),
      });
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
    }),
  );
  const embedding = await lookup<VerifiedEmbedding>({
    key: embeddingKey,
    fingerprint: await fingerprint(embeddingAliases()),
  });
  return { models, embedding, key: config.OU_LITELLM_API_KEY?.trim() ?? "" };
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
  return result;
}
