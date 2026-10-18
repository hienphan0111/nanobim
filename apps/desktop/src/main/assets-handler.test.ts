import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION, FileHandleRegistry } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import { createAssetsPickHandler } from "./assets-handler.js";
import type { PickedFileStats } from "./assets-handler.js";
import type { IpcMainInvokeEvent } from "electron";
import { createBridgeHandler } from "./bridge-handler.js";
import { createAppDispatcher } from "./dispatcher.js";
import { createSessionIssuer } from "./session.js";

const cmd = (session = "s1"): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "r",
  rendererSessionId: session,
  method: "assets.pick",
  timeoutMs: 1000,
  payload: { projectId: "11111111-1111-4111-8111-111111111111", purpose: "DOCUMENT" },
});
const file = (size = 1234): PickedFileStats => ({ size, isFile: () => true, isSymbolicLink: () => false });
const picking = (p: string) => vi.fn().mockResolvedValue({ canceled: false, filePaths: [p] });

function setup(path: string, stats: PickedFileStats = file()) {
  const registry = new FileHandleRegistry();
  const register = vi.spyOn(registry, "register");
  const showOpenDialog = picking(path);
  const handler = createAssetsPickHandler({
    showOpenDialog,
    lstat: vi.fn().mockResolvedValue(stats),
    registry,
    getWindow: () => undefined,
  });
  return { handler, register, showOpenDialog, registry };
}

describe("assets.pick handler", () => {
  it("registers the pick and returns no path", async () => {
    const { handler, registry } = setup("C:\\docs\\plan.pdf");
    const res = await handler(cmd());
    expect(res).toMatchObject({
      ok: true,
      result: { cancelled: false, file: { name: "plan.pdf", mimeType: "application/pdf", sizeBytes: 1234 } },
    });
    const handleId = (res as { result: { file: { handleId: string } } }).result.file.handleId;
    expect(handleId).toMatch(/^[0-9a-f-]{36}$/);
    expect(registry.resolve(handleId, "s1")).toBe("C:\\docs\\plan.pdf");
    expect(() => registry.resolve(handleId, "s2")).toThrow();
    expect(JSON.stringify(res)).not.toMatch(/C:|docs|\\/);
  });

  it("maps unknown extensions to octet-stream", async () => {
    const { handler } = setup("/tmp/model.xyz");
    expect(await handler(cmd())).toMatchObject({ result: { file: { mimeType: "application/octet-stream" } } });
  });

  it("returns cancelled and registers nothing on cancel", async () => {
    const { handler, register, showOpenDialog } = setup("x");
    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await handler(cmd())).toEqual({ ok: true, statusCode: 200, result: { cancelled: true, file: null } });
    expect(register).not.toHaveBeenCalled();
  });

  it("rejects UNC paths, directories and symlinks", async () => {
    const cases: [string, PickedFileStats][] = [
      ["\\\\server\\share\\a.pdf", file()],
      ["//server/share/a.pdf", file()],
      ["C:\\docs", { size: 0, isFile: () => false, isSymbolicLink: () => false }],
      ["C:\\docs\\link.pdf", { size: 1, isFile: () => true, isSymbolicLink: () => true }],
    ];
    for (const [path, stats] of cases) {
      const { handler, register } = setup(path, stats);
      expect(await handler(cmd())).toEqual({ ok: true, statusCode: 200, result: { cancelled: true, file: null } });
      expect(register).not.toHaveBeenCalled();
    }
  });

  it("truncates long names to at most 200 chars", async () => {
    const { handler } = setup(`C:\\docs\\${"a".repeat(300)}.pdf`);
    const res = (await handler(cmd())) as { result: { file: { name: string } } };
    expect(res.result.file.name.length).toBeLessThanOrEqual(200);
  });

  it("limits a session to one open dialog", async () => {
    const { handler, showOpenDialog } = setup("C:\\a.pdf");
    let release!: (v: { canceled: boolean; filePaths: string[] }) => void;
    showOpenDialog.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const first = handler(cmd());
    expect(await handler(cmd())).toMatchObject({ ok: false, error: { code: "IPC_LIMIT_EXCEEDED" } });
    release({ canceled: true, filePaths: [] });
    await first;
    expect(showOpenDialog).toHaveBeenCalledTimes(1);
  });
});

describe("assets.pick gating", () => {
  it("stays CAPABILITY_NOT_ENABLED when signed out or P2 is off", async () => {
    const SESSION = "00000000-0000-4000-8000-000000000101";
    const mainFrame = { frameTreeNodeId: 11, url: "app://mach-bim/index.html" };
    for (const phases of [undefined, new Set<never>()]) {
      const issuer = createSessionIssuer(() => SESSION);
      issuer.reserve();
      issuer.registry.open(7, mainFrame.frameTreeNodeId);
      const showOpenDialog = picking("a");
      const dispatcher = createAppDispatcher(phases, {
        assets: { showOpenDialog, lstat: vi.fn(), registry: new FileHandleRegistry(), getWindow: () => undefined },
      });
      const handler = createBridgeHandler(issuer.registry, dispatcher);
      const event = { sender: { id: 7, mainFrame }, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
      const res = await handler(event, {
        ...cmd(),
        requestId: "00000000-0000-4000-8000-000000000102",
        rendererSessionId: SESSION,
      });
      expect(res).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
      expect(showOpenDialog).not.toHaveBeenCalled();
    }
  });
});
