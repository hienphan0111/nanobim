import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Duplex, PassThrough } from "node:stream";
import { FrameDecoder, encodeFrame, type ChannelClock } from "@mach-bim/agent-channel";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { AgentState, BridgeCommand } from "@mach-bim/bridge-core";
import { describe, expect, it, vi } from "vitest";
import { createAgentLink } from "./agent-link";
import type { LocalAgentChannel, LocalMethod, LocalRequestOutcome, ProjectBindingsChannel, ProjectBindingsResult as ProjectBindingsChannelResult } from "./agent-link";
import type { ProjectBindingsResult, ProjectBindingsSource } from "./project-bindings-source";
import { createLocalForwarder } from "./local-forwarder";
import { ViewpointImageAssets } from "./viewpoint-image-assets";

const NONCE = "SENTINEL-NONCE-0123456789";
const PROJECT = "00000000-0000-4000-8000-000000000101";
const OTHER = "00000000-0000-4000-8000-000000000202";
const BODY = {
  workerBuildHash: "d".repeat(64),
  expectedAdapterBuildHash: "e".repeat(64),
  adapterContractVersion: "2.1",
  nonce: NONCE,
  projectId: PROJECT,
};
const KEY = "SENTINEL-IDEMPOTENCY-KEY";
const RESULT = {
  contractVersion: "2.1",
  deviceId: "00000000-0000-4000-8000-000000000011",
  state: "NO_REVIT",
  contexts: [],
  capabilities: [],
  checkedAt: "2026-10-14T10:00:00Z",
  workerBuildHash: "d".repeat(64),
  expectedAdapterBuildHash: "e".repeat(64),
  adapterBuildHash: null,
  adapterContractVersion: "2.1",
  processId: null,
};

const command = (method: Exclude<LocalMethod, "agent.readViewpointImage" | "agent.focusTarget"> | "local.getViewpointImage", payload: Record<string, unknown>): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "00000000-0000-4000-8000-000000000001",
  rendererSessionId: "00000000-0000-4000-8000-000000000002",
  method,
  timeoutMs: 1000,
  payload,
});
const handshake = () => command("local.localHandshake", { header: { "Idempotency-Key": KEY }, body: BODY });
const context = (pathProject = PROJECT) =>
  command("local.localContext", {
    path: { projectId: pathProject },
    header: { "Idempotency-Key": KEY },
    body: { projectId: PROJECT },
  });

function setup(outcome: LocalRequestOutcome | (() => Promise<LocalRequestOutcome>), state: AgentState = "READY", hasChannel = true) {
  const calls: { method: LocalMethod; payload: object }[] = [];
  const channel: LocalAgentChannel = {
    request: async (method, payload) => {
      calls.push({ method, payload });
      return typeof outcome === "function" ? outcome() : outcome;
    },
  };
  const logs: string[] = [];
  const handler = createLocalForwarder({
    agentState: () => state,
    channel: () => (hasChannel ? channel : undefined),
    log: (l) => logs.push(l),
  });
  return { calls, logs, handler };
}

const fail = (statusCode: number, code: string, retryable: boolean) => ({ ok: false, statusCode, error: { code, retryable } });

