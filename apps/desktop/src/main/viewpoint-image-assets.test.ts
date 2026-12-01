import { describe, expect, it } from "vitest";
import { ViewpointImageAssets } from "./viewpoint-image-assets.js";

const make = () => {
  let t = Date.UTC(2026, 10, 6);
  let n = 0;
  const assets = new ViewpointImageAssets({ now: () => t, newId: () => `id-${++n}` });
  return { assets, advance: (ms: number) => (t += ms) };
};

describe("ViewpointImageAssets", () => {
  it("returns registered bytes with an expiry 10 minutes ahead", () => {
    const { assets } = make();
    const { id, expiresAt } = assets.register(new Uint8Array([1, 2]));
    expect(assets.get(id)).toEqual(new Uint8Array([1, 2]));
    expect(expiresAt).toBe(new Date(Date.UTC(2026, 10, 6) + 600_000).toISOString());
  });

  it("evicts the oldest entry beyond four", () => {
    const { assets } = make();
    const ids = [1, 2, 3, 4, 5].map((i) => assets.register(new Uint8Array([i])).id);
    expect(assets.get(ids[0]!)).toBeUndefined();
    for (const id of ids.slice(1)) expect(assets.get(id)).toBeDefined();
  });

  it("expires entries after the TTL", () => {
    const { assets, advance } = make();
    const { id } = assets.register(new Uint8Array([1]));
    advance(599_999);
    expect(assets.get(id)).toBeDefined();
    advance(1);
    expect(assets.get(id)).toBeUndefined();
  });

  it("clear drops everything", () => {
    const { assets } = make();
    const { id } = assets.register(new Uint8Array([1]));
    assets.clear();
    expect(assets.get(id)).toBeUndefined();
  });

  it("keeps the media type per entry, defaulting to image/png", () => {
    const a = new ViewpointImageAssets();
    const png = a.register(new Uint8Array([1]));
    const jpg = a.register(new Uint8Array([2]), "image/jpeg");
    expect(a.mediaTypeOf(png.id)).toBe("image/png");
    expect(a.mediaTypeOf(jpg.id)).toBe("image/jpeg");
    expect(a.mediaTypeOf("unknown")).toBeUndefined();
  });
});
