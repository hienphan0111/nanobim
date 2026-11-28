import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { APP_IDEMPOTENCY_NAMESPACE, BRIDGE_VERSION, deriveIdempotencyKey } from "@mach-bim/bridge-core";
import type { BridgeCommand, HandlerOutcome } from "@mach-bim/bridge-core";
import type { LocalRequestOutcome } from "./agent-link.js";
import { createSnapshotPublishHandler } from "./snapshot-publish-handler.js";

const example = (name: string) => JSON.parse(readFileSync(new URL(`../../../../docs/prd/contracts/examples/${name}.json`, import.meta.url), "utf8"));
const BRIDGE = example("desktop-publish-snapshot") as BridgeCommand;
const SEALED = example("model-snapshot");
const PAGE = example("snapshot-page");
const AGENT_ID = BRIDGE.payload["snapshotId"] as string;
const SCOPE_HASH = (BRIDGE.payload["scope"] as { scopeHash: string }).scopeHash;
const SERVER_ID = SEALED.id as string;
const SENTINEL = "SENTINEL-PARAM-VALUE-77";
const COVERAGE = { expected: 450, read: 450, unsupported: 0, failed: 0 };

const cmd = (payload: Record<string, unknown> = BRIDGE.payload): BridgeCommand => ({ ...BRIDGE, bridgeVersion: BRIDGE_VERSION, payload });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const errBody = (code: string, extra: object = {}) => ({ code, message: "m", correlationId: "00000000-0000-4000-8000-000000000999", retryable: false, ...extra });
const el = (n: number, value: unknown = SENTINEL) => ({
  uniqueId: `u-${n}`,
  documentKey: "doc-key-0001",
  linkInstancePath: [],
  parameters: [{ parameterIdentity: "builtin:ALL_MODEL_MARK", value }],
});
const page = (over: Record<string, unknown>, count: number) => ({
  ...PAGE,
  snapshotId: AGENT_ID,
  state: "COMPLETE",
  scopeHash: SCOPE_HASH,
  epochStart: 1,
  epochEnd: 1,
  coverage: COVERAGE,
  elements: Array.from({ length: count }, (_v, i) => el(i)),
  ...over,
});
const THREE = [page({ nextCursor: "c1" }, 200), page({ nextCursor: "c2" }, 200), page({ nextCursor: null }, 50)];
const errorOf = (o: HandlerOutcome) => {
  if (o.ok) throw new Error("expected failure");
  return o;
};

function setup(
  opts: {
    pages?: LocalRequestOutcome[];
    backend?: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Response | Promise<Response>;
    actor?: string | undefined;
  } = {},
) {
  const logs: string[] = [];
  const queue = opts.pages ?? THREE.map((result) => ({ kind: "OK", result }) as LocalRequestOutcome);
  const request = vi.fn(async (_m: string, _p: object) => queue.shift() ?? ({ kind: "AGENT_ERROR", code: "NOT_FOUND" } as LocalRequestOutcome));
  const aborts: (() => void)[] = [];
  const backend = vi.fn(async (url: string, init: never) => {
    if (opts.backend) return opts.backend(url, init);
    const u = new URL(url);
    if (init["method"] === "POST" && u.pathname.endsWith("/model-snapshots")) return json({ ...SEALED, state: "RECEIVING" }, 201);
    if (init["method"] === "PUT") return json({ ...SEALED, state: "RECEIVING" });
    return json(SEALED);
  });
  const handler = createSnapshotPublishHandler({
    agentState: () => "READY",
    channel: () => ({ request }),
    actorId: () => ("actor" in opts ? opts.actor : "user-1"),
    backend: { baseUrl: "https://api.example", getAccessToken: () => "user-token", fetch: backend as never },
    subscribeAbort: (a) => {
      aborts.push(a);
      return () => undefined;
    },
    log: (l) => logs.push(l),
  });
  return { handler, backend, request, logs, aborts };
}

const call = (t: ReturnType<typeof setup>, i: number) => {
  const [url, init] = t.backend.mock.calls[i]! as unknown as [string, { method: string; headers: Record<string, string>; body: string }];
  return { url, method: init.method, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) };
};

