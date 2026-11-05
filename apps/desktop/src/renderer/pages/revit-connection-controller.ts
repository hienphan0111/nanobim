import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { isAdapterBuildHash } from "../expected-adapter-hash.js";

export type RevitConnectionApi = Pick<BridgeApi["local"], "localHandshake" | "localContext">;
export type RevitAgentState = BridgeResult<"desktop.bootstrap">["agentState"];
type ContextResult = BridgeResult<"local.localContext">;
export type RevitContext = ContextResult["contexts"][number];

export type RevitErrorKind =
  | "DEVICE_NOT_ENROLLED"
  | "AGENT_BUILD_HASH_MISMATCH"
  | "AGENT_UNAVAILABLE"
  | "SIGNED_OUT"
  | "INVALID"
  | "UNKNOWN";

export type RevitConnectionView =
  | { kind: "AGENT_NOT_READY"; agentState: RevitAgentState }
  | { kind: "NEEDS_EXPECTED_HASH" }
  | { kind: "CHECKING" }
  | {
      kind: "RESULT";
      state: ContextResult["state"];
      adapterBuildHash: string | null;
      processId: number | null;
      checkedAt: string;
      contextCount: number;
      stale: boolean;
    }
  | { kind: "ERROR"; errorKind: RevitErrorKind };

export interface RevitConnectionInput {
  agentState: RevitAgentState;
  agentBuildHash: string | null;
  projectId: string;
  expectedHash: string | null;
}

export interface RevitConnectionClock<H = unknown> {
  now(): number;
  setTimeout(fn: () => void, ms: number): H;
  clearTimeout(handle: H): void;
}

export interface RevitConnectionVisibility {
  isVisible(): boolean;
  subscribe(cb: () => void): () => void;
}

export interface RevitConnectionDeps {
  api: RevitConnectionApi;
  clock: RevitConnectionClock;
  visibility: RevitConnectionVisibility;
  randomBytes(n: number): Uint8Array;
  newIntentId(): string;
  refreshBootstrap(): void | Promise<void>;
  /** Observes the contexts of every successful poll; `[]` when the view leaves RESULT or the project changes. */
  onContexts?(contexts: RevitContext[]): void;
}

export const REVIT_POLL_INTERVAL_MS = 15_000;
export const REVIT_STALE_AFTER_MS = 45_000;
const CONTRACT_VERSION = "2.1";

interface HandshakeIntent {
  intentId: string;
  body: {
    workerBuildHash: string;
    expectedAdapterBuildHash: string;
    adapterContractVersion: string;
    nonce: string;
    projectId: string;
  };
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function mapError(statusCode: number, code: string): RevitErrorKind {
  if (statusCode === 409 && code === "DEVICE_NOT_ENROLLED") return "DEVICE_NOT_ENROLLED";
  if (statusCode === 409 && code === "AGENT_BUILD_HASH_MISMATCH") return "AGENT_BUILD_HASH_MISMATCH";
  if (statusCode === 503 && code === "AGENT_UNAVAILABLE") return "AGENT_UNAVAILABLE";
  if (statusCode === 403 && code === "CAPABILITY_NOT_ENABLED") return "SIGNED_OUT";
  if (statusCode === 400) return "INVALID";
  return "UNKNOWN";
}

type Outcome =
  | { type: "ok"; result: ContextResult }
  | { type: "transport"; statusCode: number; code: string }
  | { type: "verdict"; statusCode: number; code: string };

/** Handshakes with the local agent, then polls the Revit context into a single view model. */
export class RevitConnectionController {
  private input: RevitConnectionInput | null = null;
  private view: RevitConnectionView = { kind: "AGENT_NOT_READY", agentState: "OFFLINE" };
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeVisibility: () => void;
  private generation = 0;
  private disposed = false;
  private pollTimer: unknown = null;
  private staleTimer: unknown = null;
  private inFlight = false;
  private handshaken = false;
  private halted = false;
  /** True after a LOCAL_HANDSHAKE_REQUIRED until the retried context call yields a reply. */
  private reHandshaking = false;
  private refreshed = false;
  private lastSuccess: number | null = null;
  private handshakeIntent: HandshakeIntent | null = null;
  private contextIntent: string | null = null;

  constructor(private readonly deps: RevitConnectionDeps) {
    this.unsubscribeVisibility = deps.visibility.subscribe(() => this.onVisibility());
  }

