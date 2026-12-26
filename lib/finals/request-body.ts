import type { ZodType, ZodTypeDef } from "zod";
import { readBoundedText } from "../bounded-body";
import { FinalsError, isFinalsError } from "./errors";

export interface ReadBoundedJsonOptions<T = unknown> {
  maxBytes: number;
  tooLargeMessage?: string;
  invalidMessage?: string;
  schema?: ZodType<T, ZodTypeDef, unknown>;
}

const DEFAULT_TOO_LARGE_MESSAGE = "This request is too large.";
const DEFAULT_INVALID_MESSAGE = "This request is invalid.";

export function readBoundedJson<T>(
  request: Request,
  options: ReadBoundedJsonOptions<T> & { schema: ZodType<T, ZodTypeDef, unknown> },
): Promise<T>;
export function readBoundedJson(
  request: Request,
  options: Omit<ReadBoundedJsonOptions, "schema"> & { schema?: undefined },
): Promise<unknown>;
export async function readBoundedJson<T>(
  request: Request,
  options: ReadBoundedJsonOptions<T>,
): Promise<T | unknown> {
  if (!request.body || !request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    throw new FinalsError("This action needs a JSON request.", 415);
  }
  const {
    maxBytes,
    tooLargeMessage = DEFAULT_TOO_LARGE_MESSAGE,
    invalidMessage = DEFAULT_INVALID_MESSAGE,
    schema,
  } = options;
  const result = await readBoundedText(request, maxBytes);
  if (!result.ok) {
    if (result.status === 413) {
      throw new FinalsError(tooLargeMessage, 413);
    }
    throw new FinalsError("This action needs a JSON request.", 415);
  }
  try {
    const parsed: unknown = JSON.parse(result.text);
    return schema ? schema.parse(parsed) : parsed;
  } catch (error) {
    if (isFinalsError(error)) throw error;
    throw new FinalsError(invalidMessage, 400);
  }
}
