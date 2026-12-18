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

function embeddingAliases() {
  return [
    ...new Set([
      config.FINALS_CHAT_EMBEDDING_MODEL?.trim() || "Qwen3.8 VL Embedding 8B",
      config.FINALS_CHAT_EMBEDDING_FALLBACK?.trim() || "Qwen3 VL Embedding 8B",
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

export async function chatConfiguration() {
  const profiles = configuredProfiles(config.FINALS_CHAT_MODEL_ALIASES);
  const scopes: Scope[] = await Promise.all([
    ...profiles.map(async (profile) => ({
      key: profile.key,
      fingerprint: await fingerprint([profile.alias]),
    })),
    (async () => ({
      key: embeddingKey,
      fingerprint: await fingerprint(embeddingAliases()),
    }))(),
  ]);
  const rows = await db().batch<{ payload: string }>(
    scopes.map((scope) =>
      db()
        .prepare(
          "SELECT payload FROM chat_capabilities WHERE key=? AND fingerprint=?",
        )
        .bind(scope.key, scope.fingerprint),
    ),
  );
  const models = profiles.map((profile, index) => {
    const raw = rows[index]?.results[0]?.payload;
    const verified = raw ? (JSON.parse(raw) as VerifiedModel) : undefined;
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
  const embeddingRaw = rows[profiles.length]?.results[0]?.payload;
  const embedding = embeddingRaw
    ? (JSON.parse(embeddingRaw) as VerifiedEmbedding)
    : undefined;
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
