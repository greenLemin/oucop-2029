import { AsyncLocalStorage } from "node:async_hooks";

export type MeterMetadata = {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  retries?: number;
  status?: number;
  code?: string;
  requestId?: string;
};

export type MeterReporter = (meta: Partial<MeterMetadata>) => void;

// A CLI probe has no request scope. The HTTP handler always attaches one,
// including for the continued work behind a streaming response.
export const meter = new AsyncLocalStorage<
  <T>(
    kind: string,
    call: (report: MeterReporter) => Promise<T>,
    initial?: Partial<MeterMetadata>,
  ) => Promise<T>
>();

export function measured<T>(
  kind: string,
  call: (report: MeterReporter) => Promise<T>,
  initial?: Partial<MeterMetadata>,
) {
  const run = meter.getStore();
  return run ? run(kind, call, initial) : call(() => {});
}
