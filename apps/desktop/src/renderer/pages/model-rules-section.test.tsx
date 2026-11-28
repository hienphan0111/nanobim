// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as checkCore from "@mach-bim/check-core";
import { ModelRulesSection } from "./model-rules-section.js";
import { modelRulesMessages as m } from "./model-rules-messages.js";
import type { SnapshotElement, SnapshotView } from "./snapshot-controller.js";

type Done = Extract<SnapshotView, { kind: "DONE" }>;
const MARK = "builtin:ALL_MODEL_MARK";
const el = (i: number, mark: string | null): SnapshotElement => ({
  uniqueId: `uid-${String(i).padStart(6, "0")}-long-identifier`,
  documentKey: "DOC",
  linkInstancePath: [],
  parameters: [{ parameterIdentity: MARK, value: mark }],
});
const done = (elements: SnapshotElement[], over: Partial<Done> = {}): Done => ({
  kind: "DONE", state: "COMPLETE", epochStart: 1, epochEnd: 2,
  coverage: { expected: elements.length, read: elements.length, failed: 0, unsupported: 0 }, elements, ...over,
});
const now = () => new Date(2026, 10, 6, 9, 5).getTime();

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
  vi.restoreAllMocks();
});
const show = (view: SnapshotView, over: { fields?: string[]; running?: boolean } = {}) =>
  act(async () =>
    root.render(<ModelRulesSection view={view} fields={over.fields ?? [MARK]} running={over.running ?? false} now={now} />),
  );
const btn = (text: string): HTMLButtonElement => {
  const b = [...container.querySelectorAll("button")].find((x) => x.textContent === text);
  if (!b) throw new Error(text);
  return b;
};
const click = (b: HTMLElement) => act(async () => b.click());
const live = () => container.querySelector('[aria-live="polite"]')?.textContent ?? "";
const failBody = () => container.querySelectorAll("table")[1]?.querySelectorAll("tbody tr").length ?? 0;
const bad = (n: number) => Array.from({ length: n }, (_, i) => el(i, null));

