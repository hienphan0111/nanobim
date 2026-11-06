import path from "node:path";
import { describe, expect, it } from "vitest";
import { routeAppRequest, resolveAppFile } from "./app-protocol.js";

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

describe("routeAppRequest", () => {
  const ID = "00000000-0000-4000-8000-0000000000aa";
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const images = { get: (id: string) => (id === ID ? bytes : undefined) };

  it("answers a known handle with the bytes and the three headers", () => {
    expect(routeAppRequest(root, `app://mach-bim/__viewpoint-image/${ID}`, images)).toEqual({
      kind: "image",
      bytes,
      headers: { "Content-Type": "image/png", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  });

  it.each([
    "app://mach-bim/__viewpoint-image/00000000-0000-4000-8000-0000000000bb",
    "app://mach-bim/__viewpoint-image/not-a-uuid",
    "app://mach-bim/__viewpoint-image/",
  ])("answers 404 for %s", (url) => {
    expect(routeAppRequest(root, url, images)).toEqual({ kind: "not-found" });
  });

  it("does not serve handles from another host", () => {
    expect(routeAppRequest(root, `app://other/__viewpoint-image/${ID}`, images)).toEqual({ kind: "not-found" });
  });

  it("still resolves other paths through resolveAppFile", () => {
    expect(routeAppRequest(root, "app://mach-bim/assets/a.js", images)).toEqual({ kind: "file", file: path.join(root, "assets", "a.js") });
    expect(routeAppRequest(root, "app://mach-bim/", images)).toEqual({ kind: "file", file: path.join(root, "index.html") });
  });
});
