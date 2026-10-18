import { describe, expect, it } from "vitest";
import { buildArchiveProjectPayload, buildCloneProjectPayload, buildCreateProjectPayload } from "./commands.js";

const valid = {
  code: "P-001",
  name: "Tower",
  ownerId: "11111111-1111-4111-8111-111111111111",
  mode: "DESIGN",
  timezone: "Asia/Ho_Chi_Minh",
  startDate: "2026-01-01",
  endDate: "2026-12-31",
};

function paths(r: { ok: boolean; errors?: { path: string }[] }): string[] {
  return (r.errors ?? []).map((e) => e.path);
}

describe("buildCreateProjectPayload", () => {
  it("builds a body without Idempotency-Key", () => {
    const r = buildCreateProjectPayload(valid);
    expect(r).toEqual({ ok: true, payload: { body: valid } });
    expect(r.ok && "header" in r.payload).toBe(false);
  });
  it.each([
    ["code of 41 chars", { code: "x".repeat(41) }, "/code"],
    ["invalid mode", { mode: "OTHER" }, "/mode"],
    ["unknown timezone", { timezone: "Mars/Base" }, "/timezone"],
    ["impossible date", { startDate: "2026-02-30" }, "/startDate"],
    ["end before start", { endDate: "2025-12-31" }, "/endDate"],
  ])("rejects %s", (_n, patch, path) => {
    expect(paths(buildCreateProjectPayload({ ...valid, ...patch }))).toContain(path);
  });
});

describe("buildCloneProjectPayload", () => {
  const ok = { projectId: "p1", ifMatch: '"v1"', newCode: "C", newName: "N", copyConfig: true, copyTemplates: false };
  it("builds path, If-Match header and body", () => {
    expect(buildCloneProjectPayload(ok)).toEqual({
      ok: true,
      payload: {
        path: { projectId: "p1" },
        header: { "If-Match": '"v1"' },
        body: { newCode: "C", newName: "N", copyConfig: true, copyTemplates: false },
      },
    });
  });
  it("rejects missing ifMatch and empty newCode/newName", () => {
    expect(paths(buildCloneProjectPayload({ ...ok, ifMatch: "" }))).toEqual(["/ifMatch"]);
    const r = buildCloneProjectPayload({ ...ok, newCode: "", newName: "" });
    expect(paths(r)).toEqual(["/newCode", "/newName"]);
  });
});

describe("buildArchiveProjectPayload", () => {
  const ok = { projectId: "p1", ifMatch: '"v1"', reason: "done" };
  it("builds a payload", () => {
    expect(buildArchiveProjectPayload(ok)).toMatchObject({ ok: true, payload: { body: { reason: "done" } } });
  });
  it("rejects missing ifMatch, empty and 2001-char reasons", () => {
    expect(paths(buildArchiveProjectPayload({ ...ok, ifMatch: "" }))).toEqual(["/ifMatch"]);
    expect(paths(buildArchiveProjectPayload({ ...ok, reason: "" }))).toEqual(["/reason"]);
    expect(paths(buildArchiveProjectPayload({ ...ok, reason: "x".repeat(2001) }))).toEqual(["/reason"]);
  });
});
