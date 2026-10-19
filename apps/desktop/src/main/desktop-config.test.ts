import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CONFIG_ENV, loadDesktopConfig, parseDesktopConfig } from "./desktop-config.js";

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
