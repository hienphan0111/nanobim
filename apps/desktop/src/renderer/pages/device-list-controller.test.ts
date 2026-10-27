import { describe, expect, it, vi } from "vitest";
import { DeviceListController } from "./device-list-controller.js";

const dev = (id: string, extra: Record<string, unknown> = {}) => ({
  deviceId: id,
  userId: "SECRET-USER",
  tenantId: "t",
  status: "ACTIVE",
  lastSeen: "2026-10-19T01:00:00Z",
  hostname: `PC-${id}`,
  osBuild: "10.0.1",
  agentBuildHash: "a".repeat(64),
  ...extra,
});
const page = (...items: ReturnType<typeof dev>[]) => ({ result: { items, nextCursor: null } });
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

function setup(revoke: unknown = { result: dev("d1", { status: "REVOKED" }) }) {
  const listDevices = vi.fn().mockResolvedValue(page(dev("d1"), dev("d2")));
  const revokeDevice = vi.fn().mockResolvedValue(revoke);
  let n = 0;
  const controller = new DeviceListController({ listDevices, revokeDevice }, () => `intent-${++n}`);
  return { controller, listDevices, revokeDevice };
}

describe("DeviceListController revoke", () => {
  it("never reads or exposes userId on list items", async () => {
    const { controller, listDevices } = setup();
    const readUserId = vi.fn(() => "SECRET-USER");
    const rows = [dev("d1"), dev("d2")];
    for (const row of rows) Object.defineProperty(row, "userId", { enumerable: true, get: readUserId });
    listDevices.mockResolvedValue(page(...rows));
    await controller.load();
    expect(readUserId).not.toHaveBeenCalled();
    const items = controller.getState().list.items;
    expect(items).toHaveLength(2);
    expect(JSON.stringify(items)).not.toContain("SECRET-USER");
    expect(items.every((i) => !("userId" in i))).toBe(true);
  });

  it("requestRevoke confirms, cancel sends nothing", async () => {
    const { controller, revokeDevice } = setup();
    await controller.load();
    controller.requestRevoke("d1");
    expect(controller.getState().revoke.confirming).toBe("d1");
    controller.cancelRevoke();
    expect(controller.getState().revoke.confirming).toBeNull();
    await controller.confirmRevoke();
    expect(revokeDevice).not.toHaveBeenCalled();
  });

  it("confirm sends one request with deviceId and intentId, then reloads", async () => {
    const { controller, revokeDevice, listDevices } = setup();
    await controller.load();
    controller.requestRevoke("d1");
    listDevices.mockResolvedValue(page(dev("d1", { status: "REVOKED" }), dev("d2")));
    await controller.confirmRevoke();
    expect(revokeDevice).toHaveBeenCalledTimes(1);
    expect(revokeDevice).toHaveBeenCalledWith({ path: { deviceId: "d1" } }, { intentId: "intent-1" });
    expect(listDevices).toHaveBeenCalledTimes(2);
    expect(controller.getState().list.items[0]?.status).toBe("REVOKED");
    expect(controller.getState().revoke).toEqual({ confirming: null, pending: null, message: "success" });
  });

  it("ignores a second confirm while pending", async () => {
    const { controller, revokeDevice } = setup();
    const d = deferred();
    revokeDevice.mockReturnValue(d.promise);
    await controller.load();
    controller.requestRevoke("d1");
    const first = controller.confirmRevoke();
    await controller.confirmRevoke();
    expect(revokeDevice).toHaveBeenCalledTimes(1);
    d.resolve({ result: dev("d1", { status: "REVOKED" }) });
    await first;
  });

  it("reuses the intentId on retry after a network error, and uses a new one for another row", async () => {
    const { controller, revokeDevice } = setup();
    await controller.load();
    revokeDevice.mockRejectedValueOnce(new Error("net"));
    controller.requestRevoke("d1");
    await controller.confirmRevoke();
    expect(controller.getState().revoke).toEqual({ confirming: "d1", pending: null, message: "failed" });
    await controller.confirmRevoke();
    expect(revokeDevice.mock.calls.map((c) => c[1])).toEqual([{ intentId: "intent-1" }, { intentId: "intent-1" }]);
    controller.requestRevoke("d2");
    await controller.confirmRevoke();
    expect(revokeDevice.mock.calls[2]?.[1]).toEqual({ intentId: "intent-2" });
  });

  it.each([
    [{ statusCode: 403, error: { code: "FORBIDDEN" } }, "forbidden"],
    [{ statusCode: 404, error: { code: "NOT_FOUND" } }, "notFound"],
    [{ statusCode: 503, error: { code: "UNAVAILABLE" } }, "failed"],
  ])("maps %j to %s and leaves the list unchanged", async (frame, message) => {
    const { controller, listDevices } = setup(frame);
    await controller.load();
    const before = controller.getState().list.items;
    controller.requestRevoke("d1");
    await controller.confirmRevoke();
    expect(controller.getState().revoke.message).toBe(message);
    expect(listDevices).toHaveBeenCalledTimes(1);
    expect(controller.getState().list.items).toBe(before);
  });
});
