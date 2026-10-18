import { describe, expect, it } from "vitest";
import { buildArchiveProjectPayload, buildCloneProjectPayload, buildCreateProjectPayload } from "./commands.js";

const projectId = "22222222-2222-4222-8222-222222222222";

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
  const ok = { projectId, ifMatch: '"v1"', newCode: "C", newName: "N", copyConfig: true, copyTemplates: false };
  it("builds path, If-Match header and body", () => {
    expect(buildCloneProjectPayload(ok)).toEqual({
      ok: true,
      payload: {
        path: { projectId },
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
  const ok = { projectId, ifMatch: '"v1"', reason: "done" };
  it("builds a payload", () => {
    expect(buildArchiveProjectPayload(ok)).toMatchObject({ ok: true, payload: { body: { reason: "done" } } });
  });
  it("rejects missing ifMatch, empty and 2001-char reasons", () => {
    expect(paths(buildArchiveProjectPayload({ ...ok, ifMatch: "" }))).toEqual(["/ifMatch"]);
    expect(paths(buildArchiveProjectPayload({ ...ok, reason: "" }))).toEqual(["/reason"]);
    expect(paths(buildArchiveProjectPayload({ ...ok, reason: "x".repeat(2001) }))).toEqual(["/reason"]);
  });
});

// Exercise runtime boundaries as well as the TypeScript input types.
describe("command boundaries", () => {
  it.each(["", "p1", "../../projects", "11111111-1111-4111-8111-11111111111Z"])(
    "rejects invalid project ID %s for clone and archive", (projectId) => {
      expect(paths(buildCloneProjectPayload({ projectId, ifMatch: '"v1"', newCode: "C", newName: "N", copyConfig: false, copyTemplates: false }))).toContain("/projectId");
      expect(paths(buildArchiveProjectPayload({ projectId, ifMatch: '"v1"', reason: "done" }))).toContain("/projectId");
    },
  );
  it.each(["copyConfig", "copyTemplates"])("requires an explicit boolean for %s", (key) => {
    for (const value of [undefined, null, "false", 0]) {
      const input = { projectId, ifMatch: '"v1"', newCode: "C", newName: "N", copyConfig: true, copyTemplates: false, [key]: value };
      expect(paths(Reflect.apply(buildCloneProjectPayload, undefined, [input]))).toContain(`/${key}`);
    }
  });
  it("requires an ETag when omitted at runtime", () => {
    expect(paths(Reflect.apply(buildCloneProjectPayload, undefined, [{ projectId, newCode: "C", newName: "N", copyConfig: true, copyTemplates: false }]))).toContain("/ifMatch");
    expect(paths(Reflect.apply(buildArchiveProjectPayload, undefined, [{ projectId, reason: "done" }]))).toContain("/ifMatch");
  });
  it.each(["0099-01-01", "2000-02-29", "2024-02-29"])("accepts valid calendar date %s", (startDate) => {
    expect(buildCreateProjectPayload({ ...valid, startDate }).ok).toBe(true);
  });
  it.each(["1900-02-29", "2026-04-31", "2026-13-01", "2026-00-01"])("rejects invalid calendar date %s", (startDate) => {
    expect(paths(buildCreateProjectPayload({ ...valid, startDate }))).toContain("/startDate");
  });
});
