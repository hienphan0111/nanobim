import { useEffect, useState } from "react";
import { ROUTE_IDS } from "@mach-bim/app-routes";
import { bootstrapErrorMessage, desktopMessages } from "./messages.js";

type Bootstrap = { rendererSessionId: string; enabledMethods: string[] };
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
        {state.status === "ready" && (
          <>
            <p>{desktopMessages.rendererSession}: {state.data.rendererSessionId}</p>
            <p>{desktopMessages.enabledMethods} ({state.data.enabledMethods.length}):</p>
            <ul>
              {state.data.enabledMethods.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </>
        )}
      </main>
    </>
  );
}