describe("desktop.publishSnapshot handler", () => {
  it("creates, puts every page in order and completes; result is complete's body", async () => {
    const t = setup();
    const out = await t.handler(cmd());
    expect(out).toEqual({ ok: true, statusCode: 200, result: SEALED });
    expect(t.backend).toHaveBeenCalledTimes(5);
    const project = BRIDGE.payload["projectId"];
    const create = call(t, 0);
    expect(create.url).toBe(`https://api.example/v2/projects/${project}/model-snapshots`);
    expect(create.body).toEqual({
      context: BRIDGE.payload["expectedContext"],
      scope: BRIDGE.payload["scope"],
      fields: BRIDGE.payload["fields"],
      state: "COMPLETE",
      epochStart: 1,
      epochEnd: 1,
      coverage: COVERAGE,
      elementCount: 450,
      pageCount: 3,
    });
    expect(create.headers["Idempotency-Key"]).toBe(deriveIdempotencyKey(APP_IDEMPOTENCY_NAMESPACE, "user-1", `model-snapshot:${AGENT_ID}`));
    for (const i of [0, 1, 2]) {
      const put = call(t, i + 1);
      expect(put.method).toBe("PUT");
      expect(put.url).toBe(`https://api.example/v2/projects/${project}/model-snapshots/${SERVER_ID}/pages/${i}`);
      expect(put.body.elements).toHaveLength([200, 200, 50][i]!);
    }
    const done = call(t, 4);
    expect(done.url).toBe(`https://api.example/v2/projects/${project}/model-snapshots/${SERVER_ID}/complete`);
    expect(done.headers["Idempotency-Key"]).toBe(deriveIdempotencyKey(APP_IDEMPOTENCY_NAMESPACE, "user-1", `model-snapshot-complete:${SERVER_ID}`));
    expect(t.request.mock.calls.map((c) => (c[1] as { query: object }).query)).toEqual([{}, { cursor: "c1" }, { cursor: "c2" }]);
  });

  it("derives the create key from snapshot and actor", async () => {
    const keys: string[] = [];
    for (const actor of ["user-1", "user-1", "user-2"]) {
      const t = setup({ actor });
      await t.handler(cmd());
      keys.push(call(t, 0).headers["Idempotency-Key"]!);
    }
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it.each([
    ["epochEnd", { epochEnd: 2 }],
    ["scopeHash", { scopeHash: "b".repeat(64) }],
    ["state", { state: "PARTIAL" }],
    ["snapshotId", { snapshotId: "00000000-0000-4000-8000-0000000000ff" }],
  ])("page 2 with another %s is SNAPSHOT_STALE and calls no backend", async (_n, over) => {
    const t = setup({ pages: [THREE[0]!, page({ nextCursor: null, ...over }, 5)].map((result) => ({ kind: "OK", result }) as LocalRequestOutcome) });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 409, error: { code: "SNAPSHOT_STALE" } });
    expect(t.backend).not.toHaveBeenCalled();
  });

  it.each(["READING", "STALE", "FAILED"])("agent state %s is SNAPSHOT_STALE", async (state) => {
    const t = setup({ pages: [{ kind: "OK", result: page({ state, nextCursor: null }, 1) }] });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ error: { code: "SNAPSHOT_STALE" } });
    expect(t.backend).not.toHaveBeenCalled();
  });

  it("a scopeHash different from the payload is VALIDATION_FAILED", async () => {
    const t = setup({ pages: [{ kind: "OK", result: page({ scopeHash: "c".repeat(64), nextCursor: null }, 1) }] });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 400, error: { code: "VALIDATION_FAILED" } });
    expect(t.backend).not.toHaveBeenCalled();
  });

  it("agent NOT_FOUND and SNAPSHOT_STALE map through", async () => {
    const nf = setup({ pages: [{ kind: "AGENT_ERROR", code: "NOT_FOUND" }] });
    expect(errorOf(await nf.handler(cmd()))).toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
    const st = setup({ pages: [THREE[0]!, THREE[1]!].map((result) => ({ kind: "OK", result }) as LocalRequestOutcome).concat([{ kind: "AGENT_ERROR", code: "SNAPSHOT_STALE" }]) });
    expect(errorOf(await st.handler(cmd()))).toMatchObject({ error: { code: "SNAPSHOT_STALE" } });
    expect(st.backend).not.toHaveBeenCalled();
  });

  it.each(["LOCAL_HANDSHAKE_REQUIRED", "DEVICE_NOT_ENROLLED"])("preserves agent %s so the renderer can recover", async (code) => {
    const t = setup({ pages: [{ kind: "AGENT_ERROR", code }] });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 409, error: { code } });
    expect(t.backend).not.toHaveBeenCalled();
  });

  it("a repeated cursor is SNAPSHOT_STALE", async () => {
    const same = Array.from({ length: 5 }, () => ({ kind: "OK", result: page({ nextCursor: "loop" }, 1) }) as LocalRequestOutcome);
    const t = setup({ pages: same });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ error: { code: "SNAPSHOT_STALE" } });
    expect(t.request).toHaveBeenCalledTimes(2);
    expect(t.backend).not.toHaveBeenCalled();
  });

  it("more than 10000 elements or 1000 pages is VALIDATION_FAILED", async () => {
    const big = setup({ pages: [{ kind: "OK", result: page({ nextCursor: "a" }, 6000) }, { kind: "OK", result: page({ nextCursor: null }, 5000) }] });
    expect(errorOf(await big.handler(cmd()))).toMatchObject({ error: { code: "VALIDATION_FAILED" } });
    const many = setup({ pages: Array.from({ length: 1001 }, (_v, i) => ({ kind: "OK", result: page({ nextCursor: `c${i}` }, 0) }) as LocalRequestOutcome) });
    expect(errorOf(await many.handler(cmd()))).toMatchObject({ error: { code: "VALIDATION_FAILED" } });
    expect(many.request).toHaveBeenCalledTimes(1000);
    expect(many.backend).not.toHaveBeenCalled();
  });

  it("rejects an invalid payload", async () => {
    const t = setup();
    expect(errorOf(await t.handler(cmd({ ...BRIDGE.payload, extra: 1 })))).toMatchObject({ error: { code: "VALIDATION_FAILED" } });
    expect(t.request).not.toHaveBeenCalled();
  });

  it("passes backend 409 IDEMPOTENCY_CONFLICT and 422 fieldErrors through unchanged", async () => {
    const conflict = setup({ backend: () => json(errBody("IDEMPOTENCY_CONFLICT"), 409) });
    expect(errorOf(await conflict.handler(cmd()))).toMatchObject({ statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT", correlationId: "00000000-0000-4000-8000-000000000999" } });
    const fieldErrors = [{ path: "/body/fields", code: "invalid", message: "bad" }];
    const t = setup({ backend: () => json(errBody("VALIDATION_FAILED", { fieldErrors }), 422) });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors } });
  });

  it("preserves backend error details", async () => {
    const body = errBody("IDEMPOTENCY_CONFLICT", { details: { snapshotId: SERVER_ID } });
    const t = setup({ backend: () => json(body, 409) });
    expect(await t.handler(cmd())).toEqual({ ok: false, statusCode: 409, error: body });
  });

  it.each(["cancel", "deadline"])("settles on %s while an agent page is pending and ignores its late reply", async (reason) => {
    vi.useFakeTimers();
    try {
      const t = setup();
      let resolvePage!: (outcome: LocalRequestOutcome) => void;
      t.request.mockImplementationOnce(() => new Promise((resolve) => { resolvePage = resolve; }));
      let result: HandlerOutcome | undefined;
      const pending = t.handler({ ...cmd(), timeoutMs: 3000 }).then((outcome) => { result = outcome; });
      if (reason === "cancel") t.aborts.forEach((abort) => abort());
      await vi.advanceTimersByTimeAsync(reason === "cancel" ? 0 : 1000);
      expect(result).toMatchObject({ ok: false, error: { code: reason === "cancel" ? "CANCELLED" : "DEADLINE_EXCEEDED" } });
      resolvePage({ kind: "OK", result: THREE[0] });
      await pending;
      await vi.advanceTimersByTimeAsync(5000);
      expect(t.request).toHaveBeenCalledTimes(1);
      expect(t.backend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("abort mid-upload is CANCELLED and never completes", async () => {
    let t!: ReturnType<typeof setup>;
    t = setup({
      backend: (url, init) => {
        if (init.method === "PUT") t.aborts.forEach((a) => a());
        return init.method === "POST" && url.endsWith("/model-snapshots") ? json(SEALED, 201) : json(SEALED);
      },
    });
    expect(errorOf(await t.handler(cmd()))).toMatchObject({ statusCode: 499, error: { code: "CANCELLED" } });
    expect(t.backend.mock.calls.some((c) => String(c[0]).endsWith("/complete"))).toBe(false);
  });

  it("an overall deadline is DEADLINE_EXCEEDED", async () => {
    const fire: (() => void)[] = [];
    const logs: string[] = [];
    const handler = createSnapshotPublishHandler({
      agentState: () => "READY",
      channel: () => ({ request: async () => ({ kind: "OK", result: THREE[2] }) as LocalRequestOutcome }),
      actorId: () => "user-1",
      backend: { baseUrl: "https://api.example", getAccessToken: () => "t", fetch: ((_u: string, init: { signal: AbortSignal }) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))))) as never },
      clock: { setTimeout: (fn: () => void) => (fire.push(fn), 1), clearTimeout: () => undefined } as never,
      log: (l) => logs.push(l),
    });
    const p = handler(cmd());
    await new Promise((r) => setTimeout(r, 5));
    fire[0]!();
    expect(errorOf(await p)).toMatchObject({ statusCode: 504, error: { code: "DEADLINE_EXCEEDED" } });
  });

  it("never logs element or parameter values", async () => {
    const t = setup();
    await t.handler(cmd());
    const failing = setup({ backend: () => json(errBody("X"), 500) });
    await failing.handler(cmd());
    const bad = setup({ pages: [{ kind: "OK", result: page({ state: "STALE", nextCursor: null }, 2) }] });
    await bad.handler(cmd());
    const lines = [...t.logs, ...failing.logs, ...bad.logs];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(SENTINEL);
    expect(lines.join("\n")).not.toContain("user-token");
  });
});
