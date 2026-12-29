import { env } from "cloudflare:workers";
import { logWarn } from "../observability/logger";
import { measured, type MeterReporter } from "./meter";
import {
  POST_STREAM_RESERVE,
  remainingSubrequests,
  trackedFetch,
} from "@/lib/subrequest-budget";
import {
  MAX_RETRIES,
  MIN_RETRY_BUDGET_MS,
  connectFailureCode,
  isRetryableStatus,
  isRetryableTransportError,
  jitteredBackoffMs,
  parseRetryAfterMs,
  readUtf8Lines,
  readUtf8Text,
  waitForRetry,
} from "../ai-transport";
export type MediaKind = "image" | "video";
export type MediaData = {
  mime: string;
  bytes: Uint8Array;
};
export type ChatContent =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } | { media: MediaData } }
  | { type: "video_url"; video_url: { url: string } | { media: MediaData } };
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
    defaultEffort: "max",
    media: ["image"],
  },
  {
    key: "qwen-flash",
    alias: "Qwen3.8 Flash Next",
    label: "Qwen3.8 Flash Next",
    context: 1_000_000,
    efforts: ["off", "low", "medium", "xhigh"],
    defaultEffort: "xhigh",
    media: ["image", "video"],
  },
  {
    key: "minimax",
    alias: "Minimax M3.1",
    label: "MiniMax M3.1 Flash",
    context: 1_048_576,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "max",
    media: ["image", "video"],
  },
  {
    key: "glm",
    alias: "GLM 5.3",
    label: "GLM 5.3",
    context: 1_048_576,
    efforts: ["low", "high", "max"],
    defaultEffort: "max",
    media: [],
  },
  {
    key: "qwen-small",
    alias: "Qwen3.8-27B (small)",
    label: "Qwen3.8 27B",
    context: 1_000_000,
    efforts: ["off", "low", "medium", "xhigh"],
    defaultEffort: "xhigh",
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

export class ProviderError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly responseFormat?: "HTML" | "JSON",
    readonly requestId?: string,
    readonly retries?: number,
  ) {
    super(code);
  }
}

const MAX_IN_REQUEST_RETRY_AFTER_MS = 5_000;

function resolveDeadlineMs(timeoutMs?: number, deadlineMs?: number): number | undefined {
  if (deadlineMs !== undefined) return deadlineMs;
  if (timeoutMs !== undefined) return Date.now() + timeoutMs;
  return undefined;
}

function retryDelayMs(attempt: number, response?: Response) {
  // Honor Retry-After in full; canRetry rejects it when it exceeds the
  // remaining request budget instead of clamping or retrying early.
  const hinted = response ? parseRetryAfterMs(response.headers.get("retry-after")) : undefined;
  if (hinted !== undefined) return hinted;
  return jitteredBackoffMs(attempt);
}

function canRetry(
  attempt: number,
  delay: number,
  signal: AbortSignal,
  reserve: number,
  deadlineMs?: number,
): boolean {
  if (attempt >= MAX_RETRIES || signal.aborted) return false;
  if (remainingSubrequests(reserve) <= 0) return false;
  if (deadlineMs !== undefined) {
    return delay <= deadlineMs - Date.now() - MIN_RETRY_BUDGET_MS;
  }
  return delay <= MAX_IN_REQUEST_RETRY_AFTER_MS;
}