describe("createLocalForwarder", () => {
  it("forwards exactly body for a handshake, with no header or key", async () => {
    const t = setup({ kind: "OK", result: RESULT });
    await t.handler(handshake());
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.method).toBe("local.localHandshake");
    expect(t.calls[0]!.payload).toEqual(BODY);
    expect(JSON.stringify(t.calls)).not.toContain(KEY);
    expect(JSON.stringify(t.calls)).not.toContain("header");
  });

  it("forwards exactly body for a context", async () => {
    const t = setup({ kind: "OK", result: RESULT });
    await t.handler(context());
    expect(t.calls).toEqual([{ method: "local.localContext", payload: { projectId: PROJECT } }]);
  });

  it("answers 400 on a projectId mismatch without calling the channel", async () => {
    const t = setup({ kind: "OK", result: RESULT });
    const out = await t.handler(context(OTHER));
    expect(out).toMatchObject({
      ok: false,
      statusCode: 400,
      error: { code: "VALIDATION_FAILED", retryable: false, fieldErrors: [{ path: "/body/projectId", code: "mismatch" }] },
    });
    expect(t.calls).toEqual([]);
  });

  it("answers 500 INTERNAL for any other method", async () => {
    const t = setup({ kind: "OK", result: RESULT });
    const out = await t.handler({ ...handshake(), method: "shared.listProjects" });
    expect(out).toMatchObject(fail(500, "INTERNAL", false));
    expect(t.calls).toEqual([]);
  });

  it.each(["STARTING", "OFFLINE", "INCOMPATIBLE"] as const)("503 retryable when agentState is %s", async (state) => {
    const t = setup({ kind: "OK", result: RESULT }, state);
    expect(await t.handler(handshake())).toMatchObject(fail(503, "AGENT_UNAVAILABLE", true));
    expect(t.calls).toEqual([]);
  });

  it("503 retryable when there is no channel", async () => {
    const t = setup({ kind: "OK", result: RESULT }, "READY", false);
    expect(await t.handler(handshake())).toMatchObject(fail(503, "AGENT_UNAVAILABLE", true));
  });

  it.each([
    [{ kind: "UNSUPPORTED" }, 503, "AGENT_UNAVAILABLE", true],
    [{ kind: "UNAVAILABLE" }, 503, "AGENT_UNAVAILABLE", true],
    [{ kind: "PROTOCOL_VIOLATION" }, 503, "AGENT_UNAVAILABLE", false],
    [{ kind: "AGENT_ERROR", code: "AGENT_BUILD_HASH_MISMATCH" }, 409, "AGENT_BUILD_HASH_MISMATCH", false],
    [{ kind: "AGENT_ERROR", code: "LOCAL_HANDSHAKE_REQUIRED" }, 409, "LOCAL_HANDSHAKE_REQUIRED", false],
    [{ kind: "AGENT_ERROR", code: "DEVICE_NOT_ENROLLED" }, 409, "DEVICE_NOT_ENROLLED", false],
    [{ kind: "AGENT_ERROR", code: "INVALID_REQUEST" }, 400, "VALIDATION_FAILED", false],
    [{ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" }, 503, "AGENT_UNAVAILABLE", true],
    [{ kind: "AGENT_ERROR", code: "BACKPRESSURE" }, 503, "AGENT_UNAVAILABLE", true],
    [{ kind: "AGENT_ERROR", code: "INTERNAL" }, 503, "AGENT_UNAVAILABLE", false],
  ] as [LocalRequestOutcome, number, string, boolean][])("maps %j to %i %s retryable=%s", async (outcome, status, code, retryable) => {
    const t = setup(outcome);
    expect(await t.handler(handshake())).toMatchObject(fail(status, code, retryable));
  });

  it("maps OK to 200 with the agent result", async () => {
    const t = setup({ kind: "OK", result: RESULT });
    expect(await t.handler(context())).toEqual({ ok: true, statusCode: 200, result: RESULT });
  });

  it("logs only the method and the outcome code", async () => {
    const t = setup({ kind: "AGENT_ERROR", code: "LOCAL_HANDSHAKE_REQUIRED" });
    await t.handler(handshake());
    await t.handler(context(OTHER));
    const ok = setup({ kind: "OK", result: RESULT });
    await ok.handler(context());
    expect(t.logs).toEqual([
      "local.forward local.localHandshake LOCAL_HANDSHAKE_REQUIRED",
      "local.forward local.localContext VALIDATION_FAILED",
    ]);
    expect(ok.logs).toEqual(["local.forward local.localContext OK"]);
    const all = [...t.logs, ...ok.logs].join("\n");
    for (const secret of [NONCE, BODY.workerBuildHash, BODY.expectedAdapterBuildHash, PROJECT, KEY]) expect(all).not.toContain(secret);
  });
});

describe("createLocalForwarder over a real agent link", () => {
  class Clock implements ChannelClock {
    setTimeout(): unknown {
      return {};
    }
    clearTimeout(): void {}
  }
  const tick = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
  };

  it("an invalid success result makes the link incompatible and the bridge answer 503", async () => {
    const AGENT_HASH = "a".repeat(64);
    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const stream = Duplex.from({ readable: fromAgent, writable: toAgent });
    const decoder = new FrameDecoder();
    const received: { method: string; requestId: number; payload: Record<string, unknown> }[] = [];
    toAgent.on("data", (c: Buffer) => {
      for (const m of decoder.push(c)) received.push(m as (typeof received)[number]);
    });
    const calls: string[] = [];
    const logs: string[] = [];
    let local: LocalAgentChannel | undefined;
    let state: AgentState = "STARTING";
    const handle = createAgentLink({
      connect: () => stream,
      clock: new Clock(),
      clientInstanceId: "11111111-1111-4111-8111-111111111111",
      clientBuildHash: async () => "b".repeat(64),
      clientProcessId: 1,
      log: (l) => logs.push(l),
      onReady: (_c, l) => {
        local = l;
        state = "READY";
      },
      onClosed: () => {
        local = undefined;
      },
    })(
      { pipePath: "\\\\.\\pipe\\mach-bim-agent-" + "0".repeat(32), expectedAgentBuildHash: AGENT_HASH, childPid: 1 },
      {
        ready: () => calls.push("ready"),
        offline: (r: string) => calls.push(`offline:${r}`),
        incompatible: (r: string) => {
          calls.push(`incompatible:${r}`);
          state = "INCOMPATIBLE";
        },
      },
    );
    await tick();
    fromAgent.write(
      encodeFrame({
        requestId: received[0]!.requestId,
        ok: true,
        result: {
          bridgeVersion: 1,
          nonce: received[0]!.payload["nonce"],
          agentBuildHash: AGENT_HASH,
          capabilities: ["agent.ping", "local.localHandshake", "local.localContext"],
          acceptedAt: "2026-10-26T00:00:00Z",
        },
      }),
    );
    await tick();
    expect(calls).toEqual(["ready"]);

    const handler = createLocalForwarder({ agentState: () => state, channel: () => local, log: (l) => logs.push(l) });
    const pending = handler(handshake());
    await tick();
    const { deviceId: _d, ...invalid } = RESULT;
    fromAgent.write(encodeFrame({ requestId: received[1]!.requestId, ok: true, result: invalid }));
    expect(await pending).toMatchObject(fail(503, "AGENT_UNAVAILABLE", false));
    await tick();
    expect(calls).toEqual(["ready", "incompatible:PROTOCOL_VIOLATION"]);
    expect(logs).toContain("local.forward local.localHandshake PROTOCOL_VIOLATION");
    expect(logs.join("\n")).not.toContain(NONCE);
    handle.close();
  });
});

