import { env } from "cloudflare:workers";
import { parseRetryAfterSeconds, ProviderError } from "./errors";
import {measured} from "./meter";
export { ProviderError };
export type MediaKind = "image" | "video";
export type ChatContent =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "video_url"; video_url: { url: string } };
export type ProviderMessage = {
  role: "system" | "user" | "assistant";
  content: string | ChatContent[];
};
export type ProviderUsage = { input: number; output: number };

type Profile = {
  key: string;
  alias: string;
  label: string;
  context: number;
  efforts: readonly string[];
  defaultEffort: string;
  media: readonly MediaKind[];
};

export const profiles: readonly Profile[] = [
  {
    key: "deepseek",
    alias: "DeepSeek V4 Flash 1017",
    label: "DeepSeek V4.1 Flash 1017",
    context: 1_048_576,
    efforts: ["off", "low", "high", "max"],
    defaultEffort: "high",
    media: ["image"],
  },
  {
    key: "qwen-flash",
    alias: "Qwen3.8 Flash Next",
    label: "Qwen3.8 Flash Next",
    context: 1_000_000,
    efforts: ["off", "low", "medium", "xhigh"],
    defaultEffort: "medium",
    media: ["image", "video"],
  },
  {
    key: "minimax",
    alias: "Minimax M3.1",
    label: "MiniMax M3.1 Flash",
    context: 1_048_576,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "medium",
    media: ["image", "video"],
  },
  {
    key: "glm",
    alias: "GLM 5.3",
    label: "GLM 5.3",
    context: 1_048_576,
    efforts: ["low", "high", "max"],
    defaultEffort: "high",
    media: [],
  },
  {
    key: "qwen-small",
    alias: "Qwen3.8-27B (small)",
    label: "Qwen3.8 27B",
    context: 1_000_000,
    efforts: ["off", "low", "medium", "xhigh"],
    defaultEffort: "medium",
    media: ["image", "video"],
  },
];

export function configuredProfiles(aliases?: string) {
  let overrides: Record<string, string> = {};
  try {
    if (aliases) overrides = JSON.parse(aliases) ?? {};
  } catch {
    /* use defaults */
  }
  return profiles.map((profile) => {
    const alias = overrides[profile.key];
    return {
      ...profile,
      alias:
        typeof alias === "string" && alias.trim()
          ? alias.trim()
          : profile.alias,
    };
  });
}

const MAX_TRANSIENT_RETRIES = 2;
const RETRY_BASE_MS = 400;
const RETRY_MAX_DELAY_MS = 4_000;

function isRetryableStatus(status: number) {
  return status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : undefined;
  }
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

function retryDelayMs(attempt: number, retryAfter: string | null) {
  const headerDelay = parseRetryAfterMs(retryAfter);
  if (headerDelay !== undefined) return Math.min(headerDelay, RETRY_MAX_DELAY_MS);
  const exponential = RETRY_BASE_MS * 2 ** attempt;
  const jitter = Math.floor(Math.random() * 150);
  return Math.min(exponential + jitter, RETRY_MAX_DELAY_MS);
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithTransientRetry(
  url: string,
  buildInit: () => RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const response = await fetch(url, { ...buildInit(), signal });
    if (
      response.ok ||
      attempt >= MAX_TRANSIENT_RETRIES ||
      !isRetryableStatus(response.status)
    ) {
      return response;
    }
    const delay = retryDelayMs(attempt, response.headers.get("retry-after"));
    await response.body?.cancel().catch(() => {});
    await sleepWithSignal(delay, signal);
  }
}

async function failedResponse(code: string, response: Response) {
  const contentType = response.headers.get("content-type") ?? "";
  const format = contentType.includes("text/html")
    ? "HTML"
    : contentType.includes("json")
      ? "JSON"
      : undefined;
  const retryAfterSeconds = parseRetryAfterSeconds(
    response.headers.get("retry-after"),
  );
  await response.body?.cancel().catch(() => {});
  return new ProviderError(code, response.status, format, retryAfterSeconds);
}

