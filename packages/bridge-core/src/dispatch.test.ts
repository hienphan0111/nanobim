import { describe, expect, it, vi } from "vitest";
import { validate } from "@mach-bim/contracts";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { RELEASE_PHASES } from "./capabilities.js";
import type { CapabilityPolicy } from "./capabilities.js";
import { BridgeHandlerError, createDispatcher } from "./dispatch.js";
import type { BridgeHandler } from "./dispatch.js";
import type { FrameContext } from "./envelope.js";
import { InMemoryIntentStore } from "./idempotency.js";
import type { IntentStore } from "./idempotency.js";
import { BRIDGE_LIMITS, InFlightTracker } from "./limits.js";
import type { DeadlineClock } from "./limits.js";

const SESSION = "00000000-0000-4000-8000-000000000101";
const ID = "00000000-0000-4000-8000-0000000000aa";
const ctx: FrameContext = {
  expectedSessionId: SESSION,
  sender: { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" },
  boundWebContentsId: 3,
  boundFrameId: 1,
};
const policy = (over: Partial<CapabilityPolicy> = {}): CapabilityPolicy => ({
  enabledPhases: new Set(RELEASE_PHASES),
  authState: "SIGNED_IN",
  userCapabilities: new Set(),
  ...over,
});
const issue = {
  id: ID,
  projectId: ID,
  revision: 1, code: "ISS-1", allowedActions: [], attachmentRevisionIds: [],
  status: "OPEN",
  title: "Issue fixture",
  assigneeId: ID,
  source: { kind: "MODEL", snapshotId: ID, bindingId: ID },
  createdAt: "2026-10-14T10:00:00Z",
};
const getIssue = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    bridgeVersion: 1,
    requestId: "00000000-0000-4000-8000-000000000102",
    rendererSessionId: SESSION,
    method: "shared.getIssue",
    timeoutMs: 1000,
    payload: { path: { projectId: ID, issueId: ID } },
    ...over,
  });
const transition = (over: Record<string, unknown> = {}, body: Record<string, unknown> = {}) =>
  getIssue({
    method: "shared.transitionIssue",
    intentId: "00000000-0000-4000-8000-0000000000bb",
    payload: {
      path: { projectId: ID, issueId: ID },
      header: { "If-Match": '"1"' },
      body: { action: "START", note: "n", evidenceRevisionIds: [], ...body },
    },
    ...over,
  });
const ok: BridgeHandler = async () => ({ ok: true, statusCode: 200, result: issue });

function setup(opts: { handlers?: Partial<Record<BridgeMethod, BridgeHandler>>; policy?: CapabilityPolicy | (() => CapabilityPolicy); store?: IntentStore; max?: number; clock?: DeadlineClock; actorId?: string | (() => string | undefined) } = {}) {
  const store = opts.store ?? new InMemoryIntentStore();
  const inFlight = new InFlightTracker(opts.max);
  const claim = vi.spyOn(store, "claim");
  const dispatcher = createDispatcher({
    policy: opts.policy ?? policy(),
    intentStore: store,
    inFlight,
    clock: opts.clock ?? { setTimeout: () => 0, clearTimeout: () => undefined },
    actorId: opts.actorId ?? "actor-1",
    handlers: opts.handlers ?? {},
  });
  return { dispatcher, inFlight, claim };
}

