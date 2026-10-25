import { useEffect, useMemo, useSyncExternalStore, useState } from "react";
import { ROUTE_IDS } from "@mach-bim/app-routes";
import { AuthController, type AuthViewState, type Bootstrap } from "./auth-controller.js";
import { applyAppearance } from "./appearance.js";
import { CurrentProjectStore } from "./current-project.js";
import { PreferencesStore } from "./preferences-store.js";
import { InboxPanel } from "./notifications/InboxPanel.js";
import { PageOutlet } from "./pages/registry.js";
import { NetworkStatusStore, useOfflineDecision, type NetworkSource } from "./network-status.js";
import { bootstrapErrorMessage, desktopMessages } from "./messages.js";

type State = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; data: Bootstrap };

const currentRoute = (): string => window.location.hash.replace(/^#\/?/, "") || ROUTE_IDS[0];

export function App() {
  const [state, setState] = useState<State>({ status: "loading" });
  const [route, setRoute] = useState(currentRoute);

  useEffect(() => {
    const onHash = (): void => setRoute(currentRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    window.machBim.desktop
      .bootstrap({})
      .then((frame) =>
        setState(
          "error" in frame
            ? { status: "error", message: `${frame.error.code}: ${bootstrapErrorMessage(frame.error.code)}` }
            : { status: "ready", data: frame.result },
        ),
      )
      .catch(() =>
        setState({ status: "error", message: desktopMessages.bootstrapFailed }),
      );
  }, []);

  return (
    <>
      <nav aria-label={desktopMessages.routes}>
        {ROUTE_IDS.map((id) => (
          <a key={id} href={`#/${id}`} aria-current={id === route ? "page" : undefined}>
            {id}
          </a>
        ))}
      </nav>
      <main>
        <h1>{desktopMessages.title}</h1>
        <p>{desktopMessages.appVersion}: {__APP_VERSION__}</p>
        <p>{desktopMessages.route}: {route}</p>
        {state.status === "loading" && <p>{desktopMessages.loading}</p>}
        {state.status === "error" && <p role="alert">{state.message}</p>}
        {state.status === "ready" && <Ready initial={state.data} route={route} />}
      </main>
    </>
  );
}

export function AuthPanel({
  view,
  onSignIn,
  onSignOut,
}: {
  view: AuthViewState;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  const { bootstrap, signingIn, error } = view;
  const canSignIn =
    (bootstrap.authState === "SIGNED_OUT" || bootstrap.authState === "EXPIRED") &&
    bootstrap.enabledMethods.includes("auth.signIn");
  return (
    <>
      <p>{desktopMessages.authState}: {bootstrap.authState}</p>
      {bootstrap.userId !== null && <p>{desktopMessages.userId}: {bootstrap.userId}</p>}
      {(canSignIn || signingIn) && (
        <button type="button" disabled={signingIn} onClick={onSignIn}>
          {signingIn ? desktopMessages.signingIn : desktopMessages.signIn}
        </button>
      )}
      {bootstrap.authState === "SIGNED_IN" && !signingIn && (
        <button type="button" onClick={onSignOut}>{desktopMessages.signOut}</button>
      )}
      {error !== null && <p role="alert">{error}</p>}
    </>
  );
}

export function NetworkBanner({ store, authState }: { store: NetworkStatusStore; authState: string }) {
  const decision = useOfflineDecision(store, authState);
  // Offline-only: while online the same action is allowed.
  if (authState !== "SIGNED_IN" || decision("ISSUE_MUTATION").allowed) return null;
  return <p role="status">{desktopMessages.offlineBanner}</p>;
}

function NetworkPageOutlet({
  store,
  route,
  bootstrap,
  project,
  preferences,
  refreshBootstrap,
}: {
  store: NetworkStatusStore | null;
  route: string;
  bootstrap: Bootstrap;
  project: CurrentProjectStore;
  preferences: PreferencesStore;
  refreshBootstrap: () => Promise<void>;
}) {
  // One element type before and after the store arrives, so the page is not remounted when it does.
  const offlineDecision = useOfflineDecision(store, bootstrap.authState);
  return (
    <PageOutlet
      route={route}
      api={window.machBim}
      events={window.machBim.events}
      bootstrap={bootstrap}
      project={project}
      preferences={preferences}
      offlineDecision={offlineDecision}
      refreshBootstrap={refreshBootstrap}
    />
  );
}

export function Ready({ initial, route, networkSource }: { initial: Bootstrap; route: string; networkSource?: NetworkSource }) {
  const controller = useMemo(() => new AuthController(window.machBim, initial), [initial]);
  const project = useMemo(() => new CurrentProjectStore(), []);
  const preferences = useMemo(() => new PreferencesStore(), []);
  useEffect(() => {
    const apply = (): void => applyAppearance(preferences.getState());
    apply();
    const stopApply = preferences.subscribe(apply);
    let disposed = false;
    let stopBind: (() => void) | undefined;
    // StrictMode replays setup/cleanup synchronously; only the surviving effect starts a load.
    queueMicrotask(() => {
      if (!disposed) stopBind = preferences.bindToAuth(controller, window.machBim);
    });
    const stop = project.clearOnSignOut(controller);
    controller.resumeSignIn();
    return () => {
      disposed = true;
      stop();
      stopBind?.();
      stopApply();
      controller.dispose();
    };
  }, [controller, project, preferences]);
  const view = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const [network, setNetwork] = useState<NetworkStatusStore | null>(null);
  // Created in the effect so StrictMode's setup replay gets a fresh, undisposed store.
  useEffect(() => {
    const store = new NetworkStatusStore(networkSource);
    setNetwork(store);
    return () => {
      store.dispose();
      setNetwork(null);
    };
  }, [networkSource]);
  return (
    <>
      {network !== null && <NetworkBanner store={network} authState={view.bootstrap.authState} />}
      <p>{desktopMessages.rendererSession}: {view.bootstrap.rendererSessionId}</p>
      <AuthPanel
        view={view}
        onSignIn={() => void controller.signIn()}
        onSignOut={() => void controller.signOut()}
      />
      {view.bootstrap.authState === "SIGNED_IN" && <InboxPanel api={window.machBim} preferences={preferences} />}
      {view.bootstrap.authState === "SIGNED_IN" && (
        <section>
          <NetworkPageOutlet store={network} route={route} bootstrap={view.bootstrap} project={project} preferences={preferences} refreshBootstrap={controller.refreshBootstrap} />
        </section>
      )}
      <p>{desktopMessages.enabledMethods} ({view.bootstrap.enabledMethods.length}):</p>
      <ul>
        {view.bootstrap.enabledMethods.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
    </>
  );
}
