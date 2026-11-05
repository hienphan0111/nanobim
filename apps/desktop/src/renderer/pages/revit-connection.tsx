import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Bootstrap } from "../auth-controller.js";
import { ExpectedAdapterHashStore, isAdapterBuildHash } from "../expected-adapter-hash.js";
import { formatInZone } from "../format-time.js";
import { revitConnectionMessages as m } from "./revit-connection-messages.js";
import {
  RevitConnectionController,
  type RevitConnectionApi,
  type RevitConnectionDeps,
  type RevitConnectionView,
  type RevitContext,
} from "./revit-connection-controller.js";

export interface RevitConnectionSectionProps {
  api: RevitConnectionApi;
  bootstrap: Pick<Bootstrap, "agentState" | "agentBuildHash">;
  projectId: string;
  timezone: string;
  refreshBootstrap?: () => void | Promise<void>;
  /** Called after every successful context poll, and with `[]` when the view leaves RESULT or the project changes. */
  onContexts?: (contexts: RevitContext[]) => void;
  /** Test seam. */
  store?: ExpectedAdapterHashStore;
  /** Test seam: overrides for the controller's clock / visibility / randomness / ids. */
  deps?: Partial<Omit<RevitConnectionDeps, "api" | "refreshBootstrap">>;
}

function safeStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

const defaultVisibility = {
  isVisible: () => document.visibilityState !== "hidden",
  subscribe(cb: () => void) {
    document.addEventListener("visibilitychange", cb);
    return () => document.removeEventListener("visibilitychange", cb);
  },
};

const defaultClock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

function viewText(view: RevitConnectionView): string {
  switch (view.kind) {
    case "AGENT_NOT_READY":
      return m.agentNotReady(view.agentState);
    case "NEEDS_EXPECTED_HASH":
      return m.needsExpectedHash;
    case "CHECKING":
      return m.checking;
    case "RESULT":
      switch (view.state) {
        case "READY":
          return m.ready(view.processId);
        case "NO_REVIT":
          return m.noRevit;
        case "RESTART_REVIT_REQUIRED":
          return m.restartRevitRequired;
        case "UNSUPPORTED":
          return m.unsupported;
        case "BUSY":
          return m.busy;
        default:
          return m.unknown;
      }
    case "ERROR":
      switch (view.errorKind) {
        case "DEVICE_NOT_ENROLLED":
          return m.deviceNotEnrolled;
        case "AGENT_BUILD_HASH_MISMATCH":
          return m.agentBuildHashMismatch;
        case "AGENT_UNAVAILABLE":
          return m.agentUnavailable;
        case "SIGNED_OUT":
          return m.signedOut;
        case "INVALID":
          return m.invalid;
        default:
          return m.unknown;
      }
  }
}

export function RevitConnectionSection(props: RevitConnectionSectionProps) {
  const { api, bootstrap, projectId, timezone, refreshBootstrap, deps } = props;
  const [ownStore] = useState(() => new ExpectedAdapterHashStore(safeStorage()));
  const store = props.store ?? ownStore;
  const storeState = useSyncExternalStore(
    (l) => store.subscribe(l),
    () => store.getState(),
    () => store.getState(),
  );
  const { localHandshake, localContext } = api;
  const refreshRef = useRef(refreshBootstrap);
  refreshRef.current = refreshBootstrap;
  const onContextsRef = useRef(props.onContexts);
  onContextsRef.current = props.onContexts;
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const [controller, setController] = useState<RevitConnectionController | null>(null);

  // Layout effects: the controller is created and fed its input before the first paint, so the live
  // region never shows (or announces) a placeholder state such as "OFFLINE" or "needs hash".
  useLayoutEffect(() => {
    const c = new RevitConnectionController({
      api: { localHandshake, localContext },
      clock: defaultClock,
      visibility: defaultVisibility,
      randomBytes,
      newIntentId: () => crypto.randomUUID(),
      ...depsRef.current,
      refreshBootstrap: () => refreshRef.current?.(),
      onContexts: (contexts) => onContextsRef.current?.(contexts),
    });
    setController(c);
    return () => {
      c.dispose();
      setController(null);
    };
  }, [localHandshake, localContext]);

  const { agentState, agentBuildHash } = bootstrap;
  useLayoutEffect(() => {
    controller?.update({ agentState, agentBuildHash, projectId, expectedHash: storeState.hash });
  }, [controller, agentState, agentBuildHash, projectId, storeState.hash]);

  const view = useSyncExternalStore(
    controller?.subscribe ?? subscribeNone,
    controller?.getState ?? initialView,
    controller?.getState ?? initialView,
  );

  const draftInvalid = storeState.draft.trim() !== "" && !isAdapterBuildHash(storeState.draft);
  const recheckDisabled = controller === null || view.kind === "AGENT_NOT_READY" || view.kind === "NEEDS_EXPECTED_HASH";
  const result = view.kind === "RESULT" ? view : null;
  let matchedText: string | null = null;
  if (result !== null) {
    if (result.contextCount > 0) matchedText = m.matchedModels(result.contextCount);
    else if (result.state === "READY") matchedText = m.noMatchedModels;
  }

  return (
    <section aria-labelledby="revit-connection-title">
      <h3 id="revit-connection-title">{m.title}</h3>
      <div role="status" aria-live="polite">
        <p>
          {viewText(view)}
          {result?.stale === true && ` ${m.stale(formatInZone(result.checkedAt, timezone))}`}
        </p>
        {matchedText !== null && <p>{matchedText}</p>}
        {view.kind === "ERROR" && view.errorKind === "DEVICE_NOT_ENROLLED" && (
          <a href="#/app-settings">{m.deviceNotEnrolledLink}</a>
        )}
        {result !== null && (
          <dl>
            <dt>{m.adapterHash}</dt>
            <dd title={result.adapterBuildHash ?? undefined}>
              {result.adapterBuildHash === null ? m.noValue : result.adapterBuildHash.slice(0, 12)}
            </dd>
            <dt>{m.checkedAt}</dt>
            <dd>{formatInZone(result.checkedAt, timezone)}</dd>
          </dl>
        )}
      </div>
      <div>
        <label htmlFor="revit-expected-hash">{m.hashLabel}</label>
        {/* shortcut: dev-entered expected hash; replace with the signed release manifest in P7. */}
        <input
          id="revit-expected-hash"
          type="text"
          value={storeState.draft}
          aria-invalid={draftInvalid}
          aria-describedby={draftInvalid ? "revit-expected-hash-error" : undefined}
          onChange={(e) => store.setDraft(e.target.value)}
          spellCheck={false}
          autoComplete="off"
        />
        {draftInvalid && <p id="revit-expected-hash-error">{m.hashInvalid}</p>}
      </div>
      {result !== null && result.state === "RESTART_REVIT_REQUIRED" && result.adapterBuildHash !== null && (
        <button type="button" onClick={() => store.use(result.adapterBuildHash!)}>
          {m.useHash}
        </button>
      )}
      <button type="button" disabled={recheckDisabled} onClick={() => controller?.recheck()}>
        {m.recheck}
      </button>
    </section>
  );
}

const INITIAL: RevitConnectionView = { kind: "NEEDS_EXPECTED_HASH" };
const initialView = (): RevitConnectionView => INITIAL;
const subscribeNone = () => () => undefined;

/** Shown instead of the section when the local methods are not enabled. */
export function RevitConnectionSignedOut() {
  return (
    <section aria-labelledby="revit-connection-title">
      <h3 id="revit-connection-title">{m.title}</h3>
      <div role="status" aria-live="polite">
        <p>{m.signedOut}</p>
      </div>
    </section>
  );
}
