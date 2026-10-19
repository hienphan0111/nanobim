import { useCallback, useSyncExternalStore } from "react";
import { evaluateAction, type ActionDecision, type OfflineAction, type OfflineState } from "@mach-bim/offline-core";

export type NetworkEventType = "online" | "offline";

export interface NetworkSource {
  isOnline(): boolean;
  addListener(type: NetworkEventType, fn: () => void): () => void;
}

export interface NetworkState {
  online: boolean;
}

/** `navigator.onLine` plus window online/offline events. */
export const browserNetworkSource: NetworkSource = {
  isOnline: () => navigator.onLine,
  addListener: (type, fn) => {
    window.addEventListener(type, fn);
    return () => window.removeEventListener(type, fn);
  },
};

/** Framework-free network state; listeners attach on construction and are removed by `dispose()`. */
export class NetworkStatusStore {
  private state: NetworkState;
  private readonly listeners = new Set<() => void>();
  private readonly detach: Array<() => void>;

  constructor(private readonly source: NetworkSource = browserNetworkSource) {
    this.state = { online: source.isOnline() };
    this.detach = [
      source.addListener("online", () => this.set(true)),
      source.addListener("offline", () => this.set(false)),
    ];
  }

  getState = (): NetworkState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Input for `evaluateAction`. Cache, agent session and draft ACK do not exist in this
   * client yet, so those flags take the most restrictive value.
   */
  offlineState(authState: string): OfflineState {
    return {
      online: this.state.online,
      tokenValid: authState === "SIGNED_IN",
      cacheWithinTtl: false,
      policyAllowsCache: false,
      localSessionValid: false,
      draftAcked: false,
    };
  }

  dispose(): void {
    for (const off of this.detach.splice(0)) off();
    this.listeners.clear();
  }

  private set(online: boolean): void {
    if (this.state.online === online) return;
    this.state = { online };
    for (const l of [...this.listeners]) l();
  }
}

export type OfflineDecision = (action: OfflineAction) => ActionDecision;

/** Re-renders on network changes and returns a decision function for the given auth state. */
export function useOfflineDecision(store: NetworkStatusStore, authState: string): OfflineDecision {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return useCallback(
    (action) => evaluateAction(action, { ...store.offlineState(authState), online: state.online }),
    [store, authState, state],
  );
}
