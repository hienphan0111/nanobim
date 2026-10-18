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
  ])("rejects %s", (_name, raw) => {
    expect(parseDesktopConfig(raw, dev)).toBeUndefined();
  });

  it("allows http only for loopback hosts and only when not packaged", () => {
    const local = { ...good, apiBaseUrl: "http://127.0.0.1:8080", issuer: "http://localhost:9000" };
    expect(parseDesktopConfig(local, dev)).toEqual(local);
    expect(parseDesktopConfig(local, prod)).toBeUndefined();
  });
});

describe("loadDesktopConfig", () => {
  const base = { env: {}, userDataDir: "/data", isPackaged: false };

  it("reads <userData>/desktop-config.json by default and the env path when set", async () => {
    const read = vi.fn().mockResolvedValue(JSON.stringify(good));
    expect(await loadDesktopConfig({ ...base, readFile: read })).toEqual(good);
    expect(read).toHaveBeenLastCalledWith("/data/desktop-config.json");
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
