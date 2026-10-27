import { InMemoryCredentialVault } from "@mach-bim/desktop-auth";
import {
  DEVICE_CREDENTIAL_KEY,
  DEVICE_CREDENTIAL_META_KEY,
  DEVICE_ID_KEY,
} from "@mach-bim/desktop-auth";
import { describe, expect, it, vi } from "vitest";
import type { DeviceBackend, DeviceCallOutcome } from "./device-backend.js";
import { createDeviceEnrollment } from "./device-enrollment.js";

const USER = "sentinel-user-token";
const STORED = "sentinel-stored-credential";
const NEW_TOKEN = "sentinel-new-credential";
const ID = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-10-26T12:00:00Z");
const H = 3_600_000;

const okOutcome = (deviceId: string, over: Record<string, unknown> = {}): DeviceCallOutcome => ({
  kind: "ok",
  credential: {
    token: NEW_TOKEN,
    device: {},
    metadata: {
      audience: "mach-agent",
      scope: `device:${deviceId}`,
      capabilities: [],
      expiresAt: "2026-11-25T12:00:00Z",
      ...over,
    },
  },
});

function setup(opts: { seed?: { meta?: string; token?: boolean; id?: string } | false } = {}) {
  const vault = new InMemoryCredentialVault();
  const ops: string[] = [];
  const origSet = vault.set.bind(vault);
  vault.set = async (k, v) => {
    ops.push(`vault:${k}`);
    return origSet(k, v);
  };
  const logs: string[] = [];
  const backend = {
    enroll: vi.fn<DeviceBackend["enroll"]>(async (i) => okOutcome((i.body as { deviceId: string }).deviceId)),
    rotate: vi.fn<DeviceBackend["rotate"]>(async (i) => okOutcome(i.deviceId)),
  };
  const handOff = {
    set: vi.fn((_c: unknown) => void ops.push("handoff.set")),
    clear: vi.fn(async (): Promise<"OK" | "FAILED"> => {
      ops.push("handoff.clear");
      return "OK";
    }),
  };
  let now = NOW;
  const osInfo = { host: "host", rel: "10.0" };
  const e = createDeviceEnrollment({
    vault,
    backend,
    getAccessToken: () => USER,
    clock: { now: () => now },
    os: { hostname: () => osInfo.host, release: () => osInfo.rel },
    agentBuildHash: () => "a".repeat(64),
    handOff,
    log: (l) => logs.push(l),
  });
  const seed = async (meta?: unknown, token = true, id = ID) => {
    await origSet(DEVICE_ID_KEY, id);
    if (token) await origSet(DEVICE_CREDENTIAL_KEY, STORED);
    if (meta !== undefined) await origSet(DEVICE_CREDENTIAL_META_KEY, typeof meta === "string" ? meta : JSON.stringify(meta));
    ops.length = 0;
  };
  const freshMeta = (over: Record<string, string> = {}) => ({
    deviceId: ID,
    expiresAt: "2026-11-20T00:00:00Z",
    lastRotatedAt: new Date(NOW - 2 * H).toISOString(),
    ...over,
  });
  return { vault, ops, logs, backend, handOff, e, seed, freshMeta, osInfo, setNow: (n: number) => (now = n) };
}

const keys = async (v: InMemoryCredentialVault) =>
  (await Promise.all([DEVICE_ID_KEY, DEVICE_CREDENTIAL_KEY, DEVICE_CREDENTIAL_META_KEY].map((k) => v.get(k)))).map((x) => x !== undefined);

describe("device enrollment decision", () => {
  it("enrolls without a token", async () => {
    const s = setup();
    await s.seed(s.freshMeta(), false);
    expect((await s.e.check({ agentOnlineSince: NOW })).status).toBe("ENROLLED");
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
  });

  it("enrolls on garbage meta", async () => {
    const s = setup();
    await s.seed("garbage");
    await s.e.check({ agentOnlineSince: NOW });
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
  });

  it("enrolls when meta deviceId differs", async () => {
    const s = setup();
    await s.seed(s.freshMeta({ deviceId: "22222222-2222-4222-8222-222222222222" }));
    await s.e.check({ agentOnlineSince: NOW });
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
  });

  it("rotates after 25h online using the stored credential only", async () => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 26 * H).toISOString() }));
    expect((await s.e.check({ agentOnlineSince: NOW - 25 * H })).status).toBe("ROTATED");
    expect(s.backend.rotate).toHaveBeenCalledWith({ deviceId: ID, deviceCredential: STORED });
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(JSON.stringify(s.backend.rotate.mock.calls)).not.toContain(USER);
  });

  it("hands off the stored token after 1h online with no backend call", async () => {
    const s = setup();
    await s.seed(s.freshMeta());
    expect((await s.e.check({ agentOnlineSince: NOW - H })).status).toBe("HANDED_OFF");
    expect(s.handOff.set).toHaveBeenCalledWith({ deviceId: ID, token: STORED, expiresAt: "2026-11-20T00:00:00Z" });
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(s.backend.rotate).not.toHaveBeenCalled();
  });

  it("enrolls when expiresAt is in the past", async () => {
    const s = setup();
    await s.seed(s.freshMeta({ expiresAt: "2026-10-26T11:00:00Z" }));
    await s.e.check({ agentOnlineSince: NOW });
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
  });
});

