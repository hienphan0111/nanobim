// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatNumberWithUnit, formatUnit, SnapshotResultView } from "./snapshot-result.js";
import { snapshotErrorMessage, type SnapshotErrorKind } from "./snapshot-messages.js";
import type { SnapshotElement, SnapshotView } from "./snapshot-controller.js";

type Done = Extract<SnapshotView, { kind: "DONE" }>;
const F = ["builtin:A", "builtin:B"];
const el = (i: number, parameters: SnapshotElement["parameters"] = []): SnapshotElement => ({
  uniqueId: `u${i}`, documentKey: "SECRET-DOC-KEY", linkInstancePath: [], parameters,
});
const done = (over: Partial<Done> = {}): Done => ({
  kind: "DONE", state: "COMPLETE", epochStart: 3, epochEnd: 4,
  coverage: { expected: 10, read: 10, failed: 0, unsupported: 0 }, elements: [], ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
const show = (view: SnapshotView, fields: readonly string[] = F) =>
  act(async () => root.render(<SnapshotResultView view={view} fields={fields} />));
const rowCount = () => container.querySelectorAll("tbody tr").length;
const button = (text: string): HTMLButtonElement => {
  const b = [...container.querySelectorAll("button")].find((x) => x.textContent === text);
  if (!b) throw new Error(text);
  return b;
};

describe("formatUnit", () => {
  it("strips namespace and version", () => {
    expect(formatUnit("autodesk.unit.unit:millimeters-1.0.1")).toBe("millimeters");
    expect(formatNumberWithUnit(1200, "autodesk.unit.unit:millimeters-1.0.1")).toBe("1200 millimeters");
  });
  it("returns raw text without colon and falls back when empty", () => {
    expect(formatUnit("custom")).toBe("custom");
    expect(formatUnit("millimeters-1.0.1")).toBe("millimeters-1.0.1");
    expect(formatNumberWithUnit(1200, "millimeters-1.0.1")).toBe("1200 millimeters-1.0.1");
    expect(formatUnit("a:")).toBe("a:");
    expect(formatUnit("a:-1.0")).toBe("a:-1.0");
  });
});

describe("SnapshotResultView", () => {
  it("shows preparation progress while starting", async () => {
    await show({ kind: "STARTING" });
    const bar = container.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("0");
    expect(bar?.getAttribute("aria-valuemax")).toBe("0");
    expect(container.textContent).toContain("Đang chuẩn bị…");
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Đang bắt đầu snapshot…");
  });

  it("shows progress while reading", async () => {
    await show({ kind: "READING", read: 5, expected: 20 });
    const bar = container.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("5");
    expect(bar?.getAttribute("aria-valuemax")).toBe("20");
    expect(bar?.getAttribute("aria-label")).toBeTruthy();
    expect(container.textContent).toContain("Đang đọc 5/20 phần tử…");
    await show({ kind: "READING", read: 0, expected: 0 });
    expect(container.textContent).toContain("Đang chuẩn bị…");
  });

  it("renders partial banner without the complete message", async () => {
    await show(done({ state: "PARTIAL", coverage: { expected: 10, read: 8, failed: 2, unsupported: 0 }, elements: [el(1)] }));
    expect(container.textContent).toContain("Chỉ đọc được 8/10 phần tử (2 lỗi). Kết quả chưa đầy đủ.");
    expect(container.textContent).not.toContain("Đã đọc đủ");
    expect(container.textContent).toContain("Epoch 3 → 4");
    expect(container.querySelector("table")).not.toBeNull();
  });

  it.each(["STALE", "FAILED"] as const)("renders no table for %s", async (state) => {
    await show(done({ state, elements: [el(1)] }));
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe(
      state === "STALE"
        ? "Model đã thay đổi trong lúc đọc. Chạy lại snapshot."
        : "Không đọc được snapshot. Kiểm tra model đang mở và các field.",
    );
  });

  it.each([
    "CONTEXT_MISMATCH", "SNAPSHOT_STALE", "REVIT_BUSY", "SCOPE_UNSUPPORTED",
    "LOCAL_HANDSHAKE_REQUIRED", "DEVICE_NOT_ENROLLED", "NOT_FOUND", "CURSOR_INVALID",
    "AGENT_UNAVAILABLE", "SIGNED_OUT", "INVALID", "UNKNOWN",
  ] satisfies SnapshotErrorKind[])("renders error %s", async (errorKind) => {
    await show({ kind: "ERROR", errorKind });
    expect(container.textContent).toContain(snapshotErrorMessage(errorKind));
  });

  it("renders an empty complete result with explicit coverage and no progressbar", async () => {
    await show(done({ epochEnd: 3, coverage: { expected: 0, read: 0, failed: 0, unsupported: 0 } }));
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Đã đọc đủ 0 phần tử.");
    expect(container.textContent).toContain("Epoch 3 → 3. Mong đợi 0, đã đọc 0, lỗi 0, không hỗ trợ 0.");
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelector("caption")?.textContent).toBe("Kết quả snapshot");
    expect(rowCount()).toBe(0);
    expect(container.textContent).toContain("Trang 1/1");
    expect(button("Trang trước").disabled).toBe(true);
    expect(button("Trang sau").disabled).toBe(true);
  });

  it("pages 250 rows by 100", async () => {
    await show(done({ elements: Array.from({ length: 250 }, (_, i) => el(i)) }));
    expect(container.textContent).toContain("Trang 1/3");
    expect(rowCount()).toBe(100);
    expect(button("Trang trước").disabled).toBe(true);
    await act(async () => button("Trang sau").click());
    expect(container.textContent).toContain("Trang 2/3");
    expect(rowCount()).toBe(100);
    await act(async () => button("Trang sau").click());
    expect(rowCount()).toBe(50);
    expect(button("Trang sau").disabled).toBe(true);
    await show(done({ elements: Array.from({ length: 250 }, (_, i) => el(i)) }));
    expect(container.textContent).toContain("Trang 1/3");
  });

  it("renders cells, columns and truncated UniqueId", async () => {
    const long = "x".repeat(45);
    await show(done({
      elements: [
        { ...el(1, [{ parameterIdentity: "builtin:B", value: 1200, unit: "autodesk.unit.unit:millimeters-1.0.1" }, { parameterIdentity: "builtin:A", value: null }]), uniqueId: long },
        el(2, [{ parameterIdentity: "builtin:A", value: true }, { parameterIdentity: "builtin:B", value: "txt" }]),
      ],
    }));
    const heads = [...container.querySelectorAll('th[scope="col"]')].map((h) => h.textContent);
    expect(heads).toEqual(["UniqueId", "builtin:A", "builtin:B"]);
    const first = container.querySelectorAll("tbody tr")[0]!;
    const rowHead = first.querySelector('th[scope="row"]')!;
    expect(rowHead.textContent).toBe("x".repeat(12));
    expect(rowHead.getAttribute("title")).toBe(long);
    expect([...first.querySelectorAll("td")].map((c) => c.textContent)).toEqual(["—", "1200 millimeters"]);
    const second = [...container.querySelectorAll("tbody tr")[1]!.querySelectorAll("td")].map((c) => c.textContent);
    expect(second).toEqual(["true", "txt"]);
  });

  it("marks omitted parameters", async () => {
    await show(done({ elements: [el(1)] }));
    const td = container.querySelector("tbody td")!;
    expect(td.textContent).toBe("");
    expect(td.getAttribute("title")).toBe("Không có tham số");
  });

  it("announces once per state change", async () => {
    const live = () => container.querySelector('[aria-live="polite"]')!.textContent;
    const seen: string[] = [];
    for (const v of [
      { kind: "READING", read: 1, expected: 20 },
      { kind: "READING", read: 5, expected: 20 },
      { kind: "READING", read: 9, expected: 20 },
      done(),
    ] as SnapshotView[]) {
      await show(v);
      const t = live();
      if (seen[seen.length - 1] !== t) seen.push(t ?? "");
    }
    expect(seen).toHaveLength(2);
  });

  it("never renders documentKey", async () => {
    await show(done({ elements: [el(1, [{ parameterIdentity: "builtin:A", value: "v" }])] }));
    expect(container.innerHTML).not.toContain("SECRET-DOC-KEY");
  });
});
