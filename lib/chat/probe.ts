import {
  profiles,
  configuredProfiles,
  streamCompletion,
  embedContent,
  ProviderError,
  type ChatContent,
} from "./provider";

// Tiny stable fixtures: valid 1x1 PNG and a short MP4 container data URI.
const RED_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=";
const BLUE_MP4 =
  "data:video/mp4;base64,AAAAHGZ0eXBpc281AAACAGlzbzVpc282bXA0MQAAAuZtb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAB6HRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAIAAAACAAAAAAAYRtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAEAAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAEvbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAA73N0YmwAAACjc3RzZAAAAAAAAAABAAAAk2F2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAIAAgAEgAAABIAAAAAAAAAAEVTGF2YzYyLjI4LjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAY//8AAAAtYXZjQwFCwAr/4QAWZ0LACtolsBEAAAMAAQAAAwAEDxImoAEABGjOD8gAAAAQcGFzcAAAAAEAAAABAAAAEHN0dHMAAAAAAAAAAAAAABBzdHNjAAAAAAAAAAAAAAAUc3RzegAAAAAAAAAAAAAAAAAAABBzdGNvAAAAAAAAAAAAAAAobXZleAAAACB0cmV4AAAAAAAAAAEAAAABAAAAAAAAAAAAAAAAAAAAYnVkdGEAAABabWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAtaWxzdAAAACWpdG9vAAAAHWRhdGEAAAABAAAAAExhdmY2Mi4xMi4xMDIAAABwbW9vZgAAABBtZmhkAAAAAAAAAAEAAABYdHJhZgAAABx0ZmhkAAIAOAAAAAEAACAAAAACcAEBAAAAAAAUdGZkdAEAAAAAAAAAAAAAAAAAACB0cnVuAAACBQAAAAIAAAB4AgAAAAAAAnAAAAAKAAACgm1kYXQAAAJTBgX//0/cRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIyIGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MSBkZWJsb2NrPTA6MDowIGFuYWx5c2U9MDowIG1lPWRpYSBzdWJtZT0wIHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTAgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0wIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PTAgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MCB3ZWlnaHRwPTAga2V5aW50PTI1MCBrZXlpbnRfbWluPTIgc2NlbmVjdXQ9MCBpbnRyYV9yZWZyZXNoPTAgcmM9Y3JmIG1idHJlZT0wIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTAAgAAAABVliIQ6EYoAAjFxwABDyjgACAXJ114AAAAGQZogEqLAAAAAQ21mcmEAAAArdGZyYQEAAAAAAAABAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAMCAQEBAAAAEG1mcm8AAAAAAAAAQw==";
function safeReason(error: unknown) {
  if (error instanceof ProviderError)
    return error.status
      ? "HTTP " +
          error.status +
          (error.responseFormat
            ? " · " + error.responseFormat + " response"
            : "")
      : error.code;
  return error instanceof DOMException && error.name === "TimeoutError"
    ? "timeout"
    : "provider_unavailable";
}

const textOnly = "Reply with exactly the word READY.";
const imageContent: ChatContent[] = [
  { type: "text", text: "What color is this image? Reply with one color." },
  { type: "image_url", image_url: { url: RED_PNG } },
];
const videoContent: ChatContent[] = [
  { type: "text", text: "What color fills the video? Reply with one color." },
  { type: "video_url", video_url: { url: BLUE_MP4 } },
];

async function completion(
  key: string,
  alias: string,
  effort: string,
  content: string | ChatContent[],
  signal: AbortSignal,
) {
  let text = "";
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(50_000)]);
  const attempt = (includeUsage: boolean) =>
    streamCompletion({
      key,
      alias,
      effort,
      signal: deadline,
      includeUsage,
      maxTokens: 4096,
      messages: [{ role: "user", content }],
      callbacks: {
        delta: (part) => {
          text += part;
        },
      },
    });
  let result;
  let requestedUsage = true;
  try {
    result = await attempt(true);
  } catch (error) {
    if (
      !(error instanceof ProviderError) ||
      ![400, 422].includes(error.status ?? 0)
    )
      throw error;
    requestedUsage = false;
    result = await attempt(false);
  }
  if (result.finish !== "stop" || !text.trim())
    throw new ProviderError("probe_empty_response");
  return {
    reasoning: result.reasoningEvents,
    usage: requestedUsage && Boolean(result.usage),
    text,
  };
}

export async function probeModel(
  key: string,
  profile: ReturnType<typeof configuredProfiles>[number],
  signal: AbortSignal,
): Promise<{
  efforts: string[];
  media: ("image" | "video")[];
  usage: boolean;
  reason?: string;
}> {
  const efforts: string[] = [];
  let usage = false,
    reason: string | undefined;
  // At most two provider requests at once. Five efforts plus the media pair
  // fit in four 50-second waves, including the retry without usage.
  for (let index = 0; index < profile.efforts.length; index += 2) {
    signal.throwIfAborted();
    const batch = await Promise.allSettled(
      profile.efforts.slice(index, index + 2).map(async (effort) => {
        const result = await completion(
          key,
          profile.alias,
          effort,
          textOnly,
          signal,
        );
        if (!/\bready\b/i.test(result.text))
          throw new ProviderError("probe_text_mismatch");
        if (effort === "off" && result.reasoning > 0)
          throw new ProviderError("probe_off_emitted_reasoning");
        return { effort, usage: result.usage };
      }),
    );
    for (const result of batch) {
      if (result.status === "fulfilled") {
        efforts.push(result.value.effort);
        usage ||= result.value.usage;
      } else reason ??= safeReason(result.reason);
    }
  }
  const media: ("image" | "video")[] = [];
  if (efforts.length) {
    const advertised = profiles.find((p) => p.key === profile.key)?.media ?? [];
    const results = await Promise.allSettled(
      advertised.map(async (kind) => {
        const result = await completion(
          key,
          profile.alias,
          efforts.includes("off") ? "off" : efforts[0],
          kind === "image" ? imageContent : videoContent,
          signal,
        );
        const expected =
          kind === "image"
            ? /\b(red|pink|crimson|scarlet|coral|magenta|rose|salmon|maroon|ruby|reddish)\b/i
            : /\b(blue|cyan|azure|navy|indigo|cobalt|teal)\b/i;
        if (!expected.test(result.text))
          throw new ProviderError("probe_media_mismatch");
        return kind;
      }),
    );
    for (const result of results) {
      if (result.status === "fulfilled") media.push(result.value);
      else reason ??= safeReason(result.reason);
    }
  }
  return { efforts, media, usage, ...(reason && { reason }) };
}

export async function probeEmbedding(
  key: string,
  aliases: string[],
  signal: AbortSignal,
): Promise<{ alias?: string; media: ("image" | "video")[]; reason?: string }> {
  let alias: string | undefined, reason: string | undefined;
  for (const candidate of aliases) {
    try {
      await embedContent(
        key,
        candidate,
        ["probe text"],
        AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      );
      alias = candidate;
      reason = undefined;
      break;
    } catch (error) {
      reason = safeReason(error);
    }
  }
  if (!alias) return { media: [], ...(reason && { reason }) };
  const media: ("image" | "video")[] = [];
  for (const [kind, content] of [
    ["image", imageContent],
    ["video", videoContent],
  ] as const) {
    try {
      await embedContent(
        key,
        alias,
        [content],
        AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      );
      media.push(kind);
    } catch {
      /* multimodal embedding optional; text embeddings active */
    }
  }
  return { alias, media };
}
