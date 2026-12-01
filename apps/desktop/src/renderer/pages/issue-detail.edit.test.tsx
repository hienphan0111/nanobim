// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueDetailPanel } from "./issue-detail.js";
import { issueEditMessages as m } from "./issue-edit-messages.js";

const P = "11111111-1111-4111-8111-111111111111";
const I = "00000001-1111-4111-8111-111111111111";
const base = {
  id: I, projectId: P, revision: 2, status: "IN_PROGRESS", title: "Nứt dầm", assigneeId: "u",
  source: { kind: "GENERAL" }, createdAt: "2026-10-18T23:30:00Z", severity: "HIGH", dueDate: "2020-01-01",
  description: "dòng 1\n<script>alert(1)</script>",
};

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

async function mount(issue: Record<string, unknown> = base, updateIssue = vi.fn(), onIssueChanged = vi.fn()) {
  const getIssue = vi.fn().mockResolvedValue({ result: issue, etag: '"2"' });
  const listIssueActivity = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const api = { shared: { getIssue, transitionIssue: vi.fn(), addIssueComment: vi.fn(), listIssueActivity, updateIssue }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
  await act(async () => {
    root.render(<IssueDetailPanel api={api as never} projectId={P} issueId={I} timezone="UTC" onClose={() => {}} onIssueChanged={onIssueChanged} />);
  });
  return { getIssue, updateIssue, onIssueChanged, listIssueActivity };
}
const btn = (t: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === t);
const select = async (el: HTMLSelectElement, v: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const typeInput = async (el: HTMLInputElement, v: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const editForm = () => container.querySelector<HTMLFormElement>(`form[aria-label="${m.title}"]`);
const submit = async () => act(async () => { editForm()!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

describe("issue detail edit", () => {
  it("renders severity, overdue due date and the description as text", async () => {
    await mount();
    const text = container.textContent!;
    expect(text).toContain("Cao");
    expect(text).toContain("01/01/2020");
    expect(container.querySelector("dd.overdue")).not.toBeNull();
    expect(container.querySelector(".issue-description script")).toBeNull();
    expect(container.querySelector(".issue-description")!.textContent).toContain("<script>alert(1)</script>");
  });

  it("shows — for missing optional fields", async () => {
    await mount({ ...base, severity: undefined, dueDate: undefined, description: undefined });
    expect(container.querySelectorAll(".issue-meta dd")[2]!.textContent).toBe("—");
    expect(container.querySelector(".issue-description")!.textContent).toBe("—");
  });

  it("hides Sửa on CLOSED and shows it otherwise", async () => {
    await mount({ ...base, status: "CLOSED" });
    expect(btn(m.open)).toBeUndefined();
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount();
    expect(btn(m.open)).toBeDefined();
  });

  it("sends only severity, blocks double submit, and adopts the returned DTO and ETag", async () => {
    let resolve!: (v: unknown) => void;
    const updateIssue = vi.fn().mockReturnValue(new Promise((r) => { resolve = r; }));
    const { onIssueChanged, getIssue, listIssueActivity } = await mount(base, updateIssue);
    await act(async () => btn(m.open)!.click());
    await select(editForm()!.querySelector("select")!, "LOW");
    await submit();
    await submit();
    expect(updateIssue).toHaveBeenCalledTimes(1);
    expect(updateIssue.mock.calls[0]![0]).toMatchObject({ header: { "If-Match": '"2"' }, body: { severity: "LOW" } });
    expect(editForm()!.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    await act(async () => resolve({ ok: true, result: { ...base, severity: "LOW", revision: 3 }, etag: 'W/"updated"' }));
    expect(onIssueChanged).toHaveBeenCalledTimes(1);
    // The edit is a new activity entry, so the timeline reloads.
    expect(listIssueActivity).toHaveBeenCalledTimes(2);
    expect(getIssue).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll(".issue-meta dd")[2]!.textContent).toBe("Thấp");
    await act(async () => btn(m.open)!.click());
    await select(editForm()!.querySelector("select")!, "CRITICAL");
    await submit();
    expect(updateIssue.mock.calls[1]![0]).toMatchObject({ header: { "If-Match": 'W/"updated"' }, body: { severity: "CRITICAL" } });
  });

  it("unchanged form makes no call", async () => {
    const { updateIssue } = await mount();
    await act(async () => btn(m.open)!.click());
    await submit();
    expect(updateIssue).not.toHaveBeenCalled();
    expect(editForm()).toBeNull();
  });

  it("stale 409 keeps the form, lists differences and offers both actions", async () => {
    const updateIssue = vi.fn().mockResolvedValue({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE", message: "x" } });
    const { getIssue } = await mount(base, updateIssue);
    await act(async () => btn(m.open)!.click());
    await select(editForm()!.querySelector("select")!, "LOW");
    getIssue.mockResolvedValue({ result: { ...base, title: "Của người khác", revision: 3 }, etag: '"3"' });
    await submit();
    expect(editForm()).not.toBeNull();
    expect(editForm()!.querySelector("select")!.value).toBe("LOW");
    expect(container.querySelector('[data-field="title"]')!.textContent).toContain("Của người khác");
    expect(container.querySelector('[data-field="title"]')!.textContent).toContain(m.conflictServerOnly);
    expect(container.querySelector('[data-field="severity"]')!.textContent).toContain(m.conflictLocalOnly);
    expect(container.textContent).not.toContain("The issue changed");
    updateIssue.mockResolvedValue({ ok: true, result: { ...base, title: "Của người khác", severity: "LOW", revision: 4 }, etag: '"4"' });
    await act(async () => btn(m.keepMine)!.click());
    expect(updateIssue.mock.calls[1]![0].header).toEqual({ "If-Match": '"3"' });
    expect(updateIssue.mock.calls[1]![1].intentId).not.toBe(updateIssue.mock.calls[0]![1].intentId);
    expect(editForm()).toBeNull();
  });

  it("'Dùng bản mới' fills the form with the server values", async () => {
    const updateIssue = vi.fn().mockResolvedValue({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE", message: "x" } });
    const { getIssue } = await mount(base, updateIssue);
    await act(async () => btn(m.open)!.click());
    await select(editForm()!.querySelector("select")!, "LOW");
    getIssue.mockResolvedValue({ result: { ...base, severity: "CRITICAL", revision: 3 }, etag: '"3"' });
    await submit();
    await act(async () => btn(m.useServer)!.click());
    expect(editForm()!.querySelector("select")!.value).toBe("CRITICAL");
    expect(btn(m.keepMine)).toBeUndefined();
  });

  it("ISSUE_CLOSED 409 keeps the draft read-only with no save action, and Hủy still closes the form", async () => {
    const updateIssue = vi.fn().mockResolvedValue({ ok: false, statusCode: 409, error: { code: "ISSUE_CLOSED", message: "x" } });
    const { getIssue } = await mount(base, updateIssue);
    await act(async () => btn(m.open)!.click());
    await select(editForm()!.querySelector("select")!, "LOW");
    getIssue.mockResolvedValue({ result: { ...base, status: "CLOSED", revision: 3 }, etag: '"3"' });
    await submit();
    expect(container.textContent).toContain(m.closedReadonly);
    expect(editForm()!.querySelector("select")!.value).toBe("LOW");
    expect(editForm()!.querySelector("select")!.disabled).toBe(true);
    expect(btn(m.keepMine)).toBeUndefined();
    expect(btn(m.submit)).toBeUndefined();
    expect(btn(m.cancel)!.disabled).toBe(false);
    await act(async () => btn(m.cancel)!.click());
    expect(editForm()).toBeNull();
    expect(updateIssue).toHaveBeenCalledTimes(1);
  });

  it("403 shows the exact message", async () => {
    const updateIssue = vi.fn().mockResolvedValue({ ok: false, statusCode: 403, error: { code: "FORBIDDEN", message: "x" } });
    await mount(base, updateIssue);
    await act(async () => btn(m.open)!.click());
    await select(editForm()!.querySelector("select")!, "LOW");
    await submit();
    expect(container.textContent).toContain("Bạn không có quyền sửa issue này.");
  });

  it("422 /body/title is shown under the title input with matching aria-describedby", async () => {
    const updateIssue = vi.fn().mockResolvedValue({
      ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", message: "x", fieldErrors: [{ path: "/body/title", code: "invalid", message: "bad" }] },
    });
    await mount(base, updateIssue);
    await act(async () => btn(m.open)!.click());
    await typeInput(editForm()!.querySelector<HTMLInputElement>("input[type=text]")!, "Khác");
    await submit();
    const input = editForm()!.querySelector<HTMLInputElement>("input[type=text]")!;
    const id = input.getAttribute("aria-describedby")!;
    expect(id).toBeTruthy();
    expect(container.querySelector(`#${id}`)!.textContent).toBe(m.fieldErrors["/title"]);
  });
});