describe("dispatch", () => {
  it("routes a valid read to its handler and returns a desktop-result frame", async () => {
    const handler = vi.fn(ok);
    const { dispatcher } = setup({ handlers: { "shared.getIssue": handler } });
    const res = await dispatcher.dispatch(getIssue(), ctx);
    expect(handler).toHaveBeenCalledOnce();
    expect(res).toMatchObject({ ok: true, statusCode: 200 });
    expect(validate("desktop-result", res)).toEqual({ ok: true });
  });

  it("copies a handler etag into a schema-valid success frame, including 202", async () => {
    const job = { jobId: ID, state: "QUEUED", progress: 0, correlationId: ID };
    const handler: BridgeHandler = async () => ({ ok: true, statusCode: 202, result: job, etag: '"v8"' });
    const { dispatcher } = setup({ handlers: { "shared.cancelJob": handler, "shared.getIssue": async () => ({ ok: true, statusCode: 200, result: issue, etag: '"v7"' }) } });
    const cancel = await dispatcher.dispatch(
      getIssue({
        method: "shared.cancelJob",
        intentId: "00000000-0000-4000-8000-0000000000bb",
        payload: { path: { projectId: ID, jobId: ID }, header: { "If-Match": '"v7"' }, body: { reason: "stop" } },
      }),
      ctx,
    );
    expect(cancel).toMatchObject({ ok: true, statusCode: 202, etag: '"v8"' });
    expect(validate("desktop-result", cancel)).toEqual({ ok: true });
    const read = await dispatcher.dispatch(getIssue(), ctx);
    expect(read).toMatchObject({ etag: '"v7"' });
    expect(validate("desktop-result", read)).toEqual({ ok: true });
  });

  it("omits etag when the handler returns none", async () => {
    const { dispatcher } = setup({ handlers: { "shared.getIssue": ok } });
    expect(await dispatcher.dispatch(getIssue(), ctx)).not.toHaveProperty("etag");
  });

  it("rejects an empty etag and an etag on desktop-native frames", async () => {
    const base = { bridgeVersion: 1, requestId: ID, rendererSessionId: SESSION, ok: true };
    const shared = { ...base, method: "shared.getIssue", statusCode: 200, result: issue };
    expect(validate("desktop-result", { ...shared, etag: "" }).ok).toBe(false);
    expect(validate("desktop-result", { ...shared, etag: '"v7"' })).toEqual({ ok: true });
    const bootstrap = {
      bridgeVersion: 1,
      specVersion: "2.2",
      rendererSessionId: SESSION,
      authState: "SIGNED_OUT",
      userId: null,
      agentState: "OFFLINE",
      agentBuildHash: null,
      enabledMethods: ["desktop.bootstrap", "auth.signIn"],
    };
    const native = { ...base, method: "desktop.bootstrap", statusCode: 200, result: bootstrap };
    expect(validate("desktop-result", native)).toEqual({ ok: true });
    expect(validate("desktop-result", { ...native, etag: '"v7"' }).ok).toBe(false);
  });

  it("returns null only for dropped frames", async () => {
    const { dispatcher } = setup();
    expect(await dispatcher.dispatch("garbage", ctx)).toBeNull();
  });

  it("maps frame rejections to error frames without calling handlers", async () => {
    const handler = vi.fn(ok);
    const { dispatcher } = setup({ handlers: { "shared.getIssue": handler } });
    const res = await dispatcher.dispatch(getIssue({ rendererSessionId: "00000000-0000-4000-8000-000000000999" }), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 403, rendererSessionId: SESSION, error: { code: "IPC_SESSION_MISMATCH" } });
    expect(validate("desktop-result", res)).toEqual({ ok: true });
    const big = await dispatcher.dispatch("x".repeat(2_000_000), ctx);
    expect(big).toMatchObject({ ok: false, statusCode: 413 });
    expect(validate("desktop-result", big)).toEqual({ ok: true });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers CAPABILITY_NOT_ENABLED for disabled methods and missing handlers, writing nothing", async () => {
    const handler = vi.fn(ok);
    const disabled = setup({
      handlers: { "shared.transitionIssue": handler },
      policy: policy({ disabledMethods: new Set<BridgeMethod>(["shared.transitionIssue"]) }),
    });
    expect(await disabled.dispatcher.dispatch(transition(), ctx)).toMatchObject({ statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    const missing = setup({ handlers: {} });
    expect(await missing.dispatcher.dispatch(transition(), ctx)).toMatchObject({ statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(handler).not.toHaveBeenCalled();
    expect(disabled.claim).not.toHaveBeenCalled();
    expect(missing.claim).not.toHaveBeenCalled();
  });

  it("evaluates a policy function on every dispatch", async () => {
    let authState: CapabilityPolicy["authState"] = "SIGNED_OUT";
    const handler = vi.fn(ok);
    const { dispatcher } = setup({ handlers: { "shared.getIssue": handler }, policy: () => policy({ authState }) });
    expect(await dispatcher.dispatch(getIssue(), ctx)).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    authState = "SIGNED_IN";
    expect(await dispatcher.dispatch(getIssue(), ctx)).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects a mutation without intentId", async () => {
    const handler = vi.fn(ok);
    const { dispatcher, claim } = setup({ handlers: { "shared.transitionIssue": handler } });
    const res = await dispatcher.dispatch(transition({ intentId: undefined }), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 400, error: { code: "VALIDATION_FAILED" } });
    expect(handler).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("does not persist an intent for an invalid payload", async () => {
    const handler = vi.fn(ok);
    const { dispatcher, claim } = setup({ handlers: { "shared.transitionIssue": handler } });
    const res = await dispatcher.dispatch(transition({}, { action: "NOPE" }), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 400, error: { code: "VALIDATION_FAILED" } });
    expect(handler).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("passes the same Idempotency-Key for a repeated intent and conflicts on a different payload", async () => {
    const handler = vi.fn(ok);
    const { dispatcher } = setup({ handlers: { "shared.transitionIssue": handler } });
    await dispatcher.dispatch(transition(), ctx);
    await dispatcher.dispatch(transition({ requestId: "00000000-0000-4000-8000-000000000103" }), ctx);
    const keys = handler.mock.calls.map(([c]) => (c.payload.header as Record<string, string>)["Idempotency-Key"]);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);

    const res = await dispatcher.dispatch(
      transition({ requestId: "00000000-0000-4000-8000-000000000104" }, { note: "changed" }),
      ctx,
    );
    expect(res).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
    expect(validate("desktop-result", res)).toEqual({ ok: true });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("answers 429 on capacity overflow without calling the handler or writing the store", async () => {
    let finish: () => void = () => undefined;
    const slow: BridgeHandler = () => new Promise((r) => (finish = () => r({ ok: true, statusCode: 200, result: issue })));
    const handler = vi.fn(slow);
    const { dispatcher, claim } = setup({ handlers: { "shared.transitionIssue": handler }, max: 1 });
    const first = dispatcher.dispatch(transition(), ctx);
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    const res = await dispatcher.dispatch(transition({ requestId: "00000000-0000-4000-8000-000000000105", intentId: "00000000-0000-4000-8000-0000000000cc" }), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 429, error: { code: "IPC_LIMIT_EXCEEDED", retryable: true } });
    expect(handler).toHaveBeenCalledOnce();
    expect(claim).toHaveBeenCalledOnce();
    finish();
    await first;
  });

  it("answers 409 IPC_DUPLICATE_REQUEST for a requestId already in flight", async () => {
    let finish: () => void = () => undefined;
    const slow: BridgeHandler = () => new Promise((r) => (finish = () => r({ ok: true, statusCode: 200, result: issue })));
    const handler = vi.fn(slow);
    const { dispatcher } = setup({ handlers: { "shared.getIssue": handler } });
    const first = dispatcher.dispatch(getIssue(), ctx);
    await vi.waitFor(() => expect(handler).toHaveBeenCalled());
    const res = await dispatcher.dispatch(getIssue(), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 409, error: { code: "IPC_DUPLICATE_REQUEST", retryable: false } });
    expect(handler).toHaveBeenCalledOnce();
    finish();
    await first;
  });

  it("times out a slow handler and releases the slot", async () => {
    let fire: () => void = () => undefined;
    const clock: DeadlineClock = {
      setTimeout: (fn) => ((fire = fn), 1),
      clearTimeout: () => undefined,
    };
    const never: BridgeHandler = () => new Promise(() => undefined);
    const { dispatcher, inFlight } = setup({ handlers: { "shared.getIssue": never }, clock });
    const pending = dispatcher.dispatch(getIssue(), ctx);
    await vi.waitFor(() => expect(inFlight.inFlightCount(SESSION)).toBe(1));
    fire();
    const res = await pending;
    expect(res).toMatchObject({ ok: false, statusCode: 504, error: { code: "DEADLINE_EXCEEDED" } });
    expect(validate("desktop-result", res)).toEqual({ ok: true });
    expect(inFlight.inFlightCount(SESSION)).toBe(0);
  });

  it("maps thrown handler errors to INTERNAL without leaking the message", async () => {
    const boom: BridgeHandler = async () => {
      throw new Error("secret db password");
    };
    const { dispatcher, inFlight } = setup({ handlers: { "shared.getIssue": boom } });
    const res = await dispatcher.dispatch(getIssue(), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 500, error: { code: "INTERNAL" } });
    expect(JSON.stringify(res)).not.toContain("secret");
    expect(inFlight.inFlightCount(SESSION)).toBe(0);
  });
  it("maps a handler failure outcome to a schema-valid error frame keeping its code", async () => {
    const stale: BridgeHandler = async () => ({
      ok: false,
      statusCode: 409,
      error: { code: "STALE_IF_MATCH", message: "Stale", retryable: false },
    });
    const { dispatcher } = setup({ handlers: { "shared.getIssue": stale } });
    const res = await dispatcher.dispatch(getIssue(), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 409, error: { code: "STALE_IF_MATCH", retryable: false } });
    expect(validate("desktop-result", res).ok).toBe(true);
  });

  it("maps a thrown BridgeHandlerError keeping code, retryable and fieldErrors", async () => {
    const fieldErrors = [{ path: "/title", code: "required", message: "title required" }];
    const bad: BridgeHandler = async () => {
      throw new BridgeHandlerError(422, { code: "VALIDATION_FAILED", message: "Invalid", retryable: true, fieldErrors });
    };
    const { dispatcher } = setup({ handlers: { "shared.getIssue": bad } });
    const res = await dispatcher.dispatch(getIssue(), ctx);
    expect(res).toMatchObject({
      ok: false,
      statusCode: 422,
      error: { code: "VALIDATION_FAILED", retryable: true, fieldErrors },
    });
  });

  it("passes a handler-supplied correlationId through unchanged, from outcomes and thrown errors", async () => {
    const correlationId = "00000000-0000-4000-8000-0000000000cc";
    const error = { code: "CONFLICT", message: "Stale", retryable: false, correlationId };
    const { dispatcher } = setup({
      handlers: {
        "shared.getIssue": async () => ({ ok: false, statusCode: 409, error }),
        "shared.listProjects": async () => {
          throw new BridgeHandlerError(409, error);
        },
      },
    });
    const returned = await dispatcher.dispatch(getIssue(), ctx);
    expect(returned).toMatchObject({ ok: false, statusCode: 409, error: { code: "CONFLICT", correlationId } });
    expect(validate("desktop-result", returned).ok).toBe(true);
    const thrown = await dispatcher.dispatch(getIssue({ method: "shared.listProjects", payload: {} }), ctx);
    expect(thrown).toMatchObject({ ok: false, statusCode: 409, error: { code: "CONFLICT", correlationId } });
  });

  it("rejects a non-200/201 success at compile time", () => {
    // @ts-expect-error ok: true only allows 200 | 201
    const bad: BridgeHandler = async () => ({ ok: true, statusCode: 404, result: null });
    expect(bad).toBeTypeOf("function");
  });

  it.each([
    ["valid JSON", getIssue()],
    ["oversized string", "x".repeat(BRIDGE_LIMITS.maxFrameBytes + 1)],
    ["oversized bytes", new Uint8Array(BRIDGE_LIMITS.maxFrameBytes + 1)],
  ])("returns null for an unbound sender with %s without parsing JSON", async (_name, raw) => {
    const handler = vi.fn(ok);
    const { dispatcher, claim } = setup({ handlers: { "shared.getIssue": handler } });
    const parse = vi.spyOn(JSON, "parse");
    try {
      const res = await dispatcher.dispatch(raw, { ...ctx, sender: { ...ctx.sender, frameId: 999 } });
      expect(res).toBeNull();
      expect(parse).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  describe("actor resolver", () => {
    const keyOf = (handler: ReturnType<typeof vi.fn>, call = 0) =>
      (handler.mock.calls[call]?.[0] as { payload: { header: Record<string, string> } }).payload.header["Idempotency-Key"];

    it("derives a stable key per actor and a different key for another actor", async () => {
      const store = new InMemoryIntentStore();
      const run = async (actor: string) => {
        const handler = vi.fn(ok);
        const { dispatcher } = setup({ handlers: { "shared.transitionIssue": handler }, store, actorId: () => actor });
        await dispatcher.dispatch(transition(), ctx);
        await dispatcher.dispatch(transition({ requestId: "00000000-0000-4000-8000-000000000103" }), ctx);
        return handler;
      };
      const a = await run("A");
      expect(a).toHaveBeenCalledTimes(2);
      expect(keyOf(a, 0)).toBe(keyOf(a, 1));
      const b = await run("B");
      expect(b).toHaveBeenCalledTimes(2);
      expect(keyOf(b)).not.toBe(keyOf(a));
    });

    it("keeps the 409 on a changed payload", async () => {
      const handler = vi.fn(ok);
      const { dispatcher } = setup({ handlers: { "shared.transitionIssue": handler }, actorId: () => "A" });
      await dispatcher.dispatch(transition(), ctx);
      const res = await dispatcher.dispatch(transition({ requestId: "00000000-0000-4000-8000-000000000104" }, { note: "changed" }), ctx);
      expect(res).toMatchObject({ statusCode: 409 });
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("rejects a mutation without an actor before claiming, but still serves reads", async () => {
      const mutation = vi.fn(ok);
      const read = vi.fn(ok);
      const resolver = vi.fn(() => undefined);
      const { dispatcher, claim } = setup({
        handlers: { "shared.transitionIssue": mutation, "shared.getIssue": read },
        actorId: resolver,
      });
      expect(await dispatcher.dispatch(transition(), ctx)).toMatchObject({
        statusCode: 403,
        error: { code: "CAPABILITY_NOT_ENABLED", retryable: false },
      });
      expect(mutation).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(await dispatcher.dispatch(getIssue(), ctx)).toMatchObject({ ok: true });
      expect(resolver).toHaveBeenCalledTimes(2);
      expect(claim).not.toHaveBeenCalled();
    });

    it("resolves the actor once per dispatch", async () => {
      const actors = ["A", "B"];
      const resolver = vi.fn(() => actors.shift());
      const handler = vi.fn(ok);
      const { dispatcher } = setup({ handlers: { "shared.transitionIssue": handler }, actorId: resolver });
      await dispatcher.dispatch(transition(), ctx);
      expect(resolver).toHaveBeenCalledTimes(1);
      const solo = vi.fn(ok);
      const ref = setup({ handlers: { "shared.transitionIssue": solo }, actorId: "A" });
      await ref.dispatcher.dispatch(transition(), ctx);
      expect(keyOf(handler)).toBe(keyOf(solo));
    });
  });
});
