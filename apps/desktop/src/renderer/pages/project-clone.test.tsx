// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeApi, type BridgeApi } from "@mach-bim/desktop-preload";
import { CurrentProjectStore } from "../current-project.js";
import { PreferencesStore } from "../preferences-store.js";
import { ProjectCatalogPage } from "./project-catalog.js";
import type { PageProps } from "./registry.js";
import type { ProjectDto } from "./project-detail-controller.js";
import { projectDetailMessages as m } from "./project-detail-messages.js";
import { fakeEvents } from "../project-events.test-helpers.js";

const A = "11111111-1111-4111-8111-111111111111";
const ID = "00000000-0000-4000-8000-000000000001";
const full = (over: Partial<ProjectDto> = {}): ProjectDto => ({
  id: A, code: "A-1", name: "Alpha", ownerId: "u1", mode: "DESIGN", timezone: "UTC",
  archived: false, revision: 1, settingsScopeId: "s", ...over,
});
const created = full({ id: "22222222-2222-4222-8222-222222222222", code: "N-1", name: "Bản sao" });
const ok = (result: ProjectDto, etag = 'W/"e1"', statusCode = 200) => ({ ok: true, statusCode, result, etag });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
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

async function setup(over: { project?: ProjectDto; clone?: unknown } = {}) {
  const source = over.project ?? full();
  const listProjects = vi.fn().mockResolvedValue({ result: { items: [source], nextCursor: null } });
  const base = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: ID });
  const api = {
    ...base,
    shared: {
      ...base.shared,
      listProjects,
      updateProject: vi.fn(),
      getProject: vi.fn().mockResolvedValue(ok(source)),
      cloneProject: vi.fn().mockResolvedValue(over.clone ?? ok(created, 'W/"n1"', 201)),
    },
  } as unknown as BridgeApi;
  const project = new CurrentProjectStore();
  project.select({ projectId: A, code: "A-1", name: "Alpha", timezone: "UTC" });
  const bootstrap: PageProps["bootstrap"] = {
    bridgeVersion: 1, specVersion: "2.2", rendererSessionId: ID, authState: "SIGNED_IN", userId: ID,
    agentState: "OFFLINE", enabledMethods: ["shared.listProjects"],
  };
  await act(async () => root.render(
    <ProjectCatalogPage events={fakeEvents()} api={api} project={project} preferences={new PreferencesStore()} bootstrap={bootstrap} />,
  ));
  await act(async () => {
    [...container.querySelectorAll("button")].find((b) => b.textContent === "Chi tiết")?.click();
  });
  return { api, project, listProjects };
}
const cloneForm = () => container.querySelector<HTMLFormElement>(`form[aria-label="${m.cloneTitle}"]`)!;
const input = (label: string) =>
  [...cloneForm().querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector("input")!;
async function type(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submitBtn = () => cloneForm().querySelector<HTMLButtonElement>('button[type="submit"]')!;
async function fill() {
  await type(input(m.fieldNewCode), " N-1 ");
  await type(input(m.fieldNewName), " Bản sao ");
}
async function submit() {
  await act(async () => submitBtn().click());
}
const cloneStatus = () => cloneForm().querySelector('[role="status"]')!.textContent;

describe("ProjectClone", () => {
  it("renders labelled inputs with the documented defaults", async () => {
    await setup();
    expect(input(m.fieldNewCode).value).toBe("");
    expect(input(m.copyConfig).checked).toBe(true);
    expect(input(m.copyTemplates).checked).toBe(false);
    expect(submitBtn().disabled).toBe(true);
  });

  it("is enabled for an archived source", async () => {
    await setup({ project: full({ archived: true }) });
    await fill();
    expect(submitBtn().disabled).toBe(false);
  });

  it("blocks a blank code with an error linked by aria-describedby and no call", async () => {
    const { api } = await setup();
    await type(input(m.fieldNewCode), "   ");
    const code = input(m.fieldNewCode);
    expect(code.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(code.getAttribute("aria-describedby")!)!.textContent).toBe(m.codeRequired);
    expect(submitBtn().disabled).toBe(true);
    expect(api.shared.cloneProject).not.toHaveBeenCalled();
  });

  it("reloads the list once, announces the new code and keeps the current project", async () => {
    const { api, project, listProjects } = await setup();
    const before = listProjects.mock.calls.length;
    await fill();
    await submit();
    expect(api.shared.cloneProject).toHaveBeenCalledWith(
      {
        path: { projectId: A },
        header: { "If-Match": 'W/"e1"' },
        body: { newCode: "N-1", newName: "Bản sao", copyConfig: true, copyTemplates: false },
      },
      { intentId: expect.any(String) },
    );
    expect(listProjects.mock.calls.length - before).toBe(1);
    expect(container.textContent).toContain("đã tạo dự án N-1");
    expect(project.getState()?.projectId).toBe(A);
    expect(input(m.fieldNewCode).value).toBe("");
  });

  it("reuses the intent on retry after a 5xx and renews it when a checkbox changes", async () => {
    const { api } = await setup({ clone: fail(503, "UNAVAILABLE") });
    await fill();
    await submit();
    expect(cloneStatus()).toBe(m.retryable);
    await submit();
    await act(async () => input(m.copyTemplates).click());
    await submit();
    const ids = (api.shared.cloneProject as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1].intentId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("on stale reloads the source, keeps the typed values and sends the new etag", async () => {
    const { api } = await setup({ clone: fail(409, "PRECONDITION_FAILED_STALE") });
    (api.shared.getProject as ReturnType<typeof vi.fn>).mockResolvedValue(ok(full(), 'W/"e2"'));
    await fill();
    await submit();
    expect(cloneStatus()).toBe(m.stale);
    expect(api.shared.getProject).toHaveBeenCalledTimes(2);
    expect(input(m.fieldNewCode).value).toBe(" N-1 ");
    await submit();
    expect((api.shared.cloneProject as ReturnType<typeof vi.fn>).mock.calls[1]![0].header).toEqual({ "If-Match": 'W/"e2"' });
  });

  it("keeps the draft and submit disabled when the stale reload fails, and recovers with reload", async () => {
    const { api } = await setup({ clone: fail(409, "PRECONDITION_FAILED_STALE") });
    const get = api.shared.getProject as ReturnType<typeof vi.fn>;
    get.mockResolvedValue(fail(503, "UNAVAILABLE"));
    await fill();
    await submit();
    expect(input(m.fieldNewCode).value).toBe(" N-1 ");
    expect(submitBtn().disabled).toBe(true);
    get.mockResolvedValue(ok(full(), 'W/"e2"'));
    const reload = [...container.querySelectorAll("button")].find((b) => b.textContent === m.reload)!;
    await act(async () => reload.click());
    expect(input(m.fieldNewCode).value).toBe(" N-1 ");
    expect(submitBtn().disabled).toBe(false);
  });

  it("keeps submit disabled while the stale reload is in flight", async () => {
    const { api } = await setup({ clone: fail(409, "PRECONDITION_FAILED_STALE") });
    const get = api.shared.getProject as ReturnType<typeof vi.fn>;
    let release!: (v: unknown) => void;
    get.mockReturnValue(new Promise((r) => { release = r; }));
    await fill();
    await submit();
    expect(submitBtn().disabled).toBe(true);
    await act(async () => release(ok(full(), 'W/"e2"')));
    expect(submitBtn().disabled).toBe(false);
  });

  it("shows a code conflict on newCode via aria-describedby", async () => {
    await setup({ clone: fail(409, "PROJECT_CODE_CONFLICT") });
    await fill();
    await submit();
    const code = input(m.fieldNewCode);
    expect(document.getElementById(code.getAttribute("aria-describedby")!)!.textContent).toBe(m.codeConflict);
  });

  it("maps 403 and never shows server text", async () => {
    await setup({ clone: fail(403, "FORBIDDEN") });
    await fill();
    await submit();
    expect(cloneStatus()).toBe(m.cloneForbidden);
    expect(container.textContent).not.toContain("raw");
  });

  it("closes the panel and reloads the catalog on 404", async () => {
    const { listProjects } = await setup({ clone: fail(404, "NOT_FOUND") });
    const before = listProjects.mock.calls.length;
    await fill();
    await submit();
    expect(cloneForm()).toBeNull();
    expect(listProjects.mock.calls.length - before).toBe(1);
  });

  const detailForm = () => container.querySelector<HTMLFormElement>(`form[aria-label="${m.title}"]`)!;
  const detailName = () =>
    [...detailForm().querySelectorAll("label")].find((l) => l.textContent?.startsWith(m.fieldName))!.querySelector("input")!;
  const saveBtn = () => detailForm().querySelector<HTMLButtonElement>('button[type="submit"]')!;

  it("holds back metadata save while a clone is in flight", async () => {
    const { api } = await setup();
    let release!: (v: unknown) => void;
    (api.shared.cloneProject as ReturnType<typeof vi.fn>).mockReturnValue(new Promise((r) => { release = r; }));
    await type(detailName(), "Alpha 2");
    expect(saveBtn().disabled).toBe(false);
    await fill();
    await submit();
    expect(saveBtn().disabled).toBe(true);
    await act(async () => release(ok(created, 'W/"n1"', 201)));
    expect(saveBtn().disabled).toBe(false);
  });

  it("holds back clone submit while a metadata save is in flight", async () => {
    const { api } = await setup();
    let release!: (v: unknown) => void;
    (api.shared.updateProject as ReturnType<typeof vi.fn>).mockReturnValue(new Promise((r) => { release = r; }));
    await fill();
    await type(detailName(), "Alpha 2");
    await act(async () => saveBtn().click());
    expect(submitBtn().disabled).toBe(true);
    await act(async () => release(ok(full({ name: "Alpha 2" }), 'W/"e2"')));
    expect(submitBtn().disabled).toBe(false);
  });
});
