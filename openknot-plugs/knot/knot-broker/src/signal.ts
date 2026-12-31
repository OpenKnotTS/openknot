/**
 * Runs work under a signal of its own, which follows a long-lived one for as long as the work lasts. Every
 * `AbortSignal.any()` over a long-lived signal would leave memory with it, for as long as that signal lives.
 */
export async function withSignal<T>(
  outer: AbortSignal,
  work: (signal: AbortSignal, abort: (reason: unknown) => void) => Promise<T>,
): Promise<T> {
  const own = new AbortController();
  const abort = (reason: unknown) => own.abort(reason);
  const follow = () => abort(outer.reason);
  if (outer.aborted) {
    follow();
  }
  outer.addEventListener("abort", follow, { once: true });
  try {
    return await work(own.signal, abort);
  } finally {
    outer.removeEventListener("abort", follow);
  }
}
