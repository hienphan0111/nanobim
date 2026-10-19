// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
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
  vi.unstubAllGlobals();
});

const dev = (id: string, extra: Record<string, unknown> = {}) => ({
  deviceId: id,
  userId: "u",
  tenantId: "t",
  status: "ACTIVE",
  lastSeen: "2026-10-19T01:00:00Z",
  hostname: "PC-1",
  osBuild: "10.0.1",
  agentBuildHash: "abcdef0123456789".repeat(4),
  ...extra,
});

async function mount(listDevices: ReturnType<typeof vi.fn>) {
  await act(async () => {
    root.render(
      <StrictMode>
        <DeviceListPage api={{ shared: { listDevices } } as never} bootstrap={{} as never} project={new CurrentProjectStore()} />
      </StrictMode>,
    );
  });
}
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);

describe("DeviceListPage", () => {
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
    const listDevices = vi
      .fn()
      .mockReturnValueOnce(new Promise((r) => (resolveOld = r)))
      .mockResolvedValue({ result: { items: [dev("new", { hostname: "NEW" })], nextCursor: null } });
    await mount(listDevices);
    const select = container.querySelector("select")!;
    await act(async () => {
      select.value = "EXPIRED";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => resolveOld({ result: { items: [dev("old", { hostname: "OLD" })], nextCursor: null } }));
    expect(container.textContent).toContain("NEW");
    expect(container.textContent).not.toContain("OLD");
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
});
