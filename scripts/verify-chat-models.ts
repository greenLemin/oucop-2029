import { configuredProfiles } from "../lib/chat/provider";
import { probeEmbedding, probeModel } from "../lib/chat/probe";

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
  console.log(
    JSON.stringify({
      key: "embeddings",
      ...(await probeEmbedding(
        credential,
        [
          ...new Set([
            process.env.FINALS_CHAT_EMBEDDING_MODEL ||
              process.env.FINALS_EMBEDDING_MODEL ||
              "Qwen3 VL Embedding 8B",
            process.env.FINALS_CHAT_EMBEDDING_FALLBACK || "Qwen3 VL Embedding 8B",
          ]),
        ],
        AbortSignal.timeout(55_000),
      )),
    }),
  );
}
