import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION, InFlightTracker, InMemoryIntentStore, RELEASE_PHASES, createDispatcher, withDeadline } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import { MAX_EXPORT_BYTES, createAssetsExportHandler } from "./export-handler.js";
import type { ExportDrain, ExportFs } from "./export-handler.js";
import { createQuitDrain } from "./quit-drain.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const REVISION = "22222222-2222-4222-8222-222222222222";
const TOKEN = "user-token-SENTINEL";
const SIGNED = "https://files.example.com/blob?sig=URL-SENTINEL";
const NOW = Date.parse("2026-10-19T00:00:00Z");
const BYTES = new TextEncoder().encode("hello export");
const SHA = createHash("sha256").update(BYTES).digest("hex");

const cmd = (session = "s1"): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: "r",
  rendererSessionId: session,
  method: "assets.export",
  timeoutMs: 10_000,
  payload: { projectId: PROJECT, assetRevisionId: REVISION },
});

const grant = (over: Record<string, unknown> = {}) => ({
  sourceRevisionId: REVISION,
  downloadUrl: SIGNED,
  expiresAt: "2026-10-19T01:00:00Z",
  sha256: SHA,
  ...over,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const streamOf = (chunks: Uint8Array[], failWith?: Error) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        if (failWith) controller.error(failWith);
        else controller.close();
      },
    }),
  );

function setup(
  opts: {
    grantBody?: unknown;
    download?: () => Response;
    signedIn?: boolean;
    filePath?: string | null;
    allowInsecureLoopback?: boolean;
    maxBytes?: number;
    notify?: boolean;
    closeGate?: Promise<void>;
    grantGate?: Promise<void>;
  } = {},
) {
  const written: Uint8Array[] = [];
  const fs: ExportFs = {
    openTemp: vi.fn(async (dir: string) => ({
      path: `${dir}/.tmp.part`,
      write: async (c: Uint8Array) => {
        written.push(c);
      },
      close: async () => {
        await opts.closeGate;
      },
    })),
    rename: vi.fn(async () => undefined),
    unlink: vi.fn(async () => undefined),
  };
  const logs: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const clock = {
    setTimeout: (fn: () => void, ms: number) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (h: unknown) => {
      (h as { cleared: boolean }).cleared = true;
    },
  };
  const notify = vi.fn();
  const aborts = new Set<() => void>();
  let drain: ExportDrain = { running: () => 0, abortAll: async () => undefined };
  const grantSignals: Array<AbortSignal | null | undefined> = [];
  const backendFetch = vi.fn(async (_url: string, init: RequestInit) => {
    grantSignals.push(init.signal);
    await opts.grantGate;
    return json(opts.grantBody ?? grant());
  });
  const downloadFetch = vi.fn(async () => (opts.download ?? (() => streamOf([BYTES])))());
  const filePath = opts.filePath === undefined ? "/out/report.pdf" : opts.filePath;
  const showSaveDialog = vi.fn(async () =>
    filePath === null ? { canceled: true } : { canceled: false, filePath },
  );
  const handler = createAssetsExportHandler<undefined>({
    showSaveDialog,
    backend: {
      baseUrl: "https://api.example.com",
      getAccessToken: () => (opts.signedIn === false ? undefined : TOKEN),
      fetch: backendFetch,
    },
    fetch: downloadFetch,
    fs,
    getWindow: () => undefined,
    now: () => NOW,
    clock,
    notify,
    registerDrain: (d) => {
      drain = d;
    },
    subscribeAbort: (a) => {
      aborts.add(a);
      return () => aborts.delete(a);
    },
    log: (l) => logs.push(l),
    ...(opts.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: opts.allowInsecureLoopback } : {}),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });
  const fire = () => timers.filter((t) => !t.cleared).forEach((t) => t.fn());
  const abortAll = () => aborts.forEach((a) => a());
  return { handler, grantSignals, drain: () => drain, drainAll: () => drain.abortAll(), fs, backendFetch, downloadFetch, showSaveDialog, written, logs, timers, fire, notify, abortAll };
}

const noSecrets = (value: unknown, logs: string[]) => {
  const text = JSON.stringify(value) + logs.join("\n");
  expect(text).not.toContain("URL-SENTINEL");
  expect(text).not.toContain("user-token-SENTINEL");
};

