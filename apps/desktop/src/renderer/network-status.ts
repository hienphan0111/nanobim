import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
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

const noSubscribe = (): (() => void) => () => {};
const noState = (): null => null;

/**
 * Re-renders on network changes and returns a decision function for the given auth state.
 * A `null` store (before the owner's mount effect ran) yields `undefined`, which pages treat as unknown.
 */
export function useOfflineDecision(store: NetworkStatusStore, authState: string): OfflineDecision;
export function useOfflineDecision(store: NetworkStatusStore | null, authState: string): OfflineDecision | undefined;
export function useOfflineDecision(store: NetworkStatusStore | null, authState: string): OfflineDecision | undefined {
  const getState = store?.getState ?? noState;
  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, getState, getState);
  return useMemo(() => {
    if (store === null || state === null) return undefined;
    return (action: OfflineAction) => evaluateAction(action, { ...store.offlineState(authState), online: state.online });
  }, [store, authState, state]);
}

/**
 * Gate for one action. `blocked` drives the disabled button and reason; `canSubmit` is a stable
 * predicate for controllers that always reads the latest decision. An unknown decision allows.
 */
export function useActionGate(
  decision: OfflineDecision | undefined,
  action: OfflineAction,
): { blocked: boolean; canSubmit: () => boolean } {
  const latest = useRef(decision);
  useEffect(() => {
    latest.current = decision;
  });
  const canSubmit = useCallback(() => latest.current?.(action).allowed !== false, [action]);
  return { blocked: decision?.(action).allowed === false, canSubmit };
}
