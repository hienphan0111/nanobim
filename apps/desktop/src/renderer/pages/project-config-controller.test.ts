import { describe, expect, it, vi } from "vitest";
import { ProjectConfigController, type ProjectConfigApi } from "./project-config-controller.js";
import { projectSettingsMessages as msg } from "./project-settings-messages.js";

const P = "p1";
const version = (over: Record<string, unknown> = {}) => ({
  id: "v1", projectId: P, sequence: 1, effectiveHash: "h".repeat(64), state: "APPROVED",
  values: [
    { key: "rounding.length.decimals", value: 2, origin: "TENANT_DEFAULT" },
    { key: "rounding.area.decimals", value: 3, origin: "PROJECT_OVERRIDE" },
    { key: "rounding.volume.decimals", value: 3, origin: "TENANT_DEFAULT" },
    { key: "rounding.mode", value: "HALF_UP", origin: "TENANT_DEFAULT" },
    { key: "future.key", value: "x", origin: "TENANT_DEFAULT" },
  ],
  ...over,
});
const okGet = (result: unknown = version(), etag = 'W/"e1"') => ({ ok: true, statusCode: 200, result, etag });
const fail = (statusCode: number, code: string, extra: Record<string, unknown> = {}) => ({
  ok: false, statusCode, error: { code, message: `raw ${code}`, retryable: false, ...extra },
});
const deferred = () => {
  let resolve!: (v: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

async function setup(over: { get?: unknown; publish?: unknown; canSubmit?: () => boolean } = {}) {
  const api = {
    shared: {
      getConfigVersion: vi.fn().mockResolvedValue(over.get ?? okGet()),
      publishProjectConfig: vi.fn().mockResolvedValue(over.publish ?? { ok: true, statusCode: 201, result: version({ id: "v2", sequence: 2 }), etag: 'W/"e2"' }),
    },
  };
  let n = 0;
  const c = new ProjectConfigController(api as unknown as ProjectConfigApi, P, {
    newIntentId: () => `intent-${++n}`,
    ...(over.canSubmit ? { canSubmit: over.canSubmit } : {}),
  });
  await c.load();
  return { api, c };
}
const ready = async (over: Parameters<typeof setup>[0] = {}) => {
  const s = await setup(over);
  s.c.setValue("rounding.length.decimals", 4);
  s.c.setReason(" lý do ");
  return s;
};

describe("ProjectConfigController", () => {
  it("load stores the version and etag; unknown keys are exposed read-only", async () => {
    const { api, c } = await setup();
    expect(api.shared.getConfigVersion).toHaveBeenCalledWith({ path: { projectId: P } });
    expect(c.getState()).toMatchObject({ status: "ready", etag: 'W/"e1"' });
    expect(c.getState().version?.id).toBe("v1");
    expect(c.getState().unknown).toEqual([{ key: "future.key", value: "x", origin: "TENANT_DEFAULT" }]);
  });

  it("a load error exposes a message and no version", async () => {
    const { c } = await setup({ get: fail(500, "INTERNAL") });
    expect(c.getState()).toMatchObject({ status: "error", version: null, message: msg.loadFailed });
  });

  it("a successful load retry clears the previous load error", async () => {
    const { api, c } = await setup({ get: fail(403, "FORBIDDEN") });
    expect(c.getState().message).toBe(msg.forbidden);
    api.shared.getConfigVersion.mockResolvedValueOnce(okGet());
    await c.load();
    expect(c.getState()).toMatchObject({ status: "ready", message: null, retryable: false });
  });

  it("blocks publishing until an in-flight reload has supplied the current version", async () => {
    const d = deferred();
    const { api, c } = await ready();
    api.shared.getConfigVersion.mockReturnValueOnce(d.promise);
    const loading = c.load();
    expect(c.getState().canPublish).toBe(false);
    await c.publish();
    expect(api.shared.publishProjectConfig).not.toHaveBeenCalled();
    d.resolve(okGet(version({ id: "v3" }), 'W/"e3"'));
    await loading;
    expect(c.getState().canPublish).toBe(true);
    await c.publish();
    expect(api.shared.publishProjectConfig.mock.calls[0]![0]).toMatchObject({
      header: { "If-Match": 'W/"e3"' }, body: { baseVersionId: "v3" },
    });
  });

  it("does not start a competing load while a publish is in flight", async () => {
    const d = deferred();
    const { api, c } = await ready();
    api.shared.publishProjectConfig.mockReturnValueOnce(d.promise);
    const publishing = c.publish();
    await c.load();
    expect(api.shared.getConfigVersion).toHaveBeenCalledTimes(1);
    d.resolve({ ok: true, statusCode: 201, result: version({ id: "v2" }), etag: 'W/"e2"' });
    await publishing;
    expect(c.getState()).toMatchObject({ status: "ready", version: { id: "v2" }, etag: 'W/"e2"' });
  });

  it("publishes only changed known keys with null for dùng mặc định", async () => {
    const { api, c } = await ready();
    c.setValue("rounding.mode", "HALF_UP"); // same as loaded: no change
    c.useDefault("rounding.area.decimals");
    c.useDefault("rounding.volume.decimals"); // already default: no change
    c.setValue("future.key", "y"); // unknown: ignored
    await c.publish();
    expect(api.shared.publishProjectConfig).toHaveBeenCalledWith(
      {
        path: { projectId: P },
        header: { "If-Match": 'W/"e1"' },
        body: {
          baseVersionId: "v1",
          values: [{ key: "rounding.length.decimals", value: 4 }, { key: "rounding.area.decimals", value: null }],
          reason: "lý do",
        },
      },
      { intentId: "intent-1" },
    );
  });

  it("resetting an override to default sends null even when values are equal", async () => {
    const { api, c } = await setup();
    c.useDefault("rounding.area.decimals");
    c.setReason("r");
    await c.publish();
    expect(api.shared.publishProjectConfig.mock.calls[0]![0].body.values).toEqual([{ key: "rounding.area.decimals", value: null }]);
  });

  it("201 becomes the loaded state and clears the draft and reason", async () => {
    const { c } = await ready();
    await c.publish();
    expect(c.getState()).toMatchObject({ etag: 'W/"e2"', draft: {}, reason: "", saving: false, canPublish: false });
    expect(c.getState().version?.id).toBe("v2");
  });

  it("reuses the intent on a 5xx retry and renews it after an edit", async () => {
    const { api, c } = await ready({ publish: fail(503, "INTERNAL") });
    await c.publish();
    expect(c.getState()).toMatchObject({ message: msg.retryable, retryable: true });
    await c.publish();
    c.setReason("khác");
    await c.publish();
    c.setValue("rounding.length.decimals", 5);
    await c.publish();
    const ids = api.shared.publishProjectConfig.mock.calls.map((x) => x[1].intentId);
    expect(ids).toEqual(["intent-1", "intent-1", "intent-2", "intent-3"]);
  });

  it("a thrown transport failure is retryable under the same intent", async () => {
    const { api, c } = await ready();
    api.shared.publishProjectConfig.mockRejectedValueOnce(new Error("x"));
    await c.publish();
    expect(c.getState()).toMatchObject({ message: msg.retryable, retryable: true });
    await c.publish();
    expect(api.shared.publishProjectConfig.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1"]);
  });

  it("offline error frames are retryable", async () => {
    const { c } = await ready({ publish: fail(0, "OFFLINE", { retryable: true }) });
    await c.publish();
    expect(c.getState()).toMatchObject({ message: msg.retryable, retryable: true });
  });

  it("sends no Idempotency-Key header", async () => {
    const { api, c } = await ready();
    await c.publish();
    expect(Object.keys(api.shared.publishProjectConfig.mock.calls[0]![0].header)).toEqual(["If-Match"]);
  });

  it.each([[7], [-1], [2.5], ["3"]])("rejects %s for a decimals key", async (bad) => {
    const { c } = await setup();
    c.setValue("rounding.length.decimals", bad);
    c.setReason("r");
    expect(c.getState().fieldErrors["rounding.length.decimals"]).toBe(msg.invalidInteger);
    expect(c.getState().canPublish).toBe(false);
  });

  it("rejects HALF_DOWN for the mode", async () => {
    const { c } = await setup();
    c.setValue("rounding.mode", "HALF_DOWN");
    c.setReason("r");
    expect(c.getState().fieldErrors["rounding.mode"]).toBe(msg.invalidMode);
    expect(c.getState().canPublish).toBe(false);
  });

  it("accepts the boundary values 0, 6 and HALF_EVEN", async () => {
    const { c } = await setup();
    c.setValue("rounding.length.decimals", 0);
    c.setValue("rounding.volume.decimals", 6);
    c.setValue("rounding.mode", "HALF_EVEN");
    c.setReason("r");
    expect(c.getState().canPublish).toBe(true);
  });

  it("requires a reason of 1-2000 characters after trim", async () => {
    const { c } = await setup();
    c.setValue("rounding.length.decimals", 4);
    for (const [text, ok] of [["", false], ["   ", false], ["a", true], [` ${"a".repeat(2000)} `, true], ["a".repeat(2001), false]] as const) {
      c.setReason(text);
      expect(c.getState().canPublish).toBe(ok);
    }
  });

  it("canPublish is false when nothing changed or offline", async () => {
    const { c } = await setup();
    c.setReason("r");
    expect(c.getState().canPublish).toBe(false);
    c.setValue("rounding.length.decimals", 2);
    expect(c.getState().canPublish).toBe(false);
    let online = false;
    const off = await setup({ canSubmit: () => online });
    off.c.setValue("rounding.length.decimals", 4);
    off.c.setReason("r");
    expect(off.c.getState().canPublish).toBe(false);
    online = true;
    expect(off.c.getState().canPublish).toBe(true);
    const onlineState = off.c.getState();
    expect(off.c.getState()).toBe(onlineState);
    online = false;
    expect(off.c.getState().canPublish).toBe(false);
    await off.c.publish();
    expect(off.api.shared.publishProjectConfig).not.toHaveBeenCalled();
  });

  it("a double publish while saving sends one request and canPublish is false", async () => {
    const d = deferred();
    const { api, c } = await ready();
    api.shared.publishProjectConfig.mockReturnValueOnce(d.promise);
    const first = c.publish();
    const second = c.publish();
    expect(c.getState()).toMatchObject({ saving: true, canPublish: false });
    d.resolve({ ok: true, statusCode: 201, result: version({ id: "v2" }), etag: 'W/"e2"' });
    await Promise.all([first, second]);
    expect(api.shared.publishProjectConfig).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["stale 409", fail(409, "PRECONDITION_FAILED_STALE")],
    ["base mismatch", fail(409, "CONFIG_BASE_MISMATCH")],
    ["428", fail(428, "PRECONDITION_REQUIRED")],
  ])("%s reloads and keeps the draft", async (_n, frame) => {
    const { api, c } = await ready({ publish: frame });
    api.shared.getConfigVersion.mockResolvedValueOnce(okGet(version({ id: "v3", sequence: 3 }), 'W/"e3"'));
    await c.publish();
    expect(api.shared.getConfigVersion).toHaveBeenCalledTimes(2);
    expect(c.getState()).toMatchObject({ message: msg.stale, etag: 'W/"e3"', saving: false, draft: { "rounding.length.decimals": 4 }, reason: " lý do " });
    expect(c.getState().version?.id).toBe("v3");
    expect(c.getState().canPublish).toBe(true);
  });

  it("after a stale reload a drafted value equal to the new effective value drops out", async () => {
    const { api, c } = await ready({ publish: fail(409, "PRECONDITION_FAILED_STALE") });
    const newer = version({ id: "v3" });
    newer.values[0] = { key: "rounding.length.decimals", value: 4, origin: "PROJECT_OVERRIDE" };
    api.shared.getConfigVersion.mockResolvedValueOnce(okGet(newer, 'W/"e3"'));
    await c.publish();
    expect(c.getState().changedKeys).toEqual([]);
    expect(c.getState().canPublish).toBe(false);
  });

  it("CONFIG_UNCHANGED shows không có thay đổi", async () => {
    const { c } = await ready({ publish: fail(409, "CONFIG_UNCHANGED") });
    await c.publish();
    expect(c.getState().message).toBe("không có thay đổi");
  });

  it("PROJECT_ARCHIVED sets the archived flag and disables publishing", async () => {
    const { c } = await ready({ publish: fail(409, "PROJECT_ARCHIVED") });
    await c.publish();
    expect(c.getState()).toMatchObject({ message: "dự án đã lưu trữ", archived: true, canPublish: false });
  });

  it("403 shows the permission message", async () => {
    const { c } = await ready({ publish: fail(403, "FORBIDDEN") });
    await c.publish();
    expect(c.getState().message).toBe("cần quyền quản lý dự án");
  });

  it("422 maps /values/1/value to the key sent second and others to a general error", async () => {
    const { c } = await setup({
      publish: fail(422, "VALIDATION_FAILED", {
        fieldErrors: [{ path: "/values/1/value", code: "x" }, { path: "/reason", code: "y" }],
      }),
    });
    c.setValue("rounding.length.decimals", 4);
    c.setValue("rounding.mode", "HALF_EVEN");
    c.setReason("r");
    await c.publish();
    expect(c.getState().fieldErrors).toEqual({ "rounding.mode": msg.invalidValue });
    expect(c.getState().message).toBe(msg.validationFailed);
  });

  it("a 422 with only mapped pointers has no general error", async () => {
    const { c } = await setup({ publish: fail(422, "VALIDATION_FAILED", { fieldErrors: [{ path: "/values/0/value", code: "x" }] }) });
    c.setValue("rounding.mode", "HALF_EVEN");
    c.setReason("r");
    await c.publish();
    expect(c.getState().fieldErrors).toEqual({ "rounding.mode": msg.invalidValue });
    expect(c.getState().message).toBeNull();
  });

  it("a response after dispose does not change state", async () => {
    const d = deferred();
    const { api, c } = await ready();
    api.shared.publishProjectConfig.mockReturnValueOnce(d.promise);
    const p = c.publish();
    const before = c.getState();
    c.dispose();
    d.resolve({ ok: true, statusCode: 201, result: version({ id: "v2" }), etag: 'W/"e2"' });
    await p;
    expect(c.getState()).toBe(before);
  });

  it("a late load after dispose is ignored", async () => {
    const d = deferred();
    const api = { shared: { getConfigVersion: vi.fn().mockReturnValue(d.promise), publishProjectConfig: vi.fn() } };
    const c = new ProjectConfigController(api as unknown as ProjectConfigApi, P);
    const p = c.load();
    c.dispose();
    d.resolve(okGet());
    await p;
    expect(c.getState().version).toBeNull();
  });

  it("ignores a loaded or published version for another project", async () => {
    const other = await setup({ get: okGet(version({ projectId: "p2" })) });
    expect(other.c.getState()).toMatchObject({ status: "error", version: null, etag: null, message: msg.loadFailed, canPublish: false });
    const { c } = await ready({ publish: { ok: true, statusCode: 201, result: version({ id: "v9", projectId: "p2" }), etag: 'W/"e9"' } });
    await c.publish();
    expect(c.getState()).toMatchObject({ etag: 'W/"e1"', saving: false });
    expect(c.getState().version?.id).toBe("v1");
    expect(c.getState().draft).toEqual({ "rounding.length.decimals": 4 });
  });

  it("a foreign project during stale reload releases loading and preserves edits for a load retry", async () => {
    const { api, c } = await ready({ publish: fail(409, "CONFIG_BASE_MISMATCH") });
    api.shared.getConfigVersion.mockResolvedValueOnce(okGet(version({ projectId: "p2" }), 'W/"foreign"'));
    await c.publish();
    expect(c.getState()).toMatchObject({
      status: "error", version: null, etag: null, saving: false, canPublish: false,
      message: msg.loadFailed, draft: { "rounding.length.decimals": 4 }, reason: " lý do ",
    });
    await c.publish();
    expect(api.shared.publishProjectConfig).toHaveBeenCalledTimes(1);
    api.shared.getConfigVersion.mockResolvedValueOnce(okGet(version({ id: "v3" }), 'W/"e3"'));
    await c.load();
    expect(c.getState()).toMatchObject({ status: "ready", message: null, canPublish: true, etag: 'W/"e3"' });
  });

  it.each([okGet(), fail(403, "FORBIDDEN")])("discards an older load result after a newer load completes", async (olderFrame) => {
    const { api, c } = await ready();
    const older = deferred();
    api.shared.getConfigVersion.mockReturnValueOnce(older.promise);
    const loading = c.load();
    api.shared.getConfigVersion.mockResolvedValueOnce(okGet(version({ id: "v3" }), 'W/"e3"'));
    await c.load();
    const current = c.getState();
    older.resolve(olderFrame);
    await loading;
    expect(c.getState()).toBe(current);
    expect(c.getState()).toMatchObject({ status: "ready", version: { id: "v3" }, etag: 'W/"e3"', canPublish: true });
  });
});
