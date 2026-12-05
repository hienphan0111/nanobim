// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueCreateForm } from "./issue-create.js";
import { MemberDirectory } from "./member-directory.js";

const P = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";
const V = "44444444-4444-4444-8444-444444444444";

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

const set = (el: HTMLInputElement | HTMLSelectElement, value: string, proto: object, evt: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(evt, { bubbles: true }));
  });

describe("create form picker and date", () => {
  it("picks an assignee by name and sends the date input value", async () => {
    const listMembers = vi.fn().mockResolvedValue({ result: { items: [
      { userId: U, displayName: "An", roles: ["ENGINEER"], active: true },
      { userId: V, displayName: "Bình", roles: ["REVIEWER"], active: true },
    ], nextCursor: null } });
    const directory = new MemberDirectory({ shared: { listMembers } }, U);
    await directory.load(P);
    const createIssue = vi.fn().mockResolvedValue({ result: {} });
    await act(async () => {
      root.render(<IssueCreateForm api={{ shared: { createIssue } }} projectId={P} userId={U} onCreated={() => {}} onCancel={() => {}} directory={directory} />);
    });
    const date = container.querySelector<HTMLInputElement>("input[type=date]")!;
    await set(date, "2026-12-31", HTMLInputElement.prototype, "input");
    await set(container.querySelectorAll("select")[1]!, V, HTMLSelectElement.prototype, "change");
    await set(container.querySelector<HTMLInputElement>("form input")!, "Nứt", HTMLInputElement.prototype, "input");
    await act(async () => container.querySelector("form")!.requestSubmit());
    const body = createIssue.mock.calls[0]![0].body;
    expect(body.dueDate).toBe("2026-12-31");
    expect(body.assigneeId).toBe(V);
  });

  it("offers the same picker in a fixed-source form (issue from a capture or a finding)", async () => {
    const listMembers = vi.fn().mockResolvedValue({ result: { items: [
      { userId: U, displayName: "An", roles: ["REVIEWER"], active: true },
      { userId: V, displayName: "Bình", roles: ["ENGINEER"], active: true },
    ], nextCursor: null } });
    const directory = new MemberDirectory({ shared: { listMembers } }, U);
    await directory.load(P);
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(<IssueCreateForm api={{ shared: { createIssue: vi.fn() } }} projectId={P} userId={U} onCreated={() => {}} onCancel={() => {}} directory={directory} fixedSource={{ kind: "MODEL" }} onSubmit={onSubmit} />);
    });
    const picker = container.querySelectorAll("select")[1]!;
    expect([...picker.options].map((o) => o.textContent)).toEqual(["An", "Bình"]);
    await set(picker, V, HTMLSelectElement.prototype, "change");
    await set(container.querySelector<HTMLInputElement>("form input")!, "Nứt", HTMLInputElement.prototype, "input");
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(onSubmit.mock.calls[0]![0].assigneeId).toBe(V);
  });
});
