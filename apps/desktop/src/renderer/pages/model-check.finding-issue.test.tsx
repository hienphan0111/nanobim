// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckRunSection, type CheckRunSectionProps } from "./check-run-section.js";
import { pendingIssueOpen } from "./pending-issue-open.js";
import type { CheckRun, CheckSnapshot } from "./check-run-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const J = "22222222-2222-4222-8222-222222222222";
const S = "44444444-4444-4444-8444-444444444444";
const U = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "66666666-6666-4666-8666-666666666666";
const EXISTING = "77777777-7777-4777-8777-777777777777";
const F1 = "88888888-8888-4888-8888-888888888881";
const F2 = "88888888-8888-4888-8888-888888888882";
const base = { bridgeVersion: 1, requestId: "r", rendererSessionId: "rs" } as const;
const ok = (result: unknown): never => ({ ...base, method: "m", ok: true, statusCode: 200, result }) as never;
const err = (statusCode: number, code: string, details?: unknown): never =>
  ({ ...base, method: "m", ok: false, statusCode, error: { code, message: code, ...(details === undefined ? {} : { details }) } }) as never;
const run = (): CheckRun => ({
  id: J, snapshotId: S, rulesetVersionId: "rv", scopeHash: "h", state: "SUCCEEDED",
  createdAt: "2026-11-28T00:00:00Z", createdBy: "u", completedAt: null,
  coverage: { elements: { expected: 2, read: 2, unsupported: 0, failed: 0 }, rules: { rules: 1, evaluatedRows: 2, notEvaluatedRows: 1 } },
  ruleSummaries: [{ ruleVersionId: "v", ruleId: "r", title: "Rule one", severity: "HIGH", pass: 0, fail: 1, notApplicable: 0, notEvaluated: 1 }],
  findingCount: 2,
});
const finding = (id: string, over: Record<string, unknown> = {}) => ({
  id, runId: J, ruleVersionId: "v", ruleId: "R1", status: "FAIL", severity: "HIGH", elementUniqueId: `uid-${id.slice(-1)}`,
  actual: "bad", expected: "REQUIRED", evidenceRevisionIds: [], issueId: null, ...over,
});
const snapshot = { id: S, bindingId: B, scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "h" } } as unknown as CheckSnapshot;
const created = { id: "99999999-9999-4999-8999-999999999999", title: "Rule one – uid-1" };

function makeApi() {
  return {
    startCheck: vi.fn(), getJob: vi.fn(), cancelJob: vi.fn(),
    getCheckRun: vi.fn(async (..._a: unknown[]) => ok(run())),
    listCheckRuns: vi.fn(async (..._a: unknown[]) => ok({ items: [run()], nextCursor: null })),
    listFindings: vi.fn(async (..._a: unknown[]) =>
      ok({ items: [finding(F1), finding(F2, { status: "NOT_EVALUATED", severity: "LOW" })], nextCursor: null })),
    listRulesetVersions: vi.fn(async (..._a: unknown[]) => ok({ items: [], nextCursor: null })),
    createIssue: vi.fn(async (..._a: unknown[]) => ok(created)),
  };
}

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

