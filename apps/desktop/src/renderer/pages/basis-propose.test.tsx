// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BasisProposeForm } from "./basis-propose.js";

const P = "11111111-1111-4111-8111-111111111111";
const ref = (n: number) => ({ id: `r${n}`, projectId: P, sourceRevisionId: `s${n}`, code: `C${n}`, title: `Name ${n}`, revision: n });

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

async function mount(createBasisVersion = vi.fn(), count = 2) {
  const listReferences = vi.fn().mockResolvedValue({ result: { items: Array.from({ length: count }, (_, i) => ref(i + 1)), nextCursor: null } });
  const api = { shared: { listReferences, createBasisVersion } } as never;
  const basis = { prepend: vi.fn() };
  await act(async () => root.render(<BasisProposeForm api={api} projectId={P} basis={basis} blocked={false} canSubmit={() => true} />));
  return { basis, createBasisVersion };
}
const boxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const submit = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
async function type(el: HTMLElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("BasisProposeForm", () => {
  it("renders labelled checkboxes in a fieldset, a date input and a textarea", async () => {
    await mount();
    expect(container.querySelector("fieldset")).not.toBeNull();
    expect(boxes()).toHaveLength(2);
    expect(container.textContent).toContain("C1 — Name 1");
    expect(container.querySelector('input[type="date"]')).not.toBeNull();
    expect(container.querySelector("textarea")).not.toBeNull();
    expect(container.querySelector('[aria-live="polite"]')).not.toBeNull();
    expect(submit().disabled).toBe(true);
  });

  it("links a field error through aria-describedby and enables submit once valid", async () => {
    await mount();
    await act(async () => boxes()[0]!.click());
    const date = container.querySelector<HTMLInputElement>('input[type="date"]')!;
    await type(date, "2026-03-01");
    expect(submit().disabled).toBe(false);
    const area = container.querySelector("textarea")!;
    await type(area, "x".repeat(4001));
    const id = area.getAttribute("aria-describedby")!;
    expect(document.getElementById(id)!.textContent).toContain("4000");
    expect(submit().disabled).toBe(true);
    await type(area, "ok");
    expect(area.getAttribute("aria-describedby")).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  it("submits and shows the success status", async () => {
    const created = { id: "b", projectId: P };
    const { basis, createBasisVersion } = await mount(vi.fn().mockResolvedValue({ result: created }));
    await act(async () => boxes()[1]!.click());
    await type(container.querySelector('input[type="date"]')!, "2026-03-01");
    await act(async () => submit().click());
    expect(createBasisVersion).toHaveBeenCalledTimes(1);
    expect(basis.prepend).toHaveBeenCalledWith(created);
    expect(container.querySelector('[role="status"]')!.textContent).toContain("Đã gửi");
    expect(boxes()[1]!.checked).toBe(false);
  });

  it("offers a reload when the references fail to load", async () => {
    const listReferences = vi.fn()
      .mockResolvedValueOnce({ statusCode: 503, error: { code: "UNAVAILABLE" } })
      .mockResolvedValueOnce({ result: { items: [ref(1)], nextCursor: null } });
    const api = { shared: { listReferences, createBasisVersion: vi.fn() } } as never;
    await act(async () => root.render(<BasisProposeForm api={api} projectId={P} basis={{ prepend: vi.fn() }} blocked={false} canSubmit={() => true} />));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    const reload = [...container.querySelectorAll("button")].find((b) => b.textContent === "Tải lại")!;
    await act(async () => reload.click());
    expect(listReferences).toHaveBeenCalledTimes(2);
    expect(boxes()).toHaveLength(1);
  });

  it("disables the remaining checkboxes and shows a hint at 100 selected", async () => {
    await mount(vi.fn(), 101);
    for (const b of boxes().slice(0, 100)) await act(async () => b.click());
    expect(boxes()[100]!.disabled).toBe(true);
    expect(container.textContent).toContain("tối đa 100");
  });
});
