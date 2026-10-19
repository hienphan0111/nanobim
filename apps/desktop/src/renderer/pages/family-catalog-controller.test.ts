import { describe, expect, it, vi } from "vitest";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import { FamilyCatalogController, type FamilyItem } from "./family-catalog-controller.js";
import { familyCatalogMessages } from "./family-catalog-messages.js";

type ListFamilies = BridgeApi["shared"]["listFamilies"];
type Frame = Awaited<ReturnType<ListFamilies>>;
const base = {
  bridgeVersion: 1,
  requestId: "00000000-0000-4000-8000-000000000001",
  rendererSessionId: "00000000-0000-4000-8000-000000000002",
  method: "shared.listFamilies",
} as const;
const row = (id: string): FamilyItem => ({
  id,
  revisionId: "00000000-0000-4000-8000-000000000003",
  catalogId: "00000000-0000-4000-8000-000000000004",
  name: `Fam ${id}`,
  category: "Doors",
  types: [{ id: "00000000-0000-4000-8000-000000000005", name: "T1" }],
  qaState: "APPROVED",
  revitMajor: 2024,
});
const ok = (ids: string[], nextCursor: string | null): Frame =>
  ({ ...base, ok: true, statusCode: 200, result: { items: ids.map(row), nextCursor } }) as Frame;
const fail = (statusCode: number, code: string): Frame =>
  ({ ...base, ok: false, statusCode, error: { code, message: "m", correlationId: base.requestId, retryable: false } }) as Frame;

function setup() {
  const listFamilies = vi.fn<ListFamilies>();
  return { c: new FamilyCatalogController({ listFamilies }), listFamilies };
}
const payloads = (m: ReturnType<typeof vi.fn>) => m.mock.calls.map((x) => x[0]);

describe("FamilyCatalogController", () => {
  it("sends limit 50 and passes the cursor back verbatim", async () => {
    const { c, listFamilies } = setup();
    listFamilies.mockResolvedValueOnce(ok(["a"], "cur=="));
    listFamilies.mockResolvedValueOnce(ok(["b"], null));
    await c.reload();
    await c.loadMore();
    expect(payloads(listFamilies)).toEqual([{ query: { limit: 50 } }, { query: { limit: 50, cursor: "cur==" } }]);
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("sends the trimmed q", async () => {
    const { c, listFamilies } = setup();
    listFamilies.mockResolvedValue(ok([], null));
    await c.setSearch("  door ");
    expect(payloads(listFamilies)).toEqual([{ query: { limit: 50, q: "door" } }]);
  });

  it("rejects q over 200 chars without sending, and drops in-flight replies", async () => {
    const { c, listFamilies } = setup();
    let release!: (f: Frame) => void;
    listFamilies.mockReturnValueOnce(new Promise<Frame>((r) => (release = r)));
    const pending = c.reload();
    await c.setSearch("x".repeat(201));
    expect(listFamilies).toHaveBeenCalledTimes(1);
    expect(c.getState().queryError).toBe(familyCatalogMessages.queryTooLong);
    release(ok(["old"], null));
    await pending;
    expect(c.getState().list.items).toEqual([]);
    await c.setSearch(`${"x".repeat(200)}  `);
    expect(c.getState().queryError).toBeNull();
    expect(listFamilies).toHaveBeenCalledTimes(2);
  });

  it("discards replies from an older search", async () => {
    const { c, listFamilies } = setup();
    let release!: (f: Frame) => void;
    listFamilies.mockReturnValueOnce(new Promise<Frame>((r) => (release = r)));
    listFamilies.mockResolvedValueOnce(ok(["new"], null));
    const first = c.setSearch("a");
    await c.setSearch("ab");
    release(ok(["old"], null));
    await first;
    expect(c.getState().list.items.map((i) => i.id)).toEqual(["new"]);
  });

  it("flags an invalid cursor (422) as needing reload", async () => {
    const { c, listFamilies } = setup();
    listFamilies.mockResolvedValueOnce(ok(["a"], "bad"));
    listFamilies.mockResolvedValueOnce(fail(422, "VALIDATION_FAILED"));
    await c.reload();
    await c.loadMore();
    expect(c.getState().needsReload).toBe(true);
    expect(c.getState().list.items).toEqual([]);
  });

  it.each([
    [{ nextCursor: null }],
    [{ items: [], nextCursor: 5 }],
    [{ items: [] }],
  ])("treats an invalid page %j as a reloadable error", async (result) => {
    const { c, listFamilies } = setup();
    listFamilies.mockResolvedValueOnce({ ...base, ok: true, statusCode: 200, result } as unknown as Frame);
    await c.reload();
    expect(c.getState().needsReload).toBe(true);
    expect(c.getState().errorMessage).toBe(familyCatalogMessages.invalidPage);
  });

  it("shows a generic message for other failures without reload", async () => {
    const { c, listFamilies } = setup();
    listFamilies.mockResolvedValueOnce(fail(403, "FORBIDDEN"));
    await c.reload();
    expect(c.getState().errorMessage).toBe(familyCatalogMessages.failed);
    expect(c.getState().needsReload).toBe(false);
  });
});