describe("createLocalForwarder local.listOpenDocuments", () => {
  const list = () => command("local.listOpenDocuments", {});
  const DOCS = { deviceId: "00000000-0000-4000-8000-000000000011", items: [] };

  it("forwards the empty payload and maps OK to 200", async () => {
    const t = setup({ kind: "OK", result: DOCS });
    expect(await t.handler(list())).toEqual({ ok: true, statusCode: 200, result: DOCS });
    expect(t.calls).toEqual([{ method: "local.listOpenDocuments", payload: {} }]);
    expect(t.logs).toEqual(["local.forward local.listOpenDocuments OK"]);
  });

  it.each([
    [{ kind: "AGENT_ERROR", code: "DEVICE_NOT_ENROLLED" }, 409, "DEVICE_NOT_ENROLLED", false],
    [{ kind: "AGENT_ERROR", code: "INVALID_REQUEST" }, 400, "VALIDATION_FAILED", false],
    [{ kind: "UNSUPPORTED" }, 503, "AGENT_UNAVAILABLE", true],
    [{ kind: "UNAVAILABLE" }, 503, "AGENT_UNAVAILABLE", true],
    [{ kind: "PROTOCOL_VIOLATION" }, 503, "AGENT_UNAVAILABLE", false],
  ] as [LocalRequestOutcome, number, string, boolean][])("maps %j to %i %s", async (outcome, status, code, retryable) => {
    const t = setup(outcome);
    expect(await t.handler(list())).toMatchObject(fail(status, code, retryable));
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toMatch(/^local\.forward local\.listOpenDocuments [A-Z_]+$/);
  });

  it.each(["STARTING", "OFFLINE", "INCOMPATIBLE"] as const)("503 when the agent is %s", async (state) => {
    const t = setup({ kind: "OK", result: DOCS }, state);
    expect(await t.handler(list())).toMatchObject(fail(503, "AGENT_UNAVAILABLE", true));
    expect(t.calls).toEqual([]);
  });

  it("never logs a title or key from the result", async () => {
    const result = { ...DOCS, items: [{ documentKey: "SENTINEL-KEY", displayName: "SENTINEL-TITLE" }] };
    const t = setup({ kind: "OK", result });
    await t.handler(list());
    expect(t.logs.join("\n")).not.toContain("SENTINEL");
  });
});