async function fetchWithRetry(
  url: string,
  code: string,
  buildInit: () => RequestInit & { duplex?: "half" },
  signal: AbortSignal,
  reserve = 1,
  telemetry?: {
    model: string;
    requestId: string;
    onRetry?: (retries: number) => void;
  },
  deadlineMs?: number,
): Promise<{
  response: Response & { body: NonNullable<Response["body"]> };
  attempts: number;
  retries: number;
}> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await trackedFetch(url, { ...buildInit(), signal });
    } catch (cause) {
      if (isRetryableTransportError(cause, signal)) {
        const delay = retryDelayMs(attempt);
        if (canRetry(attempt, delay, signal, reserve, deadlineMs)) {
          const retries = attempt + 1;
          telemetry?.onRetry?.(retries);
          logWarn("chat_provider_retry", {
            attempt: retries,
            delayMs: delay,
            errorKind: connectFailureCode(cause) ?? "transport",
            model: telemetry?.model,
            requestId: telemetry?.requestId,
          });
          await waitForRetry(delay, signal);
          continue;
        }
      }
      throw cause;
    }
    if (response.ok && response.body) {
      return {
        response: response as Response & { body: NonNullable<Response["body"]> },
        attempts: attempt + 1,
        retries: attempt,
      };
    }
    if (isRetryableStatus(response.status)) {
      const delay = retryDelayMs(attempt, response);
      if (canRetry(attempt, delay, signal, reserve, deadlineMs)) {
        const retries = attempt + 1;
        telemetry?.onRetry?.(retries);
        logWarn("chat_provider_retry", {
          attempt: retries,
          delayMs: delay,
          status: response.status,
          errorKind: "http_status",
          model: telemetry?.model,
          requestId: telemetry?.requestId,
        });
        await response.body?.cancel().catch(() => {});
        await waitForRetry(delay, signal);
        continue;
      }
    }
    throw await failedResponse(code, response, telemetry?.requestId, attempt);
  }
}

const BASE64_ALPHABET = new TextEncoder().encode(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
);
// Multiple of 3 bytes so each intermediate slice encodes with no '=' padding.
const BASE64_CHUNK_BYTES = 24_576;
const jsonEncoder = new TextEncoder();

export function encodeBase64Chunk(bytes: Uint8Array): Uint8Array {
  const length = bytes.length;
  if (length === 0) return new Uint8Array(0);
  const out = new Uint8Array(Math.ceil(length / 3) * 4);
  let outIndex = 0;
  let i = 0;
  for (; i + 2 < length; i += 3) {
    const triple = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out[outIndex++] = BASE64_ALPHABET[(triple >> 18) & 63];
    out[outIndex++] = BASE64_ALPHABET[(triple >> 12) & 63];
    out[outIndex++] = BASE64_ALPHABET[(triple >> 6) & 63];
    out[outIndex++] = BASE64_ALPHABET[triple & 63];
  }
  const remaining = length - i;
  if (remaining === 1) {
    const value = bytes[i];
    out[outIndex++] = BASE64_ALPHABET[(value >> 2) & 63];
    out[outIndex++] = BASE64_ALPHABET[(value & 3) << 4];
    out[outIndex++] = 61; // '='
    out[outIndex++] = 61; // '='
  } else if (remaining === 2) {
    const value = (bytes[i] << 8) | bytes[i + 1];
    out[outIndex++] = BASE64_ALPHABET[(value >> 10) & 63];
    out[outIndex++] = BASE64_ALPHABET[(value >> 4) & 63];
    out[outIndex++] = BASE64_ALPHABET[(value & 15) << 2];
    out[outIndex++] = 61; // '='
  }
  return out;
}

function isMediaRef(value: unknown): value is { media: MediaData } {
  if (!value || typeof value !== "object") return false;
  const candidate = (value as { media?: unknown }).media;
  return (
    Boolean(candidate) &&
    typeof candidate === "object" &&
    typeof (candidate as MediaData).mime === "string" &&
    (candidate as MediaData).bytes instanceof Uint8Array
  );
}

function containsMediaRef(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (isMediaRef(value)) return true;
  if (Array.isArray(value)) return value.some(containsMediaRef);
  for (const entry of Object.values(value as Record<string, unknown>)) {
    if (containsMediaRef(entry)) return true;
  }
  return false;
}