  getState = (): RevitConnectionView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  update(next: RevitConnectionInput): void {
    if (this.disposed) return;
    const prev = this.input;
    this.input = { ...next };
    // A RESULT view fires `[]` itself when restart() leaves it; otherwise the project change does.
    if (prev !== null && prev.projectId !== next.projectId && this.view.kind !== "RESULT") this.emitContexts([]);
    if (
      prev !== null &&
      prev.agentState === next.agentState &&
      prev.agentBuildHash === next.agentBuildHash &&
      prev.projectId === next.projectId &&
      prev.expectedHash === next.expectedHash
    ) {
      return;
    }
    this.restart();
  }

  recheck(): void {
    if (this.disposed || this.input === null) return;
    this.restart();
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.clearPoll();
    this.clearStale();
    this.unsubscribeVisibility();
    this.listeners.clear();
  }

  private restart(): void {
    const input = this.input;
    if (input === null) return;
    this.generation++;
    this.clearPoll();
    this.clearStale();
    this.inFlight = false;
    this.handshaken = false;
    this.halted = false;
    this.reHandshaking = false;
    this.refreshed = false;
    this.lastSuccess = null;
    this.handshakeIntent = null;
    this.contextIntent = null;
    if (input.agentState !== "READY" || input.agentBuildHash === null) {
      this.setView({ kind: "AGENT_NOT_READY", agentState: input.agentState });
      return;
    }
    if (input.expectedHash === null || !isAdapterBuildHash(input.expectedHash)) {
      this.setView({ kind: "NEEDS_EXPECTED_HASH" });
      return;
    }
    this.setView({ kind: "CHECKING" });
    if (!this.deps.visibility.isVisible()) return;
    this.schedule();
    void this.step();
  }

  private runnable(): boolean {
    const input = this.input;
    return (
      !this.disposed &&
      !this.halted &&
      input !== null &&
      input.agentState === "READY" &&
      input.agentBuildHash !== null &&
      input.expectedHash !== null &&
      isAdapterBuildHash(input.expectedHash)
    );
  }

  private onVisibility(): void {
    if (this.disposed) return;
    if (!this.deps.visibility.isVisible()) {
      this.clearPoll();
      this.clearStale();
      return;
    }
    if (!this.runnable()) return;
    this.armStale();
    this.clearPoll();
    this.schedule();
    void this.step();
  }

  private schedule(): void {
    if (this.pollTimer !== null || !this.runnable() || !this.deps.visibility.isVisible()) return;
    this.pollTimer = this.deps.clock.setTimeout(() => {
      this.pollTimer = null;
      if (!this.runnable() || !this.deps.visibility.isVisible()) return;
      this.schedule();
      void this.step();
    }, REVIT_POLL_INTERVAL_MS);
  }