async function mount(shared: ReturnType<typeof makeApi>, strict = false) {
  const props: CheckRunSectionProps = {
    api: { shared } as unknown as CheckRunSectionProps["api"],
    projectId: P, timezone: "UTC", snapshot, startEnabled: true, resumeEnabled: true, rulesetEnabled: false, modelKey: "m1", userId: U,
  };
  await act(async () => root.render(strict ? <StrictMode><CheckRunSection {...props} /></StrictMode> : <CheckRunSection {...props} />));
  await act(async () => undefined);
  return async () => act(async () => root.render(<CheckRunSection {...props} api={{ shared } as unknown as CheckRunSectionProps["api"]} />));
}
const text = () => container.textContent ?? "";
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);
const click = async (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
const setValue = async (el: HTMLTextAreaElement | HTMLInputElement, value: string) =>
  act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
const submitForm = async () => click(container.querySelector('form button[type="submit"]')!);
const field = (label: string) => container.querySelector<HTMLInputElement>(`label.field input[value^="${label}"]`);

describe("finding -> issue", () => {
  it("shows Tạo issue only on FAIL rows", async () => {
    await mount(makeApi());
    const rows = [...container.querySelectorAll("tbody tr")].slice(-2);
    expect(rows[0]!.textContent).toContain("Tạo issue");
    expect(rows[1]!.textContent).not.toContain("Tạo issue");
  });

  it("prefills the form and submits findingId with the snapshot and binding", async () => {
    const shared = makeApi();
    await mount(shared);
    await click(button("Tạo issue")!);
    expect(field("Rule one – uid-1")).not.toBeNull();
    expect(container.querySelector("textarea")!.value).toContain("Thực tế: bad");
    expect(container.querySelector("select")).not.toBeNull();
    await submitForm();
    const [req] = shared.createIssue.mock.calls[0] as [{ body: Record<string, unknown> }];
    expect(req.body["findingId"]).toBe(F1);
    expect(req.body["severity"]).toBe("HIGH");
    expect(req.body["source"]).toEqual({ kind: "MODEL", bindingId: B, snapshotId: S });
  });

  it("still submits under StrictMode, where effects are set up, cleaned up and set up again", async () => {
    const shared = makeApi();
    await mount(shared, true);
    await click(button("Tạo issue")!);
    await submitForm();
    expect(shared.createIssue).toHaveBeenCalledTimes(1);
  });

  it("sends one request on a double click", async () => {
    const shared = makeApi();
    let release: (v: never) => void = () => undefined;
    shared.createIssue.mockImplementation(() => new Promise((r) => { release = r as never; }) as never);
    await mount(shared);
    await click(button("Tạo issue")!);
    const submit = container.querySelector('form button[type="submit"]')!;
    await click(submit);
    await click(submit);
    expect(shared.createIssue).toHaveBeenCalledTimes(1);
    await act(async () => release(ok(created)));
  });

  it("on success shows the open link and reloads the findings", async () => {
    const shared = makeApi();
    await mount(shared);
    await click(button("Tạo issue")!);
    shared.listFindings.mockResolvedValue(ok({
      items: [finding(F1, { issueId: created.id, issueStatus: "OPEN" }), finding(F2, { status: "NOT_EVALUATED" })], nextCursor: null,
    }));
    const before = shared.listFindings.mock.calls.length;
    await submitForm();
    expect(shared.listFindings.mock.calls.length).toBe(before + 1);
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "Mở issue")!;
    window.location.hash = "";
    await click(link);
    expect(pendingIssueOpen.take()).toBe(created.id);
    expect(container.querySelector("tbody tr td:last-child a")!.getAttribute("aria-label")).toContain(created.id);
  });

  it("409 shows the duplicate notice, requires a reason, and resends", async () => {
    const shared = makeApi();
    shared.createIssue.mockResolvedValueOnce(err(409, "FINDING_ALREADY_LINKED", { issueId: EXISTING }));
    await mount(shared);
    await click(button("Tạo issue")!);
    await submitForm();
    expect(text()).toContain("Phát hiện này đã có issue đang mở");
    const resend = button("Vẫn tạo issue thứ hai")!;
    expect(resend.disabled).toBe(true);
    const link = [...container.querySelectorAll("a")].find((a) => a.textContent === "Mở issue đã có")!;
    window.location.hash = "";
    await click(link);
    expect(window.location.hash).toBe("#/issues");
    expect(pendingIssueOpen.take()).toBe(EXISTING);
    await setValue(container.querySelector<HTMLTextAreaElement>("#finding-issue-reason")!, "Khác vị trí");
    expect(text()).toContain("11/500");
    expect(button("Vẫn tạo issue thứ hai")!.disabled).toBe(false);
    await click(button("Vẫn tạo issue thứ hai")!);
    const [req] = shared.createIssue.mock.calls[1] as [{ body: Record<string, unknown> }];
    expect(req.body["duplicateReason"]).toBe("Khác vị trí");
    expect(text()).toContain("Mở issue");
  });

  it("maps a 403 to a message", async () => {
    const shared = makeApi();
    shared.createIssue.mockResolvedValueOnce(err(403, "FORBIDDEN"));
    await mount(shared);
    await click(button("Tạo issue")!);
    await submitForm();
    expect(text()).toContain("Bạn không có quyền tạo issue");
  });

  it("keeps one panel: another row replaces an unsent form", async () => {
    const shared = makeApi();
    shared.listFindings.mockResolvedValue(ok({ items: [finding(F1), finding(F2)], nextCursor: null }));
    await mount(shared);
    const buttons = [...container.querySelectorAll("button")].filter((b) => b.textContent === "Tạo issue");
    await click(buttons[0]!);
    await click(buttons[1]!);
    expect(container.querySelectorAll("form")).toHaveLength(1);
    expect(field("Rule one – uid-2")).not.toBeNull();
  });

  it("keeps typed form values when the section re-renders", async () => {
    const shared = makeApi();
    const rerender = await mount(shared);
    await click(button("Tạo issue")!);
    await setValue(field("Rule one – uid-1")!, "Edited title");
    await rerender();
    expect(field("Edited title")).not.toBeNull();
    await submitForm();
    const [req] = shared.createIssue.mock.calls[0] as [{ body: Record<string, unknown> }];
    expect(req.body["title"]).toBe("Edited title");
  });

  it("keeps the success notice when the finding was on a later page", async () => {
    const shared = makeApi();
    shared.listFindings
      .mockResolvedValueOnce(ok({ items: [finding(F1)], nextCursor: "c2" }))
      .mockResolvedValueOnce(ok({ items: [finding(F2)], nextCursor: null }))
      .mockResolvedValue(ok({ items: [finding(F1)], nextCursor: "c2" }));
    await mount(shared);
    await click(button("Tải thêm")!);
    const buttons = [...container.querySelectorAll("button")].filter((b) => b.textContent === "Tạo issue");
    await click(buttons[1]!);
    await submitForm();
    expect([...container.querySelectorAll("a")].some((a) => a.textContent === "Mở issue")).toBe(true);
  });
});