describe("ModelRulesSection", () => {
  it.each<SnapshotView>([
    { kind: "IDLE" }, { kind: "STARTING" }, { kind: "READING", read: 1, expected: 2 }, { kind: "ERROR", errorKind: "UNKNOWN" },
    done([], { state: "STALE" }), done([], { state: "FAILED" }),
  ])("renders nothing for %j", async (v) => {
    await show(v);
    expect(container.innerHTML).toBe("");
  });

  it("shows summary and does not evaluate before click", async () => {
    await show(done(bad(2)));
    expect(container.textContent).toContain("v1");
    expect(container.querySelector("details")).not.toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(live()).toBe("");
  });

  it("disables the button while running", async () => {
    await show(done([]), { running: true });
    expect(btn(m.run).disabled).toBe(true);
  });

  it("shows local banner with injected time and counts", async () => {
    await show(done([el(1, "AB-1"), el(2, null), el(3, "AB-2")]));
    await click(btn(m.run));
    expect(container.textContent).toContain(m.localBanner("09:05"));
    const first = container.querySelectorAll("table")[0]!.querySelector("tbody tr")!;
    expect([...first.querySelectorAll("td")].map((t) => t.textContent)).toEqual(["Cao", "2", "1", "0", "0"]);
    expect(container.textContent).not.toContain("Không phát hiện lỗi");
  });

  it("shows partial banner", async () => {
    await show(done([el(1, "AB-1")], { state: "PARTIAL" }));
    await click(btn(m.run));
    expect(container.textContent).toContain(m.partialBanner(["SNAPSHOT_PARTIAL"]));
  });

  it("shows noneEvaluated without success wording", async () => {
    await show(done([el(1, "AB-1")]), { fields: ["builtin:OTHER"] });
    await click(btn(m.run));
    expect(container.textContent).toContain(m.noneEvaluated);
    expect(container.textContent).not.toContain("Không phát hiện lỗi");
    expect(container.textContent).not.toContain("Đạt.");
  });

  it("shows noFailures when all pass", async () => {
    await show(done([el(1, "AB-1"), el(2, "CD-2")]));
    await click(btn(m.run));
    expect(container.textContent).toContain("Không phát hiện lỗi");
  });

  it("pages 250 failing rows as 100/100/50 and filters", async () => {
    await show(done(bad(250)));
    await click(btn(m.run));
    expect(failBody()).toBe(100);
    expect(container.textContent).toContain("Trang 1/");
    const before = live();
    await click(btn("Trang sau"));
    await click(btn("Trang sau"));
    expect(failBody()).toBe(50);
    expect(live()).toBe(before);
    const select = container.querySelector("select")!;
    expect(select.closest("label")).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "mark-bat-buoc");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(failBody()).toBe(100);
    expect(container.textContent).toContain("Trang 1/3");
    const code = container.querySelectorAll("table")[1]!.querySelector("code")!;
    expect(code.textContent).toHaveLength(12);
    expect(code.parentElement!.getAttribute("title")).toContain("long-identifier");
  });

  it("clears result on new view object and announces again on re-click", async () => {
    const v = done(bad(1));
    await show(v);
    await click(btn(m.run));
    const a = live();
    expect(a).not.toBe("");
    await click(btn(m.run));
    expect(live()).not.toBe(a);
    await show(done(bad(1)));
    expect(container.querySelector("table")).toBeNull();
    expect(live()).toBe("");
  });

  it.each<SnapshotView>([{ kind: "IDLE" }, done(bad(2))])("discards results permanently after switching through %j", async (other) => {
    const original = done(bad(1));
    await show(original);
    await click(btn(m.run));
    await show(other);
    await show(original);
    expect(container.querySelector("table")).toBeNull();
    expect(live()).toBe("");
  });

  it("disables the button during evaluation and enables it afterwards", async () => {
    const evaluate = checkCore.evaluateRuleset;
    let disabledDuringEvaluation = false;
    const spy = vi.spyOn(checkCore, "evaluateRuleset").mockImplementation((...args) => {
      disabledDuringEvaluation = btn(m.run).disabled;
      return evaluate(...args);
    });
    await show(done(bad(1)));
    expect(spy).not.toHaveBeenCalled();
    await click(btn(m.run));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(disabledDuringEvaluation).toBe(true);
    expect(btn(m.run).disabled).toBe(false);
  });

  it("captures time on first seeing the view, before the click", async () => {
    let time = now();
    const view = done(bad(1));
    const render = () => act(async () => root.render(
      <ModelRulesSection view={view} fields={[MARK]} running={false} now={() => time} />,
    ));
    await render();
    time += 60_000;
    await render();
    await click(btn(m.run));
    expect(container.textContent).toContain(m.localBanner("09:05"));
  });

  it("changes the live text once per check, but never on rerenders, paging or filtering", async () => {
    const view = done([...bad(250), el(251, "invalid")]);
    await show(view);
    const region = container.querySelector('[aria-live="polite"]')!;
    const updates: string[] = [];
    const observer = new MutationObserver(() => updates.push(region.textContent ?? ""));
    observer.observe(region, { childList: true, characterData: true, subtree: true });
    try {
      await click(btn(m.run));
      expect(updates).toHaveLength(1);
      await show(view);
      await click(btn("Trang sau"));
      expect(failBody()).toBe(100);
      const select = container.querySelector("select")!;
      await act(async () => {
        select.value = "mark-dinh-dang";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(failBody()).toBe(1);
      expect(container.textContent).toContain("Trang 1/1");
      expect(updates).toHaveLength(1);
      await click(btn(m.run));
      expect(updates).toHaveLength(2);
      expect(updates[1]!.trim()).not.toBe(updates[0]!.trim());
    } finally {
      observer.disconnect();
    }
  });

  it("has captions", async () => {
    await show(done(bad(1)));
    await click(btn(m.run));
    for (const t of container.querySelectorAll("table")) expect(t.querySelector("caption")).not.toBeNull();
  });
});