function* jsonBodyChunks(value: unknown): Generator<Uint8Array> {
  if (isMediaRef(value)) {
    const prefix = JSON.stringify("data:" + value.media.mime + ";base64,").slice(
      0,
      -1,
    );
    yield jsonEncoder.encode('{"url":' + prefix);
    const bytes = value.media.bytes;
    for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
      yield encodeBase64Chunk(
        bytes.subarray(offset, Math.min(bytes.length, offset + BASE64_CHUNK_BYTES)),
      );
    }
    yield jsonEncoder.encode('"}');
    return;
  }
  if (!containsMediaRef(value)) {
    yield jsonEncoder.encode(JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    yield jsonEncoder.encode("[");
    for (let i = 0; i < value.length; i++) {
      if (i > 0) yield jsonEncoder.encode(",");
      const item = value[i];
      if (item === undefined) {
        yield jsonEncoder.encode("null");
      } else {
        yield* jsonBodyChunks(item);
      }
    }
    yield jsonEncoder.encode("]");
    return;
  }
  yield jsonEncoder.encode("{");
  let first = true;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;
    if (!first) yield jsonEncoder.encode(",");
    first = false;
    yield jsonEncoder.encode(JSON.stringify(key) + ":");
    yield* jsonBodyChunks(entry);
  }
  yield jsonEncoder.encode("}");
}

export function createJsonBody(payload: unknown): {
  body: string | ReadableStream<Uint8Array>;
  duplex?: "half";
} {
  if (!containsMediaRef(payload)) {
    return { body: JSON.stringify(payload) };
  }
  let iterator: Generator<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start() {
      iterator = jsonBodyChunks(payload);
    },
    pull(controller) {
      if (!iterator) {
        controller.close();
        return;
      }
      const next = iterator.next();
      if (next.done) {
        iterator = null;
        controller.close();
        return;
      }
      if (next.value.byteLength > 0) {
        controller.enqueue(next.value);
      }
    },
    cancel() {
      iterator = null;
    },
  });
  return { body: stream, duplex: "half" };
}

function responseFormat(response: Response): "HTML" | "JSON" | undefined {
  const contentType = response.headers.get("content-type") ?? "";
  return contentType.includes("text/html")
    ? "HTML"
    : contentType.includes("json")
      ? "JSON"
      : undefined;
}

async function failedResponse(
  code: string,
  response: Response,
  requestId?: string,
  retries?: number,
) {
  const format = responseFormat(response);
  await response.body?.cancel().catch(() => {});
  return new ProviderError(code, response.status, format, requestId, retries);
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
  let data: string[] = [];
  let size = 0;
  for await (const line of readUtf8Lines(body, {
    signal,
    maxBufferChars: 1_000_000,
    onMaxBufferChars: () => new ProviderError("oversized_stream_event"),
  })) {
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
  if (data.length) yield data.join("\n");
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

export function streamCompletion(
  input: Parameters<typeof streamCompletionRaw>[0],
) {
  return measured(
    "chat",
    (report) => streamCompletionRaw(input, report),
    { model: input.alias },
  );
}
async function streamCompletionRaw(
  input: {
    key: string;
    alias: string;
    messages: ProviderMessage[];
    effort: string;
    signal: AbortSignal;
    timeoutMs?: number;
    deadlineMs?: number;
    maxTokens?: number;
    includeUsage?: boolean;
    subrequestReserve?: number;
    callbacks?: StreamCallbacks;
  },
  report: MeterReporter,
) {
  const requestId = crypto.randomUUID().replaceAll("-", "");
  const deadlineMs = resolveDeadlineMs(input.timeoutMs, input.deadlineMs);
  report({ model: input.alias, requestId, retries: 0 });
  const payload = {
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
  };
  let retries = 0;
  try {
    const { response, attempts, retries: finalRetries } = await fetchWithRetry(
      env.OU_LITELLM_BASE_URL?.replace(/\/$/, "") + "/chat/completions",
      "chat_http",
      () => ({
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: "Bearer " + input.key,
          "User-Agent": "P2-Finals-Launcher/1.0",
          "X-Request-Id": requestId,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        ...createJsonBody(payload),
      }),
      input.signal,
      input.subrequestReserve ?? POST_STREAM_RESERVE,
      {
        model: input.alias,
        requestId,
        onRetry(count) {
          retries = count;
          report({ retries: count });
        },
      },
      deadlineMs,
    );
    retries = finalRetries;
    report({ retries });
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body.cancel().catch(() => {});
      throw new ProviderError("stream_unavailable", undefined, undefined, requestId, retries);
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
        throw new ProviderError("invalid_stream_event", undefined, undefined, requestId, retries);
      }
      if (!packet || packet.error)
        throw new ProviderError("upstream_stream_error", undefined, undefined, requestId, retries);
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
        report({ inputTokens: prompt, outputTokens: completion });
        input.callbacks?.usage?.(usage);
      }
    }
    if (!ended && !finish)
      throw new ProviderError("stream_incomplete", undefined, undefined, requestId, retries);
    await publish(leading.push("", true));
    return {
      finish: finish ?? "done",
      tokens,
      reasoningEvents,
      usage,
      attempts,
      retries,
      requestId,
    };
  } catch (cause) {
    if (
      cause instanceof ProviderError &&
      (cause.requestId === undefined || cause.retries === undefined)
    ) {
      throw new ProviderError(
        cause.code,
        cause.status,
        cause.responseFormat,
        cause.requestId ?? requestId,
        cause.retries ?? retries,
      );
    }
    throw cause;
  }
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

