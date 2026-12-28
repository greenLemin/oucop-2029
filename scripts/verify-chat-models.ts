import { configuredProfiles } from "../lib/chat/provider";
import { probeEmbedding, probeModel } from "../lib/chat/probe";
import { DEFAULT_EMBEDDING_MODEL } from "../lib/finals/corpus";

const credential = process.env.OU_LITELLM_API_KEY?.trim();
if (!credential) {
  console.error(
    "OU_LITELLM_API_KEY is absent from this shell. Use the owner-only Verify control on the hosted Site.",
  );
  process.exit(2);
}

const aliases = configuredProfiles(process.env.FINALS_CHAT_MODEL_ALIASES);
const requested = process.argv.slice(2);
const selected = aliases.filter(
  ({ key }) => !requested.length || requested.includes(key),
);
for (const profile of selected) {
  console.log(
    JSON.stringify({
      key: profile.key,
      alias: profile.alias,
      ...(await probeModel(credential, profile, AbortSignal.timeout(210_000))),
    }),
  );
}
if (!requested.length || requested.includes("embeddings")) {
  const corpusDefault =
    process.env.FINALS_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
  const embeddingAliases = [
    ...new Set([
      process.env.FINALS_CHAT_EMBEDDING_MODEL?.trim() || corpusDefault,
      process.env.FINALS_CHAT_EMBEDDING_FALLBACK?.trim() || corpusDefault,
    ]),
  ];
  console.log(
    JSON.stringify({
      key: "embeddings",
      ...(await probeEmbedding(
        credential,
        embeddingAliases,
        AbortSignal.timeout(55_000),
      )),
    }),
  );
}
