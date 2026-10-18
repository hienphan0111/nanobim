import { describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import { BRIDGE_LIMITS, BRIDGE_VERSION } from "@mach-bim/bridge-core";
import { createEventCancelHandler } from "./events.js";
import { createSessionIssuer } from "./session.js";

const SESSION = "00000000-0000-4000-8000-000000000101";
const SUB = "00000000-0000-4000-8000-000000000201";
const mainFrame = { frameTreeNodeId: 11, url: "app://mach-bim/index.html" };

function setup() {
  const issuer = createSessionIssuer(() => SESSION);
  issuer.reserve();
  issuer.registry.open(7, mainFrame.frameTreeNodeId);
  const source = { cancel: vi.fn() };
  const handler = createEventCancelHandler(issuer.registry, source);
  const event = (frame: { frameTreeNodeId: number; url: string } | null = mainFrame) =>
    ({ sender: { id: 7, mainFrame }, senderFrame: frame }) as unknown as IpcMainInvokeEvent;
  return { handler, source, event };
}
const request = (over: Record<string, unknown> = {}) => ({
  bridgeVersion: BRIDGE_VERSION,
  rendererSessionId: SESSION,
  subscriptionId: SUB,
  ...over,
});

describe("event cancel handler", () => {
  it("cancels for the bound main frame", async () => {
    const { handler, source, event } = setup();
    expect(await handler(event(), request())).toBeNull();
    expect(source.cancel).toHaveBeenCalledWith(SESSION, SUB);
  });

  it.each([
    ["wrong bridgeVersion", () => ({ req: request({ bridgeVersion: 999 }) })],
    ["non-UUID subscriptionId", () => ({ req: request({ subscriptionId: "nope" }) })],
    ["oversized payload", () => ({ req: request({ pad: "x".repeat(BRIDGE_LIMITS.maxFrameBytes) }) })],
    ["non-bound frame", () => ({ frame: { frameTreeNodeId: 99, url: "app://mach-bim/index.html" }, req: request() })],
    ["wrong session id", () => ({ req: request({ rendererSessionId: "x" }) })],
    ["missing frame", () => ({ frame: null, req: request() })],
  ])("drops %s without calling the source", async (_name, make) => {
    const { handler, source, event } = setup();
    const { frame, req } = make() as { frame?: { frameTreeNodeId: number; url: string } | null; req: unknown };
    expect(await handler(event(frame === undefined ? mainFrame : frame), req)).toBeNull();
    expect(source.cancel).not.toHaveBeenCalled();
  });

  it.each([
    ["foreign origin", 7, { ...mainFrame, url: "https://example.invalid/" }],
    ["non-bound main frame", 7, { ...mainFrame, frameTreeNodeId: 99 }],
    ["non-bound webContents", 99, mainFrame],
  ])("drops a %s independently of the main-frame identity check", async (_name, id, frame) => {
    const { handler, source } = setup();
    const event = { sender: { id, mainFrame: frame }, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    expect(await handler(event, request())).toBeNull();
    expect(source.cancel).not.toHaveBeenCalled();
  });
});