describe("createLocalForwarder project bindings push", () => {
  const DOC = "SENTINEL-DOCUMENT-KEY";
  const BID = "SENTINEL-BINDING-ID";
  const BINDINGS = [{ bindingId: BID, identityKind: "STANDALONE", documentKey: DOC }];

  function bsetup(listing: ProjectBindingsResult | (() => Promise<ProjectBindingsResult>), push: ProjectBindingsChannelResult = "OK", state: AgentState = "READY") {
    const events: string[] = [];
    const pushes: unknown[] = [];
    const logs: string[] = [];
    const source: ProjectBindingsSource = {
      get: async (p) => {
        events.push(`get ${p}`);
        return typeof listing === "function" ? listing() : listing;
      },
      invalidate: () => undefined,
      clear: () => undefined,
    };
    const bindings: ProjectBindingsChannel = {
      setProjectBindings: async (payload) => {
        events.push("push");
        pushes.push(payload);
        return push;
      },
    };
    const local: LocalAgentChannel = {
      request: async (method) => {
        events.push(`forward ${method}`);
        return { kind: "OK", result: RESULT };
      },
    };
    const handler = createLocalForwarder({
      agentState: () => state,
      channel: () => local,
      log: (l) => logs.push(l),
      bindings: { source, channel: () => bindings },
    });
    return { events, pushes, logs, handler };
  }

  it("lists, pushes the mapped bindings, then forwards", async () => {
    const t = bsetup({ kind: "OK", bindings: BINDINGS });
    const out = await t.handler(handshake());
    expect(t.events).toEqual([`get ${PROJECT}`, "push", "forward local.localHandshake"]);
    expect(t.pushes).toEqual([{ projectId: PROJECT, bindings: BINDINGS }]);
    expect(out).toEqual({ ok: true, statusCode: 200, result: RESULT });
  });

  it("pushes for local.localContext too", async () => {
    const t = bsetup({ kind: "OK", bindings: BINDINGS });
    await t.handler(context());
    expect(t.events).toEqual([`get ${PROJECT}`, "push", "forward local.localContext"]);
  });

  it("pushes an empty list on a listing failure and still forwards unchanged", async () => {
    const t = bsetup({ kind: "FAILED", code: "UNAVAILABLE" });
    const out = await t.handler(handshake());
    expect(t.pushes).toEqual([{ projectId: PROJECT, bindings: [] }]);
    expect(t.events.at(-1)).toBe("forward local.localHandshake");
    expect(out).toEqual({ ok: true, statusCode: 200, result: RESULT });
  });

  it.each([
    ["UNSUPPORTED", "UNSUPPORTED" as const],
    ["INVALID_REQUEST", { kind: "FAILED" as const, code: "INVALID_REQUEST" }],
  ])("a push result of %s is logged and does not block", async (code, push) => {
    const t = bsetup({ kind: "OK", bindings: BINDINGS }, push);
    const out = await t.handler(handshake());
    expect(t.logs).toContain(`local.bindings ${code}`);
    expect(out).toMatchObject({ ok: true });
    expect(t.events.at(-1)).toBe("forward local.localHandshake");
  });

  it("never lists or pushes for listOpenDocuments", async () => {
    const t = bsetup({ kind: "OK", bindings: BINDINGS });
    await t.handler(command("local.listOpenDocuments", {}));
    expect(t.events).toEqual(["forward local.listOpenDocuments"]);
  });

  it("does not list or push on a context projectId mismatch", async () => {
    const t = bsetup({ kind: "OK", bindings: BINDINGS });
    const out = await t.handler(context(OTHER));
    expect(out).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    expect(t.events).toEqual([]);
  });

  it("does not list when the agent is not READY", async () => {
    const t = bsetup({ kind: "OK", bindings: BINDINGS }, "OK", "OFFLINE");
    const out = await t.handler(handshake());
    expect(out).toMatchObject({ ok: false, error: { code: "AGENT_UNAVAILABLE" } });
    expect(t.events).toEqual([]);
  });

  it("serializes pushes for the same project so an older push cannot land after a newer one", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    const t = bsetup(async () => {
      if (n++ === 0) await gate;
      return { kind: "OK", bindings: n === 1 ? [] : BINDINGS };
    });
    const a = t.handler(handshake());
    const b = t.handler(handshake());
    await Promise.resolve();
    await Promise.resolve();
    expect(t.events.filter((e) => e === "push")).toHaveLength(0);
    release();
    await Promise.all([a, b]);
    expect(t.pushes).toEqual([
      { projectId: PROJECT, bindings: [] },
      { projectId: PROJECT, bindings: BINDINGS },
    ]);
  });

  it("never logs a documentKey or binding id", async () => {
    const t = bsetup({ kind: "OK", bindings: BINDINGS }, { kind: "FAILED", code: "INVALID_REQUEST" });
    await t.handler(handshake());
    expect(t.logs.join("\n")).not.toContain(DOC);
    expect(t.logs.join("\n")).not.toContain(BID);
  });
});

