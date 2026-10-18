/**
 * Shared Revit connection session store (R2-REVIT-05, `ConnectionSessionStore`).
 *
 * Pure and framework-free: Project, Model Check and Document Review pages all
 * read the same snapshot. "Connected" is only ever set by `applyResult` after
 * a successful check; stale or foreign-scope results are dropped.
 */

/** Mirrors `docs/prd/contracts/schemas/common.json#/$defs/context` (no remapping). */
export interface RevitContext {
  readonly bindingId: string;
  readonly sessionId: string;
  readonly documentKey: string;
  readonly epoch: number;
  readonly revitBuild: string;
}

/** Subset of `context-result.json` the store consumes. */
export interface ContextResult {
  readonly contractVersion: string;
  readonly state: "READY" | "NO_REVIT" | "BUSY" | "UNSUPPORTED" | "RESTART_REVIT_REQUIRED";
  readonly contexts: readonly RevitContext[];
  readonly expectedAdapterBuildHash: string;
  readonly adapterBuildHash: string | null;
}

export type DisconnectReason =
  | "NO_REVIT"
  | "BUSY"
  | "UNSUPPORTED"
  | "RESTART_REVIT_REQUIRED"
  | "BUILD_MISMATCH";

export type ConnectionStatus = "IDLE" | "CHECKING" | "CONNECTED" | "DISCONNECTED";

export interface ConnectionScope {
  readonly userId: string;
  readonly projectId: string;
}

export interface ConnectionSnapshot {
  readonly status: ConnectionStatus;
  /** Set only when `status === "DISCONNECTED"`. */
  readonly reason: DisconnectReason | null;
  /** Timestamp (from `now`) of the last applied result; null until one is applied. */
  readonly lastCheckedAt: number | null;
  readonly contexts: readonly RevitContext[];
}

export type CheckToken = number;

export interface ConnectionStore {
  beginCheck(scope: ConnectionScope): CheckToken;
  applyResult(token: CheckToken, result: ContextResult): boolean;
  setScope(scope: ConnectionScope): void;
  clear(): void;
  getSnapshot(): ConnectionSnapshot;
  subscribe(listener: () => void): () => void;
}

export const SUPPORTED_CONTRACT_VERSION = "2.1";

const INITIAL: ConnectionSnapshot = Object.freeze({
  status: "IDLE",
  reason: null,
  lastCheckedAt: null,
  contexts: Object.freeze([]),
});

function sameScope(a: ConnectionScope | null, b: ConnectionScope): boolean {
  return a !== null && a.userId === b.userId && a.projectId === b.projectId;
}

function disconnected(
  reason: DisconnectReason,
  lastCheckedAt: number,
): ConnectionSnapshot {
  return { status: "DISCONNECTED", reason, lastCheckedAt, contexts: [] };
}

export function createConnectionStore(options: { now: () => number }): ConnectionStore {
  let snapshot: ConnectionSnapshot = INITIAL;
  let scope: ConnectionScope | null = null;
  let latestToken = 0;
  const listeners = new Set<() => void>();

  function publish(next: ConnectionSnapshot): void {
    snapshot = next;
    for (const listener of [...listeners]) listener();
  }

  function adopt(next: ConnectionScope): void {
    scope = { userId: next.userId, projectId: next.projectId };
  }

  /** Invalidates any in-flight check and resets to the initial snapshot. */
  function reset(): void {
    latestToken += 1;
    publish(INITIAL);
  }

  return {
    beginCheck(next) {
      if (!sameScope(scope, next)) adopt(next);
      latestToken += 1;
      publish({ ...snapshot, status: "CHECKING", reason: null });
      return latestToken;
    },

    applyResult(token, result) {
      if (token !== latestToken || scope === null) return false;
      const checkedAt = options.now();
      if (result.state !== "READY") {
        // Includes the agent handshake's RESTART_REVIT_REQUIRED: authoritative
        // (ch. 03:66), surfaced as-is regardless of the client hash comparison.
        publish(disconnected(result.state, checkedAt));
      } else if (result.contractVersion !== SUPPORTED_CONTRACT_VERSION) {
        publish(disconnected("UNSUPPORTED", checkedAt));
      } else if (result.adapterBuildHash !== result.expectedAdapterBuildHash) {
        // Defensive client-side check only; never the sole gate. The handshake
        // returning RESTART_REVIT_REQUIRED is the authoritative signal.
        publish(disconnected("BUILD_MISMATCH", checkedAt));
      } else {
        publish({
          status: "CONNECTED",
          reason: null,
          lastCheckedAt: checkedAt,
          contexts: result.contexts,
        });
      }
      return true;
    },

    setScope(next) {
      if (sameScope(scope, next)) return;
      adopt(next);
      reset();
    },

    clear() {
      scope = null;
      reset();
    },

    getSnapshot() {
      return snapshot;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
