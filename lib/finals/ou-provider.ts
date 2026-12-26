import { env } from "cloudflare:workers";
import { z } from "zod";
import { admitProviderCall, releaseProviderCall } from "./ai-admission";
import { remainingSubrequests, trackedFetch } from "../subrequest-budget";
import { settleCleanup } from "../worker-context";
import type { AdmissionInput } from "./ai-admission";

const endpoint = env.OU_LITELLM_BASE_URL?.replace(/\/$/, "") + "/chat/completions";
const encode = new TextEncoder();

type Content = string | readonly (
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
)[];

export type OuRequest = {
  model: string;
  system: string;
  content: Content;
  maxTokens: number;
  schema?: { name: string; definition: object };
  reasoningOptions?: boolean;
  jsonOnly?: boolean;
  stream?: boolean;
  tokenParameter?: "max_tokens" | "max_completion_tokens";
};

export type OuCompletion = {
  text: string;
  requestId?: string;
  finishReason: string | null;
  bytes: number;
  status: number;
  correlationId: string;
};

export type OuFailure = "credentials" | "forbidden" | "network_access" | "model_access" | "policy" | "budget" |
  "rate_limit" | "parameter" | "too_large" | "bad_request" | "unavailable" | "connection" | "timeout" |
  "cancelled" | "invalid_output" | "no_sources";

export class OuError extends Error {
  constructor(
    readonly kind: OuFailure,
    readonly status?: number,
    readonly requestId?: string,
    readonly serviceCode?: string,
    readonly retryAfterMs?: number,
    readonly parameter?: "response_format" | "chat_template_kwargs" | "max_tokens" | "max_completion_tokens",
    readonly correlationId?: string,
    readonly finishReason?: string | null,
  ) {
    super(kind);
    this.name = "OuError";
  }
}

export function ouRequestBody(request: OuRequest) {
  return JSON.stringify({
    model: request.model,
    messages: [{ role: "system", content: request.system }, { role: "user", content: request.content }],
    [request.tokenParameter ?? "max_tokens"]: request.maxTokens,
    stream: Boolean(request.stream),
    ...(request.reasoningOptions ? { chat_template_kwargs: { thinking: false, enable_thinking: false } } : {}),
    ...(request.schema ? { response_format: { type: "json_schema", json_schema: { name: request.schema.name, strict: true, schema: request.schema.definition } } } : request.jsonOnly ? { response_format: { type: "json_object" } } : {}),
  });
}

export function ouBytes(text: string) {
  return encode.encode(text).byteLength;
}

const safeIdentifier = z.string().regex(/^[a-z0-9_.:-]{1,100}$/i);
const errorInfo = z.object({
  error: z.object({
    type: z.string().nullish(), code: z.union([z.string(), z.number()]).nullish(),
    param: z.string().nullish(), message: z.string().nullish(),
  }).optional(),
});

