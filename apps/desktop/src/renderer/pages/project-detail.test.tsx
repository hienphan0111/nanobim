// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectDetailPanel } from "./project-detail.js";
import { createBridgeApi } from "@mach-bim/desktop-preload";
import { evaluateAction } from "@mach-bim/offline-core";
import type { ProjectDto } from "./project-detail-controller.js";
import { projectDetailMessages as m } from "./project-detail-messages.js";
import type { OfflineDecision } from "../network-status.js";

const P = "11111111-1111-4111-8111-111111111111";
const project = (over: Partial<ProjectDto> = {}): ProjectDto => ({
  id: P, code: "P-001", name: "Tòa nhà A", ownerId: "u1", mode: "DESIGN", phase: "Concept",
  timezone: "Asia/Ho_Chi_Minh", startDate: "2026-01-01", endDate: "2026-12-31", archived: false, revision: 1,
  settingsScopeId: "s1", ...over,
});
const ok = (result: ProjectDto, etag = 'W/"e1"') => ({ ok: true, statusCode: 200, result, etag });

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

function makeApi(over: { get?: unknown; update?: unknown; archive?: unknown } = {}) {
  const base = createBridgeApi({ invoke: vi.fn() }, { rendererSessionId: P });
  return {
    ...base,
    shared: {
      ...base.shared,
      getProject: vi.fn().mockResolvedValue(over.get ?? ok(project())),
      updateProject: vi.fn().mockResolvedValue(over.update ?? ok(project({ name: "Mới" }), 'W/"e2"')),
      archiveProject: vi.fn().mockResolvedValue(over.archive ?? ok(project({ archived: true }), 'W/"e3"')),
    },
  };
}
async function render(api: ReturnType<typeof makeApi>, extra: { offlineDecision?: OfflineDecision } = {}) {
  const cb = { onClose: vi.fn(), onProjectUpdated: vi.fn(), onProjectArchived: vi.fn(), onNotFound: vi.fn() };
  await act(async () => root.render(
    <ProjectDetailPanel api={api} projectId={P} {...extra} {...cb} />,
  ));
  return cb;
}
const input = (label: string) =>
  [...container.querySelectorAll("label")].find((l) => l.textContent?.startsWith(label))!.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")!;
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label)!;
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const status = () => container.querySelector('[role="status"]')!.textContent;

