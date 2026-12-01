// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { IssueListPage } from "./issue-list.js";

const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const U = "33333333-3333-4333-8333-333333333333";
const select = (store: CurrentProjectStore, projectId: string) =>
  store.select({ projectId, code: projectId, name: projectId, timezone: "Asia/Ho_Chi_Minh" });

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

const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function setup() {
  const listIssues = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
  const createIssue = vi.fn();
  const api = { shared: { listIssues, getIssue: vi.fn(), createIssue, transitionIssue: vi.fn(), updateIssue: vi.fn(), getIssueFindingStatus: vi.fn(), addIssueComment: vi.fn(), listIssueActivity: vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } }) }, assets: { getViewpointImage: vi.fn(), getIssueEvidenceImage: vi.fn() } };
  const project = new CurrentProjectStore();
  select(project, P);
  const mount = () => act(async () => {
    root.render(<IssueListPage api={api} events={{ subscribe: () => new Promise(() => undefined), resync: vi.fn(), disposeAll: vi.fn() }} bootstrap={{ userId: U }} project={project} />);
  });
  return { listIssues, createIssue, project, mount };
}

describe("create issue form", () => {
  it("submits, closes and reloads the list once", async () => {
    const { listIssues, createIssue, mount } = setup();
    createIssue.mockResolvedValue({ result: {} });
    await mount();
    await act(async () => button("Tạo issue").click());
    await typeInto(container.querySelector("form[aria-label] input")!, "Nứt");
    await act(async () => container.querySelector<HTMLFormElement>("form[aria-label]")!.requestSubmit());
    expect(createIssue).toHaveBeenCalledTimes(1);
    expect(container.querySelector("form[aria-label]")).toBeNull();
    expect(listIssues).toHaveBeenCalledTimes(2);
  });

  it("discards the form on project change and ignores a late reply", async () => {
    const { listIssues, createIssue, project, mount } = setup();
    let release!: (v: unknown) => void;
    createIssue.mockReturnValue(new Promise((r) => (release = r)));
    await mount();
    await act(async () => button("Tạo issue").click());
    await typeInto(container.querySelector("form[aria-label] input")!, "Nứt");
    await act(async () => container.querySelector<HTMLFormElement>("form[aria-label]")!.requestSubmit());
    await act(async () => select(project, Q));
    expect(container.querySelector("form[aria-label]")).toBeNull();
    const calls = listIssues.mock.calls.length;
    await act(async () => release({ result: {} }));
    expect(listIssues).toHaveBeenCalledTimes(calls);
  });
});
