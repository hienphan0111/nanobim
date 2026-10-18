import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import { createOpenExternalHandler, parseAllowedHosts } from "./links-handler.js";

const cmd = (url: string, session = "s1"): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "r",
  rendererSessionId: session,
  method: "links.openExternal",
  timeoutMs: 1000,
  payload: { url },
});
const opened = (v: boolean) => ({ ok: true, statusCode: 200, result: { opened: v } });

describe("links.openExternal handler", () => {
  it("opens an allowed https host with the normalized URL", async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const h = createOpenExternalHandler({ openExternal, allowedHosts: ["example.com"] });
    expect(await h(cmd("https://EXAMPLE.com/a"))).toEqual(opened(true));
    expect(openExternal).toHaveBeenCalledOnce();
    expect(openExternal).toHaveBeenCalledWith("https://example.com/a");
  });

  it("denies every https link when allowedHosts is unset or empty", async () => {
    const openExternal = vi.fn();
    for (const allowedHosts of [undefined, []]) {
      const h = createOpenExternalHandler({ openExternal, allowedHosts });
      expect(await h(cmd("https://example.com/a"))).toEqual(opened(false));
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("allows mailto without hosts", async () => {
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const h = createOpenExternalHandler({ openExternal });
    expect(await h(cmd("mailto:a@example.com"))).toEqual(opened(true));
  });

  it("denies lookalike hosts and disallowed schemes", async () => {
    const openExternal = vi.fn();
    const h = createOpenExternalHandler({ openExternal, allowedHosts: ["example.com"] });
    for (const url of [
      "https://EXAMPLE.com.evil.test",
      "file:///C:/x",
      "\\\\server\\share",
      "javascript:alert(1)",
      "http://example.com",
      `https://example.com/${"a".repeat(2049)}`,
    ]) {
      expect(await h(cmd(url))).toEqual(opened(false));
    }
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("opens at most one URL for concurrent calls from one session", async () => {
    let release!: () => void;
    const openExternal = vi.fn(() => new Promise<void>((r) => (release = r)));
    const h = createOpenExternalHandler({ openExternal, allowedHosts: ["example.com"] });
    const first = h(cmd("https://example.com/1"));
    expect(await h(cmd("https://example.com/2"))).toEqual(opened(false));
    release();
    expect(await first).toEqual(opened(true));
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it("returns opened:false when openExternal rejects or throws", async () => {
    const rejects = createOpenExternalHandler({ openExternal: () => Promise.reject(new Error("x")), allowedHosts: ["example.com"] });
    expect(await rejects(cmd("https://example.com/a"))).toEqual(opened(false));
    const throws = createOpenExternalHandler({
      openExternal: () => {
        throw new Error("x");
      },
      allowedHosts: ["example.com"],
    });
    expect(await throws(cmd("https://example.com/a"))).toEqual(opened(false));
    expect(await throws(cmd("https://example.com/a"))).toEqual(opened(false));
  });
});

describe("parseAllowedHosts", () => {
  it("trims, lower-cases and drops empties", () => {
    expect(parseAllowedHosts(" Example.com, ,b.test ")).toEqual(["example.com", "b.test"]);
    expect(parseAllowedHosts(undefined)).toEqual([]);
  });
});
