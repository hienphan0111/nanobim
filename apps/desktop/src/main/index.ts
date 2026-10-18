import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { lstat } from "node:fs/promises";
import { app, dialog, ipcMain, net, protocol, safeStorage, session, shell } from "electron";
import { BrowserWindow } from "electron";
import { FileHandleRegistry, FileIntentStore } from "@mach-bim/bridge-core";
import { AuthSession } from "@mach-bim/desktop-auth";
import { BRIDGE_CHANNEL, EVENT_CANCEL_CHANNEL } from "@mach-bim/desktop-preload";
import type { BuildMode } from "@mach-bim/desktop-policy";
import { APP_SCHEME, resolveAppFile } from "./app-protocol.js";
import { createCloseLifecycle } from "./close-lifecycle.js";
import { createBridgeHandler } from "./bridge-handler.js";
import { createAuthController } from "./auth.js";
import { createSafeStorageVault } from "./credential-vault.js";
import { cspHeadersListener } from "./csp.js";
import { loadDesktopConfig } from "./desktop-config.js";
import { createAppDispatcher } from "./dispatcher.js";
import { createEventCancelHandler, noopSubscriptionSource } from "./events.js";
import { parseAllowedHosts } from "./links-handler.js";
import { createSessionIssuer } from "./session.js";
import { createMainWindow, defaultPreloadPath } from "./window.js";

const INTENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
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
  const closeLifecycle = createCloseLifecycle({
    dialog: { showMessageBoxSync: (win, opts) => dialog.showMessageBoxSync(win as BrowserWindow, opts) },
    openWindowCount: () => BrowserWindow.getAllWindows().length,
  });
  app.on("before-quit", () => closeLifecycle.markQuitting());
  void app.whenReady().then(async () => {
    protocol.handle(APP_SCHEME, (request) => {
      const file = resolveAppFile(rendererRoot, request.url);
      if (!file) return new Response("Not found", { status: 404 });
      return net.fetch(pathToFileURL(file).toString());
    });
    session.defaultSession.webRequest.onHeadersReceived(cspHeadersListener(mode));

    const config = await loadDesktopConfig({
      env: process.env,
      userDataDir: app.getPath("userData"),
      isPackaged: app.isPackaged,
      log: (line) => console.warn(line),
    });
    const authSession = new AuthSession({
      vault: createSafeStorageVault({ dir: path.join(app.getPath("userData"), "vault"), crypto: safeStorage }),
      now: Date.now,
    });
    const controller = createAuthController({
      config,
      session: authSession,
      openBrowser: (url) => shell.openExternal(url),
      fetch: (url, init) => net.fetch(url, init),
      now: Date.now,
      log: (line) => console.warn(line),
    });

    let intentStore: FileIntentStore | undefined;
    const createIntentStore = (): FileIntentStore => {
      intentStore = new FileIntentStore(path.join(app.getPath("userData"), "intents.json"));
      return intentStore;
    };

    const issuer = createSessionIssuer();
    const fileHandles = new FileHandleRegistry();
    ipcMain.handle(BRIDGE_CHANNEL, createBridgeHandler(issuer.registry, createAppDispatcher(undefined, {
      createIntentStore,
      log: (line) => console.warn(line),
      openExternal: (url) => shell.openExternal(url),
      allowedHosts: parseAllowedHosts(process.env["MACH_BIM_EXTERNAL_HOSTS"]),
      auth: { controller, session: authSession },
      ...(config
        ? {
            backend: {
              baseUrl: config.apiBaseUrl,
              fetch: (url: string, init: RequestInit) => net.fetch(url, init),
              allowInsecureLoopback: !app.isPackaged,
            },
          }
        : {}),
      assets: {
        showOpenDialog: (win, opts) => (win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts)),
        lstat,
        registry: fileHandles,
        getWindow: () => mainWindow,
      },
    })));
    // Prune once at startup; the store never replays anything.
    void intentStore?.prune(INTENT_RETENTION_MS).catch(() => console.warn("Intent store prune failed"));
    app.on("will-quit", (event) => {
      if (!intentStore) return;
      const closing = intentStore;
      intentStore = undefined;
      event.preventDefault();
      void closing.close().finally(() => app.quit());
    });
    ipcMain.handle(EVENT_CANCEL_CHANNEL, createEventCancelHandler(issuer.registry, noopSubscriptionSource));

    mainWindow = createMainWindow({
      preloadPath: defaultPreloadPath(mainDir),
      mode,
      registry: issuer.registry,
      reserveSessionId: issuer.reserve,
    });
    closeLifecycle.attach(mainWindow.webContents, mainWindow);
  });
  app.on("second-instance", () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.on("window-all-closed", () => {
    if (closeLifecycle.shouldQuitWhenAllClosed()) app.quit();
  });
}