function safeId(value: unknown) {
  const parsed = safeIdentifier.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function upstreamId(headers: Headers) {
  return safeId(headers.get("x-litellm-call-id")) ?? safeId(headers.get("x-request-id")) ?? safeId(headers.get("cf-ray"));
}

function retryDelay(value: string | null) {
  if (!value) return;
  const delay = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

function parameterName(error: Record<string, unknown> | undefined, detail: string) {
  return ["response_format", "chat_template_kwargs", "max_tokens", "max_completion_tokens"].find(
    (key): key is NonNullable<OuError["parameter"]> =>
      error?.param === key || new RegExp(`(?:^|[^a-z0-9_])${key}(?:[^a-z0-9_]|$)`, "i").test(detail),
  );
}

function classifiedError(
  error: Record<string, unknown> | undefined, detail: string, status?: number, headers?: Headers, correlationId?: string,
) {
  const code = safeId(error?.code) ?? safeId(error?.type) ?? (status ? undefined : "stream_error");
  const requestId = headers ? upstreamId(headers) : undefined;
  const parameter = parameterName(error, detail);
  const policy = /content[_ -](?:filter|policy|moderat)|guardrail|prompt (?:was )?(?:blocked|flagged)|responsibleaipolicy/i.test(detail);
  const budget = /insufficient[_ -]quota|budget(?:[_ -]?(?:exceeded|limit))|spend(?:ing)?[_ -]limit|credit balance|out of credits|quota exceeded/i.test(detail)
    && !/requests per|tokens per|rpm|tpm/i.test(detail);
  const modelAccess = /model_not_found|model_access_denied|model[_ -](?:not[_ -]allowed|not[_ -]found|unavailable)|not (?:authorized|allowed) to (?:access|use) (?:the )?model|do(?:es)? not have access to (?:the )?model|can only access models?/i.test(detail);
  let kind: OuFailure;
  if (status === 401) kind = "credentials";
  else if (policy) kind = "policy";
  else if (budget || status === 402) kind = "budget";
  else if (/rate.?limit|too many requests/i.test(detail)) kind = "rate_limit";
  else if (status === 429) kind = "rate_limit";
  else if ((status === 400 || status === 422) && parameter) kind = "parameter";
  else if ((status === 400 || status === 403 || status === 404) && modelAccess) kind = "model_access";
  else if (status === 403) kind = /text\/html/i.test(headers?.get("content-type") ?? "") ? "network_access" : "forbidden";
  else if (status === 413 || /context_length_exceeded|request entity too large|maximum context length/i.test(detail)) kind = "too_large";
  else if (status === 400 && /unsupported|not supported|unrecognized|unknown parameter|extra inputs are not permitted/i.test(detail)) kind = "parameter";
  else if (status !== undefined && (status >= 500 || status === 408)) kind = "unavailable";
  else if (status !== undefined) kind = "bad_request";
  else kind = "unavailable";
  const htmlCode = kind === "network_access"
    ? /cloudflare/i.test(detail) ? "html_cloudflare" : /rate.?limit|too many requests/i.test(detail) ? "html_rate_limit" : "html_denied"
    : undefined;
  return new OuError(kind, status, requestId, code ?? htmlCode,
    headers ? retryDelay(headers.get("retry-after")) : undefined, parameter, correlationId);
}

async function readLimited(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const decoder = new TextDecoder();
  let text = "";
  let remaining = limit;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), truncated: false };
      if (value.byteLength > remaining) {
        void reader.cancel().catch(() => undefined);
        return { text: text + decoder.decode(value.subarray(0, remaining)), truncated: true };
      }
      text += decoder.decode(value, { stream: true });
      remaining -= value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

async function serviceError(response: Response) {
  const { text } = await readLimited(response, 16384);
  const { headers } = response;
  let error: z.infer<typeof errorInfo>["error"];
  try {
    const parsed = errorInfo.safeParse(JSON.parse(text));
    if (parsed.success) error = parsed.data.error;
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
  }
  const detail = [error?.type, error?.code, error?.message, text].join(" ");
  // Keep a classified reason only. Upstream messages can echo the prompt or credentials.
  return classifiedError(error, detail, response.status, headers);
}

const completion = z.object({
  id: z.string().optional(),
  choices: z.array(z.object({
    message: z.object({ content: z.string().nullish(), refusal: z.string().nullish() }),
    finish_reason: z.string().nullish(),
  })).min(1),
});

const retryBaseMs = 250;
const retryMaxMs = 2_000;
const maxRetries = 3;
const minRetryBudgetMs = 150;
const streamByteLimit = 1_000_000;

// POST /chat/completions is not idempotent. A 5xx or a network failure after
// the request was dispatched may already have generated (and billed) a
// completion, so only 429s (rejected before dispatch) and transport failures
// known to happen while connecting are retried automatically.
function isRetryableStatus(status: number) {
  return status === 429;
}

const connectFailureCodes = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN",
  "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT",
]);

