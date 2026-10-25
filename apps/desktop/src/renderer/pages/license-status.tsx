import { useEffect, useState, useSyncExternalStore } from "react";
import { formatInZone } from "../format-time.js";
import type { PreferencesStore } from "../preferences-store.js";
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
  preferences,
  onLoaded,
}: {
  api: { shared: LicenseStatusApi };
  preferences: PreferencesStore;
  bootstrap: { enabledMethods: readonly string[] };
  onLoaded?: () => void | Promise<void>;
}) {
  if (!bootstrap.enabledMethods.includes(GETTER)) return null;
  return <LicenseStatusLoader api={api} preferences={preferences} onLoaded={onLoaded} />;
}

function LicenseStatusLoader({ api, preferences, onLoaded }: { api: { shared: LicenseStatusApi }; preferences: PreferencesStore; onLoaded?: () => void | Promise<void> }) {
  const [session, setSession] = useState<{ api: typeof api; controller: LicenseStatusController } | null>(null);
  useEffect(() => {
    const controller = new LicenseStatusController(api.shared, onLoaded);
    setSession({ api, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api]);
  if (session === null || session.api !== api) return <p>{desktopMessages.loading}</p>;
  return <LicenseStatusContent controller={session.controller} preferences={preferences} />;
}

function LicenseStatusContent({ controller, preferences }: { controller: LicenseStatusController; preferences: PreferencesStore }) {
  const { status, entitlements, error } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { timezoneDisplay: timeZone } = useSyncExternalStore(preferences.subscribe, preferences.getState, preferences.getState);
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
            <dd>{formatInZone(entitlements.exp, timeZone)}</dd>
            <dt>{t.checkedAt}</dt>
            <dd>{formatInZone(entitlements.checkedAt, timeZone)}</dd>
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