describe("createLocalForwarder snapshots", () => {
  const SNAP = "00000000-0000-4000-8000-000000000303";
  const CURSOR = "SENTINEL-CURSOR";
  const DOC = "SENTINEL-DOCUMENT-KEY";
  const START_BODY = {
    expectedContext: { bindingId: OTHER, sessionId: OTHER, documentKey: DOC, epoch: 1, revitBuild: "25.0" },
    scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "a".repeat(64) },
    fields: ["builtin:ALL_MODEL_MARK"],
  };
  const PAGE = {
    snapshotId: SNAP,
    state: "COMPLETE",
    epochStart: 1,
    epochEnd: 1,
    scopeHash: "a".repeat(64),
    nextCursor: null,
    elements: [],
    coverage: { expected: 0, read: 0, unsupported: 0, failed: 0 },
  };
  const start = () =>
    command("local.startSnapshot", { path: { projectId: PROJECT }, header: { "Idempotency-Key": KEY }, body: START_BODY });
  const page = (query?: Record<string, unknown>) =>
    command("local.getSnapshotPage", { path: { projectId: PROJECT, snapshotId: SNAP }, ...(query ? { query } : {}) });

  it("sends {path, header, body} for startSnapshot, key included", async () => {
    const t = setup({ kind: "OK", result: PAGE });
    const out = await t.handler(start());
    expect(t.calls).toEqual([
      { method: "local.startSnapshot", payload: { path: { projectId: PROJECT }, header: { "Idempotency-Key": KEY }, body: START_BODY } },
    ]);
    expect(out).toEqual({ ok: true, statusCode: 200, result: PAGE });
  });

  it("sends {path, query} and the cursor only when present", async () => {
    const t = setup({ kind: "OK", result: PAGE });
    await t.handler(page());
    await t.handler(page({ cursor: CURSOR }));
    expect(t.calls.map((c) => c.payload)).toEqual([
      { path: { projectId: PROJECT, snapshotId: SNAP }, query: {} },
      { path: { projectId: PROJECT, snapshotId: SNAP }, query: { cursor: CURSOR } },
    ]);
  });

  it("pushes bindings before startSnapshot and not before getSnapshotPage", async () => {
    const events: string[] = [];
    const handler = createLocalForwarder({
      agentState: () => "READY",
      channel: () => ({
        request: async (method) => {
          events.push(`forward ${method}`);
          return { kind: "OK", result: PAGE };
        },
      }),
      log: () => undefined,
      bindings: {
        source: {
          get: async (p) => {
            events.push(`get ${p}`);
            return { kind: "OK", bindings: [] };
          },
          invalidate: () => undefined,
          clear: () => undefined,
        },
        channel: () => ({
          setProjectBindings: async () => {
            events.push("push");
            return "OK";
          },
        }),
      },
    });
    await handler(start());
    await handler(page());
    expect(events).toEqual([`get ${PROJECT}`, "push", "forward local.startSnapshot", "forward local.getSnapshotPage"]);
  });

  it("still forwards startSnapshot when the push fails", async () => {
    const calls: string[] = [];
    const handler = createLocalForwarder({
      agentState: () => "READY",
      channel: () => ({
        request: async (method) => {
          calls.push(method);
          return { kind: "OK", result: PAGE };
        },
      }),
      log: () => undefined,
      bindings: {
        source: { get: async () => ({ kind: "OK", bindings: [] }), invalidate: () => undefined, clear: () => undefined },
        channel: () => ({ setProjectBindings: async () => ({ kind: "FAILED", code: "UNAVAILABLE" }) }),
      },
    });
    expect(await handler(start())).toMatchObject({ ok: true });
    expect(calls).toEqual(["local.startSnapshot"]);
  });

  it.each([
    ["SNAPSHOT_STALE", 409, false],
    ["CONTEXT_MISMATCH", 409, false],
    ["REVIT_BUSY", 409, true],
    ["IDEMPOTENCY_CONFLICT", 409, false],
    ["SCOPE_UNSUPPORTED", 400, false],
    ["CURSOR_INVALID", 400, false],
    ["NOT_FOUND", 404, false],
  ])("maps %s to %i (retryable %s)", async (code, status, retryable) => {
    const t = setup({ kind: "AGENT_ERROR", code });
    const out = await t.handler(page({ cursor: CURSOR }));
    expect(out).toMatchObject(fail(status, code, retryable));
    expect(t.logs).toEqual([`local.forward local.getSnapshotPage ${code}`]);
  });

  it("maps other codes as before", async () => {
    expect(await setup({ kind: "AGENT_ERROR", code: "INVALID_REQUEST" }).handler(start())).toMatchObject(fail(400, "VALIDATION_FAILED", false));
    expect(await setup({ kind: "AGENT_ERROR", code: "DEADLINE_EXCEEDED" }).handler(start())).toMatchObject(fail(503, "AGENT_UNAVAILABLE", true));
    expect(await setup({ kind: "PROTOCOL_VIOLATION" }).handler(start())).toMatchObject(fail(503, "AGENT_UNAVAILABLE", false));
  });

  it("UNSUPPORTED is an unavailable outcome", async () => {
    const t = setup({ kind: "UNSUPPORTED" });
    expect(await t.handler(page())).toMatchObject(fail(503, "AGENT_UNAVAILABLE", true));
  });

  it("logs no payload values", async () => {
    const t = setup({ kind: "OK", result: PAGE });
    await t.handler(start());
    await t.handler(page({ cursor: CURSOR }));
    const all = t.logs.join("\n");
    expect(t.logs).toEqual(["local.forward local.startSnapshot OK", "local.forward local.getSnapshotPage OK"]);
    for (const v of [CURSOR, DOC, KEY, SNAP]) expect(all).not.toContain(v);
  });

  it("rejects a malformed snapshot command as INTERNAL without sending", async () => {
    const t = setup({ kind: "OK", result: PAGE });
    expect(await t.handler(command("local.startSnapshot", { path: { projectId: PROJECT } }))).toMatchObject(fail(500, "INTERNAL", false));
    expect(t.calls).toEqual([]);
  });
});