describe("enroll body and ok path", () => {
  it("truncates hostname/release and sends empty lanes", async () => {
    const s = setup();
    s.osInfo.host = "h".repeat(300);
    s.osInfo.rel = "r".repeat(200);
    await s.e.check({ agentOnlineSince: undefined });
    const call = s.backend.enroll.mock.calls[0]![0];
    expect(call.accessToken).toBe(USER);
    const body = call.body as Record<string, unknown>;
    expect((body["hostname"] as string).length).toBe(255);
    expect((body["osBuild"] as string).length).toBe(128);
    expect(body["adapterLanes"]).toEqual([]);
    expect(body["agentBuildHash"]).toBe("a".repeat(64));
  });

  it("falls back to unknown for empty hostname/release", async () => {
    const s = setup();
    s.osInfo.host = "";
    s.osInfo.rel = "";
    await s.e.check({ agentOnlineSince: undefined });
    expect(s.backend.enroll.mock.calls[0]![0].body).toMatchObject({ hostname: "unknown", osBuild: "unknown" });
  });

  it("stores token, then meta, then hands off", async () => {
    const s = setup();
    await s.e.check({ agentOnlineSince: undefined });
    expect(s.ops.slice(-3)).toEqual([`vault:${DEVICE_CREDENTIAL_KEY}`, `vault:${DEVICE_CREDENTIAL_META_KEY}`, "handoff.set"]);
    const meta = JSON.parse((await s.vault.get(DEVICE_CREDENTIAL_META_KEY))!);
    expect(meta).toEqual({ deviceId: expect.any(String), expiresAt: "2026-11-25T12:00:00Z", lastRotatedAt: new Date(NOW).toISOString() });
  });

  it("writes nothing and does not hand off on scope mismatch", async () => {
    const s = setup();
    s.backend.enroll.mockResolvedValue(okOutcome("other", { scope: "device:other" }));
    expect((await s.e.check({ agentOnlineSince: undefined })).status).toBe("FAILED");
    expect(await s.vault.get(DEVICE_CREDENTIAL_KEY)).toBeUndefined();
    expect(await s.vault.get(DEVICE_CREDENTIAL_META_KEY)).toBeUndefined();
    expect(s.handOff.set).not.toHaveBeenCalled();
    expect(s.logs).toContain("device.enroll INVALID_CREDENTIAL SCOPE_MISMATCH");
  });
});

