import { describe, expect, it } from "vitest";
import { WorksheetHistory, type CellChange, type Sheet } from "./history.js";

function makeSheet(rows: number, cols: number): Sheet {
  const s = Array.from({ length: rows }, (_, r) => Object.freeze(Array.from({ length: cols }, (_, c) => `${r}:${c}`)));
  return Object.freeze(s);
}

describe("WorksheetHistory", () => {
  it("copies the initial sheet so caller mutation does not dirty history", () => {
    const initial: string[][] = [["a", "b"]];
    const h = new WorksheetHistory(initial);
    initial[0]![0] = "mutated";
    initial.push(["x", "y"]);
    expect(h.sheet).toEqual([["a", "b"]]);
  });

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
    const current = h.sheet;
    expect(current).toEqual(base);
    expect(h.undo()).toBe(current);
    expect(h.redo()).toBe(current);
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

  it.each([-1, 0.5, 201, NaN, Infinity])("rejects invalid history limit %s", (limit) => {
    expect(() => new WorksheetHistory(makeSheet(1, 1), limit)).toThrow("INVALID_HISTORY_LIMIT");
  });

  it("supports a smaller history limit through undo and redo", () => {
    const h = new WorksheetHistory(makeSheet(1, 1), 1);
    h.apply([{ row: 0, col: 0, value: "a" }], "1");
    h.apply([{ row: 0, col: 0, value: "b" }], "2");
    expect(h.undo()[0]![0]).toBe("a");
    expect(h.canUndo).toBe(false);
    expect(h.redo()[0]![0]).toBe("b");
    expect(h.undo()[0]![0]).toBe("a");
    expect(h.canUndo).toBe(false);
  });

  it("allows edits without retaining history when the limit is zero", () => {
    const h = new WorksheetHistory(makeSheet(1, 1), 0);
    const edited = h.apply([{ row: 0, col: 0, value: "a" }], "edit");
    expect(edited[0]![0]).toBe("a");
    expect(h.canUndo).toBe(false);
    expect(h.undo()).toBe(edited);
  });

  it("rejects out-of-bounds changes atomically", () => {
    const h = new WorksheetHistory(makeSheet(1, 1));
    expect(() => h.apply([{ row: 0, col: 0, value: "a" }, { row: 3, col: 0, value: "b" }], "bad")).toThrow(RangeError);
    expect(h.sheet[0]![0]).toBe("0:0");
    expect(h.canUndo).toBe(false);
  });

  it("preserves the sheet and both history stacks after an invalid apply", () => {
    const h = new WorksheetHistory(makeSheet(1, 1));
    h.apply([{ row: 0, col: 0, value: "a" }], "1");
    h.apply([{ row: 0, col: 0, value: "b" }], "2");
    const before = h.undo();
    expect(() => h.apply([{ row: 0, col: 0, value: "x" }, { row: 3, col: 0, value: "y" }], "bad")).toThrow(RangeError);
    expect(h.sheet).toBe(before);
    expect(h.canUndo).toBe(true);
    expect(h.canRedo).toBe(true);
    expect(h.redo()[0]![0]).toBe("b");
    expect(h.undo()[0]![0]).toBe("a");
    expect(h.undo()[0]![0]).toBe("0:0");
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
