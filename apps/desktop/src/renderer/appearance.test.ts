// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyAppearance } from "./appearance.js";

const root = () => document.createElement("div");

describe("applyAppearance", () => {
  it("comfortable + system sets density and no theme", () => {
    const r = root();
    applyAppearance({ density: "COMFORTABLE", theme: "system" }, r);
    expect(r.dataset.density).toBe("comfortable");
    expect(r.hasAttribute("data-theme")).toBe(false);
  });
  it("maps compact, light and dark", () => {
    const r = root();
    applyAppearance({ density: "COMPACT", theme: "light" }, r);
    expect(r.dataset.density).toBe("compact");
    expect(r.dataset.theme).toBe("light");
    applyAppearance({ density: "COMPACT", theme: "dark" }, r);
    expect(r.dataset.theme).toBe("dark");
  });
  it("removes data-theme for system and unknown themes", () => {
    const r = root();
    applyAppearance({ density: "COMFORTABLE", theme: "dark" }, r);
    applyAppearance({ density: "COMFORTABLE", theme: "system" }, r);
    expect(r.hasAttribute("data-theme")).toBe(false);
    applyAppearance({ density: "COMFORTABLE", theme: "dark" }, r);
    applyAppearance({ density: "COMFORTABLE", theme: "sepia" }, r);
    expect(r.hasAttribute("data-theme")).toBe(false);
  });
  it("is idempotent and leaves other attributes alone", () => {
    const r = root();
    r.setAttribute("lang", "en");
    applyAppearance({ density: "COMPACT", theme: "dark" }, r);
    const once = r.outerHTML;
    applyAppearance({ density: "COMPACT", theme: "dark" }, r);
    expect(r.outerHTML).toBe(once);
    expect(r.getAttribute("lang")).toBe("en");
  });
  it("defaults to document.documentElement", () => {
    applyAppearance({ density: "COMPACT", theme: "light" });
    expect(document.documentElement.dataset.density).toBe("compact");
    document.documentElement.removeAttribute("data-density");
    document.documentElement.removeAttribute("data-theme");
  });
});

describe("style.css", () => {
  const css = readFileSync(join(__dirname, "style.css"), "utf8");
  it("guards the dark media block with :root:not([data-theme=\"light\"])", () => {
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)/);
  });
  it("has explicit dark and compact blocks redefining tokens", () => {
    expect(css).toMatch(/:root\[data-theme="dark"\]\s*\{/);
    const compact = /:root\[data-density="compact"\]\s*\{([^}]*)\}/.exec(css);
    expect(compact?.[1]).toMatch(/--space-1:/);
    expect(compact?.[1]).toMatch(/--space-2:/);
    expect(compact?.[1]).toMatch(/--space-3:/);
  });
  it("has no hex colour outside custom-property declarations", () => {
    const offenders = css.split("\n").filter((l) => /#[0-9a-fA-F]{3,8}\b/.test(l) && !/^\s*--[\w-]+\s*:/.test(l));
    expect(offenders).toEqual([]);
  });
});
