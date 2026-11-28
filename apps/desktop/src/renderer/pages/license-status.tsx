import { useEffect, useState, useSyncExternalStore } from "react";
import { Badge, Notice, Panel, type Tone } from "../ui/components.js";
import "./app-settings.css";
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

// License state -> badge tone: valid green, grace amber, expired/no seat red.
const stateTones: Readonly<Record<string, Tone>> = { ACTIVE: "green", GRACE: "amber", EXPIRED: "red", NO_SEAT: "red" };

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
    <Panel
      title={t.title}
      titleId="license-status-title"
      actions={
        <button type="button" className="button small" disabled={status === "loading"} onClick={() => void controller.load()}>
          {t.reload}
        </button>
      }
    >
      {status === "loading" && <p>{desktopMessages.loading}</p>}
      {error !== null && <Notice tone="red">{t.failed}</Notice>}
      {entitlements !== null && (
        <>
          <dl className="license-facts">
            <dt>{t.state}</dt>
            <dd>
              <Badge tone={stateTones[entitlements.state] ?? "gray"}>{stateLabel[entitlements.state] ?? entitlements.state}</Badge>
            </dd>
            <dt>{t.exp}</dt>
            <dd>{formatInZone(entitlements.exp, timeZone)}</dd>
            <dt>{t.checkedAt}</dt>
            <dd>{formatInZone(entitlements.checkedAt, timeZone)}</dd>
            <dt>{t.timeZone}</dt>
            <dd>{timeZone}</dd>
          </dl>
          <h3>{t.modules}</h3>
          <ul className="license-modules">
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
          {entitlements.interim === true && (
            <p role="note" className="note amber">
              {t.interim}
            </p>
          )}
        </>
      )}
    </Panel>
  );
}