describe("viewpoint capture", () => {
  const VP = "00000000-0000-4000-8000-0000000000d1";
  const CAPTURE_BODY = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/capture-request.json", import.meta.url), "utf8"));
  const VIEWPOINT = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/viewpoint.json", import.meta.url), "utf8"));
  const capture = () =>
    command("local.captureViewpoint", { path: { projectId: PROJECT }, header: { "Idempotency-Key": KEY }, body: CAPTURE_BODY });

  it("sends {path, header, body} for captureViewpoint", async () => {
    const t = setup({ kind: "OK", result: VIEWPOINT });
    expect(await t.handler(capture())).toEqual({ ok: true, statusCode: 200, result: VIEWPOINT });
    expect(t.calls).toEqual([
      { method: "local.captureViewpoint", payload: { path: { projectId: PROJECT }, header: { "Idempotency-Key": KEY }, body: CAPTURE_BODY } },
    ]);
  });

  it("rejects a capture without a body before sending", async () => {
    const t = setup({ kind: "OK", result: VIEWPOINT });
    const out = await t.handler(command("local.captureViewpoint", { path: { projectId: PROJECT } }));
    expect(out).toMatchObject({ ok: false, statusCode: 500 });
    expect(t.calls).toEqual([]);
  });

  it("passes CAPTURE_FAILED and SNAPSHOT_STALE through as 409", async () => {
    for (const code of ["CAPTURE_FAILED", "SNAPSHOT_STALE"]) {
      const t = setup({ kind: "AGENT_ERROR", code });
      expect(await t.handler(capture())).toMatchObject({ ok: false, statusCode: 409, error: { code } });
    }
  });

  it("pushes bindings before captureViewpoint but not before getViewpointImage", async () => {
    const events: string[] = [];
    const handler = createLocalForwarder({
      agentState: () => "READY",
      channel: () => ({
        request: async (method) => {
          events.push(`forward ${method}`);
          return method === "local.captureViewpoint"
            ? { kind: "OK", result: VIEWPOINT }
            : { kind: "AGENT_ERROR", code: "NOT_FOUND" };
        },
      }),
      images: new ViewpointImageAssets(),
      log: () => undefined,
      bindings: {
        source: { get: async (p) => (events.push(`get ${p}`), { kind: "OK", bindings: [] }), invalidate: () => undefined, clear: () => undefined },
        channel: () => ({ setProjectBindings: async () => (events.push("push"), "OK") }),
      },
    });
    await handler(capture());
    await handler(command("local.getViewpointImage", { path: { projectId: PROJECT, viewpointId: VP } }));
    expect(events).toEqual([`get ${PROJECT}`, "push", "forward local.captureViewpoint", "forward agent.readViewpointImage"]);
  });
});

