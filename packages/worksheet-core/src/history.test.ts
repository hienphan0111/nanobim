import { describe, expect, it } from "vitest";
import { WorksheetHistory, type CellChange, type Sheet } from "./history.js";

function makeSheet(rows: number, cols: number): Sheet {
  const s = Array.from({ length: rows }, (_, r) => Object.freeze(Array.from({ length: cols }, (_, c) => `${r}:${c}`)));
  return Object.freeze(s);
}

describe("WorksheetHistory", () => {
  it("undoes a 100-cell batch in one step and redoes to the same sheet", () => {
    const base = makeSheet(10, 10);
    const h = new WorksheetHistory(base);
    const changes: CellChange[] = [];
    for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) changes.push({ row: r, col: c, value: `v${r}${c}` });
    const edited = h.apply(changes, "paste");
    expect(h.undo()).toEqual(base);
    expect(h.canUndo).toBe(false);
    expect(h.redo()).toEqual(edited);
    expect(h.canRedo).toBe(false);
  });

  it("never mutates frozen input sheets", () => {
    const base = makeSheet(2, 2);
    const h = new WorksheetHistory(base);
    const next = h.apply([{ row: 0, col: 0, value: "x" }], "edit");
    expect(next).not.toBe(base);
    expect(base[0]![0]).toBe("0:0");
    h.undo();
    h.redo();
    expect(base[0]![0]).toBe("0:0");
  });

  it("restores correctly when a batch touches the same cell twice", () => {
    const base = makeSheet(1, 1);
    const h = new WorksheetHistory(base);
    h.apply([{ row: 0, col: 0, value: "a" }, { row: 0, col: 0, value: "b" }], "dup");
    expect(h.sheet[0]![0]).toBe("b");
    expect(h.undo()).toEqual(base);
  });

  it("returns the unchanged sheet when nothing to undo/redo", () => {
    const base = makeSheet(1, 1);
    const h = new WorksheetHistory(base);
    expect(h.undo()).toBe(base);
    expect(h.redo()).toBe(base);
  });

  it("clears redo stack after a new apply", () => {
    const h = new WorksheetHistory(makeSheet(1, 2));
    h.apply([{ row: 0, col: 0, value: "a" }], "1");
    h.undo();
    expect(h.canRedo).toBe(true);
    h.apply([{ row: 0, col: 1, value: "b" }], "2");
    expect(h.canRedo).toBe(false);
  });

  it("caps history at 200 steps, dropping the oldest", () => {
    const h = new WorksheetHistory(makeSheet(1, 1));
    for (let i = 1; i <= 205; i++) h.apply([{ row: 0, col: 0, value: String(i) }], `s${i}`);
    let n = 0;
    while (h.canUndo) {
      h.undo();
      n++;
    }
    expect(n).toBe(200);
    expect(h.sheet[0]![0]).toBe("5");
  });

  it("rejects out-of-bounds changes atomically", () => {
    const h = new WorksheetHistory(makeSheet(1, 1));
    expect(() => h.apply([{ row: 0, col: 0, value: "a" }, { row: 3, col: 0, value: "b" }], "bad")).toThrow(RangeError);
    expect(h.sheet[0]![0]).toBe("0:0");
    expect(h.canUndo).toBe(false);
  });

  it("freezeRun snapshots are deep-frozen and unaffected by later edits", () => {
    const h = new WorksheetHistory(makeSheet(2, 2));
    h.apply([{ row: 0, col: 0, value: "a" }], "e");
    const run = h.freezeRun("run-1");
    const before = JSON.stringify(run.sheet);
    h.apply([{ row: 0, col: 0, value: "z" }, { row: 1, col: 1, value: "y" }], "e2");
    h.undo();
    h.undo();
    expect(JSON.stringify(run.sheet)).toBe(before);
    expect(run.runId).toBe("run-1");
    expect(Object.isFrozen(run)).toBe(true);
    expect(Object.isFrozen(run.sheet)).toBe(true);
    expect(Object.isFrozen(run.sheet[0])).toBe(true);
  });
});
