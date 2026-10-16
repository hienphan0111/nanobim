import { describe, expect, it } from "vitest";
import {
  REQUIRED_FUSES,
  SECURE_WEB_PREFERENCES,
  buildCsp,
  verifyFuses,
  verifyWebPreferences,
} from "./index.js";

describe("buildCsp", () => {
  const prod = buildCsp({ mode: "production" });
  const directive = (csp: string, name: string) =>
    csp.split("; ").find((d) => d.startsWith(`${name} `));

  it("has the required production directives", () => {
    expect(directive(prod, "script-src")).toBe("script-src 'self'");
    expect(prod).toContain("object-src 'none'");
    expect(prod).toContain("base-uri 'none'");
  });

  it("has no forbidden tokens in production", () => {
    expect(prod).not.toContain("'unsafe-eval'");
    expect(directive(prod, "script-src")).not.toContain("'unsafe-inline'");
    expect(prod).not.toMatch(/\bhttps?:/);
    expect(prod).not.toMatch(/\bwss?:/);
  });

  it("allows inline styles only in development", () => {
    expect(directive(prod, "style-src")).toBe("style-src 'self'");
    expect(directive(buildCsp({ mode: "development" }), "style-src")).toContain("'unsafe-inline'");
  });

  it("ignores devServerOrigin in production", () => {
    expect(buildCsp({ mode: "production", devServerOrigin: "http://localhost:5173" })).toBe(prod);
  });

  it("allows the dev origin only in development", () => {
    const dev = buildCsp({ mode: "development", devServerOrigin: "http://localhost:5173" });
    expect(directive(dev, "script-src")).toContain("http://localhost:5173");
    expect(directive(dev, "connect-src")).toContain("ws://localhost:5173");
    expect(prod).not.toContain("localhost");
  });

  it.each(["javascript:alert(1)", "not a url", "http://a.com/path", "http://a.com; script-src *"])(
    "rejects dev origin %j",
    (origin) => {
      expect(() => buildCsp({ mode: "development", devServerOrigin: origin })).toThrow();
    },
  );
});

describe("verifyFuses", () => {
  it("accepts the required fuses", () => {
    expect(verifyFuses({ ...REQUIRED_FUSES })).toEqual([]);
  });

  it("reports exactly the RunAsNode violation", () => {
    const v = verifyFuses({ ...REQUIRED_FUSES, RunAsNode: true });
    expect(v).toEqual([{ key: "RunAsNode", expected: false, actual: true }]);
  });

  it("reports a missing fuse", () => {
    const { OnlyLoadAppFromAsar: _omit, ...rest } = REQUIRED_FUSES;
    expect(verifyFuses(rest).map((x) => x.key)).toEqual(["OnlyLoadAppFromAsar"]);
  });

  it("does not trust inherited keys", () => {
    const actual = Object.create({ RunAsNode: false }) as Record<string, boolean>;
    expect(verifyFuses(actual).map((x) => x.key)).toContain("RunAsNode");
  });
});

describe("verifyWebPreferences", () => {
  it("accepts secure preferences", () => {
    expect(verifyWebPreferences({ ...SECURE_WEB_PREFERENCES }, "production")).toEqual([]);
  });

  it("reports sandbox", () => {
    const v = verifyWebPreferences({ ...SECURE_WEB_PREFERENCES, sandbox: false }, "production");
    expect(v.map((x) => x.key)).toEqual(["sandbox"]);
  });

  it("reports devTools in production but allows it in development", () => {
    const prefs = { ...SECURE_WEB_PREFERENCES, devTools: true };
    expect(verifyWebPreferences(prefs, "production").map((x) => x.key)).toEqual(["devTools"]);
    expect(verifyWebPreferences(prefs, "development")).toEqual([]);
  });

  it("reports missing preferences", () => {
    expect(verifyWebPreferences({}, "development").map((x) => x.key)).toEqual([
      "contextIsolation",
      "nodeIntegration",
      "sandbox",
      "webSecurity",
    ]);
  });

  it("is frozen", () => {
    expect(Object.isFrozen(SECURE_WEB_PREFERENCES)).toBe(true);
  });
});
