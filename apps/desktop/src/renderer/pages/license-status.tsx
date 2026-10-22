import { useEffect, useState, useSyncExternalStore } from "react";
import { desktopMessages } from "../messages.js";
import { LicenseStatusController, type EntitlementSummary, type LicenseStatusApi } from "./license-status-controller.js";
import { licenseStatusMessages as t } from "./license-status-messages.js";

const stateLabel: Record<EntitlementSummary["state"], string> = {
  ACTIVE: t.stateActive,
  GRACE: t.stateGrace,
  EXPIRED: t.stateExpired,
  NO_SEAT: t.stateNoSeat,
};

const GETTER = "shared.getEntitlements";

/** Renders nothing unless the bridge advertises `shared.getEntitlements` (signed in). */
export function LicenseStatusSection({
  api,
  bootstrap,
  onLoaded,
}: {
  api: { shared: LicenseStatusApi };
  bootstrap: { enabledMethods: readonly string[] };
  onLoaded?: () => void | Promise<void>;
}) {
  if (!bootstrap.enabledMethods.includes(GETTER)) return null;
  return <LicenseStatusLoader api={api} onLoaded={onLoaded} />;
}

function LicenseStatusLoader({ api, onLoaded }: { api: { shared: LicenseStatusApi }; onLoaded?: () => void | Promise<void> }) {
  const [session, setSession] = useState<{ api: typeof api; controller: LicenseStatusController } | null>(null);
  useEffect(() => {
    const controller = new LicenseStatusController(api.shared, onLoaded);
    setSession({ api, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api]);
  if (session === null || session.api !== api) return <p>{desktopMessages.loading}</p>;
  return <LicenseStatusContent controller={session.controller} />;
}

function formatLocal(iso: string): string {
  return new Date(iso).toLocaleString();
}

function LicenseStatusContent({ controller }: { controller: LicenseStatusController }) {
  const { status, entitlements, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <section aria-labelledby="license-status-title">
      <h2 id="license-status-title">{t.title}</h2>
      {status === "loading" && <p>{desktopMessages.loading}</p>}
      {error !== null && <p role="alert">{t.failed}</p>}
      {entitlements !== null && (
        <>
          <dl>
            <dt>{t.state}</dt>
            <dd>{stateLabel[entitlements.state]}</dd>
            <dt>{t.exp}</dt>
            <dd>{formatLocal(entitlements.exp)}</dd>
            <dt>{t.checkedAt}</dt>
            <dd>{formatLocal(entitlements.checkedAt)}</dd>
            <dt>{t.timeZone}</dt>
            <dd>{timeZone}</dd>
          </dl>
          <h3>{t.modules}</h3>
          <ul>
            {entitlements.modules.map((m) => (
              <li key={m.moduleId}>
                <code>{m.moduleId}</code>: {m.enabled ? t.moduleEnabled : t.moduleDisabled}
                {!m.enabled && m.reasonCode !== undefined && (
                  <>
                    {" "}
                    ({t.reason}: <code>{m.reasonCode}</code>)
                  </>
                )}
              </li>
            ))}
          </ul>
          {entitlements.interim === true && <p role="note">{t.interim}</p>}
        </>
      )}
      <button type="button" disabled={status === "loading"} onClick={() => void controller.load()}>
        {t.reload}
      </button>
    </section>
  );
}
