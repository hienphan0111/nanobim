import { validate } from "@mach-bim/contracts/browser";
import { describe, expect, it } from "vitest";
import * as api from "./index.js";
import {
  applyAck, applyPage, buildAckPayload, createInbox, initialAuditState, setAuditFilters,
  setAuditCursor, setInboxFilters, toGetNotificationsPayload, toReadAuditPayload, unreadLoadedCount,
} from "./index.js";

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const note = (n: number, readAt: string | null = null) => ({
  id: U(n), eventId: U(100 + n), recipientId: U(200), projectId: U(300),
  type: "issue.commented", createdAt: "2026-01-01T00:00:00Z", readAt,
});
const page = (items: unknown[], nextCursor: string | null = null, snapshotToken?: string) =>
  ({ items, nextCursor, ...(snapshotToken !== undefined ? { snapshotToken } : {}) });

describe("inbox", () => {
  it("builds a query with limit default 50 and omits empty filters", () => {
    let s = createInbox();
    expect(toGetNotificationsPayload(s)).toEqual({ query: { limit: 50 } });
    s = setInboxFilters(s, { q: "", status: "open", discipline: "" });
    expect(toGetNotificationsPayload(s)).toEqual({ query: { limit: 50, status: "open" } });
  });
  it("does not duplicate on retry and stores nextCursor", () => {
    const p = page([note(1), note(2)], "c1");
    const once = applyPage(createInbox(), p).state;
    const twice = applyPage(once, p).state;
    expect(twice.items).toHaveLength(2);
    expect(twice.nextCursor).toBe("c1");
    expect(toGetNotificationsPayload(twice).query.cursor).toBe("c1");
  });
  it("keeps read copy when a page arrives with readAt null", () => {
    const s1 = applyPage(createInbox(), page([note(1, "2026-01-02T00:00:00Z")])).state;
    const s2 = applyPage(s1, page([note(1, null)])).state;
    expect(s2.items[0]?.readAt).toBe("2026-01-02T00:00:00Z");
    const s3 = applyPage(applyPage(createInbox(), page([note(1)])).state, page([note(1, "2026-01-02T00:00:00Z")])).state;
    expect(s3.items[0]?.readAt).not.toBeNull();
  });
  it("applyAck only accepts same-id notification with readAt", () => {
    const s = applyPage(createInbox(), page([note(1)])).state;
    expect(applyAck(s, note(2, "2026-01-02T00:00:00Z"))).toBe(s);
    expect(applyAck(s, note(1, null))).toBe(s);
    const r = applyAck(s, note(1, "2026-01-02T00:00:00Z"));
    expect(r.items[0]?.readAt).toBe("2026-01-02T00:00:00Z");
    expect(unreadLoadedCount(r)).toBe(0);
    expect(unreadLoadedCount(s)).toBe(1);
  });
  it("buildAckPayload has only the path", () => {
    expect(buildAckPayload(U(1))).toEqual({ path: { notificationId: U(1) } });
  });
  it("snapshotToken mismatch clears items and requests page 1", () => {
    const s1 = applyPage(createInbox(), page([note(1)], "c1", "A")).state;
    const r = applyPage(s1, page([note(2)], null, "B"));
    expect(r.needsReload).toBe(true);
    expect(r.state.items).toEqual([]);
    expect(toGetNotificationsPayload(r.state).query.cursor).toBeUndefined();
  });
  it("no mismatch rule when page 1 has no token", () => {
    const s1 = applyPage(createInbox(), page([note(1)], "c1")).state;
    const s2 = applyPage(s1, page([note(2)], "c2", "B")).state;
    expect(s2.snapshotToken).toBeNull();
    const r = applyPage(s2, page([note(3)], null, "C"));
    expect(r.needsReload).toBe(false);
    expect(r.state.items).toHaveLength(3);
  });
  it("tracks an empty snapshot token and accepts a fresh first page after reload", () => {
    const s1 = applyPage(createInbox(), page([note(1)], "c1", "")).state;
    const mismatch = applyPage(s1, page([note(2)], "c2", "B"));
    expect(mismatch.needsReload).toBe(true);
    const reload = applyPage(mismatch.state, page([note(3)], null, "C"));
    expect(reload.needsReload).toBe(false);
    expect(reload.state.snapshotToken).toBe("C");
    expect(reload.state.items).toEqual([note(3)]);
  });
  it.each([0, 101, 1.5, NaN, Infinity])("rejects invalid query limit %s", (limit) => {
    expect(() => toGetNotificationsPayload({ ...createInbox(), limit })).toThrow();
  });
  it("ignores malformed acknowledgements", () => {
    const s = applyPage(createInbox(), page([note(1)])).state;
    expect(applyAck(s, { ...note(1), readAt: "invalid-date" })).toBe(s);
  });
  it("filter change resets items and cursor", () => {
    const s1 = applyPage(createInbox(), page([note(1)], "c1")).state;
    const s2 = setInboxFilters(s1, { q: "x" });
    expect(s2.items).toEqual([]);
    expect(s2.nextCursor).toBeNull();
  });
  it("invalid page leaves state unchanged with an error", () => {
    const s = applyPage(createInbox(), page([note(1)])).state;
    const r = applyPage(s, { items: "nope" });
    expect(r.state).toBe(s);
    expect(r.error).toBeDefined();
  });
});

describe("audit query", () => {
  it("builds a valid readAudit payload and omits empty filters", () => {
    const s = setAuditFilters(initialAuditState(U(300)), { q: "", status: "ok" });
    const p = toReadAuditPayload(s);
    expect(p).toEqual({ path: { projectId: U(300) }, query: { limit: 50, status: "ok" } });
    expect(validate("audit-list", page([]))).toEqual({ ok: true });
  });
  it("requires a uuid projectId and limit 1-100", () => {
    expect(() => toReadAuditPayload(initialAuditState("nope"))).toThrow();
    expect(() => toReadAuditPayload({ ...initialAuditState(U(1)), limit: 0 })).toThrow();
    expect(() => toReadAuditPayload({ ...initialAuditState(U(1)), limit: 101 })).toThrow();
    expect(toReadAuditPayload({ ...initialAuditState(U(1)), limit: 100 }).query.limit).toBe(100);
  });
  it("preserves an opaque empty cursor", () => {
    const s = setAuditCursor(initialAuditState(U(1)), "");
    expect(toReadAuditPayload(s).query.cursor).toBe("");
  });
  it("exports no audit mutation helper", () => {
    const audit = Object.keys(api).filter((k) => /audit/i.test(k)).sort();
    expect(audit).toEqual(["initialAuditState", "setAuditCursor", "setAuditFilters", "setAuditLimit", "toReadAuditPayload"]);
  });
});

describe("list query search bounds", () => {
  it.each(["a", "😀"])("counts Unicode characters in %s searches", (character) => {
    const q = character.repeat(200);
    expect(toGetNotificationsPayload(setInboxFilters(createInbox(), { q })).query.q).toBe(q);
    expect(toReadAuditPayload(setAuditFilters(initialAuditState(U(1)), { q })).query.q).toBe(q);
    const tooLong = { q: character.repeat(201) };
    expect(() => toGetNotificationsPayload(setInboxFilters(createInbox(), tooLong))).toThrow();
    expect(() => toReadAuditPayload(setAuditFilters(initialAuditState(U(1)), tooLong))).toThrow();
  });
});
