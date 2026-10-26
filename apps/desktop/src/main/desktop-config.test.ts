import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CONFIG_ENV, loadDesktopConfig, parseDesktopConfig, resolveAgentExecutablePath } from "./desktop-config.js";

const good = {
  issuer: "https://idp.example",
  authorizationEndpoint: "https://idp.example/authorize",
  tokenEndpoint: "https://idp.example/token",
  clientId: "desktop",
  scopes: ["openid"],
  apiBaseUrl: "https://api.example",
};
const dev = { allowInsecureLoopback: true };
const prod = { allowInsecureLoopback: false };

describe("parseDesktopConfig", () => {
  it("accepts a complete https config", () => {
    expect(parseDesktopConfig(good, prod)).toEqual(good);
  });

  it.each([
    ["not an object", "x"],
    ["array", []],
    ["empty clientId", { ...good, clientId: "" }],
    ["empty scopes", { ...good, scopes: [] }],
    ["non-string scope", { ...good, scopes: ["openid", 1] }],
    ["missing issuer", { ...good, issuer: undefined }],
    ["relative url", { ...good, tokenEndpoint: "/token" }],
    ["http remote", { ...good, apiBaseUrl: "http://api.example" }],
    ["ftp", { ...good, issuer: "ftp://idp.example" }],
    ["backend query", { ...good, apiBaseUrl: "https://api.example?tenant=x" }],
    ["backend fragment", { ...good, apiBaseUrl: "https://api.example#v2" }],
    ["backend credentials", { ...good, apiBaseUrl: "https://user:password@api.example" }],
  ])("rejects %s", (_name, raw) => {
    expect(parseDesktopConfig(raw, dev)).toBeUndefined();
  });

  it("allows http only for an apiBaseUrl on 127.0.0.1 and only when not packaged", () => {
    const local = { ...good, apiBaseUrl: "http://127.0.0.1:8000" };
    expect(parseDesktopConfig(local, dev)).toEqual(local);
    expect(parseDesktopConfig(local, prod)).toBeUndefined();
  });

  it.each([
    ["localhost apiBaseUrl", { ...good, apiBaseUrl: "http://localhost:8000" }],
    ["localhost issuer", { ...good, issuer: "http://localhost:9000" }],
    ["127.0.0.1 authorizationEndpoint", { ...good, authorizationEndpoint: "http://127.0.0.1:9000/authorize" }],
    ["127.0.0.1 tokenEndpoint", { ...good, tokenEndpoint: "http://127.0.0.1:9000/token" }],
  ])("rejects http for %s even in development", (_name, raw) => {
    expect(parseDesktopConfig(raw, dev)).toBeUndefined();
  });
});

describe("loadDesktopConfig", () => {
  const base = { env: {}, userDataDir: "/data", isPackaged: false };

  it("reads <userData>/desktop-config.json by default and the env path when set", async () => {
    const read = vi.fn().mockResolvedValue(JSON.stringify(good));
    expect(await loadDesktopConfig({ ...base, readFile: read })).toEqual(good);
    expect(read).toHaveBeenLastCalledWith(path.join("/data", "desktop-config.json"));
    await loadDesktopConfig({ ...base, env: { [CONFIG_ENV]: "/etc/x.json" }, readFile: read });
    expect(read).toHaveBeenLastCalledWith("/etc/x.json");
  });

  it("logs one fixed line for a missing, unparsable or invalid file", async () => {
    for (const read of [
      vi.fn().mockRejectedValue(new Error("ENOENT /secret/path")),
      vi.fn().mockResolvedValue("{nope"),
      vi.fn().mockResolvedValue(JSON.stringify({ ...good, clientId: "" })),
    ]) {
      const log = vi.fn();
      expect(await loadDesktopConfig({ ...base, readFile: read, log })).toBeUndefined();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]?.[0]).not.toMatch(/secret|desktop"/);
    }
  });
});

describe("parseDesktopConfig update fields", () => {
  const update = {
    updateManifestUrl: "https://updates.example/manifest.json",
    trustedFeedHosts: ["updates.example"],
    releaseKeys: { "release-1": "PEM" },
    dbSchema: 3,
  };

  it("keeps complete update settings", () => {
    expect(parseDesktopConfig({ ...good, ...update }, prod)).toEqual({ ...good, ...update });
  });

  it.each([
    ["http manifest url", { updateManifestUrl: "http://updates.example/m.json" }],
    ["empty hosts", { trustedFeedHosts: [] }],
    ["no keys", { releaseKeys: {} }],
    ["non-string key", { releaseKeys: { a: 1 } }],
    ["missing hosts", { trustedFeedHosts: undefined }],
  ])("drops the feed settings for %s but keeps sign-in", (_name, patch) => {
    const config = parseDesktopConfig({ ...good, ...update, ...patch }, prod);
    expect(config).toMatchObject(good);
    expect(config?.updateManifestUrl).toBeUndefined();
    expect(config?.releaseKeys).toBeUndefined();
  });
});

describe("agentExecutablePath", () => {
  const res = "C:\\App\\resources";
  const dflt = "C:\\App\\resources\\agent\\NanoBIM.Agent.exe";
  const sentinel = "C:\\Sentinel\\Secret.exe";

  it("accepts a local-drive path", () => {
    const config = parseDesktopConfig({ ...good, agentExecutablePath: "C:\\Tools\\NanoBIM.Agent.exe" }, prod);
    expect(resolveAgentExecutablePath(config, res)).toBe("C:\\Tools\\NanoBIM.Agent.exe");
  });

  it.each([
    "\\\\server\\share\\a.exe",
    "agent\\a.exe",
    "/usr/bin/agent",
    "C:/x/a.exe",
    "C:\\x\\..\\a.exe",
    "\\\\?\\C:\\a.exe",
    "\\\\.\\pipe\\x",
    "",
    "C:\\x\\a\0.exe",
    42,
    `C:\\${"a".repeat(258)}`,
  ])("drops %j and keeps the other fields", (value) => {
    const config = parseDesktopConfig({ ...good, ...{ dbSchema: 3 }, agentExecutablePath: value }, prod);
    expect(config).toEqual({ ...good, dbSchema: 3 });
    expect(resolveAgentExecutablePath(config, res)).toBe(dflt);
  });

  it("returns the default without a config", () => {
    expect(resolveAgentExecutablePath(undefined, res)).toBe(dflt);
  });

  it("logs one fixed line that never contains the path", async () => {
    const log = vi.fn();
    const raw = JSON.stringify({ ...good, agentExecutablePath: `${sentinel}/..` });
    await loadDesktopConfig({ env: {}, userDataDir: "u", isPackaged: true, readFile: async () => raw, log });
    expect(log.mock.calls).toEqual([["agentExecutablePath is invalid; using the packaged agent"]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("Sentinel");
  });
});
