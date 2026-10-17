import { describe, expect, it } from "vitest";
import {
  normalisePin,
  pageToViewport,
  pdfPointToPin,
  pinToPdfPoint,
  viewportToPage,
  type PageGeometry,
  type Rotation,
} from "./pin-transform.js";

const rotations: Rotation[] = [0, 90, 180, 270];
const view = { zoom: 1, devicePixelRatio: 1 };
const crop = (rotation: Rotation, cropBox: PageGeometry["cropBox"] = [0, 0, 600, 800]): PageGeometry => ({
  cropBox,
  rotation,
});

describe("pdf point <-> pin", () => {
  it("maps corners of [0,0,600,800]", () => {
    expect(pdfPointToPin({ x: 0, y: 800 }, crop(0))).toEqual({ x: 0, y: 0 });
    expect(pdfPointToPin({ x: 600, y: 0 }, crop(0))).toEqual({ x: 1, y: 1 });
  });
  it("handles non-zero crop origin [100,100,700,900]", () => {
    const g = crop(0, [100, 100, 700, 900]);
    expect(pdfPointToPin({ x: 100, y: 900 }, g)).toEqual({ x: 0, y: 0 });
    expect(pinToPdfPoint({ x: 1, y: 1 }, g)).toEqual({ x: 700, y: 100 });
  });
  it("round trips", () => {
    const g = crop(90, [100, 100, 700, 900]);
    const pin = { x: 0.3, y: 0.7 };
    const back = pdfPointToPin(pinToPdfPoint(pin, g), g);
    expect(back.x).toBeCloseTo(pin.x, 6);
    expect(back.y).toBeCloseTo(pin.y, 6);
  });
  it("gives the same pin at every rotation, zoom and DPR", () => {
    const pt = { x: 250, y: 600 };
    const expected = pdfPointToPin(pt, crop(0));
    for (const r of rotations) expect(pdfPointToPin(pt, crop(r))).toEqual(expected);
  });
});

describe("pageToViewport concrete cases (600x800 crop, zoom 1)", () => {
  // Pin (0,0) is the unrotated top-left corner; rotation moves it clockwise.
  it("rotation 0: top-left -> (0,0)", () => {
    expect(pageToViewport({ x: 0, y: 0 }, crop(0), view)).toEqual({ x: 0, y: 0 });
  });
  it("rotation 90: top-left -> top-right of the 800x600 viewport", () => {
    expect(pageToViewport({ x: 0, y: 0 }, crop(90), view)).toEqual({ x: 800, y: 0 });
    // PDF point (0,0) is the bottom-left corner -> top-left after 90deg cw.
    const pin = pdfPointToPin({ x: 0, y: 0 }, crop(90));
    expect(pageToViewport(pin, crop(90), view)).toEqual({ x: 0, y: 0 });
  });
  it("rotation 180: top-left -> bottom-right", () => {
    expect(pageToViewport({ x: 0, y: 0 }, crop(180), view)).toEqual({ x: 600, y: 800 });
  });
  it("rotation 270: top-left -> bottom-left of the 800x600 viewport", () => {
    expect(pageToViewport({ x: 0, y: 0 }, crop(270), view)).toEqual({ x: 0, y: 600 });
  });
  it("scales by zoom", () => {
    expect(pageToViewport({ x: 1, y: 1 }, crop(0), { zoom: 2, devicePixelRatio: 2 })).toEqual({ x: 1200, y: 1600 });
  });
});

describe("round trip", () => {
  it("viewportToPage(pageToViewport(pin)) equals pin", () => {
    for (const r of rotations)
      for (const zoom of [0.5, 1, 2])
        for (const devicePixelRatio of [1, 1.5, 2])
          for (const box of [[0, 0, 600, 800], [100, 100, 700, 900]] as const) {
            const pin = { x: 0.123457, y: 0.876543 };
            const v = { zoom, devicePixelRatio };
            const back = viewportToPage(pageToViewport(pin, crop(r, box), v), crop(r, box), v);
            expect(Math.abs(back.x - pin.x)).toBeLessThan(1e-6);
            expect(Math.abs(back.y - pin.y)).toBeLessThan(1e-6);
          }
  });
});

describe("normalisePin", () => {
  it("clamps and rounds to 6 dp", () => {
    expect(normalisePin({ x: -1, y: 2 })).toEqual({ x: 0, y: 1 });
    expect(normalisePin({ x: 0.12345678, y: 0.5 })).toEqual({ x: 0.123457, y: 0.5 });
  });
});

describe("validation", () => {
  it("throws RangeError on bad input", () => {
    const pin = { x: 0.5, y: 0.5 };
    expect(() => pageToViewport(pin, crop(0), { zoom: 0, devicePixelRatio: 1 })).toThrow(RangeError);
    expect(() => pageToViewport(pin, crop(0), { zoom: 1, devicePixelRatio: NaN })).toThrow(RangeError);
    expect(() => pageToViewport(pin, crop(45 as Rotation), view)).toThrow(RangeError);
    expect(() => pageToViewport(pin, crop(0, [0, 0, 0, 10]), view)).toThrow(RangeError);
    expect(() => viewportToPage({ x: Infinity, y: 0 }, crop(0), view)).toThrow(RangeError);
    expect(() => normalisePin({ x: NaN, y: 0 })).toThrow(RangeError);
  });
});
