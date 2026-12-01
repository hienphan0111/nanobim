import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createReadStream } from "node:fs";
import { access, lstat, mkdir, open, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { app, autoUpdater, dialog, ipcMain, net, Notification, protocol, safeStorage, session, shell } from "electron";
import { BrowserWindow } from "electron";
import { BRIDGE_VERSION, FileHandleRegistry, FileIntentStore, systemClock } from "@mach-bim/bridge-core";
import { computeImageBuildHash } from "@mach-bim/agent-channel";
import { AuthSession } from "@mach-bim/desktop-auth";
import { BRIDGE_CHANNEL, EVENT_CANCEL_CHANNEL } from "@mach-bim/desktop-preload";
import type { BuildMode } from "@mach-bim/desktop-policy";
import { createAgentLink } from "./agent-link.js";
import type { LocalAgentChannel, ProjectBindingsChannel } from "./agent-link.js";
import { createWillQuitHandler, memoizeSuccess } from "./agent-lifecycle.js";
import { AgentSupervisor } from "./agent-supervisor.js";
import { APP_SCHEME, routeAppRequest } from "./app-protocol.js";
import { createDeviceBackend } from "./device-backend.js";
import { createDeviceAgentSync } from "./device-agent-sync.js";
import type { DeviceAgentSync } from "./device-agent-sync.js";
import { createDeviceEnrollment } from "./device-enrollment.js";
import { createCloseLifecycle } from "./close-lifecycle.js";
import { createBridgeHandler } from "./bridge-handler.js";
import { createAuthController } from "./auth.js";
import { createSafeStorageVault } from "./credential-vault.js";
import { cspHeadersListener } from "./csp.js";
import { loadDesktopConfig, resolveAgentExecutablePath } from "./desktop-config.js";
import { createAppDispatcher } from "./dispatcher.js";
import { createEventStreamSource } from "./event-stream.js";
import { createEventCancelHandler, noopSubscriptionSource } from "./events.js";
import type { ExportDrain } from "./export-handler.js";
import { parseAllowedHosts } from "./links-handler.js";
import { createQuitDrain } from "./quit-drain.js";
import { ViewpointImageAssets } from "./viewpoint-image-assets.js";
import { createSessionIssuer } from "./session.js";
import { createUpdater } from "./updater.js";
import { createMainWindow, defaultPreloadPath } from "./window.js";

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const INTENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const mainDir = path.dirname(fileURLToPath(import.meta.url));
const rendererRoot = path.join(mainDir, "..", "renderer");
const mode: BuildMode = app.isPackaged ? "production" : "development";

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

const viewpointImages = new ViewpointImageAssets();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | undefined;
  const closeLifecycle = createCloseLifecycle<BrowserWindow>({
    dialog: { showMessageBoxSync: (win, opts) => dialog.showMessageBoxSync(win, opts) },
    openWindowCount: () => BrowserWindow.getAllWindows().length,
  });
  app.on("before-quit", () => closeLifecycle.markQuitting());
  void app.whenReady().then(async () => {
    protocol.handle(APP_SCHEME, (request) => {
      const route = routeAppRequest(rendererRoot, request.url, viewpointImages);
      if (route.kind === "not-found") return new Response("Not found", { status: 404 });
      if (route.kind === "image") return new Response(new Uint8Array(route.bytes), { status: 200, headers: route.headers });
      return net.fetch(pathToFileURL(route.file).toString());
    });
    session.defaultSession.webRequest.onHeadersReceived(cspHeadersListener(mode));

    const config = await loadDesktopConfig({
      env: process.env,
      userDataDir: app.getPath("userData"),
      isPackaged: app.isPackaged,
      log: (line) => console.warn(line),
    });
    // One supervisor per main process; it is started after the window exists and stopped on quit.
    const clientInstanceId = randomUUID();
    const clientBuildHash = memoizeSuccess(() => computeImageBuildHash(process.execPath));
    // The single vault instance, shared by AuthSession and device enrollment.
    const vault = createSafeStorageVault({ dir: path.join(app.getPath("userData"), "vault"), crypto: safeStorage });
    // Both are bound below, once AuthSession exists; agent callbacks can only fire after start().
    let deviceSync: DeviceAgentSync | undefined;
    let verifiedAgentBuildHash = "";
    let localChannel: LocalAgentChannel | undefined;
    let bindingsChannel: ProjectBindingsChannel | undefined;
    const agentLink = createAgentLink({
      connect: (pipePath) => netConnect(pipePath),
      clock: systemClock,
      clientInstanceId,
      clientBuildHash,
      clientProcessId: process.pid,
      log: (line) => console.warn(line),
      onReady: (channel, local, bindings) => {
        localChannel = local;
        bindingsChannel = bindings;
        deviceSync?.agentReady(channel);
      },
      onClosed: () => {
        localChannel = undefined;
        bindingsChannel = undefined;
        verifiedAgentBuildHash = "";
        deviceSync?.agentGone();
      },
    });
    const supervisor = new AgentSupervisor({
      platform: process.platform,
      agentPath: resolveAgentExecutablePath(config, process.resourcesPath),
      env: process.env,
      fileExists: (file) => access(file).then(() => true, () => false),
      hashFile: (file) => computeImageBuildHash(file),
      spawn: (file, args, opts) => spawn(file, args, opts),
      clock: { ...systemClock, now: Date.now },
      log: (line) => console.warn(line),
      onListening: (ctx, report) => {
        verifiedAgentBuildHash = ctx.expectedAgentBuildHash;
        return agentLink(ctx, report);
      },
    });
    const authSession = new AuthSession({
      vault,
      now: Date.now,
    });
    if (config) {
      const enrollment = createDeviceEnrollment({
        vault,
        backend: createDeviceBackend({
          baseUrl: config.apiBaseUrl,
          fetch: (url, init) => net.fetch(url, init),
          allowInsecureLoopback: !app.isPackaged,
        }),
        getAccessToken: () => authSession.getAccessToken(),
        clock: { now: Date.now },
        os: { hostname: () => os.hostname(), release: () => os.release() },
        agentBuildHash: () => verifiedAgentBuildHash,
        handOff: {
          set: (cred) => deviceSync?.handOff.set(cred),
          clear: async () => (await deviceSync?.handOff.clear()) ?? "OK",
        },
        log: (line) => console.warn(line),
      });
      const sync = createDeviceAgentSync({
        enrollment,
        isSignedIn: () => authSession.state() === "SIGNED_IN",
        clock: { ...systemClock, now: Date.now },
        log: (line) => console.warn(line),
      });
      deviceSync = sync;
      // The auth flow ends in AuthSession.signIn; enrollment starts only once it succeeds.
      const signInSession = authSession.signIn.bind(authSession);
      authSession.signIn = async (...args) => {
        await signInSession(...args);
        sync.signedIn();
      };
    }
    // Session registry and event source exist before the controller so sign-out can close every stream.
    const issuer = createSessionIssuer();
    const eventSource = config
      ? createEventStreamSource({
          baseUrl: config.apiBaseUrl,
          getAccessToken: () => authSession.getAccessToken(),
          fetch: (url, init) => net.fetch(url, init),
          registry: issuer.registry,
          getSink: (sessionId) => {
            const wc = mainWindow?.webContents;
            return wc && !wc.isDestroyed() && issuer.registry.current(wc.id) === sessionId ? wc : undefined;
          },
          allowInsecureLoopback: !app.isPackaged,
          log: (line) => console.warn(line),
        })
      : undefined;
    // Running exports abort on sign-out and on quit.
    const exportAborts = new Set<() => void>();
    const abortExports = (): void => {
      for (const abort of [...exportAborts]) abort();
    };
    // Running uploads abort on sign-out, quit and when their renderer session ends.
    const uploadAborts = new Set<(rendererSessionId?: string) => void>();
    const abortUploads = (rendererSessionId?: string): void => {
      for (const abort of [...uploadAborts]) abort(rendererSessionId);
    };
    issuer.registry.onSessionClosed((sessionId) => {
      abortUploads(sessionId);
      // Viewpoint image handles never outlive the renderer session that asked for them.
      viewpointImages.clear();
    });
    // The first before-quit with running exports is deferred until their temp files are cleaned up.
    let exportDrain: ExportDrain = { running: () => 0, abortAll: async () => undefined };
    const drainOnQuit = createQuitDrain({ drain: () => exportDrain, quit: () => app.quit(), clock: systemClock });
    app.on("before-quit", (event) => {
      abortExports();
      abortUploads();
      viewpointImages.clear();
      drainOnQuit(event);
    });
    const controller = createAuthController({
      disposers: [...(deviceSync ? [() => deviceSync?.signedOut()] : []), ...(eventSource ? [() => eventSource.closeAll()] : []), abortExports, () => abortUploads()],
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

    const fileHandles = new FileHandleRegistry();
    ipcMain.handle(BRIDGE_CHANNEL, createBridgeHandler(issuer.registry, createAppDispatcher(undefined, {
      createIntentStore,
      log: (line) => console.warn(line),
      openExternal: (url) => shell.openExternal(url),
      allowedHosts: parseAllowedHosts(process.env["MACH_BIM_EXTERNAL_HOSTS"]),
      auth: { controller, session: authSession },
      ...(deviceSync
        ? {
            device: {
              vault,
              onThisDeviceRevoked: async () => (await deviceSync?.revokedLocally()) ?? "OK",
            },
          }
        : {}),
      agentState: () => supervisor.state(),
      agentBuildHash: () => (supervisor.state() === "READY" && verifiedAgentBuildHash !== "" ? verifiedAgentBuildHash : null),
      local: { agentState: () => supervisor.state(), channel: () => localChannel, bindings: () => bindingsChannel, images: viewpointImages },
      ...(eventSource ? { events: eventSource } : {}),
      ...(config
        ? {
            backend: {
              baseUrl: config.apiBaseUrl,
              fetch: (url: string, init: RequestInit) => net.fetch(url, init),
              allowInsecureLoopback: !app.isPackaged,
            },
          }
        : {}),
      exporter: {
        showSaveDialog: (win, opts) => (win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts)),
        fetch: (url, init) => net.fetch(url, init),
        fs: {
          openTemp: async (dir) => {
            const file = path.join(dir, `.${randomUUID()}.part`);
            const handle = await open(file, "wx");
            return {
              path: file,
              // A single write may be partial; the hash covers every byte read, so all must land on disk.
              write: async (chunk) => {
                for (let offset = 0; offset < chunk.byteLength; ) {
                  const { bytesWritten } = await handle.write(chunk, offset);
                  offset += bytesWritten;
                }
              },
              // Flush before the rename so a crash cannot leave a truncated file at the target path.
              close: async () => {
                try {
                  await handle.sync();
                } finally {
                  await handle.close();
                }
              },
            };
          },
          rename: (from, to) => rename(from, to),
          unlink: (file) => unlink(file),
        },
        getWindow: () => mainWindow,
        log: (line) => console.warn(line),
        notify: ({ body }) => new Notification({ title: app.getName(), body }).show(),
        registerDrain: (drain) => {
          exportDrain = drain;
        },
        subscribeAbort: (abort) => {
          exportAborts.add(abort);
          return () => exportAborts.delete(abort);
        },
      },
      uploader: {
        registry: fileHandles,
        fetch: (url, init) => net.fetch(url, init),
        fs: {
          open: async (file) => {
            const handle = await open(file, "r");
            return {
              fstat: () => handle.stat(),
              read: () => handle.createReadStream({ start: 0, autoClose: false }),
              close: () => handle.close(),
            };
          },
        },
        log: (line) => console.warn(line),
        subscribeAbort: (abort) => {
          uploadAborts.add(abort);
          return () => uploadAborts.delete(abort);
        },
      },
      viewpointUploader: {
        fetch: (url, init) => net.fetch(url, init),
        log: (line) => console.warn(line),
        subscribeAbort: (abort) => {
          uploadAborts.add(abort);
          return () => uploadAborts.delete(abort);
        },
      },
      viewpointImager: {
        fetch: (url, init) => net.fetch(url, init),
        log: (line) => console.warn(line),
        subscribeAbort: (abort) => {
          uploadAborts.add(abort);
          return () => uploadAborts.delete(abort);
        },
      },
      evidenceImager: {
        fetch: (url, init) => net.fetch(url, init),
        log: (line) => console.warn(line),
        subscribeAbort: (abort) => {
          uploadAborts.add(abort);
          return () => uploadAborts.delete(abort);
        },
      },
      serverFocuser: {
        log: (line) => console.warn(line),
        subscribeAbort: (abort) => {
          uploadAborts.add(abort);
          return () => uploadAborts.delete(abort);
        },
      },
      snapshotPublisher: {
        log: (line) => console.warn(line),
        subscribeAbort: (abort) => {
          uploadAborts.add(abort);
          return () => uploadAborts.delete(abort);
        },
      },
      assets: {
        showOpenDialog: (win, opts) => (win ? dialog.showOpenDialog(win, opts) : dialog.showOpenDialog(opts)),
        lstat,
        registry: fileHandles,
        getWindow: () => mainWindow,
      },
    })));
    // Prune once at startup; the store never replays anything.
    void intentStore?.prune(INTENT_RETENTION_MS).catch(() => console.warn("Intent store prune failed"));
    app.on("will-quit", createWillQuitHandler({
      closers: [
        () => {
          const closing = intentStore;
          intentStore = undefined;
          return closing?.close();
        },
        () => supervisor.stop(),
      ],
      quit: () => app.quit(),
    }));
    ipcMain.handle(EVENT_CANCEL_CHANNEL, createEventCancelHandler(issuer.registry, eventSource ?? noopSubscriptionSource));

    mainWindow = createMainWindow({
      preloadPath: defaultPreloadPath(mainDir),
      mode,
      registry: issuer.registry,
      reserveSessionId: issuer.reserve,
    });
    closeLifecycle.attach(mainWindow.webContents, mainWindow);
    void supervisor.start().catch(() => console.warn("Agent supervisor failed to start"));

    // Packaged builds only; without update config the updater is disabled and makes no network call.
    if (app.isPackaged) {
      const updater = createUpdater({
        fetch: async (url) => {
          const response = await net.fetch(url, { redirect: "error" });
          return { ok: response.ok, status: response.status, body: response.body ? streamChunks(response.body) : null };
        },
        fs: {
          mkdir: (dir, opts) => mkdir(dir, opts),
          readdir: (dir) => readdir(dir),
          rm: (target, opts) => rm(target, opts),
          writeFile: (file, data) => writeFile(file, data),
          createReadStream: (file) => createReadStream(file),
        },
        autoUpdater,
        now: Date.now,
        updatesDir: path.join(app.getPath("userData"), "updates"),
        isPackaged: app.isPackaged,
        installed: { desktopVersion: app.getVersion(), bridgeVersion: BRIDGE_VERSION, dbSchema: config?.dbSchema },
        pinnedKeys: config?.releaseKeys ?? {},
        trustedFeedHosts: config?.trustedFeedHosts ?? [],
        manifestUrl: config?.updateManifestUrl ?? "",
        log: (line) => console.warn(line),
      });
      void updater.checkOnce();
    }
  });
  app.on("second-instance", () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.on("window-all-closed", () => {
    if (closeLifecycle.shouldQuitWhenAllClosed()) app.quit();
  });
}
