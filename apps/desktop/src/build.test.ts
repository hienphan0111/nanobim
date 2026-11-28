import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { validate } from "@mach-bim/contracts";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = (...parts: string[]) => path.join(root, "dist", ...parts);
// A module specifier, not a property name such as `{node: n}` in React's bundle.
const NODE_SPECIFIER = /(?:from\s*|require\(\s*|import\(\s*|import\s*)["']node:/;

describe("build output", () => {
  beforeAll(() => {
    execFileSync("npm", ["run", "build"], { cwd: root, stdio: "pipe", shell: process.platform === "win32" });
  }, 180_000);

  it("produces main, preload and renderer entries", () => {
    expect(existsSync(dist("main", "index.js"))).toBe(true);
    expect(existsSync(dist("preload", "preload.js"))).toBe(true);
    expect(existsSync(dist("renderer", "index.html"))).toBe(true);
  });

  it("keeps node: specifiers out of the preload and renderer bundles", () => {
    const files = [dist("preload", "preload.js")];
    const assets = dist("renderer", "assets");
    for (const name of readdirSync(assets)) files.push(path.join(assets, name));
    for (const file of files) {
      const code = readFileSync(file, "utf8");
      expect(code, file).not.toMatch(NODE_SPECIFIER);
      expect(code, file).not.toMatch(/require\(["'](?:fs|path|crypto|os|child_process)["']\)/);
      // Vite swaps node: imports for empty stubs, so the specifier vanishes but a top-level call such as
      // `fileURLToPath(import.meta.url)` in @mach-bim/contracts' Node entry still throws and blanks the page.
      expect(code, file).not.toMatch(/\b(?:fileURLToPath|readdirSync|readFileSync|createHash)\b/);
    }
  });
});

describe("mock mode isolation", () => {
  it("keeps mock code out of the production renderer bundle", () => {
    const assets = dist("renderer", "assets");
    for (const name of readdirSync(assets)) {
      const code = readFileSync(path.join(assets, name), "utf8");
      expect(code, name).not.toContain("createMockBridge");
      expect(code, name).not.toContain("mockError");
    }
  });

  it("never imports from dev/ inside src/", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : [],
      );
    for (const file of walk(path.join(root, "src"))) {
      if (file === fileURLToPath(import.meta.url)) continue;
      expect(readFileSync(file, "utf8"), file).not.toMatch(/(?:from|import)\s*\(?\s*["'][^"']*\/dev\//);
    }
  }, 60_000);
});

describe("built main bundle", () => {
  it("answers a valid desktop.bootstrap with a contract-valid success frame", async () => {
    const handlers = new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>();
    const windows: { webPreferences: { additionalArguments: string[] } }[] = [];
    const mainFrame = { frameTreeNodeId: 3, url: "app://mach-bim/index.html" };
    // Electron defines process.resourcesPath; plain Node does not.
    vi.stubGlobal("process", Object.create(process, { resourcesPath: { value: os.tmpdir() } }));
    vi.doMock("electron", () => ({
      app: {
        isPackaged: true,
        getVersion: () => "1.0.0",
        requestSingleInstanceLock: () => true,
        whenReady: () => Promise.resolve(),
        on: () => undefined,
        quit: () => undefined,
        getPath: () => path.join(os.tmpdir(), "mach-bim-build-test-missing"),
      },
      autoUpdater: { setFeedURL: () => undefined, checkForUpdates: () => undefined, on: () => undefined, quitAndInstall: () => undefined },
      safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" },
      protocol: { registerSchemesAsPrivileged: () => undefined, handle: () => undefined },
      net: { fetch: () => undefined },
      session: { defaultSession: { webRequest: { onHeadersReceived: () => undefined } } },
      ipcMain: { handle: (channel: string, fn: (event: unknown, arg: unknown) => Promise<unknown>) => handlers.set(channel, fn) },
      shell: { openExternal: () => undefined },
      BrowserWindow: class {
        webContents = { id: 5, mainFrame, on: () => undefined, once: () => undefined, setWindowOpenHandler: () => undefined };
        constructor(options: { webPreferences: { additionalArguments: string[] } }) {
          windows.push(options);
        }
        loadURL = async () => undefined;
        isMinimized = () => false;
        focus = () => undefined;
      },
    }));
    await import(/* @vite-ignore */ pathToFileURL(dist("main", "index.js")).href);
    await vi.waitFor(() => expect(windows).toHaveLength(1));
    const sessionId = windows[0]!.webPreferences.additionalArguments[0]!.split("=")[1];
    const handler = handlers.get("mach-bim:bridge");
    expect(handler).toBeDefined();
    const frame = await handler!(
      { sender: { id: 5, mainFrame }, senderFrame: mainFrame },
      {
        bridgeVersion: 1,
        requestId: "00000000-0000-4000-8000-000000000102",
        rendererSessionId: sessionId,
        method: "desktop.bootstrap",
        timeoutMs: 1000,
        payload: {},
      },
    );
    expect(validate("desktop-result", frame).ok).toBe(true);
    expect(frame).toMatchObject({ result: { rendererSessionId: sessionId } });
  }, 60_000);
});
