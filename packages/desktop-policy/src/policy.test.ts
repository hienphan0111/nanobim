import { describe, expect, it } from "vitest";
import { APP_ORIGIN, checkExternalLink, decideNavigation, decideWindowOpen, isAppUrl } from "./index.js";

const gesture = { userGesture: true };

describe("origin / navigation", () => {
  it("exposes the app origin", () => {
    expect(APP_ORIGIN).toBe("app://mach-bim");
  });

  it("allows only the app origin", () => {
    expect(decideNavigation("app://mach-bim/projects")).toBe("allow");
    expect(decideNavigation("app://mach-bim")).toBe("allow");
    for (const url of [
      "https://example.com",
      "file:///C:/x",
      "app://other",
      "app://mach-bim@evil.com/",
      "app://mach-bim:8080/",
      "app://mach-bim.evil.com/",
      "not a url",
      "",
    ]) {
      expect(decideNavigation(url), url).toBe("deny");
      expect(isAppUrl(url), url).toBe(false);
    }
  });
});

describe("checkExternalLink", () => {
  it.each([
    "javascript:alert(1)",
    " JAVASCRIPT:x",
    " JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",
    "file:///C:/x",
    "data:text/html,hi",
    "vbscript:x",
    "myapp://open",
    "http://example.com",
    "\\\\srv\\share",
    "//srv/share",
    "https://user:pw@host.com",
    "https://user@host.com",
    "",
    "not a url",
  ])("rejects %j", (url) => {
    const r = checkExternalLink(url, gesture);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("LINK_NOT_ALLOWED");
  });

  it("rejects without a user gesture", () => {
    expect(checkExternalLink("https://x.com", { userGesture: false }).ok).toBe(false);
  });

  it("rejects URLs over 2048 chars", () => {
    const long = "https://a.com/" + "a".repeat(2048);
    expect(checkExternalLink(long, gesture).ok).toBe(false);
    expect(checkExternalLink("https://a.com/" + "a".repeat(2000), gesture).ok).toBe(true);
  });

  it("rejects URLs whose normalized form exceeds 2048 chars", () => {
    const expands = "https://a.com/" + "é".repeat(1000);
    expect(expands.length).toBeLessThanOrEqual(2048);
    expect(checkExternalLink(expands, gesture).ok).toBe(false);
  });

  it("accepts https and mailto", () => {
    expect(checkExternalLink("https://docs.example.com/a", gesture)).toEqual({
      ok: true,
      url: "https://docs.example.com/a",
    });
    expect(checkExternalLink("mailto:a@b.com", gesture).ok).toBe(true);
    expect(checkExternalLink("  HTTPS://docs.example.com/a ", gesture).ok).toBe(true);
  });

  it("restricts https hosts with allowedHosts", () => {
    const opts = { userGesture: true, allowedHosts: ["docs.example.com"] };
    expect(checkExternalLink("https://docs.example.com/a", opts).ok).toBe(true);
    expect(checkExternalLink("https://DOCS.example.com/a", opts).ok).toBe(true);
    expect(checkExternalLink("https://evil.com/a", opts).ok).toBe(false);
    expect(checkExternalLink("https://docs.example.com.evil.com/", opts).ok).toBe(false);
  });
});

describe("decideWindowOpen", () => {
  it("always denies, exposing allowed external links", () => {
    expect(decideWindowOpen("https://docs.example.com/a", gesture)).toEqual({
      action: "deny",
      openExternal: "https://docs.example.com/a",
    });
    expect(decideWindowOpen("javascript:alert(1)", gesture)).toEqual({ action: "deny" });
    expect(decideWindowOpen("app://mach-bim/x", gesture)).toEqual({ action: "deny" });
    expect(
      decideWindowOpen("https://evil.com", { userGesture: true, allowedHosts: ["docs.example.com"] }),
    ).toEqual({ action: "deny" });
  });

  it("does not expose an external link for a script-driven open", () => {
    expect(decideWindowOpen("https://docs.example.com/a", { userGesture: false })).toEqual({ action: "deny" });
  });
});
