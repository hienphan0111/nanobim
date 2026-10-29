import { useEffect, useState, useSyncExternalStore } from "react";
import { formatInZone } from "../format-time.js";
import { desktopMessages } from "../messages.js";
import type { PreferencesStore } from "../preferences-store.js";
import { BasisVersionsController, type BasisVersionItem, type BasisVersionsApi } from "./basis-versions-controller.js";
import { basisStateLabels, projectSettingsMessages as m } from "./project-settings-messages.js";

const ASSUMPTIONS_MAX = 80;
const CREATED_BY_PREFIX = 8;

/** Label text (never colour alone); unknown future states render raw with a neutral label. */
export function basisStateLabel(state: string): string {
  return Object.hasOwn(basisStateLabels, state) ? basisStateLabels[state]! : `${state} (${m.basisUnknownState})`;
}

const truncate = (text: string): string => (text.length > ASSUMPTIONS_MAX ? `${text.slice(0, ASSUMPTIONS_MAX)}…` : text);

const RETRYABLE_CODES: ReadonlySet<string> = new Set(["OFFLINE", "DEADLINE_EXCEEDED", "INTERNAL"]);

/** One controller per project; disposed on project change and when the section unmounts (sign-out). */
export function BasisVersionsSection({ api, projectId, userId, preferences }: {
  api: BasisVersionsApi;
  projectId: string;
  userId: string | null | undefined;
  preferences: PreferencesStore;
}) {
  const [session, setSession] = useState<{ api: BasisVersionsApi; projectId: string; controller: BasisVersionsController } | null>(null);
  useEffect(() => {
    const controller = new BasisVersionsController(api, projectId);
    setSession({ api, projectId, controller });
    void controller.load();
    return () => controller.dispose();
  }, [api, projectId]);
  if (session === null || session.api !== api || session.projectId !== projectId) return <p>{desktopMessages.loading}</p>;
  return <BasisVersionsContent controller={session.controller} userId={userId} preferences={preferences} />;
}

function BasisVersionsContent({ controller, userId, preferences }: {
  controller: BasisVersionsController;
  userId: string | null | undefined;
  preferences: PreferencesStore;
}) {
  const list = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const { timezoneDisplay: timeZone } = useSyncExternalStore(preferences.subscribe, preferences.getState, preferences.getState);
  return (
    <>
      {list.error !== null && (
        <>
          <p role="alert">{RETRYABLE_CODES.has(list.error) ? m.basisRetryable : m.basisLoadFailed}</p>
          <button type="button" onClick={() => void controller.reload()}>{m.basisReload}</button>
        </>
      )}
      {list.items.length > 0 && (
        <table>
          <thead>
            <tr>
              <th scope="col">{m.basisColSequence}</th>
              <th scope="col">{m.basisColState}</th>
              <th scope="col">{m.basisColEffectiveDate}</th>
              <th scope="col">{m.basisColSources}</th>
              <th scope="col">{m.basisColAssumptions}</th>
              <th scope="col">{m.basisColCreatedBy}</th>
              <th scope="col">{m.basisColCreatedAt}</th>
            </tr>
          </thead>
          <tbody>
            {list.items.map((b) => (
              <BasisRow key={b.id} item={b} userId={userId} timeZone={timeZone} />
            ))}
          </tbody>
        </table>
      )}
      {!list.loading && list.items.length === 0 && list.error === null && <p>{m.basisEmpty}</p>}
      {list.notice !== null && <p>{list.notice}</p>}
      {list.loading && <p>{desktopMessages.loading}</p>}
      {list.nextCursor !== null && !list.capped && (
        <button type="button" disabled={list.loading} onClick={() => void controller.loadMore()}>{m.basisLoadMore}</button>
      )}
    </>
  );
}

function BasisRow({ item, userId, timeZone }: { item: BasisVersionItem; userId: string | null | undefined; timeZone: string }) {
  return (
    <tr>
      <td>{item.sequence}</td>
      <td>{basisStateLabel(item.state)}</td>
      <td>{item.effectiveDate}</td>
      <td>{item.sourceRevisionIds.length}</td>
      <td title={item.assumptions ?? undefined}>{item.assumptions === null ? m.basisNoValue : truncate(item.assumptions)}</td>
      <td>
        {userId !== null && userId !== undefined && item.createdBy === userId
          ? m.basisYou
          : <span title={item.createdBy}>{item.createdBy.slice(0, CREATED_BY_PREFIX)}</span>}
      </td>
      <td><time dateTime={item.createdAt}>{formatInZone(item.createdAt, timeZone)}</time></td>
    </tr>
  );
}
