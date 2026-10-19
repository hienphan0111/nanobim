import type { DeadlineClock } from "@mach-bim/bridge-core";
import type { ExportDrain } from "./export-handler.js";

/** Upper bound on how long a quit waits for running exports to clean up their temp files. */
export const QUIT_DRAIN_TIMEOUT_MS = 5000;

export interface QuitEvent {
  preventDefault(): void;
}

export interface QuitDrainDeps {
  drain: () => ExportDrain;
  /** Re-issues the quit once the drain settled (`app.quit`). */
  quit: () => void;
  clock: DeadlineClock;
}

/**
 * `before-quit` listener. The first quit with running exports is deferred until they have cleaned up
 * (bounded by QUIT_DRAIN_TIMEOUT_MS), then re-issued; every quit after that passes through.
 */
export function createQuitDrain(deps: QuitDrainDeps): (event: QuitEvent) => void {
  let state: "idle" | "draining" | "drained" = "idle";
  return (event) => {
    if (state === "drained") return;
    if (state === "idle" && deps.drain().running() === 0) return;
    event.preventDefault();
    if (state === "draining") return;
    state = "draining";
    let timer: unknown;
    const bound = new Promise<void>((resolve) => {
      timer = deps.clock.setTimeout(resolve, QUIT_DRAIN_TIMEOUT_MS);
    });
    void Promise.race([deps.drain().abortAll().catch(() => undefined), bound]).finally(() => {
      deps.clock.clearTimeout(timer);
      state = "drained";
      deps.quit();
    });
  };
}
