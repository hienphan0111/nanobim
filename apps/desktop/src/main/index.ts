import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lstat } from "node:fs/promises";
import { app, dialog, ipcMain, net, protocol, session, shell } from "electron";
import type { BrowserWindow } from "electron";
import { FileHandleRegistry } from "@mach-bim/bridge-core";
import { BRIDGE_CHANNEL, EVENT_CANCEL_CHANNEL } from "@mach-bim/desktop-preload";
import type { BuildMode } from "@mach-bim/desktop-policy";
import { APP_SCHEME, resolveAppFile } from "./app-protocol.js";
import { createBridgeHandler } from "./bridge-handler.js";
import { cspHeadersListener } from "./csp.js";
import { createAppDispatcher } from "./dispatcher.js";
import { createEventCancelHandler, noopSubscriptionSource } from "./events.js";
import { parseAllowedHosts } from "./links-handler.js";
import { createSessionIssuer } from "./session.js";
import { createMainWindow, defaultPreloadPath } from "./window.js";

const mainDir = path.dirname(fileURLToPath(import.meta.url));
const rendererRoot = path.join(mainDir, "..", "renderer");
const mode: BuildMode = app.isPackaged ? "production" : "development";

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | undefined;
  void app.whenReady().then(() => {
    protocol.handle(APP_SCHEME, (request) => {
      const file = resolveAppFile(rendererRoot, request.url);
      if (!file) return new Response("Not found", { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });
    session.defaultSession.webRequest.onHeadersReceived(cspHeadersListener(mode));

    const issuer = createSessionIssuer();
    const fileHandles = new FileHandleRegistry();
    ipcMain.handle(BRIDGE_CHANNEL, createBridgeHandler(issuer.registry, createAppDispatcher(undefined, {
      openExternal: (url) => shell.openExternal(url),
      allowedHosts: parseAllowedHosts(process.env["MACH_BIM_EXTERNAL_HOSTS"]),
      assets: {
        showOpenDialog: (win, opts) => (win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts)),
        lstat,
        registry: fileHandles,
        getWindow: () => mainWindow,
      },
    })));
    ipcMain.handle(EVENT_CANCEL_CHANNEL, createEventCancelHandler(issuer.registry, noopSubscriptionSource));

    mainWindow = createMainWindow({
      preloadPath: defaultPreloadPath(mainDir),
      mode,
      registry: issuer.registry,
      reserveSessionId: issuer.reserve,
    });
  });
  app.on("second-instance", () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.on("window-all-closed", () => app.quit());
}
