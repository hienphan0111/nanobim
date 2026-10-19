import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
});
const ok = (ids: string[], nextCursor: string | null) =>
  ({ result: { items: ids.map((i) => row(i)), nextCursor } }) as never;

function setup() {
  const listProjects = vi.fn();
  const store = new CurrentProjectStore();
  const c = new ProjectCatalogController({ listProjects } as never, store);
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
    listProjects.mockResolvedValueOnce({ error: { code: "FORBIDDEN", message: "<b>x</b>" } });
    await c.reload();
    expect(c.getState().errorMessage).toBe("Bạn không có quyền truy cập dự án này.");
    listProjects.mockResolvedValueOnce({ error: { code: "WEIRD", message: "<b>x</b>" } });
    await c.reload();
    expect(c.getState().errorMessage).toBe("Không thể tải danh mục dự án.");
  });
});
