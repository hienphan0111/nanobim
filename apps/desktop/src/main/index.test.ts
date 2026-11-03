import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { AgentSupervisor } from "./agent-supervisor.js";
import type { AuthControllerOptions } from "./auth.js";
import type { AppDispatcherDeps } from "./dispatcher.js";
import type { QuitEvent } from "./agent-lifecycle.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("starts main's supervisor after the window, skips spawning on Linux, and stops only on quit", async () => {
  const order: string[] = [];
  const listeners = new Map<string, (event: QuitEvent) => void>();
  const spawn = vi.fn();
  const hash = vi.fn();
  const quit = vi.fn();
  let dispatcherDeps: AppDispatcherDeps | undefined;
  const startImpl = AgentSupervisor.prototype.start;
  const start = vi.spyOn(AgentSupervisor.prototype, "start").mockImplementation(function (this: AgentSupervisor) {
    order.push("start");
    return startImpl.call(this);
  });
  const stop = vi.spyOn(AgentSupervisor.prototype, "stop");
  vi.stubGlobal("process", Object.create(process, {
    resourcesPath: { value: os.tmpdir() },
    platform: { value: "linux" },
  }));
  vi.doMock("node:child_process", () => ({ spawn }));
  vi.doMock("@mach-bim/agent-channel", async (importOriginal) => ({
    ...await importOriginal<typeof import("@mach-bim/agent-channel")>(),
    computeImageBuildHash: hash,
  }));
  vi.doMock("./desktop-config.js", async (importOriginal) => ({
    ...await importOriginal<typeof import("./desktop-config.js")>(),
    loadDesktopConfig: async () => undefined,
  }));
  vi.doMock("./auth.js", () => ({
    createAuthController: (options: AuthControllerOptions) => {
      let signedIn = true;
      return {
        authState: () => signedIn ? "SIGNED_IN" : "SIGNED_OUT",
        signIn: async () => ({ ok: true }),
        signOut: async () => {
          for (const dispose of options.disposers ?? []) await dispose();
          signedIn = false;
        },
      };
    },
  }));
  vi.doMock("./dispatcher.js", () => ({
    createAppDispatcher: (_phases: unknown, deps: AppDispatcherDeps) => {
      dispatcherDeps = deps;
      return { dispatch: vi.fn() };
    },
  }));
  vi.doMock("electron", () => ({
    app: {
      isPackaged: false,
      requestSingleInstanceLock: () => true,
      whenReady: async () => { order.push("ready"); },
      on: (name: string, listener: (event: QuitEvent) => void) => listeners.set(name, listener),
      quit,
      getPath: () => os.tmpdir(),
    },
    protocol: { registerSchemesAsPrivileged: () => undefined, handle: () => undefined },
    session: { defaultSession: { webRequest: { onHeadersReceived: () => undefined } } },
    safeStorage: {},
    ipcMain: { handle: () => undefined },
    BrowserWindow: class {
      webContents = {
        id: 5,
        mainFrame: { frameTreeNodeId: 3 },
        on: () => undefined,
        once: () => undefined,
        setWindowOpenHandler: () => undefined,
      };
      constructor() { order.push("window"); }
      loadURL = async () => undefined;
    },
  }));

  await import("./index.js");
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  expect(order).toEqual(["ready", "window", "start"]);
  expect(spawn).not.toHaveBeenCalled();
  expect(hash).not.toHaveBeenCalled();
  expect(dispatcherDeps?.agentState?.()).toBe("OFFLINE");
  if (!dispatcherDeps?.agentBuildHash) throw new Error("Main did not wire agentBuildHash");
  expect(dispatcherDeps.agentBuildHash()).toBeNull();
  const auth = dispatcherDeps?.auth;
  if (!auth) throw new Error("Main did not wire auth");
  expect(auth.controller.authState()).toBe("SIGNED_IN");
  await auth.controller.signOut();
  expect(auth.controller.authState()).toBe("SIGNED_OUT");
  expect(stop).not.toHaveBeenCalled();

  const willQuit = listeners.get("will-quit");
  if (!willQuit) throw new Error("Main did not wire will-quit");
  willQuit({ preventDefault: vi.fn() });
  await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce());
  expect(stop).toHaveBeenCalledOnce();
}, 60_000);
