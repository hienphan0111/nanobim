import type { ComponentType } from "react";
import type { RouteId } from "@mach-bim/app-routes";
import type { BridgeApi, EventApi } from "@mach-bim/desktop-preload";
import type { Bootstrap } from "../auth-controller.js";
import type { CurrentProjectStore } from "../current-project.js";
import type { PreferencesStore } from "../preferences-store.js";
import type { OfflineDecision } from "../network-status.js";
import { desktopMessages } from "../messages.js";
import { EmptyState, PageHeading } from "../ui/components.js";
import { NAV_GROUPS, ROUTE_META } from "../ui/route-meta.js";
import { appSettingsMessages as m } from "./app-settings-messages.js";
import "./app-settings.css";
import { ProjectCatalogPage } from "./project-catalog.js";
import { IssueListPage } from "./issue-list.js";
import { FamilyCatalogPage } from "./family-catalog.js";
import { ModelCheckPage } from "./model-check.js";
import { HistoryPage } from "./history.js";
import { ProjectDocumentsPage } from "./project-documents.js";
import { ProjectSettingsPage } from "./project-settings.js";
import { DeviceListPage } from "./device-list.js";
import { LicenseStatusSection } from "./license-status.js";
import { ProviderSettingsSection } from "./provider-settings.js";
import { AppearanceSettingsSection } from "./appearance-settings.js";

export interface PageProps {
  api: BridgeApi;
  events: EventApi;
  bootstrap: Bootstrap;
  project: CurrentProjectStore;
  preferences: PreferencesStore;
  /** Network/token action matrix for the current auth state; pages that ignore it keep working. */
  offlineDecision?: OfflineDecision;
  /** Re-reads `desktop.bootstrap` through the auth controller (e.g. after entitlements load). */
  refreshBootstrap?: () => void | Promise<void>;
}

function AppSettingsPage({ api, bootstrap, preferences, offlineDecision, refreshBootstrap }: PageProps) {
  const tenantScopeId = bootstrap.settingsScopeIds?.tenant;
  const userScopeId = bootstrap.settingsScopeIds?.user;
  return (
    <div className="app-settings-page">
      <PageHeading eyebrow={m.eyebrow} title={m.title} lead={m.lead} />
      {bootstrap.authState === "SIGNED_IN" && tenantScopeId && (
        <ProviderSettingsSection key={tenantScopeId} api={api} scopeId={tenantScopeId} offlineDecision={offlineDecision} preferences={preferences} />
      )}
      {bootstrap.authState === "SIGNED_IN" && userScopeId && (
        <AppearanceSettingsSection
          key={userScopeId}
          api={api}
          scopeId={userScopeId}
          preferences={preferences}
          offlineDecision={offlineDecision}
        />
      )}
      <LicenseStatusSection api={api} bootstrap={bootstrap} preferences={preferences} onLoaded={refreshBootstrap} />
      <DeviceListPage api={api} offlineDecision={offlineDecision} />
    </div>
  );
}

/** Page issues register their component here; unregistered routes show the placeholder. */
export const pageRegistry: Partial<Record<RouteId, ComponentType<PageProps>>> = {
  "project-management": ProjectCatalogPage,
  issues: IssueListPage,
  families: FamilyCatalogPage,
  history: HistoryPage,
  project: ProjectDocumentsPage,
  "model-check": ModelCheckPage,
  "project-settings": ProjectSettingsPage,
  "app-settings": AppSettingsPage,
};

function PlaceholderPage({ route }: { route: string }) {
  const meta = Object.hasOwn(ROUTE_META, route) ? ROUTE_META[route as RouteId] : undefined;
  if (meta === undefined) return <EmptyState title={desktopMessages.pageUnavailable} />;
  const group = NAV_GROUPS.find((g) => g.routes.includes(route as RouteId));
  return (
    <div className="placeholder-page">
      <PageHeading eyebrow={group?.label ?? ""} title={meta.label} />
      <EmptyState title={desktopMessages.pageUnavailable} />
    </div>
  );
}

export function PageOutlet({ route, ...props }: PageProps & { route: string }) {
  const Page = Object.hasOwn(pageRegistry, route) ? pageRegistry[route as RouteId] : undefined;
  if (!Page) return <PlaceholderPage route={route} />;
  return <Page {...props} />;
}
