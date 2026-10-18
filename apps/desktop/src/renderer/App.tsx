import { useEffect, useMemo, useSyncExternalStore, useState } from "react";
import { ROUTE_IDS } from "@mach-bim/app-routes";
import { AuthController, type AuthViewState, type Bootstrap } from "./auth-controller.js";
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
        {state.status === "ready" && <Ready initial={state.data} />}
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

function Ready({ initial }: { initial: Bootstrap }) {
  const controller = useMemo(() => new AuthController(window.machBim, initial), [initial]);
  useEffect(() => {
    controller.resumeSignIn();
    return () => controller.dispose();
  }, [controller]);
  const view = useSyncExternalStore(controller.subscribe, controller.getState);
  return (
    <>
      <p>{desktopMessages.rendererSession}: {view.bootstrap.rendererSessionId}</p>
      <AuthPanel
        view={view}
        onSignIn={() => void controller.signIn()}
        onSignOut={() => void controller.signOut()}
      />
      <p>{desktopMessages.enabledMethods} ({view.bootstrap.enabledMethods.length}):</p>
      <ul>
        {view.bootstrap.enabledMethods.map((m) => (
          <li key={m}>{m}</li>
        ))}
      </ul>
    </>
  );
}
