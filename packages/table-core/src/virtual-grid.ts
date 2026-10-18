export interface GridWindowInput {
  /** Local row count, or rowCountFor(loadedCount, hasMore) for a cursor-backed list. */
  rowCount: number;
  rowHeight: number;
  columnWidths: readonly number[];
  scrollTop: number;
  scrollLeft: number;
  viewportWidth: number;
  viewportHeight: number;
  overscanRows: number;
  overscanCols: number;
}

/** Half-open ranges: rows [rowStart, rowEnd), columns [colStart, colEnd). */
export interface GridWindow {
  rowStart: number;
  rowEnd: number;
  colStart: number;
  colEnd: number;
  totalHeight: number;
  totalWidth: number;
}

export type RowFetch = { kind: "none" } | { kind: "next-cursor" };

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/** Number of rows the grid renders: loaded rows plus one placeholder while more pages exist. */
export function rowCountFor(loadedCount: number, hasMore: boolean): number {
  return loadedCount + (hasMore ? 1 : 0);
}

/** Index of the first offset strictly greater than `target` (offsets are ascending). */
function upperBound(offsets: readonly number[], target: number): number {
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const offset = offsets[mid];
    if (offset !== undefined && offset <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the first offset greater than or equal to `target`. */
function lowerBound(offsets: readonly number[], target: number): number {
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const offset = offsets[mid];
    if (offset !== undefined && offset < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function computeGridWindow(input: GridWindowInput): GridWindow {
  const { rowCount, rowHeight, columnWidths } = input;
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) throw new RangeError("INVALID_ROW_HEIGHT");
  for (const width of columnWidths) {
    if (!Number.isFinite(width) || width <= 0) throw new RangeError("INVALID_COLUMN_WIDTH");
  }
  const overscanRows = Math.max(0, input.overscanRows);
  const overscanCols = Math.max(0, input.overscanCols);

  const totalHeight = rowCount * rowHeight;
  let rowStart = 0;
  let rowEnd = 0;
  if (rowCount > 0 && rowHeight > 0) {
    const top = clamp(input.scrollTop, 0, Math.max(0, totalHeight - 1));
    const bottom = top + Math.max(0, input.viewportHeight);
    const first = Math.floor(top / rowHeight);
    const last = Math.max(first + 1, Math.ceil(bottom / rowHeight));
    rowStart = clamp(first - overscanRows, 0, rowCount);
    rowEnd = clamp(last + overscanRows, 0, rowCount);
  }

  // offsets[i] is the left edge of column i; offsets[n] is the total width.
  const offsets: number[] = [0];
  let totalWidth = 0;
  for (const width of columnWidths) {
    totalWidth += width;
    offsets.push(totalWidth);
  }
  const colCount = columnWidths.length;

  let colStart = 0;
  let colEnd = 0;
  if (colCount > 0 && totalWidth > 0) {
    const left = clamp(input.scrollLeft, 0, totalWidth - 1);
    const right = left + Math.max(0, input.viewportWidth);
    // Column containing x is (upperBound(x) - 1).
    const first = clamp(upperBound(offsets, left) - 1, 0, colCount - 1);
    // First column starting at or beyond `right` ends the visible span.
    let last = lowerBound(offsets, right);
    last = clamp(Math.max(last, first + 1), 0, colCount);
    colStart = clamp(first - overscanCols, 0, colCount);
    colEnd = clamp(last + overscanCols, 0, colCount);
  }

  return { rowStart, rowEnd, colStart, colEnd, totalHeight, totalWidth };
}

/**
 * Paging is a keyset cursor, so rows can only be fetched sequentially: when the
 * window reaches the placeholder row (or beyond) and more pages exist, fetch the next cursor.
 */
export function rowsToFetch(
  window: Pick<GridWindow, "rowEnd">,
  loadedCount: number,
  hasMore: boolean,
): RowFetch {
  return hasMore && window.rowEnd > loadedCount ? { kind: "next-cursor" } : { kind: "none" };
}