describe("error table", () => {
  it("retries a DEVICE_ID_CONFLICT once with a new uuid", async () => {
    const s = setup();
    s.backend.enroll.mockResolvedValueOnce({ kind: "conflict", code: "DEVICE_ID_CONFLICT" });
    expect((await s.e.check({ agentOnlineSince: undefined })).status).toBe("ENROLLED");
    const [a, b] = s.backend.enroll.mock.calls.map((c) => (c[0].body as { deviceId: string }).deviceId);
    expect(a).not.toBe(b);
    expect(await s.vault.get(DEVICE_ID_KEY)).toBe(b);
  });

  it("stops after a second conflict with two calls", async () => {
    const s = setup();
    s.backend.enroll.mockResolvedValue({ kind: "conflict", code: "DEVICE_ID_CONFLICT" });
    expect((await s.e.check({ agentOnlineSince: undefined })).status).toBe("FAILED");
    expect(s.backend.enroll).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("rotate conflict retries enroll once (second conflict: %s)", async (secondConflict) => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 30 * H).toISOString() }));
    s.backend.rotate.mockResolvedValue({ kind: "conflict", code: "DEVICE_ID_CONFLICT" });
    if (secondConflict) s.backend.enroll.mockResolvedValue({ kind: "conflict", code: "DEVICE_ID_CONFLICT" });
    expect((await s.e.check({ agentOnlineSince: NOW - 30 * H })).status).toBe(secondConflict ? "FAILED" : "ENROLLED");
    expect(s.backend.rotate).toHaveBeenCalledTimes(1);
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
    const newId = (s.backend.enroll.mock.calls[0]![0].body as { deviceId: string }).deviceId;
    expect(newId).not.toBe(ID);
    expect(await s.vault.get(DEVICE_ID_KEY)).toBe(newId);
  });

  it.each(["vault", "handoff"])("revocation still blocks checks when %s cleanup fails", async (failure) => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 30 * H).toISOString() }));
    s.backend.rotate.mockResolvedValue({ kind: "conflict", code: "DEVICE_REVOKED" });
    if (failure === "vault") vi.spyOn(s.vault, "delete").mockRejectedValue(new Error("delete failed"));
    else s.handOff.clear.mockImplementation(() => { throw new Error("clear failed"); });
    await expect(s.e.check({ agentOnlineSince: NOW - 30 * H })).rejects.toThrow();
    expect(s.handOff.clear).toHaveBeenCalledTimes(1);
    expect(await s.e.check({ agentOnlineSince: NOW })).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(s.backend.rotate).toHaveBeenCalledTimes(1);
  });

  it("DEVICE_REVOKED clears everything, blocks checks until resetSession", async () => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 30 * H).toISOString() }));
    s.backend.rotate.mockResolvedValue({ kind: "conflict", code: "DEVICE_REVOKED" });
    expect((await s.e.check({ agentOnlineSince: NOW - 30 * H })).status).toBe("REVOKED");
    expect(await keys(s.vault)).toEqual([false, false, false]);
    expect(s.handOff.clear).toHaveBeenCalledTimes(1);
    s.backend.rotate.mockClear();
    expect((await s.e.check({ agentOnlineSince: NOW })).status).toBe("SKIPPED");
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(s.backend.rotate).not.toHaveBeenCalled();
    s.e.resetSession();
    await s.e.check({ agentOnlineSince: NOW });
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
    expect((s.backend.enroll.mock.calls[0]![0].body as { deviceId: string }).deviceId).not.toBe(ID);
  });

  it("revokeLocal with no check in flight cleans up at once and blocks checks until resetSession", async () => {
    const s = setup();
    await s.seed(s.freshMeta());
    await expect(s.e.revokeLocal()).resolves.toBe("OK");
    expect(await keys(s.vault)).toEqual([false, false, false]);
    expect(s.handOff.clear).toHaveBeenCalledOnce();
    expect(await s.e.check({ agentOnlineSince: NOW })).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(s.backend.rotate).not.toHaveBeenCalled();
    s.e.resetSession();
    await s.e.check({ agentOnlineSince: NOW });
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
  });

  it("revokeLocal reports CLEANUP_FAILED but still clears the agent", async () => {
    const s = setup();
    await s.seed(s.freshMeta());
    s.vault.delete = async () => {
      throw new Error("boom");
    };
    await expect(s.e.revokeLocal()).resolves.toBe("CLEANUP_FAILED");
    expect(s.handOff.clear).toHaveBeenCalledOnce();
    s.handOff.clear.mockResolvedValueOnce("FAILED");
    await expect(s.e.revokeLocal()).resolves.toBe("CLEANUP_FAILED");
  });

  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  };
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it.each(["rotate", "enroll"] as const)("a held %s response released after revokeLocal writes nothing", async (kind) => {
    const s = setup();
    if (kind === "rotate") await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 26 * H).toISOString() }));
    else await s.seed(s.freshMeta(), false);
    const held = deferred<DeviceCallOutcome>();
    s.backend[kind].mockImplementationOnce(() => held.promise);
    const check = s.e.check({ agentOnlineSince: NOW - 25 * H });
    await flush();
    expect(s.backend[kind]).toHaveBeenCalledOnce();
    s.ops.length = 0;
    let revoked = false;
    const revoke = s.e.revokeLocal().then((r) => ((revoked = true), r));
    await flush();
    expect(revoked).toBe(false);
    held.resolve(okOutcome(ID));
    expect(await check).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    await expect(revoke).resolves.toBe("OK");
    expect(s.ops).toEqual(["handoff.clear"]);
    expect(await keys(s.vault)).toEqual([false, false, false]);
    expect(s.handOff.set).not.toHaveBeenCalled();
  });

  it("a held meta read before hand-off does not hand off after revokeLocal", async () => {
    const s = setup();
    await s.seed(s.freshMeta());
    const held = deferred<void>();
    const origGet = s.vault.get.bind(s.vault);
    s.vault.get = async (k) => {
      const v = await origGet(k);
      if (k === DEVICE_CREDENTIAL_META_KEY) await held.promise;
      return v;
    };
    const check = s.e.check({ agentOnlineSince: NOW });
    await flush();
    const revoke = s.e.revokeLocal();
    held.resolve();
    expect(await check).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    await revoke;
    expect(s.handOff.set).not.toHaveBeenCalled();
  });

  const holdFirstDelete = (s: ReturnType<typeof setup>) => {
    const held = deferred<void>();
    const origDelete = s.vault.delete.bind(s.vault);
    let first = true;
    s.vault.delete = async (k) => {
      s.ops.push(`delete:${k}`);
      if (first) {
        first = false;
        await held.promise;
      }
      return origDelete(k);
    };
    return held;
  };

  it("an explicit sign-in during pending cleanup enrolls a new device id only after the cleanup", async () => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 26 * H).toISOString() }));
    const heldRotate = deferred<DeviceCallOutcome>();
    s.backend.rotate.mockImplementationOnce(() => heldRotate.promise);
    const oldCheck = s.e.check({ agentOnlineSince: NOW - 25 * H });
    await flush();
    const heldDelete = holdFirstDelete(s);
    const revoke = s.e.revokeLocal();
    heldRotate.resolve(okOutcome(ID));
    expect(await oldCheck).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    await flush();
    s.e.resetSession();
    s.ops.length = 0;
    const newCheck = s.e.check({ agentOnlineSince: NOW });
    await flush();
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(s.backend.rotate).toHaveBeenCalledOnce();
    heldDelete.resolve();
    await expect(revoke).resolves.toBe("OK");
    expect(await newCheck).toEqual({ status: "ENROLLED" });
    expect(s.backend.enroll).toHaveBeenCalledOnce();
    const sent = (s.backend.enroll.mock.calls[0]![0].body as { deviceId: string }).deviceId;
    expect(sent).not.toBe(ID);
    expect(await s.vault.get(DEVICE_ID_KEY)).toBe(sent);
    expect(await keys(s.vault)).toEqual([true, true, true]);
    expect(s.ops.indexOf("handoff.clear")).toBeLessThan(s.ops.indexOf("handoff.set"));
    expect(s.logs.some((l) => l.includes("DEVICE_REVOKED"))).toBe(false);
  });

  it("a check during pending cleanup without sign-in is skipped after it and calls no backend", async () => {
    const s = setup();
    await s.seed(s.freshMeta());
    const heldDelete = holdFirstDelete(s);
    const revoke = s.e.revokeLocal();
    const check = s.e.check({ agentOnlineSince: NOW });
    await flush();
    heldDelete.resolve();
    await revoke;
    expect(await check).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(s.backend.rotate).not.toHaveBeenCalled();
    expect(s.handOff.set).not.toHaveBeenCalled();
  });

  it("overlapping revokeLocal calls run their cleanups in order with no check between", async () => {
    const s = setup();
    await s.seed(s.freshMeta());
    const heldDelete = holdFirstDelete(s);
    const first = s.e.revokeLocal();
    const second = s.e.revokeLocal();
    const check = s.e.check({ agentOnlineSince: NOW });
    await flush();
    expect(s.handOff.clear).not.toHaveBeenCalled();
    heldDelete.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(["OK", "OK"]);
    expect(s.handOff.clear).toHaveBeenCalledTimes(2);
    expect(await check).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    expect(s.backend.enroll).not.toHaveBeenCalled();
  });

  it("a check queued between overlapping revokes does not deadlock either cleanup", async () => {
    const s = setup();
    await s.seed(s.freshMeta());
    const heldDelete = holdFirstDelete(s);
    const first = s.e.revokeLocal();
    const check = s.e.check({ agentOnlineSince: NOW });
    const second = s.e.revokeLocal();
    let secondSettled = false;
    void second.then(() => { secondSettled = true; });
    heldDelete.resolve();
    await expect(first).resolves.toBe("OK");
    // All ports are released; drain promise jobs without waiting for a test timeout.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(secondSettled).toBe(true);
    await expect(second).resolves.toBe("OK");
    expect(s.handOff.clear).toHaveBeenCalledTimes(2);
    expect(await check).toEqual({ status: "SKIPPED", reason: "REVOKED_THIS_SESSION" });
    expect(s.backend.enroll).not.toHaveBeenCalled();
    expect(s.backend.rotate).not.toHaveBeenCalled();
    expect(await keys(s.vault)).toEqual([false, false, false]);
  });

  it.each<[string, DeviceCallOutcome]>([
    ["401", { kind: "unauthorized" }],
    ["DEVICE_EXPIRED", { kind: "conflict", code: "DEVICE_EXPIRED" }],
  ])("rotate %s clears credential and enrolls in the same check", async (_n, outcome) => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 30 * H).toISOString() }));
    s.backend.rotate.mockResolvedValue(outcome);
    s.backend.enroll.mockImplementation(async () => {
      expect(await s.vault.get(DEVICE_CREDENTIAL_KEY)).toBeUndefined();
      expect(await s.vault.get(DEVICE_CREDENTIAL_META_KEY)).toBeUndefined();
      expect(await s.vault.get(DEVICE_ID_KEY)).toBe(ID);
      return okOutcome(ID);
    });
    expect((await s.e.check({ agentOnlineSince: NOW - 30 * H })).status).toBe("ENROLLED");
    expect(s.backend.enroll.mock.calls[0]![0]).toMatchObject({ accessToken: USER, body: { deviceId: ID } });
  });

  it("DEVICE_REVOKED from the follow-up enroll revokes", async () => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 30 * H).toISOString() }));
    s.backend.rotate.mockResolvedValue({ kind: "unauthorized" });
    s.backend.enroll.mockResolvedValue({ kind: "conflict", code: "DEVICE_REVOKED" });
    expect((await s.e.check({ agentOnlineSince: NOW - 30 * H })).status).toBe("REVOKED");
    expect(await keys(s.vault)).toEqual([false, false, false]);
  });

  it("transient leaves the vault alone and does not retry", async () => {
    const s = setup();
    await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 30 * H).toISOString() }));
    const before = await keys(s.vault);
    s.backend.rotate.mockResolvedValue({ kind: "transient" });
    expect((await s.e.check({ agentOnlineSince: NOW - 30 * H })).status).toBe("RETRY_LATER");
    expect(await keys(s.vault)).toEqual(before);
    expect(s.backend.rotate).toHaveBeenCalledTimes(1);
    expect(s.handOff.set).not.toHaveBeenCalled();
    expect(s.ops).toEqual([]);
  });

  it("other logs the code only", async () => {
    const s = setup();
    s.backend.enroll.mockResolvedValue({ kind: "other", status: 403, code: "FORBIDDEN" });
    expect((await s.e.check({ agentOnlineSince: undefined })).status).toBe("FAILED");
    expect(s.logs).toEqual(["device.enroll FAILED FORBIDDEN"]);
    expect(await keys(s.vault)).toEqual([true, false, false]);
  });
});