function connectFailureCode(cause: unknown, depth = 0): string | undefined {
  if (!cause || typeof cause !== "object" || depth > 4) return undefined;
  const record = cause as { code?: unknown; message?: unknown; errors?: unknown; cause?: unknown };
  if (typeof record.code === "string")
    return connectFailureCodes.has(record.code) ? record.code : undefined;
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    let matched: string | undefined;
    for (const nested of record.errors) {
      const code = connectFailureCode(nested, depth + 1);
      if (!code) return undefined;
      matched = code;
    }
    return matched;
  }
  if (typeof record.message === "string") {
    const match = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT)\b/
      .exec(record.message);
    if (match) return match[1];
  }
  return connectFailureCode(record.cause, depth + 1);
}

function isRetryableTransportError(cause: unknown, callerSignal?: AbortSignal, timeout?: AbortSignal) {
  if (callerSignal?.aborted || timeout?.aborted) return false;
  if (cause instanceof Error && cause.name === "TimeoutError") return false;
  return connectFailureCode(cause) !== undefined;
}

function computeRetryDelay(attempt: number, response?: Response) {
  // Honor Retry-After in full; canRetry rejects it when it does not fit the
  // remaining request deadline instead of silently retrying early.
  const hinted = response ? retryDelay(response.headers.get("retry-after")) : undefined;
  if (hinted !== undefined) return Math.round(hinted);
  const ceiling = Math.min(retryMaxMs, retryBaseMs * 2 ** attempt);
  return Math.floor(ceiling * (0.5 + Math.random() * 0.5));
}

function canRetry(attempt: number, delay: number, deadline: number, signal: AbortSignal) {
  if (attempt >= maxRetries || signal.aborted) return false;
  if (remainingSubrequests(1) <= 0) return false;
  return delay <= deadline - Date.now() - minRetryBudgetMs;
}

