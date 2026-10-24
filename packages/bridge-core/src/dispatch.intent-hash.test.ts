import { describe, expect, it, vi } from "vitest";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { RELEASE_PHASES } from "./capabilities.js";
import { createDispatcher } from "./dispatch.js";
import type { BridgeHandler } from "./dispatch.js";
import type { FrameContext } from "./envelope.js";
import { InMemoryIntentStore, hashPayload } from "./idempotency.js";
import { InFlightTracker } from "./limits.js";

const SESSION = "00000000-0000-4000-8000-000000000101";
const ID = "00000000-0000-4000-8000-0000000000aa";
const INTENT = "00000000-0000-4000-8000-0000000000bb";
const ACTOR = "actor-1";
const ctx: FrameContext = {
  expectedSessionId: SESSION,
  sender: { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" },
  boundWebContentsId: 3,
  boundFrameId: 1,
};
const issue = {
  id: ID,
  projectId: ID,
  revision: 1,
  status: "OPEN",
  title: "Issue fixture",
  assigneeId: ID,
  source: { kind: "MODEL", snapshotId: ID, bindingId: ID },
  createdAt: "2026-10-14T10:00:00Z",
};
const ok: BridgeHandler = async () => ({ ok: true, statusCode: 200, result: issue });
const transition = (note = "n", over: Record<string, unknown> = {}) =>
  JSON.stringify({
    bridgeVersion: 1,
    requestId: "00000000-0000-4000-8000-000000000102",
    rendererSessionId: SESSION,
    method: "shared.transitionIssue",
    timeoutMs: 1000,
    intentId: INTENT,
    payload: {
      path: { projectId: ID, issueId: ID },
      header: { "If-Match": '"1"' },
      body: { action: "START", note, evidenceRevisionIds: [] },
    },
    ...over,
  });
const scope = JSON.stringify([ACTOR, INTENT]);

function setup(intentHashInput?: (method: BridgeMethod, payload: unknown) => unknown) {
  const store = new InMemoryIntentStore();
  const claim = vi.spyOn(store, "claim");
  const handler = vi.fn(ok);
  const dispatcher = createDispatcher({
    policy: { enabledPhases: new Set(RELEASE_PHASES), authState: "SIGNED_IN", userCapabilities: new Set() },
    intentStore: store,
    inFlight: new InFlightTracker(),
    clock: { setTimeout: () => 0, clearTimeout: () => undefined },
    actorId: ACTOR,
    handlers: { "shared.transitionIssue": handler },
    ...(intentHashInput ? { intentHashInput } : {}),
  });
  return { dispatcher, store, claim, handler };
}

// Masks the note for one method only.
const mask = (method: BridgeMethod, payload: unknown): unknown => {
  if (method !== "shared.transitionIssue") return payload;
  const p = payload as { body: Record<string, unknown> };
  return { ...p, body: { ...p.body, note: "X" } };
};

describe("dispatch intentHashInput", () => {
  it("hashes the original payload when no hook is set", async () => {
    const { dispatcher, store } = setup();
    await dispatcher.dispatch(transition(), ctx);
    const stored = await store.get(scope);
    expect(stored?.payloadHash).toBe(hashPayload(JSON.parse(transition()).payload));
  });

  it("hashes the mapped payload but gives the handler the original", async () => {
    const { dispatcher, store, handler } = setup(mask);
    const res = await dispatcher.dispatch(transition("secret"), ctx);
    expect(res).toMatchObject({ ok: true });
    const sent = JSON.parse(transition("secret")).payload;
    expect(handler.mock.calls[0]![0].payload.body).toEqual(sent.body);
    expect((await store.get(scope))?.payloadHash).toBe(hashPayload(mask("shared.transitionIssue", sent)));
  });

  it("leaves other methods unchanged", async () => {
    const hook = vi.fn((_m: BridgeMethod, p: unknown) => p);
    const { dispatcher, store } = setup(hook);
    await dispatcher.dispatch(transition(), ctx);
    expect(hook).toHaveBeenCalledWith("shared.transitionIssue", JSON.parse(transition()).payload);
    expect((await store.get(scope))?.payloadHash).toBe(hashPayload(JSON.parse(transition()).payload));
  });

  it("replays equal mapped payloads and conflicts on different ones", async () => {
    const hook = (_m: BridgeMethod, p: unknown) => (p as { body: { note: string } }).body.note.startsWith("a") ? "A" : "B";
    const { dispatcher, handler } = setup(hook);
    await dispatcher.dispatch(transition("a1"), ctx);
    const again = await dispatcher.dispatch(transition("a2"), ctx);
    expect(again).toMatchObject({ ok: true });
    const keys = handler.mock.calls.map((c) => (c[0].payload.header as Record<string, string>)["Idempotency-Key"]);
    expect(keys[1]).toBe(keys[0]);
    const conflict = await dispatcher.dispatch(transition("b"), ctx);
    expect(conflict).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
  });

  it("fails closed without claiming when the hook throws", async () => {
    const { dispatcher, claim, handler } = setup(() => {
      throw new Error("boom-secret");
    });
    const res = await dispatcher.dispatch(transition("payload-secret"), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 500, error: { code: "INTERNAL" } });
    expect(claim).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    const text = JSON.stringify(res);
    expect(text).not.toContain("boom-secret");
    expect(text).not.toContain("payload-secret");
  });

  it("rejects invalid payloads before running the hook", async () => {
    const hook = vi.fn((_m: BridgeMethod, p: unknown) => p);
    const { dispatcher, claim } = setup(hook);
    const bad = JSON.parse(transition());
    bad.payload.body.action = "NOPE";
    const res = await dispatcher.dispatch(JSON.stringify(bad), ctx);
    expect(res).toMatchObject({ ok: false, statusCode: 400 });
    expect(hook).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });
});
