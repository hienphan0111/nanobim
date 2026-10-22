import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import { CurrentProjectStore } from "../current-project.js";
import { ProjectCatalogController, SEARCH_DEBOUNCE_MS, type ProjectItem } from "./project-catalog-controller.js";

const row = (id: string, archived = false): ProjectItem => ({
  id,
  code: `C-${id}`,
  name: `Name ${id}`,
  ownerId: "u",
  mode: "DESIGN",
  timezone: "Asia/Ho_Chi_Minh",
  archived,
  revision: 1,
  settingsScopeId: "00000000-0000-4000-8000-000000000999",
});
type ListProjects = BridgeApi["shared"]["listProjects"];
type ListFrame = Awaited<ReturnType<ListProjects>>;
const frameBase = {
  bridgeVersion: 1,
  requestId: "00000000-0000-4000-8000-000000000001",
  rendererSessionId: "00000000-0000-4000-8000-000000000002",
  method: "shared.listProjects",
} as const;
const ok = (ids: string[], nextCursor: string | null): ListFrame => ({
  ...frameBase,
  ok: true,
  statusCode: 200,
  result: { items: ids.map((i) => row(i)), nextCursor },
});
const failure = (code: string): ListFrame => ({
  ...frameBase,
  ok: false,
  statusCode: 403,
  error: { code, message: "<b>x</b>", correlationId: frameBase.requestId, retryable: false },
});

function setup() {
  const listProjects = vi.fn<ListProjects>();
  const store = new CurrentProjectStore();
  const c = new ProjectCatalogController({ listProjects }, store);
  return { c, listProjects, store };
}
const payloads = (m: ReturnType<typeof vi.fn>) => m.mock.calls.map((x) => x[0]);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("ProjectCatalogController", () => {
  it("loads with limit 50 and sends nextCursor verbatim", async () => {
    const { c, listProjects } = setup();
    listProjects.mockResolvedValueOnce(ok(["a"], "cur=="));
    listProjects.mockResolvedValueOnce(ok(["b"], null));
    await c.reload();
    await c.loadMore();
    expect(payloads(listProjects)).toEqual([{ query: { limit: 50 } }, { query: { limit: 50, cursor: "cur==" } }]);
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(c.getState().list.nextCursor).toBeNull();
  });

  it("drops the cursor and replaces items when a filter changes", async () => {
    const { c, listProjects } = setup();
    listProjects.mockResolvedValueOnce(ok(["a"], "c1"));
    listProjects.mockResolvedValueOnce(ok(["b"], "c2"));
    listProjects.mockResolvedValueOnce(ok(["z"], null));
    await c.reload();
    await c.loadMore();
    await c.setFilter("memberOnly", true);
    expect(payloads(listProjects)[2]).toEqual({ query: { limit: 50, memberOnly: true } });
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["z"]);
  });

  it("debounces search by 300 ms", async () => {
    const { c, listProjects } = setup();
    listProjects.mockResolvedValue(ok([], null));
    c.setSearch("a");
    c.setSearch("ab");
    vi.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1);
    expect(listProjects).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(payloads(listProjects)).toEqual([{ query: { limit: 50, q: "ab" } }]);
  });

  it("shows a field error and makes no call for a 201-character q", async () => {
    const { c, listProjects } = setup();
    await c.setFilter("q", "x".repeat(201));
    expect(listProjects).not.toHaveBeenCalled();
    expect(c.getState().queryError).toContain("200");
    listProjects.mockResolvedValueOnce(ok([], null));
    await c.setFilter("q", "ok");
    expect(c.getState().queryError).toBeNull();
  });

  it("includes a pending search when another filter changes", async () => {
    const { c, listProjects } = setup();
    listProjects.mockResolvedValue(ok(["filtered"], null));
    c.setSearch("bridge");
    await c.setFilter("memberOnly", true);
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(payloads(listProjects)).toEqual([{ query: { limit: 50, q: "bridge", memberOnly: true } }]);
  });

  it("does not send an invalid pending search when another filter changes", async () => {
    const { c, listProjects } = setup();
    c.setSearch("x".repeat(201));
    await c.setFilter("phase", "DESIGN");
    await c.reload();
    await c.loadMore();
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(listProjects).not.toHaveBeenCalled();
    expect(c.getState().queryError).toContain("200");
    expect(c.getState().errorMessage).toBeNull();
  });

  it("drops an in-flight response when the query becomes invalid", async () => {
    const { c, listProjects } = setup();
    let resolve!: (frame: ListFrame) => void;
    listProjects.mockReturnValueOnce(new Promise<ListFrame>((done) => { resolve = done; }));
    const pending = c.reload();
    c.setSearch("x".repeat(201));
    resolve(ok(["stale"], "old-cursor"));
    await pending;
    expect(c.getState().list).toMatchObject({ items: [], nextCursor: null, loading: false });
    expect(c.getState().queryError).toContain("200");
    expect(listProjects).toHaveBeenCalledTimes(1);
  });

  it("blocks pagination while a new search is debouncing", async () => {
    const { c, listProjects } = setup();
    listProjects.mockResolvedValueOnce(ok(["old"], "old-cursor"));
    await c.reload();
    c.setSearch("new");
    await c.loadMore();
    expect(listProjects).toHaveBeenCalledTimes(1);
    listProjects.mockResolvedValueOnce(ok(["new"], null));
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(payloads(listProjects)[1]).toEqual({ query: { limit: 50, q: "new" } });
    expect(c.getState().list.items.map((item) => item.id)).toEqual(["new"]);
  });

  it("restarts after effect cleanup and ignores the previous lifecycle's response", async () => {
    const { c, listProjects } = setup();
    let resolve!: (frame: ListFrame) => void;
    listProjects.mockReturnValueOnce(new Promise<ListFrame>((done) => { resolve = done; }));
    const first = c.start();
    c.dispose();
    const listener = vi.fn();
    c.subscribe(listener);
    listProjects.mockResolvedValueOnce(ok(["current"], null));
    await c.start();
    resolve(ok(["stale"], "old-cursor"));
    await first;
    expect(c.getState().list.items.map((item) => item.id)).toEqual(["current"]);
    expect(c.getState().list.loading).toBe(false);
    expect(listener).toHaveBeenCalled();
    c.setSearch("unmounted");
    c.dispose();
    listener.mockClear();
    await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS);
    expect(listProjects).toHaveBeenCalledTimes(2);
    expect(listener).not.toHaveBeenCalled();
  });

  it("selects a row into the store and refuses archived rows", () => {
    const { c, store } = setup();
    expect(c.select(row("a", true))).toBe(false);
    expect(store.getState()).toBeNull();
    expect(c.select(row("b"))).toBe(true);
    expect(store.getState()).toEqual({ projectId: "b", code: "C-b", name: "Name b", timezone: "Asia/Ho_Chi_Minh" });
  });

  it("keeps the selection when it vanishes from a reload", async () => {
    const { c, listProjects, store } = setup();
    c.select(row("gone"));
    listProjects.mockResolvedValueOnce(ok(["other"], null));
    await c.reload();
    expect(store.getState()?.projectId).toBe("gone");
  });

  it("maps error codes to localized text and never the server message", async () => {
    const { c, listProjects } = setup();
    listProjects.mockResolvedValueOnce(failure("FORBIDDEN"));
    await c.reload();
    expect(c.getState().errorMessage).toBe("Bạn không có quyền truy cập dự án này.");
    listProjects.mockResolvedValueOnce(failure("WEIRD"));
    await c.reload();
    expect(c.getState().errorMessage).toBe("Không thể tải danh mục dự án.");
  });
});
