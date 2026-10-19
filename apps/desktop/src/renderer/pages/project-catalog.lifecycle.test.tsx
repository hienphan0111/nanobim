// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { ProjectCatalogPage } from "./project-catalog.js";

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

describe("project catalog reload", () => {
  it("shows Tải lại after a 422 and reload() reissues the request", async () => {
    const listProjects = vi.fn();
    listProjects.mockResolvedValue({ statusCode: 422, error: { code: "UNPROCESSABLE_ENTITY" } });
    const api = { shared: { listProjects } };
    await act(async () => {
      root.render(
        <StrictMode>
          <ProjectCatalogPage api={api as never} bootstrap={{ userId: null, enabledMethods: ["shared.listProjects"] } as never} project={new CurrentProjectStore()} />
        </StrictMode>,
      );
    });
    const find = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Tải lại");
    expect(find()).toBeDefined();
    const calls = listProjects.mock.calls.length;
    listProjects.mockResolvedValue({
      result: { items: [{ id: "p1", code: "C1", name: "Recovered", mode: "DESIGN", archived: false, timezone: "UTC" }], nextCursor: null },
    });
    await act(async () => find()?.click());
    expect(listProjects.mock.calls.length).toBe(calls + 1);
    expect(container.textContent).toContain("Recovered");
    expect(find()).toBeUndefined();
  });
});
