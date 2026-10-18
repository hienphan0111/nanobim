import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_LIMITS } from "./limits.js";
import { validateCommandFrame, validateCommandPayload, type FrameContext } from "./envelope.js";

const SESSION = "00000000-0000-4000-8000-000000000101";
const ctx: FrameContext = {
  expectedSessionId: SESSION,
  sender: { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" },
  boundWebContentsId: 3,
  boundFrameId: 1,
};
const frame = (over: Record<string, unknown> = {}) => ({
  bridgeVersion: 1,
  requestId: "00000000-0000-4000-8000-000000000102",
  rendererSessionId: SESSION,
  method: "desktop.bootstrap",
  timeoutMs: 10_000,
  payload: {},
  ...over,
});
const run = (f: unknown, c: FrameContext = ctx) => validateCommandFrame(JSON.stringify(f), c);
const withSender = (s: Partial<FrameContext["sender"]>): FrameContext => ({
  ...ctx,
  sender: { ...ctx.sender, ...s },
});

describe("validateCommandFrame", () => {
  it("accepts a valid frame (string and bytes)", () => {
    expect(run(frame()).kind).toBe("accept");
    expect(validateCommandFrame(new TextEncoder().encode(JSON.stringify(frame())), ctx).kind).toBe("accept");
  });

  it("rejects 1 MiB + 1 byte before parsing", () => {
    const spy = vi.spyOn(JSON, "parse");
    const r = validateCommandFrame("x".repeat(BRIDGE_LIMITS.maxFrameBytes + 1), ctx);
    expect(r).toMatchObject({ kind: "reject", code: "IPC_LIMIT_EXCEEDED", requestId: null });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("measures bytes, not characters", () => {
    const r = validateCommandFrame("é".repeat(BRIDGE_LIMITS.maxFrameBytes / 2 + 1), ctx);
    expect(r).toMatchObject({ kind: "reject", code: "IPC_LIMIT_EXCEEDED" });
  });

  it.each([
    ["non-JSON", "not json"],
    ["array", "[]"],
    ["invalid utf-8", new Uint8Array([0xff, 0xfe])],
    ["bad version", JSON.stringify(frame({ bridgeVersion: 2 }))],
    ["missing requestId", JSON.stringify(frame({ requestId: undefined }))],
    ["non-uuid requestId", JSON.stringify(frame({ requestId: "abc" }))],
  ])("drops %s", (_n, raw) => {
    const r = validateCommandFrame(raw, ctx);
    expect(r.kind).toBe("drop");
    expect(Object.keys(r).sort()).toEqual(["kind", "reason"]);
  });

  it.each([
    ["subframe", { isMainFrame: false }],
    ["file origin", { origin: "file://" }],
    ["evil origin", { origin: "https://evil" }],
    ["other webContents", { webContentsId: 4 }],
    ["other frameId", { frameId: 999 }],
  ])("drops sender: %s without parsing", (_n, s) => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(run(frame(), withSender(s)).kind).toBe("drop");
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("rejects a wrong session", () => {
    const r = run(frame({ rendererSessionId: "00000000-0000-4000-8000-000000000999" }));
    expect(r).toMatchObject({ kind: "reject", code: "IPC_SESSION_MISMATCH" });
  });

  it("maps unknown methods to __invalid__ without echoing", () => {
    const r = run(frame({ method: "evil.SECRET_METHOD" }));
    expect(r).toMatchObject({ kind: "reject", code: "METHOD_NOT_ALLOWED", method: "__invalid__" });
    expect(JSON.stringify(r)).not.toContain("SECRET_METHOD");
  });

  it("does not echo an unknown method on sender drop", () => {
    const r = run(frame({ method: "evil.SECRET_METHOD" }), withSender({ frameId: 9 }));
    expect(JSON.stringify(r)).not.toContain("SECRET_METHOD");
  });

  it.each(["Idempotency-Key", "Authorization", "authorization"])("rejects renderer header %s", (h) => {
    const r = run(frame({ method: "shared.createIssue", payload: { header: { [h]: "x" } } }));
    expect(r).toMatchObject({ kind: "reject", code: "VALIDATION_FAILED" });
  });

  it.each([99, 60_001, 1000.5, "1000", undefined])("rejects timeoutMs %s", (t) => {
    expect(run(frame({ timeoutMs: t }))).toMatchObject({ kind: "reject", code: "VALIDATION_FAILED" });
  });

  it("accepts timeout bounds", () => {
    expect(run(frame({ timeoutMs: 100 })).kind).toBe("accept");
    expect(run(frame({ timeoutMs: 60_000 })).kind).toBe("accept");
  });

  it.each([
    ["unknown property", { unexpected: true }],
    ["numeric intentId", { intentId: 42 }],
    ["non-uuid intentId", { intentId: "x" }],
    ["array payload", { payload: [] }],
    ["non-object header", { payload: { header: "x" } }],
  ])("rejects malformed envelope: %s", (_n, over) => {
    expect(run(frame(over))).toMatchObject({ kind: "reject", code: "VALIDATION_FAILED" });
  });
});

describe("validateCommandPayload", () => {
  it("accepts the PRD example", () => {
    const example = JSON.parse(
      readFileSync(new URL("../../../docs/prd/contracts/examples/desktop-command.json", import.meta.url), "utf8"),
    );
    const r = validateCommandFrame(JSON.stringify(example), ctx);
    if (r.kind !== "accept") throw new Error("expected accept");
    expect(validateCommandPayload(r.command)).toEqual({ ok: true });
  });

  it("rejects an invalid payload", () => {
    const r = run(frame({ method: "shared.createIssue" }));
    if (r.kind !== "accept") throw new Error("expected accept");
    expect(validateCommandPayload(r.command).ok).toBe(false);
  });
});
