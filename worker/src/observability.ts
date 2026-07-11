export function safeErrorType(error: unknown): string {
  if (error instanceof Error) return error.name || "Error";
  return "unknown";
}

/** Metadata-only logging: callers must pass only low-cardinality fields. */
export function logOperationalError(
  level: "error" | "warn" | "info",
  event: string,
  metadata: Readonly<Record<string, string | number | boolean | null | undefined>> = {},
  error?: unknown,
): void {
  console[level](JSON.stringify({
    event,
    ...metadata,
    ...(error === undefined ? {} : { errorType: safeErrorType(error) }),
  }));
}