describe("assets.export handler", () => {
  it("requests the grant with the user bearer and the default sanitized name", async () => {
    const { handler, backendFetch, showSaveDialog } = setup();
    await handler(cmd());
    const [url, init] = backendFetch.mock.calls[0] as unknown as [string, { headers: Record<string, string>; method: string }];
    expect(url).toBe(`https://api.example.com/v2/projects/${PROJECT}/source-revisions/${REVISION}/download`);
    expect(init.method).toBe("GET");
    expect(init.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(showSaveDialog).toHaveBeenCalledWith(undefined, { defaultPath: REVISION });
  });

  it("renames the verified temp file onto the chosen path", async () => {
    const { handler, fs, written, logs, downloadFetch } = setup();
    const res = await handler(cmd());
    expect(res).toEqual({ ok: true, statusCode: 200, result: { cancelled: false, saved: true } });
    expect(fs.openTemp).toHaveBeenCalledWith("/out");
    expect(fs.rename).toHaveBeenCalledWith("/out/.tmp.part", "/out/report.pdf");
    expect(fs.unlink).not.toHaveBeenCalled();
    expect(written).toHaveLength(1);
    const [dlUrl, dlInit] = downloadFetch.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(dlUrl).toBe(SIGNED);
    expect(JSON.stringify(Object.keys(dlInit))).not.toMatch(/headers/i);
    noSecrets(res, logs);
  });

  it("streams multiple chunks", async () => {
    const { handler, fs, written } = setup({ download: () => streamOf([BYTES.slice(0, 5), BYTES.slice(5)]) });
    expect(await handler(cmd())).toMatchObject({ ok: true, result: { saved: true } });
    expect(written).toHaveLength(2);
    expect(fs.rename).toHaveBeenCalled();
  });

  it("returns cancelled without fetching the signed URL", async () => {
    const { handler, downloadFetch, fs } = setup({ filePath: null });
    expect(await handler(cmd())).toEqual({ ok: true, statusCode: 200, result: { cancelled: true, saved: false } });
    expect(downloadFetch).not.toHaveBeenCalled();
    expect(fs.openTemp).not.toHaveBeenCalled();
  });

  it("unlinks the temp file and never renames on a hash mismatch", async () => {
    const { handler, fs, logs } = setup({ download: () => streamOf([new TextEncoder().encode("tampered")]) });
    const res = await handler(cmd());
    expect(res).toMatchObject({ ok: false, error: { code: "CHECKSUM_MISMATCH" } });
    expect(fs.rename).not.toHaveBeenCalled();
    expect(fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
    noSecrets(res, logs);
  });

  it("unlinks the temp file on a network error mid-stream", async () => {
    const { handler, fs, logs } = setup({
      download: () => streamOf([BYTES.slice(0, 4)], new Error(`reset ${SIGNED} ${TOKEN}`)),
    });
    const res = await handler(cmd());
    expect(res).toMatchObject({ ok: false, error: { code: "DOWNLOAD_FAILED", retryable: true } });
    expect(fs.rename).not.toHaveBeenCalled();
    expect(fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
    noSecrets(res, logs);
  });

  it("unlinks the temp file when the rename fails", async () => {
    const { handler, fs } = setup();
    vi.mocked(fs.rename).mockRejectedValue(new Error("EPERM"));
    expect(await handler(cmd())).toMatchObject({ ok: false });
    expect(fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
  });

  it("rejects non-https download URLs without fetching", async () => {
    for (const downloadUrl of ["http://files.example.com/x", "http://127.0.0.1/x", "file:///etc/passwd", "https://u:p@files.example.com/x"]) {
      const { handler, downloadFetch, fs, showSaveDialog } = setup({ grantBody: grant({ downloadUrl }) });
      expect(await handler(cmd())).toMatchObject({ ok: false, statusCode: 502, error: { code: "INVALID_RESPONSE" } });
      expect(downloadFetch).not.toHaveBeenCalled();
      expect(fs.openTemp).not.toHaveBeenCalled();
      expect(showSaveDialog).not.toHaveBeenCalled();
    }
  });

  it("allows http://127.0.0.1 only when loopback is enabled", async () => {
    const { handler, downloadFetch } = setup({
      grantBody: grant({ downloadUrl: "http://127.0.0.1:9000/x" }),
      allowInsecureLoopback: true,
    });
    expect(await handler(cmd())).toMatchObject({ ok: true });
    expect(downloadFetch).toHaveBeenCalled();
  });

  it("rejects a mismatched sourceRevisionId", async () => {
    const { handler, downloadFetch, fs } = setup({ grantBody: grant({ sourceRevisionId: PROJECT }) });
    expect(await handler(cmd())).toMatchObject({ ok: false, statusCode: 502, error: { code: "INVALID_RESPONSE" } });
    expect(downloadFetch).not.toHaveBeenCalled();
    expect(fs.openTemp).not.toHaveBeenCalled();
  });

  it("rejects a schema-invalid grant", async () => {
    const { handler, downloadFetch } = setup({ grantBody: { downloadUrl: SIGNED } });
    expect(await handler(cmd())).toMatchObject({ ok: false, statusCode: 502, error: { code: "INVALID_RESPONSE" } });
    expect(downloadFetch).not.toHaveBeenCalled();
  });

  it("answers a retryable 409 for an expired grant without fetching", async () => {
    const { handler, downloadFetch, showSaveDialog } = setup({ grantBody: grant({ expiresAt: "2026-10-19T00:00:00Z" }) });
    expect(await handler(cmd())).toMatchObject({
      ok: false,
      statusCode: 409,
      error: { code: "GRANT_EXPIRED", retryable: true },
    });
    expect(downloadFetch).not.toHaveBeenCalled();
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it("rejects a second concurrent export in the same session only", async () => {
    const { handler, showSaveDialog } = setup();
    let release: (v: { canceled: boolean }) => void = () => undefined;
    showSaveDialog.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    const first = handler(cmd());
    await vi.waitFor(() => expect(showSaveDialog).toHaveBeenCalled());
    expect(await handler(cmd())).toMatchObject({ ok: false, error: { code: "IPC_LIMIT_EXCEEDED" } });
    expect(await handler(cmd("s2"))).toMatchObject({ ok: true });
    release({ canceled: true });
    expect(await first).toMatchObject({ ok: true, result: { cancelled: true } });
    expect(await handler(cmd())).toMatchObject({ ok: true });
  });

  it("answers 403 CAPABILITY_NOT_ENABLED when signed out", async () => {
    const { handler, backendFetch } = setup({ signedIn: false });
    expect(await handler(cmd())).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(backendFetch).not.toHaveBeenCalled();
  });

  it("aborts a body over the size cap", async () => {
    const { handler, fs, written } = setup({
      maxBytes: 8,
      download: () => streamOf([BYTES.slice(0, 8), BYTES.slice(8, 9)]),
    });
    expect(await handler(cmd())).toMatchObject({ ok: false, statusCode: 413, error: { code: "IPC_LIMIT_EXCEEDED" } });
    expect(written).toHaveLength(1);
    expect(fs.rename).not.toHaveBeenCalled();
    expect(fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
  });

  it("accepts a body exactly at the size cap", async () => {
    const { handler } = setup({ maxBytes: BYTES.byteLength });
    expect(await handler(cmd())).toMatchObject({ ok: true, result: { saved: true } });
  });

  it("defaults the size cap to 2 GiB", () => {
    expect(MAX_EXPORT_BYTES).toBe(2 * 1024 * 1024 * 1024);
  });

  it("does not leak secrets when the backend call throws", async () => {
    const { handler, backendFetch, logs } = setup();
    backendFetch.mockRejectedValue(new Error(`boom ${TOKEN} ${SIGNED}`));
    const res = await handler(cmd());
    expect(res).toMatchObject({ ok: false });
    noSecrets(res, logs);
  });

  describe("long exports", () => {
    const gate = () => {
      let open!: () => void;
      const promise = new Promise<void>((r) => (open = r));
      return { promise, open };
    };
    const slowDownload = (g: { promise: Promise<void> }, chunks: Uint8Array[] = [BYTES]) => () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            await g.promise;
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        }),
      );
    const tick = () => new Promise((r) => setTimeout(r, 10));

    it("finishing in time returns the result without a notification", async () => {
      const t = setup();
      const res = await t.handler(cmd());
      expect(res).toMatchObject({ ok: true, result: { cancelled: false, saved: true } });
      expect(t.timers[0]?.ms).toBe(8000);
      expect(t.timers[0]?.cleared).toBe(true);
      await tick();
      expect(t.notify).not.toHaveBeenCalled();
    });

    it("returns EXPORT_IN_PROGRESS near the deadline, then notifies once with the file name only", async () => {
      const g = gate();
      const t = setup({ download: slowDownload(g) });
      const pending = t.handler(cmd());
      await tick();
      t.fire();
      const res = await pending;
      expect(res).toMatchObject({ ok: false, statusCode: 409, error: { code: "EXPORT_IN_PROGRESS", retryable: false } });
      expect(await t.handler(cmd())).toMatchObject({ error: { code: "IPC_LIMIT_EXCEEDED" } });
      g.open();
      await tick();
      expect(t.fs.rename).toHaveBeenCalledWith("/out/.tmp.part", "/out/report.pdf");
      expect(t.notify).toHaveBeenCalledTimes(1);
      expect(t.notify).toHaveBeenCalledWith({ body: "Đã lưu report.pdf" });
      noSecrets([res, t.notify.mock.calls], t.logs);
      expect(JSON.stringify(t.notify.mock.calls)).not.toContain("/out");
      // The slot is free again.
      expect(await t.handler(cmd())).toMatchObject({ ok: true });
    });

    it("answers before the dispatcher deadline so withDeadline never throws", async () => {
      const g = gate();
      const t = setup({ download: slowDownload(g) });
      const deadlineTimers: Array<() => void> = [];
      const deadlineClock = {
        setTimeout: (fn: () => void) => (deadlineTimers.push(fn), deadlineTimers.length),
        clearTimeout: () => undefined,
      };
      const pending = withDeadline(t.handler(cmd()), 10_000, deadlineClock);
      await tick();
      t.fire(); // handler's timer (8000 ms) fires first; the 10 000 ms deadline never does
      await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "EXPORT_IN_PROGRESS" } });
      g.open();
      await tick();
    });

    it("notifies a failure and cleans up on a checksum mismatch after EXPORT_IN_PROGRESS", async () => {
      const g = gate();
      const t = setup({ download: slowDownload(g, [new TextEncoder().encode("tampered")]) });
      const pending = t.handler(cmd());
      await tick();
      t.fire();
      expect(await pending).toMatchObject({ error: { code: "EXPORT_IN_PROGRESS" } });
      g.open();
      await tick();
      expect(t.fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
      expect(t.fs.rename).not.toHaveBeenCalled();
      expect(t.notify).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(t.notify.mock.calls)).toContain("report.pdf");
      expect(JSON.stringify(t.notify.mock.calls)).not.toContain("Đã lưu");
      noSecrets(t.notify.mock.calls, t.logs);
    });

    it("aborts a running export on sign-out: temp removed, no notification", async () => {
      const g = gate();
      const t = setup({ download: slowDownload(g) });
      const pending = t.handler(cmd());
      await tick();
      t.fire();
      await pending;
      t.abortAll();
      g.open();
      await tick();
      expect(t.fs.rename).not.toHaveBeenCalled();
      expect(t.fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
      expect(t.notify).not.toHaveBeenCalled();
    });

    it("abort while temp.close() is pending: no rename, temp unlinked", async () => {
      let release!: () => void;
      const closeGate = new Promise<void>((r) => (release = r));
      const t = setup({ closeGate });
      const pending = t.handler(cmd());
      await tick();
      t.abortAll();
      release();
      await pending;
      expect(t.fs.rename).not.toHaveBeenCalled();
      expect(t.fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
      expect(t.notify).not.toHaveBeenCalled();
    });

    it("sign-out while the grant is pending aborts its fetch and never opens the dialog", async () => {
      let release!: () => void;
      const grantGate = new Promise<void>((r) => (release = r));
      const t = setup({ grantGate });
      const pending = t.handler(cmd());
      await tick();
      t.abortAll();
      expect(t.grantSignals[0]?.aborted).toBe(true);
      release();
      expect(await pending).toMatchObject({ ok: false, error: { code: "CANCELLED" } });
      expect(t.showSaveDialog).not.toHaveBeenCalled();
    });

    it("abortAll resolves only after the running export cleaned up its temp file", async () => {
      const g = gate();
      const t = setup({ download: slowDownload(g) });
      const pending = t.handler(cmd());
      await tick();
      t.fire();
      await pending;
      const drained = t.drainAll();
      g.open();
      await drained;
      expect(t.fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
      expect(t.fs.rename).not.toHaveBeenCalled();
      expect(t.notify).not.toHaveBeenCalled();
    });

    it("before-quit with a running export defers the quit until its temp file is removed", async () => {
      const g = gate();
      const t = setup({ download: slowDownload(g) });
      const pending = t.handler(cmd());
      await tick();
      t.fire();
      await pending;
      const files = new Set(["/out/.tmp.part"]);
      vi.mocked(t.fs.unlink).mockImplementation(async (file: string) => {
        files.delete(file);
      });
      const leftAtQuit: string[][] = [];
      const quit = vi.fn(() => leftAtQuit.push([...files]));
      const onBeforeQuit = createQuitDrain({ drain: t.drain, quit, clock: { setTimeout: () => 0, clearTimeout: () => undefined } });
      const event = { preventDefault: vi.fn() };
      onBeforeQuit(event);
      expect(event.preventDefault).toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();
      g.open();
      await tick();
      expect(leftAtQuit).toEqual([[]]);
      expect(t.fs.rename).not.toHaveBeenCalled();
      expect(t.notify).not.toHaveBeenCalled();
    });

    it("real dispatcher, one fake clock: EXPORT_IN_PROGRESS before the deadline, nothing changes after it", async () => {
      const g = gate();
      const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
      const clock = {
        setTimeout: (fn: () => void, ms: number) => {
          const t = { fn, ms, cleared: false };
          timers.push(t);
          return t;
        },
        clearTimeout: (h: unknown) => {
          (h as { cleared: boolean }).cleared = true;
        },
      };
      const advanceTo = (ms: number) => timers.filter((t) => !t.cleared && t.ms <= ms).forEach((t) => ((t.cleared = true), t.fn()));
      const t = setup({ download: slowDownload(g) });
      const handler = createAssetsExportHandler<undefined>({
        showSaveDialog: t.showSaveDialog,
        backend: { baseUrl: "https://api.example.com", getAccessToken: () => TOKEN, fetch: t.backendFetch },
        fetch: t.downloadFetch,
        fs: t.fs,
        getWindow: () => undefined,
        now: () => NOW,
        clock,
        notify: t.notify,
        log: () => undefined,
      });
      const dispatcher = createDispatcher({
        policy: { enabledPhases: new Set(RELEASE_PHASES), authState: "SIGNED_IN", userCapabilities: new Set() },
        intentStore: new InMemoryIntentStore(),
        inFlight: new InFlightTracker(),
        clock,
        actorId: "actor-1",
        handlers: { "assets.export": handler },
      });
      const SESSION = "00000000-0000-4000-8000-000000000101";
      const frame = JSON.stringify({
        bridgeVersion: BRIDGE_VERSION,
        requestId: "00000000-0000-4000-8000-000000000102",
        rendererSessionId: SESSION,
        method: "assets.export",
        timeoutMs: 10_000,
        payload: { projectId: PROJECT, assetRevisionId: REVISION },
      });
      const ctx = {
        expectedSessionId: SESSION,
        sender: { webContentsId: 3, frameId: 1, isMainFrame: true, origin: "app://mach-bim" },
        boundWebContentsId: 3,
        boundFrameId: 1,
      };
      const pending = dispatcher.dispatch(frame, ctx);
      await tick();
      advanceTo(8000);
      const res = await pending;
      expect(JSON.stringify(res)).toContain("EXPORT_IN_PROGRESS");
      expect(JSON.stringify(res)).not.toContain("DEADLINE_EXCEEDED");
      advanceTo(10_000);
      await tick();
      g.open();
      await tick();
      expect(t.fs.rename).toHaveBeenCalledTimes(1);
      expect(t.notify).toHaveBeenCalledTimes(1);
      expect(t.notify).toHaveBeenCalledWith({ body: "Đã lưu report.pdf" });
    });
  });
});
