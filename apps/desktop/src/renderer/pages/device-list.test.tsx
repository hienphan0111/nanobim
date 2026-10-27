// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceListController, type DeviceListApi } from "./device-list-controller.js";
import type { OfflineDecision } from "../network-status.js";
import { DeviceListPage } from "./device-list.js";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const dev = (id: string, extra: Record<string, unknown> = {}) => ({
  deviceId: id,
  userId: "USER-SENTINEL",
  tenantId: "t",
  status: "ACTIVE",
  lastSeen: "2026-10-19T01:00:00Z",
  hostname: "PC-1",
  osBuild: "10.0.1",
  agentBuildHash: "abcdef0123456789".repeat(4),
  ...extra,
});

const revokeStub = vi.fn();
async function mount(
  listDevices: DeviceListApi["listDevices"],
  revokeDevice: DeviceListApi["revokeDevice"] = revokeStub,
  offlineDecision?: OfflineDecision,
) {
  await act(async () => {
    root.render(
      <StrictMode>
        <DeviceListPage api={{ shared: { listDevices, revokeDevice } }} offlineDecision={offlineDecision} />
      </StrictMode>,
    );
  });
}
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);

describe("DeviceListPage", () => {
  it("disposes the active controller on unmount and discards its pending response", async () => {
    const dispose = vi.spyOn(DeviceListController.prototype, "dispose");
    let resolve!: (v: unknown) => void;
    const listDevices = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    await mount(listDevices);
    expect(container.textContent).toContain("Đang tải");
    expect(container.textContent).not.toContain("Chưa có thiết bị nào.");
    dispose.mockClear();
    await act(async () => root.render(null));
    expect(dispose).toHaveBeenCalledTimes(1);
    const controller = dispose.mock.contexts[0]!;
    if (!(controller instanceof DeviceListController)) throw new Error("Missing disposed controller");
    const state = controller.getState();
    await act(async () => resolve({ result: { items: [dev("late")], nextCursor: null } }));
    expect(controller.getState()).toBe(state);
  });

  it.each(["FORBIDDEN", "ACCESS_DENIED", "403"])("shows permission denial for %s", async (code) => {
    await mount(vi.fn().mockResolvedValue({ error: { code } }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Bạn không có quyền truy cập danh sách thiết bị.");
    expect(container.textContent).not.toContain("Chưa có thiết bị nào.");
  });

  it("shows a generic error without rendering server text", async () => {
    await mount(vi.fn().mockResolvedValue({ error: { code: "INTERNAL", message: "PRIVATE-SERVER-TEXT" } }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Không thể tải danh sách thiết bị.");
    expect(container.textContent).not.toContain("PRIVATE-SERVER-TEXT");
  });

  it("reloads after an invalid cursor and shows the empty state", async () => {
    const listDevices = vi.fn().mockResolvedValue({ result: { items: [dev("first")], nextCursor: "invalid-cursor" } });
    await mount(listDevices);
    listDevices.mockResolvedValue({ error: { code: "INVALID_CURSOR" } });
    await act(async () => button("Tải thêm")?.click());
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect(button("Tải lại")).toBeDefined();
    listDevices.mockResolvedValue({ result: { items: [], nextCursor: null } });
    await act(async () => button("Tải lại")?.click());
    expect(listDevices.mock.calls.at(-1)?.[0]).toEqual({ query: { limit: 50 } });
    expect(container.textContent).toContain("Chưa có thiết bị nào.");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("sends limit 50, filters by status, and paginates with the verbatim cursor", async () => {
    const listDevices = vi.fn().mockResolvedValue({ result: { items: [dev("d1")], nextCursor: "c=/1" } });
    await mount(listDevices);
    expect(listDevices.mock.calls[0]?.[0]).toEqual({ query: { limit: 50 } });
    await act(async () => button("Tải thêm")?.click());
    expect(listDevices.mock.calls.at(-1)?.[0]).toEqual({ query: { limit: 50, cursor: "c=/1" } });
    listDevices.mockResolvedValue({ result: { items: [dev("d9", { status: "REVOKED" })], nextCursor: null } });
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = "REVOKED";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(listDevices.mock.calls.at(-1)?.[0]).toEqual({ query: { limit: 50, status: "REVOKED" } });
    expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
    expect(container.textContent).toContain("REVOKED");
    expect(container.textContent).toContain("không thể khôi phục");
  });

  it("discards a stale page from an older filter", async () => {
    let resolveOld!: (v: unknown) => void;
    const listDevices = vi.fn().mockResolvedValue({ result: { items: [dev("first")], nextCursor: "old-cursor" } });
    await mount(listDevices);
    // Start the stale request after StrictMode's initial effect replay has finished.
    listDevices.mockReturnValueOnce(new Promise((r) => (resolveOld = r)));
    await act(async () => button("Tải thêm")?.click());
    expect(listDevices.mock.calls.at(-1)?.[0]).toEqual({ query: { limit: 50, cursor: "old-cursor" } });
    listDevices.mockResolvedValue({ result: { items: [dev("new", { hostname: "NEW", status: "EXPIRED" })], nextCursor: "new-cursor" } });
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = "EXPIRED";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(listDevices.mock.calls.at(-1)?.[0]).toEqual({ query: { limit: 50, status: "EXPIRED" } });
    await act(async () => resolveOld({ result: { items: [dev("old", { hostname: "OLD" })], nextCursor: "stale-cursor" } }));
    expect(container.textContent).toContain("NEW");
    expect(container.textContent).not.toContain("OLD");
    await act(async () => button("Tải thêm")?.click());
    expect(listDevices.mock.calls.at(-1)?.[0]).toEqual({ query: { limit: 50, status: "EXPIRED", cursor: "new-cursor" } });
  });

  it("renders devices sharing a hostname, truncates the hash, and hides unexpected fields", async () => {
    const listDevices = vi.fn().mockResolvedValue({
      result: {
        items: [dev("d1", { credential: "SECRET-CRED", apiToken: "TOK-123" }), dev("d2")],
        nextCursor: null,
      },
    });
    await mount(listDevices);
    expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(container.textContent).toContain("abcdef012345");
    expect(container.textContent).not.toContain("abcdef0123456");
    expect(container.textContent).not.toContain("SECRET-CRED");
    expect(container.textContent).not.toContain("TOK-123");
  });

  describe("revoke", () => {
    const rows = [dev("a", { hostname: "ACT" }), dev("e", { hostname: "EXP", status: "EXPIRED" }), dev("r", { hostname: "REV", status: "REVOKED" })];
    const buttons = (name: string) => [...container.querySelectorAll("button")].filter((b) => b.textContent === name);

    it("shows the action on ACTIVE and EXPIRED rows only and never renders userId", async () => {
      await mount(vi.fn().mockResolvedValue({ result: { items: rows, nextCursor: null } }));
      expect(buttons("Thu hồi")).toHaveLength(2);
      expect(container.textContent).not.toContain("USER-SENTINEL");
    });

    it("confirms inline, cancel sends nothing, confirm sends one request and reloads", async () => {
      const listDevices = vi.fn().mockResolvedValue({ result: { items: rows, nextCursor: null } });
      const revokeDevice = vi.fn().mockResolvedValue({ result: dev("a", { status: "REVOKED" }) });
      await mount(listDevices, revokeDevice);
      await act(async () => buttons("Thu hồi")[0]?.click());
      expect(container.textContent).toContain("Thu hồi thiết bị ACT? Thao tác này không thể hoàn tác.");
      await act(async () => button("Hủy")?.click());
      expect(revokeDevice).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Thao tác này không thể hoàn tác.");
      await act(async () => buttons("Thu hồi")[0]?.click());
      listDevices.mockResolvedValue({ result: { items: [{ ...rows[0], status: "REVOKED" }, rows[1], rows[2]], nextCursor: null } });
      await act(async () => button("Xác nhận thu hồi")?.click());
      expect(revokeDevice).toHaveBeenCalledTimes(1);
      expect(revokeDevice.mock.calls[0]?.[0]).toEqual({ path: { deviceId: "a" } });
      expect(typeof revokeDevice.mock.calls[0]?.[1]?.intentId).toBe("string");
      expect(buttons("Thu hồi")).toHaveLength(1);
      expect(container.textContent).toContain("Đã thu hồi thiết bị.");
    });

    it.each([
      [{ statusCode: 403, error: { code: "FORBIDDEN" } }, "Bạn không có quyền thu hồi thiết bị này."],
      [{ statusCode: 404, error: { code: "NOT_FOUND" } }, "Thiết bị không còn tồn tại."],
      [{ statusCode: 500, error: { code: "INTERNAL", message: "RAW-TEXT" } }, "Không thể thu hồi thiết bị. Vui lòng thử lại."],
    ])("shows the typed message for %j", async (frame, text) => {
      const listDevices = vi.fn().mockResolvedValue({ result: { items: rows, nextCursor: null } });
      await mount(listDevices, vi.fn().mockResolvedValue(frame));
      await act(async () => buttons("Thu hồi")[0]?.click());
      await act(async () => button("Xác nhận thu hồi")?.click());
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(text);
      expect(container.textContent).not.toContain("RAW-TEXT");
      expect(listDevices).toHaveBeenCalledTimes(2); // StrictMode mount replay only
      expect(container.querySelectorAll("tbody tr")).toHaveLength(3);
    });

    it("gates offline before sending", async () => {
      const revokeDevice = vi.fn();
      const decision: OfflineDecision = () => ({ allowed: false });
      await mount(vi.fn().mockResolvedValue({ result: { items: rows, nextCursor: null } }), revokeDevice, decision);
      await act(async () => buttons("Thu hồi")[0]?.click());
      expect(container.textContent).toContain("Không thể thu hồi thiết bị khi đang ngoại tuyến.");
      expect(button("Xác nhận thu hồi")?.disabled).toBe(true);
      await act(async () => button("Xác nhận thu hồi")?.click());
      expect(revokeDevice).not.toHaveBeenCalled();
    });
  });
});
