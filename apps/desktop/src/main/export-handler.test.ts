import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import { MAX_EXPORT_BYTES, createAssetsExportHandler } from "./export-handler.js";
import type { ExportFs } from "./export-handler.js";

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
  timeoutMs: 1000,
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
  } = {},
) {
  const written: Uint8Array[] = [];
  const fs: ExportFs = {
    openTemp: vi.fn(async (dir: string) => ({
      path: `${dir}/.tmp.part`,
      write: async (c: Uint8Array) => {
        written.push(c);
      },
      close: async () => undefined,
    })),
    rename: vi.fn(async () => undefined),
    unlink: vi.fn(async () => undefined),
  };
  const logs: string[] = [];
  const backendFetch = vi.fn(async () => json(opts.grantBody ?? grant()));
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
    log: (l) => logs.push(l),
    ...(opts.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: opts.allowInsecureLoopback } : {}),
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });
  return { handler, fs, backendFetch, downloadFetch, showSaveDialog, written, logs };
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
});
