// Keep the complete request comfortably below the 60s Vercel function limit.
export const AUDIT_BUDGET_MS = 42_000;
export const REQUEST_TIMEOUT_MS = 7_000;

export function remainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

export function deadlineSignal(deadline: number, maxMs = REQUEST_TIMEOUT_MS): AbortSignal {
  const remaining = Math.min(maxMs, remainingMs(deadline));
  return remaining > 0 ? AbortSignal.timeout(remaining) : AbortSignal.abort(new Error("Audit time budget exhausted."));
}

export function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
  });
}
