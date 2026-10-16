import { describe, expect, it, vi } from "vitest";
import { validateCommandFrame, type SenderInfo } from "./envelope.js";
import { MAX_RENDERER_SESSIONS, RendererSessionRegistry } from "./session-registry.js";

const sender: SenderInfo = { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" };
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
    const registry = new RendererSessionRegistry();
    const listener = vi.fn();
    registry.onSessionClosed(listener);
    const first = registry.open(3, 1);
    const second = registry.open(3, 1);
    expect(second).not.toBe(first);
    expect(registry.isCurrent(first)).toBe(false);
    expect(registry.isCurrent(second)).toBe(true);
    expect(registry.current(3)).toBe(second);
    expect(listener).toHaveBeenCalledExactlyOnceWith(first, 3);
  });

  it("feeds validateCommandFrame: current ID accepted, old ID mismatched", () => {
    const registry = new RendererSessionRegistry();
    const old = registry.open(3, 1);
    const current = registry.open(3, 1);
    const ctx = registry.contextFor(sender);
    if (!ctx) throw new Error("expected context");
    expect(validateCommandFrame(frame(current), ctx).kind).toBe("accept");
    expect(JSON.stringify(validateCommandFrame(frame(old), ctx))).toContain("IPC_SESSION_MISMATCH");
  });

  it("returns undefined context for unknown webContents", () => {
    const registry = new RendererSessionRegistry();
    registry.open(3, 1);
    expect(registry.contextFor({ ...sender, webContentsId: 9 })).toBeUndefined();
  });

  it("close removes the binding, returns the ID and notifies; unsubscribe works", () => {
    const registry = new RendererSessionRegistry();
    const listener = vi.fn();
    const off = registry.onSessionClosed(listener);
    const id = registry.open(3, 1);
    expect(registry.close(3)).toBe(id);
    expect(registry.contextFor(sender)).toBeUndefined();
    expect(registry.close(3)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    registry.open(3, 1);
    registry.open(3, 1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("enforces the session cap but allows reopening an existing webContents", () => {
    const registry = new RendererSessionRegistry();
    for (let i = 0; i < MAX_RENDERER_SESSIONS; i++) registry.open(i, 1);
    expect(() => registry.open(1000, 1)).toThrow();
    expect(() => registry.open(0, 1)).not.toThrow();
    registry.close(0);
    expect(() => registry.open(1000, 1)).not.toThrow();
  });
});