describe("viewpoint focus", () => {
  const FOCUS_BODY = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/focus-request.json", import.meta.url), "utf8"));
  const RESULT = JSON.parse(readFileSync(new URL("../../../../docs/prd/contracts/examples/focus-result.json", import.meta.url), "utf8"));
  const focus = () =>
    command("local.focusViewpoint", { path: { projectId: PROJECT }, header: { "Idempotency-Key": KEY }, body: FOCUS_BODY });

  it("sends {path, header, body} verbatim", async () => {
    const t = setup({ kind: "OK", result: RESULT });
    expect(await t.handler(focus())).toEqual({ ok: true, statusCode: 200, result: RESULT });
    expect(t.calls).toEqual([
      { method: "local.focusViewpoint", payload: { path: { projectId: PROJECT }, header: { "Idempotency-Key": KEY }, body: FOCUS_BODY } },
    ]);
  });

  it("rejects a focus without a body before sending", async () => {
    const t = setup({ kind: "OK", result: RESULT });
    const out = await t.handler(command("local.focusViewpoint", { path: { projectId: PROJECT } }));
    expect(out).toMatchObject({ ok: false, statusCode: 500 });
    expect(t.calls).toEqual([]);
  });

  it("is unavailable without a call when the capability is missing", async () => {
    const t = setup({ kind: "UNSUPPORTED" });
    expect(await t.handler(focus())).toMatchObject({ ok: false, error: { code: "AGENT_UNAVAILABLE" } });
  });

  it("passes an agent error code through", async () => {
    const t = setup({ kind: "AGENT_ERROR", code: "FOCUS_FAILED" });
    expect(await t.handler(focus())).toMatchObject({ ok: false, statusCode: 409, error: { code: "FOCUS_FAILED" } });
  });

  it("pushes bindings before the forward", async () => {
    const events: string[] = [];
    const handler = createLocalForwarder({
      agentState: () => "READY",
      channel: () => ({ request: async (method) => (events.push(`forward ${method}`), { kind: "OK", result: RESULT }) }),
      images: new ViewpointImageAssets(),
      log: () => undefined,
      bindings: {
        source: { get: async (p) => (events.push(`get ${p}`), { kind: "OK", bindings: [] }), invalidate: () => undefined, clear: () => undefined },
        channel: () => ({ setProjectBindings: async () => (events.push("push"), "OK") }),
      },
    });
    await handler(focus());
    expect(events).toEqual([`get ${PROJECT}`, "push", "forward local.focusViewpoint"]);
  });
});

