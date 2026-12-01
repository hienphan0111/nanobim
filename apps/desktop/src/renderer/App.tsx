import { useEffect, useMemo, useSyncExternalStore, useState, type ReactNode } from "react";
import { parseRoute, ROUTE_IDS, type RouteId } from "@mach-bim/app-routes";
import { AuthController, type AuthViewState, type Bootstrap } from "./auth-controller.js";
import { applyAppearance } from "./appearance.js";
import { CurrentProjectStore } from "./current-project.js";
import { PreferencesStore } from "./preferences-store.js";
import { InboxPanel } from "./notifications/InboxPanel.js";
import { pendingIssueOpen } from "./pages/pending-issue-open.js";
import { PageOutlet } from "./pages/registry.js";
import { NetworkStatusStore, useOfflineDecision, type NetworkSource } from "./network-status.js";
import { bootstrapErrorMessage, desktopMessages } from "./messages.js";
import { Icon } from "./ui/icons.js";
import { NAV_GROUPS, ROUTE_META } from "./ui/route-meta.js";

type State = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; data: Bootstrap };

// Read at render time: Vite defines it at build time, tests stub it (or not) per case.
const appVersion = (): string => (typeof __APP_VERSION__ === "undefined" ? "" : __APP_VERSION__);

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

  if (state.status === "ready") return <Ready initial={state.data} route={route} />;
  return (
    <CenteredScreen>
      {state.status === "loading" && <p className="muted">{desktopMessages.loading}</p>}
      {state.status === "error" && <p role="alert">{state.message}</p>}
    </CenteredScreen>
  );
}

function Brand() {
  return (
    <div className="brand">
      <div className="mark">m</div>
      <div>
        <div className="brand-name">{desktopMessages.shell.brand}</div>
        <small>{desktopMessages.shell.tagline}</small>
      </div>
    </div>
  );
}

/** Pre-sign-in screens (loading, bootstrap error, signed out): brand card in the middle of the window. */
function CenteredScreen({ children }: { children: ReactNode }) {
  return (
    <main className="auth-screen" id="mainContent">
      <div className="auth-card">
        <Brand />
        {children}
        <p className="auth-version">{desktopMessages.appVersion} {appVersion()}</p>
      </div>
    </main>
  );
}

function Sidebar({ route, footer }: { route: string; footer: ReactNode }) {
  return (
    <aside className="sidebar" aria-label={desktopMessages.routes}>
      <Brand />
      <nav aria-label={desktopMessages.routes}>
        {NAV_GROUPS.map((group) => (
          <div key={group.label}>
            <div className="nav-label">{group.label}</div>
            {group.routes.map((id) => (
              <a
                key={id}
                className={id === route ? "nav-link active" : "nav-link"}
                href={`#/${id}`}
                aria-current={id === route ? "page" : undefined}
              >
                <Icon name={ROUTE_META[id].icon} />
                <span>{ROUTE_META[id].label}</span>
              </a>
            ))}
          </div>
        ))}
      </nav>
      <div className="sidebar-foot">{footer}</div>
    </aside>
  );
}

function Topbar({ route, project, actions }: { route: string; project: CurrentProjectStore; actions: ReactNode }) {
  const current = useSyncExternalStore(project.subscribe, project.getState, project.getState);
  const label = (ROUTE_IDS as readonly string[]).includes(route) ? ROUTE_META[route as RouteId].label : route;
  return (
    <header className="topbar">
      <div className="breadcrumb">
        {current === null ? (
          <a href="#/project-management">{desktopMessages.shell.noProject}</a>
        ) : (
          <span title={current.code}>{current.name}</span>
        )}
        <Icon name="chevron" />
        <b>{label}</b>
      </div>
      <div className="top-actions">{actions}</div>
    </header>
  );
}

