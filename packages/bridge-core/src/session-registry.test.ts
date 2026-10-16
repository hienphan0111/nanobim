import { describe, expect, it, vi } from "vitest";
import { validateCommandFrame, type SenderInfo } from "./envelope.js";
import { MAX_RENDERER_SESSIONS, RendererSessionRegistry } from "./session-registry.js";

const sender: SenderInfo = { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" };
const createRegistry = () => {
  let nextId = 0;
  return new RendererSessionRegistry(() => `00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`);
};
const frame = (sessionId: string) =>
  JSON.stringify({
    bridgeVersion: 1,
    requestId: "00000000-0000-4000-8000-000000000102",
    rendererSessionId: sessionId,
    method: "desktop.bootstrap",
    timeoutMs: 10_000,
    payload: {},
  });

describe("RendererSessionRegistry", () => {
  it("replaces the session on reopen and notifies with the old ID", () => {
    const registry = createRegistry();
    const listener = vi.fn();
    registry.onSessionClosed(listener);
    const first = registry.open(3, 1);
    const second = registry.open(3, 1);
    expect(first).toBe("00000000-0000-4000-8000-000000000001");
    expect(second).toBe("00000000-0000-4000-8000-000000000002");
    expect(second).not.toBe(first);
    expect(registry.isCurrent(first)).toBe(false);
    expect(registry.isCurrent(second)).toBe(true);
    expect(registry.current(3)).toBe(second);
    expect(listener).toHaveBeenCalledExactlyOnceWith(first, 3);
  });

  it("feeds validateCommandFrame: current ID accepted, old ID mismatched", () => {
    const registry = createRegistry();
    const old = registry.open(3, 1);
    const current = registry.open(3, 1);
    const ctx = registry.contextFor(sender);
    if (!ctx) throw new Error("expected context");
    expect(validateCommandFrame(frame(current), ctx).kind).toBe("accept");
    expect(validateCommandFrame(frame(old), ctx)).toMatchObject({
      kind: "reject",
      code: "IPC_SESSION_MISMATCH",
    });
  });

  it("rebinds to the new frame on reload and rejects the previous frame", () => {
    const registry = createRegistry();
    registry.open(3, 1);
    const current = registry.open(3, 2);
    const oldFrameContext = registry.contextFor(sender);
    const newFrameContext = registry.contextFor({ ...sender, frameId: 2 });
    if (!oldFrameContext || !newFrameContext) throw new Error("expected contexts");
    expect(validateCommandFrame(frame(current), oldFrameContext)).toMatchObject({
      kind: "reject",
      code: "IPC_SENDER_REJECTED",
    });
    expect(validateCommandFrame(frame(current), newFrameContext).kind).toBe("accept");
  });

  it.each([
    ["subframe", { isMainFrame: false }],
    ["foreign origin", { origin: "https://example.invalid" }],
  ])("preserves sender validation for a bound webContents: %s", (_name, overrides) => {
    const registry = createRegistry();
    const current = registry.open(3, 1);
    const ctx = registry.contextFor({ ...sender, ...overrides });
    if (!ctx) throw new Error("expected context");
    expect(validateCommandFrame(frame(current), ctx)).toMatchObject({
      kind: "reject",
      code: "IPC_SENDER_REJECTED",
    });
  });

  it("isolates sessions across registered webContents when validating and closing", () => {
    const registry = createRegistry();
    const first = registry.open(3, 1);
    const second = registry.open(4, 1);
    const ctx = registry.contextFor({ ...sender, webContentsId: 4 });
    if (!ctx) throw new Error("expected context");
    expect(validateCommandFrame(frame(second), ctx).kind).toBe("accept");
    expect(validateCommandFrame(frame(first), ctx)).toMatchObject({
      kind: "reject",
      code: "IPC_SESSION_MISMATCH",
    });
    registry.close(3);
    expect(registry.isCurrent(first)).toBe(false);
    expect(registry.isCurrent(second)).toBe(true);
    expect(registry.current(4)).toBe(second);
  });

  it("returns undefined context for unknown webContents", () => {
    const registry = createRegistry();
    registry.open(3, 1);
    expect(registry.contextFor({ ...sender, webContentsId: 9 })).toBeUndefined();
  });

  it("close removes the binding, returns the ID and notifies; unsubscribe works", () => {
    const registry = createRegistry();
    const listener = vi.fn();
    const off = registry.onSessionClosed(listener);
    const id = registry.open(3, 1);
    expect(registry.close(3)).toBe(id);
    expect(registry.contextFor(sender)).toBeUndefined();
    expect(registry.current(3)).toBeUndefined();
    expect(registry.isCurrent(id)).toBe(false);
    expect(registry.close(3)).toBeUndefined();
    expect(listener).toHaveBeenCalledExactlyOnceWith(id, 3);
    off();
    registry.open(3, 1);
    registry.open(3, 1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("enforces the session cap but allows reopening an existing webContents", () => {
    const registry = createRegistry();
    expect(MAX_RENDERER_SESSIONS).toBe(64);
    for (let i = 0; i < MAX_RENDERER_SESSIONS; i++) registry.open(i, 1);
    expect(() => registry.open(1000, 1)).toThrow();
    expect(() => registry.open(0, 1)).not.toThrow();
    registry.close(0);
    expect(() => registry.open(1000, 1)).not.toThrow();
  });
});
