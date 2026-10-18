import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveAppFile } from "./app-protocol.js";

const root = path.resolve("/srv/renderer");

describe("resolveAppFile", () => {
  it("serves files and the index from inside the root", () => {
    expect(resolveAppFile(root, "app://mach-bim/")).toBe(path.join(root, "index.html"));
    expect(resolveAppFile(root, "app://mach-bim/assets/a.js")).toBe(path.join(root, "assets", "a.js"));
  });

  it.each([
    "app://mach-bim/%2e%2e%2fsecret",
    "app://mach-bim/..%5csecret",
    "app://mach-bim/a%00b",
    "app://other/index.html",
    "https://mach-bim/index.html",
    "not a url",
  ])("rejects %s", (url) => {
    expect(resolveAppFile(root, url)).toBeNull();
  });

  it("never resolves outside the root when the URL parser normalises dot segments", () => {
    for (const url of ["app://mach-bim/../secret", "app://mach-bim/%2e%2e/secret"]) {
      expect(resolveAppFile(root, url)).toBe(path.join(root, "secret"));
    }
  });
});
