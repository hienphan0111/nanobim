/**
 * Pin coordinate transforms (PRD DATA-9).
 *
 * A stored pin is canonical: `{ x, y }` normalised to [0, 1] with the origin at
 * the top-left of the UNROTATED crop box, x growing right and y growing down.
 * Rotation, zoom and DPR never affect stored values.
 *
 * Viewport space is CSS px with the origin at the top-left of the rotated,
 * cropped page. One PDF point is `zoom` CSS px; `devicePixelRatio` only affects
 * backing-store pixels, so it is validated but does not change CSS px.
 * Rotation is clockwise, as in the PDF /Rotate entry.
 */

export type Rotation = 0 | 90 | 180 | 270;
export type CropBox = readonly [x0: number, y0: number, x1: number, y1: number];
export type PageGeometry = { cropBox: CropBox; rotation: Rotation };
export type ViewState = { zoom: number; devicePixelRatio: number };
export type Pin = { x: number; y: number };
export type Point = { x: number; y: number };

const PIN_SCALE = 1e6;

function assertFinite(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number`);
  }
}

function validateGeometry(geom: PageGeometry): { x0: number; y1: number; width: number; height: number } {
  const [x0, y0, x1, y1] = geom.cropBox;
  [x0, y0, x1, y1].forEach((v) => assertFinite(v, "cropBox value"));
  if (x1 <= x0 || y1 <= y0) throw new RangeError("cropBox must have positive width and height");
  if (![0, 90, 180, 270].includes(geom.rotation)) {
    throw new RangeError("rotation must be 0, 90, 180 or 270");
  }
  return { x0, y1, width: x1 - x0, height: y1 - y0 };
}

function validateView(view: ViewState): void {
  assertFinite(view.zoom, "zoom");
  assertFinite(view.devicePixelRatio, "devicePixelRatio");
  if (view.zoom <= 0) throw new RangeError("zoom must be > 0");
  if (view.devicePixelRatio <= 0) throw new RangeError("devicePixelRatio must be > 0");
}

/** Clamp to [0, 1] and round to 6 decimal places. */
export function normalisePin(pin: Pin): Pin {
  assertFinite(pin.x, "pin.x");
  assertFinite(pin.y, "pin.y");
  const q = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * PIN_SCALE) / PIN_SCALE;
  return { x: q(pin.x), y: q(pin.y) };
}

/** PDF user space (points, bottom-left origin) -> canonical pin (unclamped). */
export function pdfPointToPin(pt: Point, geom: PageGeometry): Pin {
  assertFinite(pt.x, "point.x");
  assertFinite(pt.y, "point.y");
  const { x0, y1, width, height } = validateGeometry(geom);
  return { x: (pt.x - x0) / width, y: (y1 - pt.y) / height };
}

/** Canonical pin -> PDF user space (points, bottom-left origin). */
export function pinToPdfPoint(pin: Pin, geom: PageGeometry): Point {
  assertFinite(pin.x, "pin.x");
  assertFinite(pin.y, "pin.y");
  const { x0, y1, width, height } = validateGeometry(geom);
  return { x: x0 + pin.x * width, y: y1 - pin.y * height };
}

/** Canonical pin -> CSS px at the top-left of the rotated, cropped page. */
export function pageToViewport(pin: Pin, geom: PageGeometry, view: ViewState): Point {
  assertFinite(pin.x, "pin.x");
  assertFinite(pin.y, "pin.y");
  const { width, height } = validateGeometry(geom);
  validateView(view);
  const w = width * view.zoom;
  const h = height * view.zoom;
  const a = pin.x * w;
  const b = pin.y * h;
  switch (geom.rotation) {
    case 0:
      return { x: a, y: b };
    case 90:
      return { x: h - b, y: a };
    case 180:
      return { x: w - a, y: h - b };
    case 270:
      return { x: b, y: w - a };
  }
}

/** CSS px (rotated, cropped page) -> canonical pin, clamped and rounded. */
export function viewportToPage(px: Point, geom: PageGeometry, view: ViewState): Pin {
  assertFinite(px.x, "px.x");
  assertFinite(px.y, "px.y");
  const { width, height } = validateGeometry(geom);
  validateView(view);
  const w = width * view.zoom;
  const h = height * view.zoom;
  let a: number;
  let b: number;
  switch (geom.rotation) {
    case 0:
      a = px.x;
      b = px.y;
      break;
    case 90:
      a = px.y;
      b = h - px.x;
      break;
    case 180:
      a = w - px.x;
      b = h - px.y;
      break;
    case 270:
      a = w - px.y;
      b = px.x;
      break;
  }
  return normalisePin({ x: a / w, y: b / h });
}
