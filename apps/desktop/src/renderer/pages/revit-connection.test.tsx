// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentProjectStore } from "../current-project.js";
import { ExpectedAdapterHashStore } from "../expected-adapter-hash.js";
import { formatInZone } from "../format-time.js";
import { fakeEvents } from "../project-events.test-helpers.js";
import { ProjectDocumentsPage } from "./project-documents.js";
import { RevitConnectionSection } from "./revit-connection.js";
import type { RevitContext } from "./revit-connection-controller.js";

const H = "a".repeat(64);
const G = "c".repeat(64);
const AGENT = "b".repeat(64);
const ctx = (over: Record<string, unknown> = {}) => ({
  result: {
    contractVersion: "2.1", deviceId: "d", state: "READY", contexts: [], capabilities: [],
    checkedAt: "2026-11-02T10:00:00Z", workerBuildHash: AGENT, expectedAdapterBuildHash: H,
    adapterBuildHash: H, adapterContractVersion: "2.1", processId: 42, ...over,
  },
});
const err = (statusCode: number, code: string) => ({ statusCode, error: { code, message: "x" } });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const status = () => container.querySelector('[role="status"]')!.textContent ?? "";
const btn = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

async function mount(opts: {
  handshake?: ReturnType<typeof vi.fn>;
  context?: ReturnType<typeof vi.fn>;
  hash?: string;
  agentState?: "READY" | "OFFLINE";
  store?: ExpectedAdapterHashStore;
  projectId?: string;
  onContexts?: (c: RevitContext[]) => void;
} = {}) {
  const localHandshake = opts.handshake ?? vi.fn(async () => ctx());
  const localContext = opts.context ?? vi.fn(async () => ctx());
  const store = opts.store ?? new ExpectedAdapterHashStore();
  if (opts.hash) store.setDraft(opts.hash);
  const api = { localHandshake, localContext } as never;
  await act(async () => {
    root.render(
      <StrictMode>
        <RevitConnectionSection
          api={api}
          bootstrap={{ agentState: opts.agentState ?? "READY", agentBuildHash: AGENT }}
          projectId={opts.projectId ?? "p1"}
          timezone="Asia/Ho_Chi_Minh"
          store={store}
          onContexts={opts.onContexts}
        />
      </StrictMode>,
    );
  });
  await flush();
  return { localHandshake, localContext, store };
}

