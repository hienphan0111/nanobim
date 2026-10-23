import { describe, expect, it } from "vitest";
import { FileHandleError, FileHandleRegistry } from "./file-handles.js";

const setup = () => {
  let time = 1_000;
  let n = 0;
  const registry = new FileHandleRegistry(
    () => time,
    () => `handle-${++n}`,
  );
  const register = (session = "s1", extra: { ttlMs?: number; filename?: string } = {}) =>
    registry.register({
      absolutePath: "/secret/dir/plan.pdf",
      filename: extra.filename ?? "plan.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      rendererSessionId: session,
      ttlMs: extra.ttlMs,
    });
  return { registry, register, advance: (ms: number) => (time += ms) };
};

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof FileHandleError) return e.code;
    throw e;
  }
  return undefined;
};

describe("FileHandleRegistry", () => {
  it("never exposes the absolute path and returns the basename", () => {
    const { register } = setup();
    const info = register("s1", { filename: "/secret/dir/plan.pdf" });
    expect(JSON.stringify(info)).not.toContain("/secret");
    expect(info).toEqual({
      handleId: "handle-1",
      filename: "plan.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      expiresAt: 1_000 + 300_000,
    });
    expect(setup().register("s1", { filename: "C:\\a\\b.rvt" }).filename).toBe("b.rvt");
  });

  it("resolves for the owning session until the TTL elapses", () => {
    const { registry, register, advance } = setup();
    const { handleId } = register("s1", { ttlMs: 100 });
    expect(registry.resolve(handleId, "s1")).toBe("/secret/dir/plan.pdf");
    advance(100);
    expect(codeOf(() => registry.resolve(handleId, "s1"))).toBe("HANDLE_EXPIRED");
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite TTL %s before registering a handle", (ttlMs) => {
    const { registry, register } = setup();
    expect(() => register("s1", { ttlMs })).toThrow(RangeError);
    expect(codeOf(() => registry.resolve("handle-1", "s1"))).toBe("HANDLE_UNKNOWN");
  });

  it("rejects an overflowing expiry before registering a handle", () => {
    const registry = new FileHandleRegistry(() => Number.MAX_VALUE, () => "overflow");
    expect(() =>
      registry.register({
        absolutePath: "/secret/dir/plan.pdf",
        filename: "plan.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        rendererSessionId: "s1",
        ttlMs: Number.MAX_VALUE,
      }),
    ).toThrow(RangeError);
    expect(codeOf(() => registry.resolve("overflow", "s1"))).toBe("HANDLE_UNKNOWN");
  });

  it("rejects upload resolution when a bound handle expires", () => {
    const { registry, register, advance } = setup();
    const { handleId } = register("s1", { ttlMs: 100 });
    const scope = { projectId: "p1", revisionId: "r1" };
    registry.bindGrant(handleId, scope);
    advance(99);
    expect(registry.resolveForUpload(handleId, "s1", scope)).toBe("/secret/dir/plan.pdf");
    advance(1);
    expect(codeOf(() => registry.resolveForUpload(handleId, "s1", scope))).toBe("HANDLE_EXPIRED");
  });

  it("rejects unknown handles and other sessions", () => {
    const { registry, register } = setup();
    const { handleId } = register("s1");
    expect(codeOf(() => registry.resolve(handleId, "s2"))).toBe("HANDLE_SESSION_MISMATCH");
    expect(codeOf(() => registry.resolve("nope", "s1"))).toBe("HANDLE_UNKNOWN");
  });

  it("binds a grant once and enforces scope on upload", () => {
    const { registry, register } = setup();
    const { handleId } = register();
    const scope = { projectId: "p1", revisionId: "r1" };
    expect(codeOf(() => registry.resolveForUpload(handleId, "s1", scope))).toBe("HANDLE_GRANT_MISSING");
    registry.bindGrant(handleId, scope);
    expect(registry.resolveForUpload(handleId, "s1", scope)).toBe("/secret/dir/plan.pdf");
    expect(codeOf(() => registry.resolveForUpload(handleId, "s1", { ...scope, projectId: "p2" }))).toBe(
      "HANDLE_SCOPE_MISMATCH",
    );
    expect(codeOf(() => registry.resolveForUpload(handleId, "s1", { ...scope, revisionId: "r2" }))).toBe(
      "HANDLE_SCOPE_MISMATCH",
    );
    expect(codeOf(() => registry.resolveForUpload(handleId, "s2", scope))).toBe("HANDLE_SESSION_MISMATCH");
    expect(codeOf(() => registry.bindGrant(handleId, scope))).toBe("HANDLE_GRANT_ALREADY_BOUND");
  });

  it("revokeSession invalidates only that session's handles", () => {
    const { registry, register } = setup();
    const a = register("s1");
    const b = register("s1");
    const c = register("s2");
    registry.revokeSession("s1");
    expect(codeOf(() => registry.resolve(a.handleId, "s1"))).toBe("HANDLE_UNKNOWN");
    expect(codeOf(() => registry.resolve(b.handleId, "s1"))).toBe("HANDLE_UNKNOWN");
    expect(registry.resolve(c.handleId, "s2")).toBe("/secret/dir/plan.pdf");
  });

  it("sweep removes expired handles only", () => {
    const { registry, register, advance } = setup();
    const short = register("s1", { ttlMs: 10 });
    const long = register("s1", { ttlMs: 1_000 });
    advance(10);
    registry.sweep();
    expect(codeOf(() => registry.resolve(short.handleId, "s1"))).toBe("HANDLE_UNKNOWN");
    expect(registry.resolve(long.handleId, "s1")).toBe("/secret/dir/plan.pdf");
  });
});

describe("FileHandleRegistry describe/revoke", () => {
  it("describes a handle for its owning session only and revoke removes it", () => {
    const { registry, register, advance } = setup();
    const info = register();
    expect(registry.describe(info.handleId, "s1")).toEqual({ ...info, absolutePath: "/secret/dir/plan.pdf" });
    expect(() => registry.describe(info.handleId, "s2")).toThrow(FileHandleError);
    advance(10 * 60_000);
    expect(() => registry.describe(info.handleId, "s1")).toThrow(FileHandleError);
    const second = register();
    registry.revoke(second.handleId);
    expect(() => registry.describe(second.handleId, "s1")).toThrow(FileHandleError);
  });
});
