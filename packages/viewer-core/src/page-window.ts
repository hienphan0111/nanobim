export interface PageSize {
  /** Page width in PDF points, rotation already applied. */
  width: number;
  /** Page height in PDF points, rotation already applied. */
  height: number;
}

export interface PageWindowInput {
  pageSizes: readonly PageSize[];
  zoom: number;
  devicePixelRatio: number;
  scrollTop: number;
  viewportHeight: number;
  /** Vertical gap between pages in CSS pixels. */
  gap: number;
  /** Extra pages rendered before and after the visible range. */
  overscan: number;
}

export interface PageWindow {
  /** 1-based indices of pages intersecting the viewport. */
  visible: number[];
  /** `visible` extended by overscan, clamped to the document (1-based); empty if nothing is visible. */
  render: number[];
  /** Total scrollable height in CSS pixels. */
  totalHeight: number;
  /** Top of page `i + 1` in CSS pixels, for each page. */
  offsets: number[];
}

/**
 * Returns the 1-based index of the page whose top is the last one at or above `y`.
 * Offsets in a gap belong to the preceding page; `y` is clamped to the first/last page.
 * O(log n).
 */
export function pageAtOffset(offsets: readonly number[], y: number): number {
  if (offsets.length === 0) return 0;
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid]! <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
}

/** Page height in CSS pixels at `zoom`, snapped to whole device pixels. */
function cssHeight(points: number, zoom: number, dpr: number): number {
  return Math.round(points * zoom * dpr) / dpr;
}

export function computePageWindow(input: PageWindowInput): PageWindow {
  const { pageSizes, zoom, devicePixelRatio, viewportHeight, gap, overscan } = input;
  const count = pageSizes.length;
  const offsets: number[] = new Array<number>(count);
  const heights: number[] = new Array<number>(count);
  let y = 0;
  for (let i = 0; i < count; i++) {
    const h = cssHeight(pageSizes[i]!.height, zoom, devicePixelRatio);
    offsets[i] = y;
    heights[i] = h;
    y += h + (i < count - 1 ? gap : 0);
  }
  const totalHeight = y;
  if (count === 0 || viewportHeight <= 0) return { visible: [], render: [], totalHeight, offsets };

  const top = Math.min(Math.max(input.scrollTop, 0), Math.max(totalHeight - viewportHeight, 0));
  const bottom = top + viewportHeight;

  let first = pageAtOffset(offsets, top);
  // `top` may sit in the gap after a page; that page is not visible.
  if (first < count && offsets[first - 1]! + heights[first - 1]! <= top) first++;
  let last = pageAtOffset(offsets, bottom);
  // The viewport's bottom is exclusive; compare directly to avoid scale-dependent epsilon rounding.
  if (offsets[last - 1]! >= bottom) last--;
  if (first > last) return { visible: [], render: [], totalHeight, offsets };

  const pad = Math.max(0, Math.floor(overscan));
  return {
    visible: range(first, last),
    render: range(Math.max(1, first - pad), Math.min(count, last + pad)),
    totalHeight,
    offsets,
  };
}