describe("RevitConnectionSection", () => {
  it.each([
    ["READY", "Revit đã kết nối (PID 42)."],
    ["NO_REVIT", "Chưa có Revit nào kết nối. Mở Revit có cài add-in NanoBIM."],
    ["RESTART_REVIT_REQUIRED", "Add-in đang chạy khác bản mong đợi. Đóng Revit, cài lại add-in rồi mở lại."],
    ["UNSUPPORTED", "Phiên bản Revit này chưa được hỗ trợ."],
    ["BUSY", "Revit đang bận."],
  ])("renders %s", async (state, text) => {
    await mount({ hash: H, handshake: vi.fn(async () => ctx({ state })) });
    expect(status()).toContain(text);
  });

  describe("matched models line", () => {
    const contexts = [1, 2].map((i) => ({
      bindingId: `SENTINEL-BINDING-${i}`, sessionId: "s", documentKey: `SENTINEL-DOC-${i}`, epoch: 1, revitBuild: "2025",
    }));
    const show = (over: Record<string, unknown>) => mount({ hash: H, handshake: vi.fn(async () => ctx(over)) });

    it("READY with 2 contexts shows the count and no key-like value", async () => {
      await show({ contexts });
      expect(status()).toContain("Đang khớp 2 model của dự án.");
      expect(container.innerHTML).not.toContain("SENTINEL");
    });

    it("READY with 0 contexts shows the no-match line", async () => {
      await show({});
      expect(status()).toContain("Chưa có model nào của dự án đang mở.");
    });

    it("NO_REVIT with 0 contexts shows neither line", async () => {
      await show({ state: "NO_REVIT" });
      expect(status()).not.toContain("model");
    });

    it("RESTART_REVIT_REQUIRED with 1 context shows both messages", async () => {
      await show({ state: "RESTART_REVIT_REQUIRED", contexts: contexts.slice(0, 1) });
      expect(status()).toContain("Đang khớp 1 model của dự án.");
      expect(status()).toContain("Add-in đang chạy khác bản mong đợi.");
    });
  });

  it("renders null processId as an em dash", async () => {
    await mount({ hash: H, handshake: vi.fn(async () => ctx({ processId: null })) });
    expect(status()).toContain("PID —");
  });

  it("agent not ready names the state and disables recheck without calls", async () => {
    const { localHandshake } = await mount({ hash: H, agentState: "OFFLINE" });
    expect(status()).toContain("Dịch vụ cục bộ chưa sẵn sàng (OFFLINE).");
    expect(btn("Kiểm tra lại")!.disabled).toBe(true);
    expect(localHandshake).not.toHaveBeenCalled();
  });

  it("empty or invalid hash: needs-hash text, disabled recheck, zero calls, inline validation", async () => {
    const { localHandshake, store } = await mount();
    expect(status()).toContain("Nhập hash add-in mong đợi");
    expect(btn("Kiểm tra lại")!.disabled).toBe(true);
    await act(async () => store.setDraft("xyz"));
    expect(container.textContent).toContain("Hash phải gồm đúng 64 ký tự hex.");
    expect(localHandshake).not.toHaveBeenCalled();
  });

  it("typing a valid hash starts a handshake", async () => {
    const { localHandshake } = await mount();
    const input = container.querySelector<HTMLInputElement>("#revit-expected-hash")!;
    expect(input.labels?.[0]?.textContent).toBe("Hash add-in mong đợi (dev)");
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, H);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(localHandshake).toHaveBeenCalledTimes(1);
  });

  it("use-hash button fills field and re-handshakes; absent otherwise", async () => {
    const handshake = vi.fn(async () => ctx({ state: "RESTART_REVIT_REQUIRED", adapterBuildHash: G }));
    const { store } = await mount({ hash: H, handshake });
    await act(async () => btn("Dùng hash add-in đang kết nối (dev)")!.click());
    await flush();
    expect(store.getState().hash).toBe(G);
    expect(container.querySelector<HTMLInputElement>("#revit-expected-hash")!.value).toBe(G);
    expect(handshake).toHaveBeenCalledTimes(2);
  });

  it("use-hash button absent when hash null or state differs", async () => {
    await mount({ hash: H, handshake: vi.fn(async () => ctx({ state: "RESTART_REVIT_REQUIRED", adapterBuildHash: null })) });
    expect(btn("Dùng hash add-in đang kết nối (dev)")).toBeUndefined();
    expect(status()).toContain("—");
  });

  it("use-hash button absent for READY", async () => {
    await mount({ hash: H });
    expect(btn("Dùng hash add-in đang kết nối (dev)")).toBeUndefined();
  });

  it("recheck makes a new localHandshake call", async () => {
    const { localHandshake } = await mount({ hash: H });
    const before = localHandshake.mock.calls.length;
    await act(async () => btn("Kiểm tra lại")!.click());
    await flush();
    expect(localHandshake.mock.calls.length).toBe(before + 1);
  });

  it("status text changes CHECKING → READY → stale after 45s; hash and time formatted", async () => {
    vi.setSystemTime(new Date("2026-11-02T10:00:00Z"));
    let resolve!: (v: unknown) => void;
    const handshake = vi.fn(() => new Promise((r) => (resolve = r)));
    const context = vi.fn(async () => { throw new Error("down"); });
    await mount({ hash: H, handshake, context });
    expect(status()).toContain("Đang kiểm tra");
    await act(async () => resolve(ctx()));
    await flush();
    expect(status()).toContain("Revit đã kết nối (PID 42).");
    expect(status()).not.toContain("(cũ");
    const dd = container.querySelector("dd[title]")!;
    expect(dd.textContent).toBe("a".repeat(12));
    expect(dd.getAttribute("title")).toBe(H);
    const when = formatInZone("2026-11-02T10:00:00Z", "Asia/Ho_Chi_Minh");
    expect(status()).toContain(when);
    await flush(46_000);
    expect(status()).toContain(`(cũ, lần kiểm tra cuối ${when})`);
  });

  it("DEVICE_NOT_ENROLLED links to settings; other error kinds render inline without alert/confirm", async () => {
    const alert = vi.fn();
    const confirm = vi.fn();
    vi.stubGlobal("alert", alert);
    vi.stubGlobal("confirm", confirm);
    await mount({ hash: H, handshake: vi.fn(async () => err(409, "DEVICE_NOT_ENROLLED")) });
    expect(status()).toContain("Máy này chưa được đăng ký.");
    expect(container.querySelector('a[href="#/app-settings"]')).not.toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount({ hash: H, handshake: vi.fn(async () => err(503, "AGENT_UNAVAILABLE")) });
    expect(status()).toContain("Không liên lạc được");
    expect(alert).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    [400, "BAD_REQUEST", "Yêu cầu kiểm tra kết nối không hợp lệ."],
    [409, "AGENT_BUILD_HASH_MISMATCH", "Bản dịch vụ cục bộ không khớp. Khởi động lại ứng dụng."],
    [403, "CAPABILITY_NOT_ENABLED", "Đăng nhập để kiểm tra kết nối Revit."],
    [409, "SOMETHING_ELSE", "Không thể kiểm tra kết nối Revit. Vui lòng thử lại."],
  ])("error %i %s renders its catalog message inline", async (statusCode, code, text) => {
    const alert = vi.fn();
    vi.stubGlobal("alert", alert);
    await mount({ hash: H, handshake: vi.fn(async () => err(statusCode, code)) });
    expect(status()).toContain(text);
    expect(container.querySelector('a[href="#/app-settings"]')).toBeNull();
    expect(alert).not.toHaveBeenCalled();
  });

  it("first committed status already reflects the input, not a placeholder state", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    const store = new ExpectedAdapterHashStore();
    store.setDraft(H);
    flushSync(() => {
      root.render(
        <RevitConnectionSection
          api={{ localHandshake: vi.fn(() => new Promise(() => undefined)), localContext: vi.fn() } as never}
          bootstrap={{ agentState: "READY", agentBuildHash: AGENT }}
          projectId="p1"
          timezone="UTC"
          store={store}
        />,
      );
    });
    expect(status()).toContain("Đang kiểm tra kết nối Revit…");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });

  it("accessible names for input and buttons", async () => {
    await mount({ hash: H });
    expect(container.querySelector("label[for=revit-expected-hash]")).not.toBeNull();
    expect(btn("Kiểm tra lại")).toBeDefined();
  });

  it("a throwing localStorage does not break rendering", async () => {
    vi.stubGlobal("localStorage", undefined);
    Object.defineProperty(window, "localStorage", { configurable: true, get: () => { throw new Error("denied"); } });
    const localHandshake = vi.fn(async () => ctx());
    await act(async () => {
      root.render(
        <RevitConnectionSection
          api={{ localHandshake, localContext: vi.fn() } as never}
          bootstrap={{ agentState: "READY", agentBuildHash: AGENT }}
          projectId="p1"
          timezone="UTC"
        />,
      );
    });
    expect(status()).toContain("Nhập hash");
    delete (window as unknown as Record<string, unknown>).localStorage;
  });
});

