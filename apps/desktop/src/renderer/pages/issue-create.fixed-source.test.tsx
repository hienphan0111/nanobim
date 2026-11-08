// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssueCreateForm } from "./issue-create.js";

const P = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";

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

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("IssueCreateForm with a fixed source", () => {
  it("calls onSubmit with the values and never posts createIssue", async () => {
    const createIssue = vi.fn();
    const onSubmit = vi.fn();
    await act(async () =>
      root.render(
        <IssueCreateForm api={{ shared: { createIssue } }} projectId={P} userId={U} onCreated={vi.fn()} onCancel={vi.fn()}
          fixedSource={{ kind: "MODEL" }} onSubmit={onSubmit} />,
      ),
    );
    expect(document.activeElement).toBe(container.querySelector("input"));
    await typeInto(container.querySelector("input")!, "T");
    await act(async () => container.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    expect(onSubmit).toHaveBeenCalledWith({ title: "T", description: "", severity: "MEDIUM", assigneeId: U, dueDate: "" });
    expect(createIssue).not.toHaveBeenCalled();
  });

  it("keeps the title validation and sends nothing when invalid", async () => {
    const onSubmit = vi.fn();
    await act(async () =>
      root.render(
        <IssueCreateForm api={{ shared: { createIssue: vi.fn() } }} projectId={P} userId={U} onCreated={vi.fn()} onCancel={vi.fn()}
          fixedSource={{ kind: "MODEL" }} onSubmit={onSubmit} />,
      ),
    );
    await act(async () => container.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector("[role=alert]")).not.toBeNull();
  });
});