type Packet = {
  error?: unknown;
  choices?: {
    delta?: {
      content?: unknown;
      reasoning?: unknown;
      reasoning_content?: unknown;
      reasoning_summary?: unknown;
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export async function* ssePackets(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const stop = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  let buffer = "";
  let data: string[] = [];
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const result = await reader.read();
      signal?.throwIfAborted();
      buffer += result.done
        ? decoder.decode()
        : decoder.decode(result.value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (!line && data.length) {
          yield data.join("\n");
          data = [];
          size = 0;
        } else if (line.startsWith("data:")) {
          size += line.length;
          if (size > 1_000_000)
            throw new ProviderError("oversized_stream_event");
          data.push(line.slice(5).replace(/^ /, ""));
        }
      }
      if (buffer.length > 1_000_000)
        throw new ProviderError("oversized_stream_event");
      if (result.done) {
        if (buffer.startsWith("data:"))
          data.push(buffer.slice(5).replace(/^ /, ""));
        if (data.length) yield data.join("\n");
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export type StreamCallbacks = {
  delta?: (text: string) => void | Promise<void>;
  reasoning?: (text: string, summary: boolean) => void | Promise<void>;
  usage?: (usage: ProviderUsage) => void;
};

class LeadingReasoning {
  private mode: "initial" | "reasoning" | "answer" = "initial";
  private pending = "";

  push(text: string, final = false): { text: string; reasoning: boolean }[] {
    if (this.mode === "answer") return text ? [{ text, reasoning: false }] : [];
    this.pending += text;
    const open = "<think>";
    const close = "</think>";
    if (this.mode === "initial") {
      const candidate = this.pending.trimStart();
      if (
        !final &&
        this.pending.length < 128 &&
        open.startsWith(candidate.toLowerCase()) &&
        candidate.length < open.length
      )
        return [];
      if (!candidate.toLowerCase().startsWith(open)) {
        this.mode = "answer";
        const answer = this.pending;
        this.pending = "";
        return answer ? [{ text: answer, reasoning: false }] : [];
      }
      this.mode = "reasoning";
      this.pending = candidate.slice(open.length);
    }
    const boundary = this.pending.toLowerCase().indexOf(close);
    if (boundary !== -1) {
      const trace = this.pending.slice(0, boundary);
      const answer = this.pending.slice(boundary + close.length);
      this.mode = "answer";
      this.pending = "";
      return [
        { text: trace, reasoning: true },
        { text: answer, reasoning: false },
      ].filter(({ text }) => text.length);
    }
    let keep = Math.min(this.pending.length, close.length - 1);
    while (keep && !close.startsWith(this.pending.slice(-keep).toLowerCase()))
      keep--;
    const trace = this.pending.slice(0, this.pending.length - keep);
    this.pending = this.pending.slice(this.pending.length - keep);
    return trace ? [{ text: trace, reasoning: true }] : [];
  }
}

export function streamCompletion(...args:Parameters<typeof streamCompletionRaw>){return measured('chat',()=>streamCompletionRaw(...args))}
async function streamCompletionRaw(input: {
  key: string;
  alias: string;
  messages: ProviderMessage[];
  effort: string;
  signal: AbortSignal;
  maxTokens?: number;
  includeUsage?: boolean;
  callbacks?: StreamCallbacks;
}) {
  const body = JSON.stringify({
    model: input.alias,
    messages: input.messages,
    stream: true,
    max_tokens: input.maxTokens ?? 8192,
    ...(input.includeUsage !== false && {
      stream_options: { include_usage: true },
    }),
    ...(input.effort === "off"
      ? { chat_template_kwargs: { thinking: false, enable_thinking: false } }
      : { reasoning_effort: input.effort }),
  });
  const response = await fetchWithTransientRetry(
    env.OU_LITELLM_BASE_URL?.replace(/\/$/, "") + "/chat/completions",
    () => ({
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + input.key,
        "User-Agent": "P2-Finals-Launcher/1.0",
        "X-Request-Id": crypto.randomUUID().replaceAll("-", ""),
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body,
    }),
    input.signal,
  );
  if (!response.ok || !response.body) {
    throw await failedResponse("chat_http", response);
  }
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    await response.body.cancel().catch(() => {});
    throw new ProviderError("stream_unavailable");
  }

  let ended = false;
  let finish: string | null = null;
  let tokens = 0;
  let reasoningEvents = 0;
  let usage: ProviderUsage | undefined;
  const leading = new LeadingReasoning();
  const publish = async (segments: ReturnType<LeadingReasoning["push"]>) => {
    for (const segment of segments) {
      if (segment.reasoning) {
        reasoningEvents++;
        await input.callbacks?.reasoning?.(segment.text, false);
      } else {
        tokens++;
        await input.callbacks?.delta?.(segment.text);
      }
    }
  };
  for await (const raw of ssePackets(response.body, input.signal)) {
    input.signal.throwIfAborted();
    if (raw === "[DONE]") {
      ended = true;
      break;
    }
    let packet: Packet;
    try {
      packet = JSON.parse(raw);
    } catch {
      throw new ProviderError("invalid_stream_event");
    }
    if (!packet || packet.error)
      throw new ProviderError("upstream_stream_error");
    const choice = packet.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const delta = choice?.delta;
    if (
      typeof delta?.reasoning_summary === "string" &&
      delta.reasoning_summary
    ) {
      reasoningEvents++;
      await input.callbacks?.reasoning?.(delta.reasoning_summary, true);
    }
    const trace =
      typeof delta?.reasoning_content === "string" && delta.reasoning_content
        ? delta.reasoning_content
        : typeof delta?.reasoning === "string" && delta.reasoning
          ? delta.reasoning
          : "";
    if (trace) {
      reasoningEvents++;
      await input.callbacks?.reasoning?.(trace, false);
    }
    if (typeof delta?.content === "string" && delta.content)
      await publish(leading.push(delta.content));
    const prompt = packet.usage?.prompt_tokens;
    const completion = packet.usage?.completion_tokens;
    if (
      typeof prompt === "number" &&
      typeof completion === "number" &&
      prompt >= 0 &&
      completion >= 0
    ) {
      usage = { input: prompt, output: completion };
      input.callbacks?.usage?.(usage);
    }
  }
  if (!ended || !finish) throw new ProviderError("stream_incomplete");
  await publish(leading.push("", true));
  return { finish, tokens, reasoningEvents, usage };
}

export async function collectCompletion(
  input: Parameters<typeof streamCompletion>[0],
  maximum = 24_000,
) {
  let text = "";
  const result = await streamCompletion({
    ...input,
    callbacks: {
      ...input.callbacks,
      delta(delta) {
        text += delta;
        if (text.length > maximum)
          throw new ProviderError("structured_output_limit");
      },
    },
  });
  if (result.finish !== "stop" || !text.trim())
    throw new ProviderError("structured_output_incomplete");
  return text.trim();
}

export function embedContent(...args:Parameters<typeof embedContentRaw>){return measured('embedding',()=>embedContentRaw(...args))}
async function embedContentRaw(
  key: string,
  alias: string,
  input: string[] | ChatContent[][],
  signal: AbortSignal,
) {
  const payload = JSON.stringify({ model: alias, input });
  const response = await fetchWithTransientRetry(
    env.FINALS_EMBEDDING_ENDPOINT,
    () => ({
      method: "POST",
      redirect: "manual",
      headers: {
        Authorization: "Bearer " + key,
        "User-Agent": "P2-Finals-Launcher/1.0",
        "X-Request-Id": crypto.randomUUID().replaceAll("-", ""),
        "Content-Type": "application/json",
      },
      body: payload,
    }),
    signal,
  );
  if (!response.ok || !response.body) {
    throw await failedResponse("embeddings_http", response);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
      if (text.length > 1_500_000)
        throw new ProviderError("embedding_response_limit");
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const body = JSON.parse(text) as {
    data?: { index: number; embedding: number[] }[];
  };
  const vectors = body?.data?.sort((left, right) => left.index - right.index);
  if (
    !vectors ||
    vectors.length !== input.length ||
    vectors.some(
      (row, index) =>
        row.index !== index ||
        !Array.isArray(row.embedding) ||
        row.embedding.length < 64 ||
        row.embedding.length > 8192 ||
        row.embedding.some((value) => !Number.isFinite(value)),
    )
  ) {
    throw new ProviderError("invalid_embedding");
  }
  return vectors.map((row) => row.embedding);
}