describe("RevitConnectionSection storage", () => {
  it("localStorage methods that throw do not break rendering or checking", async () => {
    const throwing = {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
      removeItem: () => { throw new Error("denied"); },
    };
    vi.stubGlobal("localStorage", throwing);
    const localHandshake = vi.fn(async () => ctx());
    await act(async () => {
      root.render(
        <RevitConnectionSection
          api={{ localHandshake, localContext: vi.fn(async () => ctx()) } as never}
          bootstrap={{ agentState: "READY", agentBuildHash: AGENT }}
          projectId="p1"
          timezone="UTC"
        />,
      );
    });
    expect(status()).toContain("Nhập hash");
    const input = container.querySelector<HTMLInputElement>("#revit-expected-hash")!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, H);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    expect(localHandshake).toHaveBeenCalledTimes(1);
    expect(status()).toContain("Revit đã kết nối (PID 42).");
  });
});

describe("RevitConnectionSection onContexts", () => {
  const contexts = [1, 2].map((i) => ({
    bindingId: `b${i}`, sessionId: "s", documentKey: `d${i}`, epoch: 1, revitBuild: "2025",
  }));

  it("passes the contexts as returned, then [] when the next poll errors", async () => {
    const calls: RevitContext[][] = [];
    const context = vi.fn(async () => ctx({ contexts }));
    await mount({ hash: H, context, onContexts: (c) => calls.push(c) });
    await flush(15_000);
    expect(calls).toEqual([[], contexts]);
    expect(calls[1]).toBe(contexts);
    context.mockResolvedValue(err(409, "DEVICE_NOT_ENROLLED") as never);
    await flush(15_000);
    expect(calls).toEqual([[], contexts, []]);
  });

  it("clears contexts on a project prop change and ignores the old project's pending poll", async () => {
    const calls: RevitContext[][] = [];
    const onContexts = (c: RevitContext[]) => { calls.push(c); };
    let resolveOld!: (value: ReturnType<typeof ctx>) => void;
    const pending = new Promise<ReturnType<typeof ctx>>((resolve) => { resolveOld = resolve; });
    const context = vi.fn(() => pending);
    const nextContexts = contexts.slice(0, 1);
    const handshake = vi.fn(async () => ctx({ contexts }));
    const { store } = await mount({ hash: H, handshake, context, onContexts });
    await flush(15_000);
    expect(context).toHaveBeenCalledTimes(1);
    calls.length = 0;
    handshake.mockResolvedValue(ctx({ contexts: nextContexts }));
    await mount({ store, handshake, context, onContexts, projectId: "p2" });
    expect(calls).toEqual([[], nextContexts]);
    expect(calls[1]).toBe(nextContexts);
    await act(async () => { resolveOld(ctx({ contexts })); });
    await flush();
    expect(calls).toEqual([[], nextContexts]);
  });

  it("makes the same number of localContext calls with and without the prop", async () => {
    const run = async (withProp: boolean) => {
      const context = vi.fn(async () => ctx({ contexts }));
      await mount({ hash: H, context, onContexts: withProp ? () => undefined : undefined });
      await flush(30_000);
      const n = context.mock.calls.length;
      expect(n).toBe(2);
      await act(async () => root.unmount());
      root = createRoot(container);
      return n;
    };
    expect(await run(true)).toBe(await run(false));
  });
});

describe("ProjectDocumentsPage mount", () => {
  it("shows SIGNED_OUT and makes no call when local methods are not enabled", async () => {
    const project = new CurrentProjectStore();
    project.select({ projectId: "p1", code: "c", name: "n", timezone: "UTC" });
    const localHandshake = vi.fn();
    const list = vi.fn().mockResolvedValue({ result: { items: [], nextCursor: null } });
    const api = { local: { localHandshake, localContext: vi.fn() }, assets: {}, shared: { listDocuments: list, listModels: list, listReferences: list } } as never;
    const events = fakeEvents();
    await act(async () => {
      root.render(<ProjectDocumentsPage api={api} events={events} project={project} bootstrap={{ enabledMethods: [] }} />);
    });
    expect(status()).toContain("Đăng nhập để kiểm tra kết nối Revit.");
    expect(localHandshake).not.toHaveBeenCalled();
  });
});