  private clearPoll(): void {
    if (this.pollTimer !== null) this.deps.clock.clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private clearStale(): void {
    if (this.staleTimer !== null) this.deps.clock.clearTimeout(this.staleTimer);
    this.staleTimer = null;
  }

  private armStale(): void {
    this.clearStale();
    const view = this.view;
    if (view.kind !== "RESULT" || this.lastSuccess === null) return;
    const remaining = REVIT_STALE_AFTER_MS - (this.deps.clock.now() - this.lastSuccess);
    if (remaining <= 0) {
      if (!view.stale) this.setView({ ...view, stale: true });
      return;
    }
    if (!this.deps.visibility.isVisible()) return;
    this.staleTimer = this.deps.clock.setTimeout(() => {
      this.staleTimer = null;
      this.armStale();
    }, remaining);
  }

  private async step(): Promise<void> {
    if (!this.runnable() || this.inFlight) return;
    const generation = this.generation;
    this.inFlight = true;
    try {
      // The loop covers the one allowed re-handshake followed by its context retry.
      for (;;) {
        const wasHandshake = !this.handshaken;
        const outcome = wasHandshake ? await this.handshake() : await this.context();
        if (generation !== this.generation || this.disposed) return;
        const again = this.apply(outcome, wasHandshake);
        if (!again || generation !== this.generation) return;
      }
    } finally {
      if (generation === this.generation) this.inFlight = false;
    }
  }

  private async handshake(): Promise<Outcome> {
    const input = this.input;
    if (input === null || input.agentBuildHash === null || input.expectedHash === null) {
      return { type: "transport", statusCode: 0, code: "" };
    }
    if (this.handshakeIntent === null) {
      this.handshakeIntent = {
        intentId: this.deps.newIntentId(),
        body: {
          workerBuildHash: input.agentBuildHash,
          expectedAdapterBuildHash: input.expectedHash.trim().toLowerCase(),
          adapterContractVersion: CONTRACT_VERSION,
          nonce: toHex(this.deps.randomBytes(32)),
          projectId: input.projectId,
        },
      };
    }
    const intent = this.handshakeIntent;
    return this.classify(() =>
      this.deps.api.localHandshake({ header: {}, body: intent.body }, { intentId: intent.intentId }),
    );
  }

  private async context(): Promise<Outcome> {
    const input = this.input;
    if (input === null) return { type: "transport", statusCode: 0, code: "" };
    if (this.contextIntent === null) this.contextIntent = this.deps.newIntentId();
    const intentId = this.contextIntent;
    const projectId = input.projectId;
    return this.classify(() =>
      this.deps.api.localContext({ path: { projectId }, header: {}, body: { projectId } }, { intentId }),
    );
  }

  private async classify(
    call: () => Promise<{ result: ContextResult } | { statusCode: number; error: { code: string } }>,
  ): Promise<Outcome> {
    try {
      const frame = await call();
      if ("error" in frame) {
        const { statusCode } = frame;
        const code = frame.error.code;
        return statusCode >= 500 ? { type: "transport", statusCode, code } : { type: "verdict", statusCode, code };
      }
      return { type: "ok", result: frame.result };
    } catch {
      return { type: "transport", statusCode: 0, code: "" };
    }
  }

  /** Returns true when the loop should immediately issue the next request. */
  private apply(outcome: Outcome, wasHandshake: boolean): boolean {
    if (outcome.type === "ok") {
      if (wasHandshake) this.handshakeIntent = null;
      else this.contextIntent = null;
      this.lastSuccess = this.deps.clock.now();
      const r = outcome.result;
      if (wasHandshake) {
        this.handshaken = true;
        // After a forced re-handshake the pending context retry follows at once.
        if (this.reHandshaking) {
          this.setResult(r);
          return true;
        }
      }
      this.reHandshaking = false;
      this.setResult(r);
      return false;
    }
    if (outcome.type === "transport") {
      if (this.view.kind !== "RESULT") {
        this.setView({
          kind: "ERROR",
          errorKind: outcome.statusCode === 503 ? "AGENT_UNAVAILABLE" : "UNKNOWN",
        });
      }
      return false;
    }
    // A 4xx verdict releases the intent.
    if (wasHandshake) this.handshakeIntent = null;
    else this.contextIntent = null;
    if (!wasHandshake && outcome.statusCode === 409 && outcome.code === "LOCAL_HANDSHAKE_REQUIRED") {
      if (this.reHandshaking) {
        this.reHandshaking = false;
        this.halted = true;
        this.clearPoll();
        this.clearStale();
        this.setView({ kind: "ERROR", errorKind: "UNKNOWN" });
        return false;
      }
      this.reHandshaking = true;
      this.handshaken = false;
      return true;
    }
    this.reHandshaking = false;
    this.clearStale();
    const errorKind = mapError(outcome.statusCode, outcome.code);
    if (errorKind === "AGENT_BUILD_HASH_MISMATCH" && !this.refreshed) {
      this.refreshed = true;
      try {
        void Promise.resolve(this.deps.refreshBootstrap()).catch(() => undefined);
      } catch {
        // A failed refresh must not break polling.
      }
    }
    this.setView({ kind: "ERROR", errorKind });
    return false;
  }

  private emitContexts(contexts: RevitContext[]): void {
    if (this.disposed) return;
    try {
      this.deps.onContexts?.(contexts);
    } catch {
      // A failing observer must not break polling.
    }
  }

  private setResult(r: ContextResult): void {
    this.setView({
      kind: "RESULT",
      state: r.state,
      adapterBuildHash: r.adapterBuildHash,
      processId: r.processId,
      contextCount: r.contexts.length,
      checkedAt: r.checkedAt,
      stale: false,
    });
    this.armStale();
    this.emitContexts(r.contexts);
  }

  private setView(view: RevitConnectionView): void {
    const left = this.view.kind === "RESULT" && view.kind !== "RESULT";
    this.view = view;
    if (this.disposed) return;
    if (left) this.emitContexts([]);
    for (const l of this.listeners) l();
  }
}
