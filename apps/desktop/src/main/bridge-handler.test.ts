import { describe, expect, it } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import { validate } from "@mach-bim/contracts";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import { createBridgeHandler } from "./bridge-handler.js";
import { createAppDispatcher } from "./dispatcher.js";
import { createSessionIssuer } from "./session.js";

const SESSION = "00000000-0000-4000-8000-000000000101";
const REQUEST = "00000000-0000-4000-8000-000000000102";
const mainFrame = { frameTreeNodeId: 11, url: "app://mach-bim/index.html" };

function setup() {
  const issuer = createSessionIssuer(() => SESSION);
  issuer.reserve();
  issuer.registry.open(7, mainFrame.frameTreeNodeId);
  const handler = createBridgeHandler(issuer.registry, createAppDispatcher());
  const event = (senderFrame: { frameTreeNodeId: number; url: string } | null, id = 7) =>
    ({ sender: { id, mainFrame }, senderFrame }) as unknown as IpcMainInvokeEvent;
  return { handler, event };
}

const envelope = (over: Record<string, unknown> = {}) => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: REQUEST,
  rendererSessionId: SESSION,
  method: "desktop.bootstrap",
  timeoutMs: 1000,
  payload: {},
  ...over,
});

describe("bridge handler", () => {
  it("answers a valid desktop.bootstrap with a contract-valid success frame", async () => {
    const { handler, event } = setup();
    const frame = await handler(event(mainFrame), envelope());
    expect(validate("desktop-result", frame).ok).toBe(true);
    expect(frame).toMatchObject({ requestId: REQUEST, result: { rendererSessionId: SESSION, authState: "SIGNED_OUT" } });
    expect(frame).toMatchObject({ result: { enabledMethods: expect.arrayContaining(["desktop.bootstrap"]) } });
  });

  it("returns IPC_SESSION_MISMATCH for a wrong session id", async () => {
    const { handler, event } = setup();
    const frame = await handler(event(mainFrame), envelope({ rendererSessionId: "00000000-0000-4000-8000-0000000000ff" }));
    expect(validate("desktop-result", frame).ok).toBe(true);
    expect(frame).toMatchObject({ error: { code: "IPC_SESSION_MISMATCH" } });
  });

  it("maps any other method to CAPABILITY_NOT_ENABLED", async () => {
    const { handler, event } = setup();
    const frame = await handler(event(mainFrame), envelope({ method: "drafts.get" }));
    expect(frame).toMatchObject({ error: { code: "CAPABILITY_NOT_ENABLED" } });
  });

  it("drops frames from a sender that is not the bound main frame", async () => {
    const { handler, event } = setup();
    expect(await handler(event({ frameTreeNodeId: 12, url: "app://mach-bim/index.html" }), envelope())).toBeNull();
    expect(await handler(event(null), envelope())).toBeNull();
    expect(await handler(event(mainFrame, 99), envelope())).toBeNull();
  });

  it("drops the bound main frame after navigation to a foreign origin", async () => {
    const { handler } = setup();
    const frame = { ...mainFrame, url: "https://example.invalid/" };
    const event = { sender: { id: 7, mainFrame: frame }, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    expect(await handler(event, envelope())).toBeNull();
  });
});

describe("configured phases", () => {
  it("returns CAPABILITY_NOT_ENABLED for bootstrap with empty enabledPhases", async () => {
    const issuer = createSessionIssuer(() => SESSION);
    issuer.reserve();
    issuer.registry.open(7, mainFrame.frameTreeNodeId);
    const handler = createBridgeHandler(issuer.registry, createAppDispatcher(new Set()));
    const event = { sender: { id: 7, mainFrame }, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
    expect(await handler(event, envelope())).toMatchObject({ error: { code: "CAPABILITY_NOT_ENABLED" } });
  });

  it("advertises only methods with a registered handler", async () => {
    const { handler, event } = setup();
    const frame = (await handler(event(mainFrame), envelope())) as { result: { enabledMethods: string[] } };
    expect(frame.result.enabledMethods).toEqual(["desktop.bootstrap", "links.openExternal"]);
  });
});
