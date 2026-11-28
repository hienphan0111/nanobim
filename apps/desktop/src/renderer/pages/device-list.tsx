import { useEffect, useState, useSyncExternalStore } from "react";
import { Badge, EmptyState, Notice, Panel, type Tone } from "../ui/components.js";
import "./app-settings.css";
import { isInvalidCursorError } from "../keyset-list.js";
import { useActionGate, type OfflineDecision } from "../network-status.js";
import { desktopMessages } from "../messages.js";
import {
  DEVICE_STATUSES,
  DeviceListController,
  type DeviceListApi,
  type DeviceStatus,
  type RevokeMessage,
} from "./device-list-controller.js";
import { deviceListMessages as t } from "./device-list-messages.js";

const statusLabel: Record<DeviceStatus, string> = {
  ACTIVE: t.statusActive,
  EXPIRED: t.statusExpired,
  REVOKED: t.statusRevoked,
};

// Device status -> badge tone; unknown codes stay gray.
const statusTones: Readonly<Record<string, Tone>> = { ACTIVE: "green", EXPIRED: "amber", REVOKED: "gray" };

const revokeText: Record<RevokeMessage, string> = {
  success: t.revokeSuccess,
  forbidden: t.revokeForbidden,
  notFound: t.revokeNotFound,
  failed: t.revokeFailed,
};

export function DeviceListPage({
  api,
  offlineDecision,
}: {
  api: { shared: DeviceListApi };
  offlineDecision?: OfflineDecision;
}) {
  const [session, setSession] = useState<{ api: typeof api; controller: DeviceListController } | null>(null);
  useEffect(() => {
    // Each effect setup owns its controller, including StrictMode's effect replay.
    const controller = new DeviceListController(api.shared);
    setSession({ api, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api]);
  if (session === null || session.api !== api) return <p>{desktopMessages.loading}</p>;
  return <DeviceListContent controller={session.controller} offlineDecision={offlineDecision} />;
}

function DeviceListContent({
  controller,
  offlineDecision,
}: {
  controller: DeviceListController;
  offlineDecision?: OfflineDecision;
}) {
  const { status, list, revoke } = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { blocked, canSubmit } = useActionGate(offlineDecision, "ISSUE_MUTATION");
  const [offlineHit, setOfflineHit] = useState(false);
  const confirmingItem = list.items.find((d) => d.id === revoke.confirming);
  const pending = revoke.pending !== null;

  return (
    <Panel title={t.title} titleId="device-list-title">
      <label className="check-label device-filter">
        {t.statusFilter}
        <select
          value={status ?? ""}
          onChange={(e) => void controller.setStatus(DEVICE_STATUSES.find((s) => s === e.target.value) ?? null)}
        >
          <option value="">{t.anyStatus}</option>
          {DEVICE_STATUSES.map((s) => (
            <option key={s} value={s}>
              {statusLabel[s]}
            </option>
          ))}
        </select>
      </label>
      {list.error !== null && (
        <Notice tone="red">{["FORBIDDEN", "ACCESS_DENIED", "403"].includes(list.error) ? t.denied : t.failed}</Notice>
      )}
      {isInvalidCursorError(list.error) && (
        <button type="button" className="button small" onClick={() => void controller.load()}>
          {t.reload}
        </button>
      )}
      {revoke.message !== null && (
        <Notice tone={revoke.message === "success" ? "blue" : "red"}>
          {revoke.message === "success" && <Badge tone="green">{revokeText[revoke.message]}</Badge>}
          {revoke.message !== "success" && revokeText[revoke.message]}
        </Notice>
      )}
      {(blocked || offlineHit) && confirmingItem !== undefined && <Notice tone="red">{t.revokeOffline}</Notice>}
      {confirmingItem !== undefined && (
        <div role="group" aria-label={t.revoke} className="note amber device-confirm">
          <p>{t.revokeConfirm(confirmingItem.hostname)}</p>
          <button
            type="button"
            className="button small danger"
            disabled={pending || blocked}
            onClick={() => {
              if (!canSubmit()) {
                setOfflineHit(true);
                return;
              }
              setOfflineHit(false);
              void controller.confirmRevoke();
            }}
          >
            {pending ? t.revoking : t.revokeConfirmAction}
          </button>
          <button
            type="button"
            className="button small"
            disabled={pending}
            onClick={() => {
              setOfflineHit(false);
              controller.cancelRevoke();
            }}
          >
            {t.revokeCancel}
          </button>
        </div>
      )}
      {list.notice !== null && <Notice>{list.notice}</Notice>}
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">{t.colHostname}</th>
              <th scope="col">{t.colOsBuild}</th>
              <th scope="col">{t.colStatus}</th>
              <th scope="col">{t.colLastSeen}</th>
              <th scope="col">{t.colAgentBuild}</th>
              <th scope="col">{t.colActions}</th>
            </tr>
          </thead>
          <tbody>
            {list.items.map((d) => (
              <tr key={d.id}>
                <td>{d.hostname}</td>
                <td>{d.osBuild}</td>
                <td>
                  <Badge tone={statusTones[d.status] ?? "gray"}>{statusLabel[d.status] ?? d.status}</Badge>
                  {d.status === "REVOKED" && <> {t.terminal}</>}
                </td>
                <td>{new Date(d.lastSeen).toLocaleString()}</td>
                <td>
                  <code>{d.agentBuildHash.slice(0, 12)}</code>
                </td>
                <td>
                  {d.status !== "REVOKED" && (
                    <button
                      type="button"
                      className="button small danger"
                      disabled={pending}
                      onClick={() => controller.requestRevoke(d.id)}
                    >
                      {t.revoke}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!list.loading && list.error === null && list.items.length === 0 && <EmptyState title={t.empty} />}
      {list.loading && <p className="muted">{desktopMessages.loading}</p>}
      {list.nextCursor !== null && !list.capped && (
        <button
          type="button"
          className="button small"
          disabled={list.loading}
          onClick={() => void controller.loadMore()}
        >
          {t.loadMore}
        </button>
      )}
    </Panel>
  );
}
