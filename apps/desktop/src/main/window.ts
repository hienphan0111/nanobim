import path from "node:path";
import { BrowserWindow, shell } from "electron";
import type { WebContents } from "electron";
import { APP_ORIGIN, SECURE_WEB_PREFERENCES, decideNavigation, decideWindowOpen, verifyWebPreferences } from "@mach-bim/desktop-policy";
import type { BuildMode } from "@mach-bim/desktop-policy";
import type { RendererSessionRegistry } from "@mach-bim/bridge-core";

export const SESSION_ARG = "--renderer-session-id=";

export interface WindowDeps {
  preloadPath: string;
  mode: BuildMode;
  registry: RendererSessionRegistry;
  reserveSessionId: () => string;
  log?: (message: string) => void;
}

/** Wires will-navigate and window.open: nothing outside the app origin loads in-app. */
export function guardNavigation(contents: WebContents, openExternal: (url: string) => void): void {
  contents.on("will-navigate", (event, url) => {
    if (decideNavigation(url) === "deny") event.preventDefault();
  });
  contents.setWindowOpenHandler((details) => {
    const decision = decideWindowOpen(details.url, { userGesture: details.disposition !== "other" });
    if (decision.openExternal !== undefined) openExternal(decision.openExternal);
    return { action: "deny" };
  });
}

export function createMainWindow(deps: WindowDeps): BrowserWindow {
  const sessionId = deps.reserveSessionId();
  const webPreferences = {
    ...SECURE_WEB_PREFERENCES,
    preload: deps.preloadPath,
    additionalArguments: [`${SESSION_ARG}${sessionId}`],
  };
  const window = new BrowserWindow({ width: 1280, height: 800, webPreferences });
  const { webContents } = window;
  deps.registry.open(webContents.id, webContents.mainFrame.frameTreeNodeId);
  webContents.once("destroyed", () => deps.registry.close(webContents.id));
  guardNavigation(webContents, (url) => void shell.openExternal(url));

  if (deps.mode === "development") {
    for (const v of verifyWebPreferences(webPreferences, "development")) {
      (deps.log ?? console.warn)(`webPreferences violation: ${v.key} expected ${v.expected}, got ${String(v.actual)}`);
    }
  }
  void window.loadURL(`${APP_ORIGIN}/index.html`);
  return window;
}

export function defaultPreloadPath(mainDir: string): string {
  return path.join(mainDir, "..", "preload", "preload.js");
}
