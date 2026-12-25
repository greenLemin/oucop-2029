export class FinalsError extends Error {
  readonly isFinalsError = true;
  constructor(
    message: string,
    readonly status = 400,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export function isFinalsError(error: unknown): error is FinalsError {
  return Boolean(
    error &&
    typeof error === "object" &&
    "isFinalsError" in error &&
    (error as { isFinalsError?: boolean }).isFinalsError &&
    "status" in error,
  );
}
