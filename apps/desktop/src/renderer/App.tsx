import { useEffect, useState } from "react";
import { ROUTE_IDS } from "@mach-bim/app-routes";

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
            ? { status: "error", message: `${frame.error.code}: ${frame.error.message}` }
            : { status: "ready", data: frame.result },
        ),
      )
      .catch((error: unknown) =>
        setState({ status: "error", message: error instanceof Error ? error.message : String(error) }),
      );
  }, []);

  return (
    <>
      <nav aria-label="Routes">
        {ROUTE_IDS.map((id) => (
          <a key={id} href={`#/${id}`} aria-current={id === route ? "page" : undefined}>
            {id}
          </a>
        ))}
      </nav>
      <main>
        <h1>Mach BIM</h1>
        <p>App version: {__APP_VERSION__}</p>
        <p>Route: {route}</p>
        {state.status === "loading" && <p>Loading…</p>}
        {state.status === "error" && <p role="alert">Bootstrap failed: {state.message}</p>}
        {state.status === "ready" && (
          <>
            <p>Renderer session: {state.data.rendererSessionId}</p>
            <p>Enabled methods ({state.data.enabledMethods.length}):</p>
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
