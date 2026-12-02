export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/** Formats a ratio as a percentage with one decimal, so 0.25 becomes "25.0%". */
export function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/**
 * Runs `work` with an abort signal and resolves to `onFailure` when it throws, rejects, or takes longer than
 * `deadlineMs`. A result that settles after the deadline is discarded, even when the timer has not fired yet.
 */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T> | T,
  deadlineMs: number,
  onFailure: (error: string) => T,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolveDeadline) => {
    timer = setTimeout(() => {
      controller.abort();
      resolveDeadline(onFailure(`deadline of ${deadlineMs} ms exceeded`));
    }, deadlineMs);
  });
  const start = performance.now();
  const call = Promise.resolve()
    .then(() => work(controller.signal))
    .then((value) => (performance.now() - start > deadlineMs ? onFailure(`deadline of ${deadlineMs} ms exceeded`) : value))
    .catch((err: unknown) => onFailure(err instanceof Error ? err.message : String(err)));
  try {
    return await Promise.race([call, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