describe("ProjectDetailPanel", () => {
  it("focuses the heading and prefills the form", async () => {
    await render(makeApi());
    const h = container.querySelector("h3")!;
    expect(h.textContent).toBe("P-001 Tòa nhà A");
    expect(document.activeElement).toBe(h);
    expect(input(m.fieldName).value).toBe("Tòa nhà A");
    expect(input(m.fieldStartDate).type).toBe("date");
    expect((input(m.fieldMode) as HTMLSelectElement).value).toBe("DESIGN");
    expect(button(m.save).disabled).toBe(true);
  });

  it("saves a changed name and announces it", async () => {
    const api = makeApi();
    const cb = await render(api);
    await type(input(m.fieldName) as HTMLInputElement, "Mới");
    expect(button(m.save).disabled).toBe(false);
    await act(async () => button(m.save).click());
    expect(api.shared.updateProject.mock.calls[0]?.[0].body).toEqual({ name: "Mới" });
    expect(cb.onProjectUpdated).toHaveBeenCalledTimes(1);
    expect(status()).toBe(m.saved);
  });

  it("announces an edit save even with an archive reason entered", async () => {
    let resolve!: (value: unknown) => void;
    const api = makeApi({ update: new Promise((done) => { resolve = done; }) });
    await render(api);
    await act(async () => button(m.archiveTitle).click());
    await type(input(m.fieldReason) as HTMLTextAreaElement, "xong");
    await type(input(m.fieldName) as HTMLInputElement, "Mới");
    await act(async () => button(m.save).click());
    expect(status()).toBe(m.saving);
    await act(async () => resolve(ok(project({ name: "Mới" }))));
    expect(status()).toBe(m.saved);
    await type(input(m.fieldName) as HTMLInputElement, "Tiếp");
    expect(status()).toBe("");
  });

  it("preserves edits and refreshes both mutation gates across offline transitions", async () => {
    const api = makeApi();
    const cb = await render(api);
    await type(input(m.fieldName) as HTMLInputElement, "Mới");
    await act(async () => button(m.archiveTitle).click());
    await type(input(m.fieldReason) as HTMLTextAreaElement, "xong");
    const view = (online: boolean) => (
      <ProjectDetailPanel api={api} projectId={P} {...cb} offlineDecision={(action) => evaluateAction(action, {
        online, tokenValid: true, cacheWithinTtl: false, policyAllowsCache: false, localSessionValid: false, draftAcked: false,
      })} />
    );
    await act(async () => root.render(view(false)));
    expect(button(m.save).disabled).toBe(true);
    expect(button(m.confirmArchive).disabled).toBe(true);
    await act(async () => root.render(view(true)));
    expect(button(m.save).disabled).toBe(false);
    expect(button(m.confirmArchive).disabled).toBe(false);
    expect(input(m.fieldName).value).toBe("Mới");
    expect(input(m.fieldReason).value).toBe("xong");
    expect(api.shared.getProject).toHaveBeenCalledTimes(1);
  });

  it("links a field error through aria-describedby", async () => {
    await render(makeApi());
    await type(input(m.fieldName) as HTMLInputElement, "  ");
    const el = input(m.fieldName);
    const id = el.getAttribute("aria-describedby")!;
    expect(document.getElementById(id)?.textContent).toBe(m.nameRequired);
    expect(button(m.save).disabled).toBe(true);
  });

  it("archives with a reason through the inline confirmation", async () => {
    const api = makeApi();
    const cb = await render(api);
    expect(container.querySelector("textarea")).toBeNull();
    await act(async () => button(m.archiveTitle).click());
    expect(button(m.confirmArchive).disabled).toBe(true);
    expect(input(m.fieldReason).hasAttribute("required")).toBe(true);
    await type(input(m.fieldReason) as HTMLTextAreaElement, "xong");
    await act(async () => button(m.confirmArchive).click());
    expect(api.shared.archiveProject.mock.calls[0]?.[0].body).toEqual({ reason: "xong" });
    expect(cb.onProjectArchived).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(m.archivedBadge);
    expect(status()).toBe(m.archivedDone);
    expect(button(m.archiveTitle).disabled).toBe(true);
  });

  it("disables edit and archive for an archived project", async () => {
    await render(makeApi({ get: ok(project({ archived: true })) }));
    expect(container.textContent).toContain(m.archivedBadge);
    expect(input(m.fieldName).disabled).toBe(true);
    expect(button(m.archiveTitle).disabled).toBe(true);
    expect(button(m.save).disabled).toBe(true);
  });

  it("offline disables Save and archive confirm", async () => {
    const offline: OfflineDecision = (action) => evaluateAction(action, {
      online: false, tokenValid: true, cacheWithinTtl: false, policyAllowsCache: false, localSessionValid: false, draftAcked: false,
    });
    await render(makeApi(), { offlineDecision: offline });
    await type(input(m.fieldName) as HTMLInputElement, "Mới");
    expect(button(m.save).disabled).toBe(true);
    await act(async () => button(m.archiveTitle).click());
    await type(input(m.fieldReason) as HTMLTextAreaElement, "xong");
    expect(button(m.confirmArchive).disabled).toBe(true);
    expect(status()).toBe(m.offline);
  });

  it("close calls onClose and a 404 calls onNotFound", async () => {
    const api = makeApi({ get: { ok: false, statusCode: 404, error: { code: "NOT_FOUND" } } });
    const cb = await render(api);
    expect(cb.onNotFound).toHaveBeenCalledTimes(1);
    await act(async () => button(m.close).click());
    expect(cb.onClose).toHaveBeenCalledTimes(1);
  });
});
