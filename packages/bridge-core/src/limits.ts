export const BRIDGE_LIMITS = {
  maxInFlightPerWindow: 32,
  defaultReadDeadlineMs: 30_000,
  maxTimeoutMs: 60_000,
  maxFrameBytes: 1_048_576,
} as const;

export type LimitError =
  | { ok: false; code: "IPC_LIMIT_EXCEEDED"; statusCode: 429 }
  | { ok: false; code: "IPC_DUPLICATE_REQUEST"; statusCode: 409 };

export interface AcquireOk {
  ok: true;
  release: () => void;
}

export type AcquireResult = AcquireOk | LimitError;

/** Tracks active requests per window; each acquisition owns its own release token. */
export class InFlightTracker {
  private readonly windows = new Map<string, Map<string, symbol>>();

  constructor(private readonly maxInFlight: number = BRIDGE_LIMITS.maxInFlightPerWindow) {}

  tryAcquire(windowId: string, requestId: string): AcquireResult {
    let active = this.windows.get(windowId);
    if (active?.has(requestId)) {
      return { ok: false, code: "IPC_DUPLICATE_REQUEST", statusCode: 409 };
    }
    if ((active?.size ?? 0) >= this.maxInFlight) {
      return { ok: false, code: "IPC_LIMIT_EXCEEDED", statusCode: 429 };
    }
    if (!active) {
      active = new Map();
      this.windows.set(windowId, active);
    }
    const token = Symbol(requestId);
    active.set(requestId, token);
    const release = (): void => {
      const current = this.windows.get(windowId);
      if (current?.get(requestId) !== token) return;
      current.delete(requestId);
      if (current.size === 0) this.windows.delete(windowId);
    };
    return { ok: true, release };
  }

  inFlightCount(windowId: string): number {
    return this.windows.get(windowId)?.size ?? 0;
  }

  /** Drops all entries for a closed window; outstanding release tokens become no-ops. */
  disposeWindow(windowId: string): void {
    this.windows.delete(windowId);
  }
}

/** Reads default to 30 s; mutations without a timeout use the maximum. Always clamped to the maximum. */
export function effectiveDeadline(timeoutMs: number | undefined, isMutation: boolean): number {
  const requested =
    timeoutMs ?? (isMutation ? BRIDGE_LIMITS.maxTimeoutMs : BRIDGE_LIMITS.defaultReadDeadlineMs);
  return Math.min(requested, BRIDGE_LIMITS.maxTimeoutMs);
}

export interface DeadlineClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: DeadlineClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class DeadlineExceededError extends Error {
  readonly code = "DEADLINE_EXCEEDED";
  constructor(readonly deadlineMs: number) {
    super(`Deadline of ${deadlineMs} ms exceeded`);
    this.name = "DeadlineExceededError";
  }
}

/** Rejects after `ms`; the wrapped promise is not cancelled and keeps running. */
export function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  clock: DeadlineClock = systemClock,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const handle = clock.setTimeout(() => reject(new DeadlineExceededError(ms)), ms);
    promise.then(
      (value) => {
        clock.clearTimeout(handle);
        resolve(value);
      },
      (error: unknown) => {
        clock.clearTimeout(handle);
        reject(error);
      },
    );
  });
}