describe("single flight and secrecy", () => {
  it.each(["backend", "vault", "handoff"])("does not expose secrets from %s exceptions", async (failure) => {
    const s = setup();
    const error = new Error(`${USER} ${STORED} ${NEW_TOKEN}`);
    if (failure === "backend") s.backend.enroll.mockRejectedValue(error);
    if (failure === "vault") vi.spyOn(s.vault, "set").mockRejectedValue(error);
    if (failure === "handoff") s.handOff.set.mockImplementation(() => { throw error; });
    await expect(s.e.check({ agentOnlineSince: undefined })).rejects.toEqual(new Error("Device enrollment check failed"));
    expect(s.logs.join("\n")).not.toContain(USER);
  });

  it.each(["enroll", "rotate"] as const)("does not log arbitrary backend text from %s error codes", async (op) => {
    const s = setup();
    if (op === "rotate") await s.seed(s.freshMeta({ lastRotatedAt: new Date(NOW - 30 * H).toISOString() }));
    s.backend[op].mockResolvedValue({ kind: "other", status: 400, code: `bad request: ${USER} ${STORED} ${NEW_TOKEN}\n` });
    expect((await s.e.check({ agentOnlineSince: NOW - 30 * H })).status).toBe("FAILED");
    expect(s.logs).toEqual([`device.${op} FAILED UNKNOWN`]);
  });

  it("shares one in-flight check", async () => {
    const s = setup();
    const first = s.e.check({ agentOnlineSince: undefined });
    const second = s.e.check({ agentOnlineSince: undefined });
    expect(first).toBe(second);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
    await s.e.check({ agentOnlineSince: undefined });
    expect(s.backend.enroll).toHaveBeenCalledTimes(1);
  });

  it("never logs a token", async () => {
    const s = setup();
    s.backend.enroll.mockResolvedValueOnce(okOutcome("x", { scope: "device:x" }));
    await s.e.check({ agentOnlineSince: undefined });
    s.backend.enroll.mockResolvedValue({ kind: "other", status: 500, code: "X" });
    await s.e.check({ agentOnlineSince: undefined });
    const text = s.logs.join("\n");
    for (const t of [USER, STORED, NEW_TOKEN]) expect(text).not.toContain(t);
  });
});
