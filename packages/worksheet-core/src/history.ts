export type Sheet = readonly (readonly string[])[];

export interface CellChange {
  row: number;
  col: number;
  value: string;
}

export interface RunSnapshot {
  readonly runId: string;
  readonly sheet: Sheet;
}

export const MAX_HISTORY_STEPS = 200;

interface Step {
  label: string;
  forward: readonly CellChange[];
  inverse: readonly CellChange[];
}

/** Applies changes in order without mutating `sheet`; also returns the inverse changes. */
function applyChanges(sheet: Sheet, changes: readonly CellChange[]): { sheet: Sheet; inverse: CellChange[] } {
  const rows = sheet.slice();
  const copied = new Map<number, string[]>();
  const inverse: CellChange[] = [];
  for (const { row, col, value } of changes) {
    const current = rows[row];
    if (!Number.isInteger(row) || !Number.isInteger(col) || current === undefined || col < 0 || col >= current.length) {
      throw new RangeError(`Cell (${row}, ${col}) is outside the sheet`);
    }
    inverse.push({ row, col, value: current[col]! });
    let editable = copied.get(row);
    if (editable === undefined) {
      editable = current.slice();
      rows[row] = editable;
      copied.set(row, editable);
    }
    editable[col] = value;
  }
  return { sheet: rows, inverse: inverse.reverse() };
}

function deepFreeze(sheet: Sheet): Sheet {
  const copy = sheet.map((r) => Object.freeze(r.slice()));
  return Object.freeze(copy);
}

export class WorksheetHistory {
  private current: Sheet;
  private undoStack: Step[] = [];
  private redoStack: Step[] = [];

  constructor(initial: Sheet, private readonly maxSteps: number = MAX_HISTORY_STEPS) {
    if (!Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > MAX_HISTORY_STEPS) {
      throw new RangeError("INVALID_HISTORY_LIMIT");
    }
    this.current = deepFreeze(initial);
  }

  get sheet(): Sheet {
    return this.current;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** One undo step per batch. Throws (leaving state untouched) if any change is out of bounds. */
  apply(changes: readonly CellChange[], label: string): Sheet {
    if (changes.length === 0) return this.current;
    const forward = changes.map(({ row, col, value }) => ({ row, col, value }));
    const result = applyChanges(this.current, forward);
    this.current = result.sheet;
    this.undoStack.push({ label, forward, inverse: result.inverse });
    if (this.undoStack.length > this.maxSteps) this.undoStack.shift();
    this.redoStack = [];
    return this.current;
  }

  undo(): Sheet {
    const step = this.undoStack.pop();
    if (!step) return this.current;
    this.current = applyChanges(this.current, step.inverse).sheet;
    this.redoStack.push(step);
    return this.current;
  }

  redo(): Sheet {
    const step = this.redoStack.pop();
    if (!step) return this.current;
    this.current = applyChanges(this.current, step.forward).sheet;
    this.undoStack.push(step);
    return this.current;
  }

  /** Deep-frozen copy of the current sheet; later edits never touch it. */
  freezeRun(runId: string): RunSnapshot {
    return Object.freeze({ runId, sheet: deepFreeze(this.current) });
  }
}