describe("local.getViewpointImage", () => {
  const VP = "00000000-0000-4000-8000-0000000000d1";
  const PNG = Buffer.from(Array.from({ length: 30 }, (_, i) => (i * 7 + 1) % 256));
  const SHA = createHash("sha256").update(PNG).digest("hex");
  const get = (path: Record<string, unknown> = { projectId: PROJECT, viewpointId: VP }) => command("local.getViewpointImage", { path });
  const chunk = (from: number, to: number, over: Record<string, unknown> = {}): LocalRequestOutcome => ({
    kind: "OK",
    result: {
      viewpointId: VP,
      sha256: SHA,
      byteLength: PNG.length,
      offset: from,
      dataBase64: PNG.subarray(from, to).toString("base64"),
      nextOffset: to >= PNG.length ? null : to,
      ...over,
    },
  });
  const THREE = [chunk(0, 10), chunk(10, 20), chunk(20, 30)];
  function build(script: (offset: number, n: number) => Promise<LocalRequestOutcome> | LocalRequestOutcome) {
    const images = new ViewpointImageAssets();
    const register = vi.spyOn(images, "register");
    const calls: { method: LocalMethod; payload: object }[] = [];
    const logs: string[] = [];
    const handler = createLocalForwarder({
      agentState: () => "READY",
      channel: () => ({
        request: async (method, payload) => {
          calls.push({ method, payload });
          return script((payload as { offset: number }).offset, calls.length - 1);
        },
      }),
      images,
      log: (l) => logs.push(l),
    });
    return { handler, images, register, calls, logs };
  }
  const scripted = (list: LocalRequestOutcome[]) => build((_o, n) => list[n]!);

  it("assembles three chunks, verifies the hash and returns an asset handle", async () => {
    const t = scripted(THREE);
    const out = await t.handler(get());
    expect(t.calls.map((c) => c.payload)).toEqual([0, 10, 20].map((offset) => ({ projectId: PROJECT, viewpointId: VP, offset })));
    expect(out).toMatchObject({
      ok: true,
      statusCode: 200,
      result: { viewpointId: VP, mediaType: "image/png", sha256: SHA, byteLength: 30 },
    });
    const result = (out as { result: { imageUrl: string; expiresAt: string } }).result;
    expect(validate("viewpoint-image", result).ok).toBe(true);
    expect(result.imageUrl).toMatch(/^app:\/\/mach-bim\/__viewpoint-image\/[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(result.expiresAt))).toBe(false);
    const id = result.imageUrl.split("/").pop()!;
    expect(Buffer.from(t.images.get(id)!)).toEqual(PNG);
    expect(JSON.stringify(t.logs)).not.toContain(SHA);
  });

  it.each([
    ["a hash mismatch", [chunk(0, 10, { sha256: "0".repeat(64) }), chunk(10, 20, { sha256: "0".repeat(64) }), chunk(20, 30, { sha256: "0".repeat(64) })]],
    ["a gap in offsets", [chunk(0, 10), chunk(10, 20, { offset: 11 })]],
    ["a skipped nextOffset", [chunk(0, 10, { nextOffset: 12 })]],
    ["a changed byteLength", [chunk(0, 10), chunk(10, 20, { byteLength: 31 })]],
    ["a changed sha256", [chunk(0, 10), chunk(10, 20, { sha256: "1".repeat(64) })]],
    ["too few bytes", [chunk(0, 10, { nextOffset: null })]],
    ["more bytes than byteLength", [chunk(0, 30, { byteLength: 5 })]],
    ["a different viewpoint", [chunk(0, 10, { viewpointId: "00000000-0000-4000-8000-0000000000d2" })]],
  ])("answers AGENT_UNAVAILABLE and registers nothing on %s", async (_n, list) => {
    const t = scripted(list);
    expect(await t.handler(get())).toMatchObject({ ok: false, statusCode: 503, error: { code: "AGENT_UNAVAILABLE" } });
    expect(t.register).not.toHaveBeenCalled();
  });

  it("passes agent errors through", async () => {
    const t = scripted([{ kind: "AGENT_ERROR", code: "NOT_FOUND" }]);
    expect(await t.handler(get())).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND" } });
    expect(t.register).not.toHaveBeenCalled();
  });

  it("answers AGENT_UNAVAILABLE for UNSUPPORTED and a protocol violation", async () => {
    for (const kind of ["UNSUPPORTED", "PROTOCOL_VIOLATION"] as const) {
      const t = scripted([{ kind }]);
      expect(await t.handler(get())).toMatchObject({ ok: false, statusCode: 503, error: { code: "AGENT_UNAVAILABLE" } });
    }
  });

  it.each([
    ["an extra path key", { projectId: PROJECT, viewpointId: VP, x: 1 }],
    ["a non-uuid viewpointId", { projectId: PROJECT, viewpointId: "nope" }],
    ["a missing projectId", { viewpointId: VP }],
  ])("rejects %s before sending", async (_n, path) => {
    const t = scripted(THREE);
    expect(await t.handler(get(path))).toMatchObject({ ok: false, statusCode: 400 });
    expect(t.calls).toEqual([]);
  });

  it("rejects a body or other top-level key", async () => {
    const t = scripted(THREE);
    const out = await t.handler(command("local.getViewpointImage", { path: { projectId: PROJECT, viewpointId: VP }, body: {} }));
    expect(out).toMatchObject({ ok: false, statusCode: 400 });
    expect(t.calls).toEqual([]);
  });

  it("is unavailable when the agent is not READY", async () => {
    const handler = createLocalForwarder({ agentState: () => "OFFLINE", channel: () => undefined, images: new ViewpointImageAssets(), log: () => undefined });
    expect(await handler(get())).toMatchObject({ ok: false, statusCode: 503 });
  });

  it("gives up after the 10 s image deadline", async () => {
    vi.useFakeTimers();
    try {
      const t = build(() => new Promise<LocalRequestOutcome>(() => undefined));
      const p = t.handler(get());
      await vi.advanceTimersByTimeAsync(9_999);
      let settled = false;
      void p.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await p).toMatchObject({ ok: false, statusCode: 503, error: { code: "AGENT_UNAVAILABLE", retryable: true } });
      expect(t.register).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