function waitForRetry(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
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

function createSseParser(status: number, headers: Headers, correlationId: string) {
  let id: string | undefined;
  let content = "";
  let refusal: string | undefined;
  let finishReason: string | undefined;
  let done = false;
  let eventLines: string[] = [];
  const consume = () => {
    if (!eventLines.length) return;
    const data = eventLines.join("\n").trim();
    eventLines = [];
    if (!data) return;
    if (data === "[DONE]") { done = true; return; }
    let event: unknown;
    try { event = JSON.parse(data); }
    catch { throw new OuError("invalid_output", status, upstreamId(headers), "stream_json", undefined, undefined, correlationId); }
    if (!event || typeof event !== "object") return;
    const record = event as Record<string, unknown>;
    if (typeof record.id === "string" && !id) id = record.id;
    const error = record.error as Record<string, unknown> | undefined;
    if (error) throw classifiedError(error,
      [error.type, error.code, error.message].filter((value): value is string => typeof value === "string").join(" "),
      status, headers, correlationId);
    const choices = record.choices;
    if (!Array.isArray(choices)) return;
    const choice = choices[0];
    if (!choice || typeof choice !== "object") return;
    const value = choice as Record<string, unknown>;
    const delta = value.delta as Record<string, unknown> | undefined;
    const message = value.message as Record<string, unknown> | undefined;
    const piece = delta?.content ?? message?.content;
    if (typeof piece === "string") content += piece;
    const rejected = delta?.refusal ?? message?.refusal;
    if (typeof rejected === "string" && rejected) refusal = rejected;
    if (typeof value.finish_reason === "string" && value.finish_reason)
      finishReason = value.finish_reason;
  };
  return {
    pushLine(rawLine: string) {
      if (rawLine === "") { consume(); return; }
      if (rawLine.startsWith(":")) return;
      if (!rawLine.startsWith("data:")) return;
      eventLines.push(rawLine.slice(5).replace(/^ /, ""));
    },
    isDone() {
      return done || finishReason !== undefined;
    },
    finish() {
      consume();
      const terminal = done || finishReason !== undefined;
      if (!terminal)
        throw new OuError("invalid_output", status, upstreamId(headers), "stream_incomplete", undefined, undefined, correlationId);
      if (finishReason === "length")
        throw new OuError("invalid_output", status, upstreamId(headers), "output_limit", undefined, undefined,
          correlationId, finishReason);
      if (refusal || finishReason === "content_filter")
        throw new OuError("policy", status, upstreamId(headers), undefined, undefined, undefined, correlationId, finishReason);
      if (!content.trim())
        throw new OuError("invalid_output", status, upstreamId(headers), "empty_completion", undefined, undefined,
          correlationId, finishReason);
      return {
        id, content, refusal, finishReason: finishReason ?? (done ? "done" : null),
      };
    },
  };
}

function streamedCompletion(text: string, status: number, headers: Headers, correlationId: string) {
  const parser = createSseParser(status, headers, correlationId);
  for (const rawLine of text.split(/\r?\n/)) {
    parser.pushLine(rawLine);
    if (parser.isDone()) break;
  }
  return parser.finish();
}

async function readStreamedCompletion(
  response: Response, limit: number, signal: AbortSignal, correlationId: string,
) {
  const requestId = upstreamId(response.headers);
  const parser = createSseParser(response.status, response.headers, correlationId);
  const reader = response.body?.getReader();
  if (!reader) return parser.finish();
  const decoder = new TextDecoder();
  const stop = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", stop, { once: true });
  let buffer = "";
  let remaining = limit;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      if (value.byteLength > remaining) {
        await reader.cancel().catch(() => undefined);
        throw new OuError("invalid_output", response.status, requestId, "response_truncated",
          undefined, undefined, correlationId);
      }
      remaining -= value.byteLength;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        parser.pushLine(line);
        if (parser.isDone()) break;
      }
      if (parser.isDone()) break;
    }
    if (!parser.isDone() && buffer.length) {
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        parser.pushLine(line);
        if (parser.isDone()) break;
      }
      if (!parser.isDone() && buffer.length) {
        parser.pushLine(buffer.replace(/\r$/, ""));
      }
    }
    return parser.finish();
  } finally {
    signal.removeEventListener("abort", stop);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function completeWithOu(
  request: OuRequest, key: string | undefined, timeoutMs: number,
  options: {
    fetcher?: typeof fetch; signal?: AbortSignal; admission?: AdmissionInput; onAdmitted?: () => Promise<void>;
  } = {},
) {
  const credential = key?.trim();
  if (!credential) throw new OuError("credentials");
  const deadline = Date.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const body = ouRequestBody(request);
  const correlationId = crypto.randomUUID().replaceAll("-", "");
  const fetcher = options.fetcher ?? trackedFetch;
  const admissionId = options.admission ? await admitProviderCall(options.admission) : undefined;
  try {
    if (admissionId && options.onAdmitted) await options.onAdmitted();
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        response = await fetcher(endpoint, {
          method: "POST",
          headers: {
            Authorization: "Bearer " + credential,
            "Content-Type": "application/json",
            Accept: request.stream ? "text/event-stream" : "application/json",
            "User-Agent": "P2-Finals-Launcher/1.0",
            "X-Request-Id": correlationId,
          },
          body, signal,
        });
      } catch (cause) {
        if (isRetryableTransportError(cause, options.signal, timeout)) {
          const delay = computeRetryDelay(attempt);
          if (canRetry(attempt, delay, deadline, signal)) {
            await waitForRetry(delay, signal);
            continue;
          }
        }
        // Workers can reject fetch with a plain Error on a transport failure.
        // Only classify errors from the network call, never from admission or parsing.
        if (signal.aborted || cause instanceof OuError ||
            (cause instanceof Error && cause.name === "TimeoutError")) throw cause;
        throw new OuError("connection", undefined, undefined, undefined, undefined, undefined, correlationId);
      }
      if (response.ok) break;
      if (isRetryableStatus(response.status)) {
        const delay = computeRetryDelay(attempt, response);
        if (canRetry(attempt, delay, deadline, signal)) {
          await response.body?.cancel().catch(() => undefined);
          await waitForRetry(delay, signal);
          continue;
        }
      }
      throw await serviceError(response);
    }
    const requestId = upstreamId(response.headers);
    const isSseHeader = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream");
    if (request.stream && isSseHeader) {
      const streamed = await readStreamedCompletion(response, streamByteLimit, signal, correlationId);
      return {
        text: streamed.content.trim(), requestId: requestId ?? safeId(streamed.id),
        finishReason: streamed.finishReason, bytes: ouBytes(body), status: response.status, correlationId,
      } satisfies OuCompletion;
    }
    const raw = await readLimited(response, request.stream ? streamByteLimit : 131072);
    if (raw.truncated)
      throw new OuError("invalid_output", response.status, requestId, "response_truncated", undefined, undefined, correlationId);
    if (request.stream && raw.text.trimStart().startsWith("data:")) {
      const streamed = streamedCompletion(raw.text, response.status, response.headers, correlationId);
      return {
        text: streamed.content.trim(), requestId: requestId ?? safeId(streamed.id),
        finishReason: streamed.finishReason, bytes: ouBytes(body), status: response.status, correlationId,
      } satisfies OuCompletion;
    }
    let decoded: unknown;
    try { decoded = JSON.parse(raw.text); }
    catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      throw new OuError("invalid_output", response.status, requestId, "completion_json", undefined, undefined, correlationId);
    }
    const parsed = completion.safeParse(decoded);
    if (!parsed.success)
      throw new OuError("invalid_output", response.status, requestId, "completion_shape", undefined, undefined, correlationId);
    const result = parsed.data.choices[0];
    if (result.message.refusal || result.finish_reason === "content_filter")
      throw new OuError("policy", response.status, requestId, undefined, undefined, undefined, correlationId,
        result.finish_reason);
    if (result.finish_reason === "length")
      throw new OuError("invalid_output", response.status, requestId, "output_limit",
        undefined, undefined, correlationId, result.finish_reason);
    if (!result.message.content?.trim()) {
      throw new OuError("invalid_output", response.status, requestId,
        "empty_completion",
        undefined, undefined, correlationId, result.finish_reason);
    }
    if (result.finish_reason == null)
      throw new OuError("invalid_output", response.status, requestId, "completion_incomplete",
        undefined, undefined, correlationId, result.finish_reason);
    return {
      text: result.message.content.trim(), requestId: requestId ?? safeId(parsed.data.id),
      finishReason: result.finish_reason, bytes: ouBytes(body), status: response.status, correlationId,
    } satisfies OuCompletion;
  } catch (cause) {
    if (cause instanceof OuError) {
      if (cause.correlationId) throw cause;
      throw new OuError(cause.kind, cause.status, cause.requestId, cause.serviceCode,
        cause.retryAfterMs, cause.parameter, correlationId, cause.finishReason);
    }
    if (options.signal?.aborted)
      throw new OuError("cancelled", undefined, undefined, undefined, undefined, undefined, correlationId);
    if (timeout.aborted || (cause instanceof Error && cause.name === "TimeoutError"))
      throw new OuError("timeout", undefined, undefined, undefined, undefined, undefined, correlationId);
    if (cause instanceof TypeError || (cause instanceof Error && cause.name === "AbortError"))
      throw new OuError("connection", undefined, undefined, undefined, undefined, undefined, correlationId);
    throw cause;
  } finally {
    if (admissionId) await settleCleanup(releaseProviderCall(admissionId));
  }
}

export function parseOuJson(text: string): unknown {
  const clean = text
    .replace(/^\uFEFF/, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const objectStart = clean.indexOf("{");
  const arrayStart = clean.indexOf("[");
  const start = [objectStart, arrayStart].filter((index) => index >= 0).sort((a, b) => a - b)[0];
  if (start === undefined) throw new OuError("invalid_output");
  const opening = clean[start];
  const closing = opening === "{" ? "}" : "]";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < clean.length; index++) {
    const character = clean[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === opening) depth++;
    else if (character === closing && --depth === 0) {
      try { return JSON.parse(clean.slice(start, index + 1)); }
      catch (cause) {
        if (!(cause instanceof SyntaxError)) throw cause;
        throw new OuError("invalid_output");
      }
    }
  }
  throw new OuError("invalid_output");
}