export function embedContent(
  key: string,
  alias: string,
  input: string[] | ChatContent[][],
  signal: AbortSignal,
  subrequestReserve = POST_STREAM_RESERVE,
  options?: { timeoutMs?: number; deadlineMs?: number },
) {
  return measured(
    "embedding",
    (report) => embedContentRaw(key, alias, input, signal, subrequestReserve, report, options),
    { model: alias },
  );
}
async function embedContentRaw(
  key: string,
  alias: string,
  input: string[] | ChatContent[][],
  signal: AbortSignal,
  subrequestReserve = POST_STREAM_RESERVE,
  report: MeterReporter = () => {},
  options?: { timeoutMs?: number; deadlineMs?: number },
) {
  const requestId = crypto.randomUUID().replaceAll("-", "");
  const deadlineMs = resolveDeadlineMs(options?.timeoutMs, options?.deadlineMs);
  report({ model: alias, requestId, retries: 0 });
  const payload = { model: alias, input };
  let retries = 0;
  try {
    const { response, retries: finalRetries } = await fetchWithRetry(
      env.FINALS_EMBEDDING_ENDPOINT,
      "embeddings_http",
      () => ({
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: "Bearer " + key,
          "User-Agent": "P2-Finals-Launcher/1.0",
          "X-Request-Id": requestId,
          "Content-Type": "application/json",
        },
        ...createJsonBody(payload),
      }),
      signal,
      subrequestReserve,
      {
        model: alias,
        requestId,
        onRetry(count) {
          retries = count;
          report({ retries: count });
        },
      },
      deadlineMs,
    );
    retries = finalRetries;
    report({ retries });
    const text = await readUtf8Text(response.body, {
      signal,
      maxBytes: 1_500_000,
      onMaxBytes: () => new ProviderError("embedding_response_limit"),
    });
    let body: {
      data?: { index: number; embedding: number[] }[];
      usage?: { prompt_tokens?: number; total_tokens?: number };
    };
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      throw new ProviderError(
        "invalid_embedding",
        response.status,
        responseFormat(response),
        requestId,
        retries,
      );
    }
    const promptTokens = body?.usage?.prompt_tokens ?? body?.usage?.total_tokens;
    if (typeof promptTokens === "number" && promptTokens >= 0) {
      report({ inputTokens: promptTokens });
    }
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
      throw new ProviderError("invalid_embedding", undefined, undefined, requestId, retries);
    }
    return vectors.map((row) => row.embedding);
  } catch (cause) {
    if (
      cause instanceof ProviderError &&
      (cause.requestId === undefined || cause.retries === undefined)
    ) {
      throw new ProviderError(
        cause.code,
        cause.status,
        cause.responseFormat,
        cause.requestId ?? requestId,
        cause.retries ?? retries,
      );
    }
    throw cause;
  }
}