export function AuthPanel({
  view,
  onSignIn,
  onSignOut,
  displayName = null,
}: {
  view: AuthViewState;
  onSignIn: () => void;
  onSignOut: () => void;
  /** The backend display name of the signed-in user; null while loading or when the lookup failed. */
  displayName?: string | null;
}) {
  const { bootstrap, signingIn, error } = view;
  const canSignIn =
    (bootstrap.authState === "SIGNED_OUT" || bootstrap.authState === "EXPIRED") &&
    bootstrap.enabledMethods.includes("auth.signIn");
  if (bootstrap.authState === "SIGNED_IN") {
    return (
      <div className="profile">
        <div className="avatar"><Icon name="user" /></div>
        <div className="profile-text">
          <strong>{desktopMessages.shell.signedIn}</strong>
          {bootstrap.userId !== null && <small title={bootstrap.userId}>{displayName ?? bootstrap.userId}</small>}
        </div>
        {!signingIn && (
          <button type="button" className="button small ghost" onClick={onSignOut}>{desktopMessages.signOut}</button>
        )}
        {error !== null && <p role="alert">{error}</p>}
      </div>
    );
  }
  return (
    <div className="stack">
      <p className="muted">{desktopMessages.shell.authStates[bootstrap.authState] ?? bootstrap.authState}</p>
      {(canSignIn || signingIn) && (
        <button type="button" className="button primary" disabled={signingIn} onClick={onSignIn}>
          {signingIn ? desktopMessages.signingIn : desktopMessages.signIn}
        </button>
      )}
      {error !== null && <p role="alert">{error}</p>}
    </div>
  );
}

export function NetworkBanner({ store, authState }: { store: NetworkStatusStore; authState: string }) {
  const decision = useOfflineDecision(store, authState);
  // Offline-only: while online the same action is allowed.
  if (authState !== "SIGNED_IN" || decision("ISSUE_MUTATION").allowed) return null;
  return (
    <div className="app-body">
      <div className="workspace-note" role="status">
        <Icon name="alert" />
        <span>{desktopMessages.offlineBanner}</span>
      </div>
    </div>
  );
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

/**
 * `issues/<issueId>` is the issues page plus a one-shot request to open that issue. The request is
 * made before the page renders, and the page is keyed by the full route so a new link remounts it.
 */
function useRouteTarget(route: string): string {
  return useMemo(() => {
    const parsed = parseRoute(route);
    if (parsed?.id !== "issues" || parsed.issueId === undefined) return route;
    pendingIssueOpen.request(parsed.issueId);
    return "issues";
  }, [route]);
}

export function Ready({ initial, route: fullRoute, networkSource }: { initial: Bootstrap; route: string; networkSource?: NetworkSource }) {
  const route = useRouteTarget(fullRoute);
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
  const signedIn = view.bootstrap.authState === "SIGNED_IN" && view.bootstrap.userId !== null;
  const [profile, setProfile] = useState<{ userId: string; displayName: string } | null>(null);
  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    window.machBim.shared
      .getCurrentUser({})
      .then((frame) => {
        if (!cancelled && "result" in frame) setProfile({ userId: frame.result.userId, displayName: frame.result.displayName });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [signedIn, view.bootstrap.userId]);
  const shownName = signedIn && profile?.userId === view.bootstrap.userId ? profile.displayName : null;
  const auth = (
    <AuthPanel displayName={shownName} view={view} onSignIn={() => void controller.signIn()} onSignOut={() => void controller.signOut()} />
  );
  if (view.bootstrap.authState !== "SIGNED_IN") return <CenteredScreen>{auth}</CenteredScreen>;
  return (
    <>
      <a className="skip-link" href="#mainContent">{desktopMessages.shell.skipToContent}</a>
      <div className="shell">
        <Sidebar route={route} footer={auth} />
        <div className="workspace">
          <Topbar route={route} project={project} actions={<InboxPanel api={window.machBim} events={window.machBim.events} project={project} preferences={preferences} />} />
          {network !== null && <NetworkBanner store={network} authState={view.bootstrap.authState} />}
          <main className="main" id="mainContent" tabIndex={-1}>
            <NetworkPageOutlet key={fullRoute} store={network} route={route} bootstrap={view.bootstrap} project={project} preferences={preferences} refreshBootstrap={controller.refreshBootstrap} />
          </main>
          <footer className="app-status">
            <span>{desktopMessages.shell.statusName} · {desktopMessages.appVersion} {appVersion()}</span>
          </footer>
        </div>
      </div>
    </>
  );
}
