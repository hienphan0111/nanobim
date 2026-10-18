import { beforeEach, describe, expect, it, vi } from "vitest";

const created: { options: { webPreferences: Record<string, unknown> }; webContents: FakeContents }[] = [];

class FakeContents {
  id = 7;
  mainFrame = { frameTreeNodeId: 11 };
  handlers = new Map<string, (...args: never[]) => void>();
  openHandler: ((d: { url: string; disposition: string }) => { action: string }) | undefined;
  on(name: string, fn: (...args: never[]) => void) {
    this.handlers.set(name, fn);
  }
  once(name: string, fn: (...args: never[]) => void) {
    this.handlers.set(name, fn);
  }
  setWindowOpenHandler(fn: FakeContents["openHandler"]) {
    this.openHandler = fn;
  }
}

vi.mock("electron", () => ({
  shell: { openExternal: vi.fn() },
  BrowserWindow: class {
    webContents = new FakeContents();
    constructor(options: { webPreferences: Record<string, unknown> }) {
      created.push({ options, webContents: this.webContents });
    }
    loadURL = vi.fn(async () => undefined);
  },
}));

const { SECURE_WEB_PREFERENCES, buildCsp } = await import("@mach-bim/desktop-policy");
const { shell } = await import("electron");
const { createMainWindow } = await import("./window.js");
const { cspHeadersListener } = await import("./csp.js");
const { createSessionIssuer } = await import("./session.js");

beforeEach(() => {
  created.length = 0;
});

describe("createMainWindow", () => {
  it("uses exactly the secure preferences plus preload and the session argument", () => {
    const issuer = createSessionIssuer(() => "sess-1");
    createMainWindow({
      preloadPath: "/p/preload.js",
      mode: "production",
      registry: issuer.registry,
      reserveSessionId: issuer.reserve,
    });
    expect(created[0]?.options.webPreferences).toEqual({
      ...SECURE_WEB_PREFERENCES,
      preload: "/p/preload.js",
      additionalArguments: ["--renderer-session-id=sess-1"],
    });
    expect(issuer.registry.current(7)).toBe("sess-1");
  });

  it("prevents navigation outside the app origin and denies window.open", () => {
    const issuer = createSessionIssuer(() => "sess-2");
    createMainWindow({ preloadPath: "/p", mode: "production", registry: issuer.registry, reserveSessionId: issuer.reserve });
    const contents = created[0]!.webContents;
    const willNavigate = contents.handlers.get("will-navigate") as unknown as (e: { preventDefault(): void }, url: string) => void;
    const blocked = { preventDefault: vi.fn() };
    willNavigate(blocked, "https://example.invalid");
    expect(blocked.preventDefault).toHaveBeenCalled();
    const allowed = { preventDefault: vi.fn() };
    willNavigate(allowed, "app://mach-bim/index.html#/issues");
    expect(allowed.preventDefault).not.toHaveBeenCalled();
    expect(contents.openHandler?.({ url: "https://example.invalid", disposition: "foreground-tab" })).toEqual({ action: "deny" });
    for (const disposition of ["default", "foreground-tab", "background-tab", "new-window", "other"]) {
      expect(contents.openHandler?.({ url: "https://example.invalid", disposition })).toEqual({ action: "deny" });
    }
    expect(shell.openExternal).not.toHaveBeenCalled();
  });

  it("reports web preference violations in development", () => {
    const log = vi.fn();
    const issuer = createSessionIssuer(() => "sess-3");
    createMainWindow({ preloadPath: "/p", mode: "development", registry: issuer.registry, reserveSessionId: issuer.reserve, log });
    expect(log).not.toHaveBeenCalled();
  });
});

describe("cspHeadersListener", () => {
  it("sets the production CSP, replacing any existing one", () => {
    const callback = vi.fn();
    cspHeadersListener("production")({ responseHeaders: { "content-security-policy": ["x"], Other: ["1"] } }, callback);
    expect(callback).toHaveBeenCalledWith({
      responseHeaders: { Other: ["1"], "Content-Security-Policy": [buildCsp({ mode: "production" })] },
    });
  });
});
