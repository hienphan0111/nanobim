export interface QuitEvent {
  preventDefault(): void;
}

/** Memoizes a successful result; a failure is not cached so the caller can retry. */
export function memoizeSuccess<T>(compute: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | undefined;
  return () => {
    if (!cached) {
      const attempt = compute();
      cached = attempt;
      attempt.catch(() => {
        if (cached === attempt) cached = undefined;
      });
    }
    return cached;
  };
}

/**
 * Single `will-quit` listener. The first quit is deferred until every closer settled, then re-issued
 * once; the re-issued `will-quit` passes through. Signing out never reaches this path.
 */
export function createWillQuitHandler(deps: {
  closers: ReadonlyArray<() => Promise<void> | undefined>;
  quit: () => void;
}): (event: QuitEvent) => void {
  let state: "idle" | "closing" | "closed" = "idle";
  return (event) => {
    if (state === "closed") return;
    event.preventDefault();
    if (state === "closing") return;
    state = "closing";
    const pending = deps.closers.map((close) => {
      try {
        return Promise.resolve(close());
      } catch (err) {
        return Promise.reject(err);
      }
    });
    void Promise.allSettled(pending).then(() => {
      state = "closed";
      deps.quit();
    });
  };
}
