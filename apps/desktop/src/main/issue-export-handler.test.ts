import { describe, expect, it, vi } from "vitest";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand } from "@mach-bim/bridge-core";
import { EXPORT_DEADLINE_MARGIN_MS } from "./export-handler.js";
import type { ExportFs } from "./export-handler.js";
import { createIssueExportHandler, exportFilename } from "./issue-export-handler.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const USER = "33333333-3333-4333-8333-333333333333";
const TOKEN = "user-token-SENTINEL";
const SESSION = "00000000-0000-4000-8000-0000000000a1";
const REQUEST = "00000000-0000-4000-8000-0000000000b3";

const cmd = (query: Record<string, unknown> = {}, session = SESSION): BridgeCommand => ({
  bridgeVersion: BRIDGE_VERSION,
  requestId: REQUEST,
  rendererSessionId: session,
  method: "assets.exportIssues",
  timeoutMs: 60_000,
  payload: { projectId: PROJECT, query },
});

const csv = (chunks: Uint8Array[], headers: Record<string, string> = {}, status = 200) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(chunk);
        c.close();
      },
    }),
    { status, headers },
  );

function setup(opts: { response?: () => Response; filePath?: string | null; maxBytes?: number; signedIn?: boolean } = {}) {
  let abortAll: () => void = () => undefined;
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
  const fetch = vi.fn(async (_url: string, _init: unknown) => (opts.response ?? (() => csv([new TextEncoder().encode("a,b\n")])))());
  const filePath = opts.filePath === undefined ? "/out/issues.csv" : opts.filePath;
  const showSaveDialog = vi.fn(async (_w: undefined, _o: { defaultPath: string; filters: unknown }) =>
    filePath === null ? { canceled: true } : { canceled: false, filePath },
  );
  const handler = createIssueExportHandler<undefined>({
    showSaveDialog,
    backend: { baseUrl: "https://api.example.com", getAccessToken: () => (opts.signedIn === false ? undefined : TOKEN), fetch },
    fs,
    getWindow: () => undefined,
    subscribeAbort: (abort) => {
      abortAll = abort;
      return () => undefined;
    },
    ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
  });
  return { handler, fs, fetch, showSaveDialog, written, abortAll: () => abortAll() };
}

const errorBody = (code: string, details?: Record<string, unknown>, status = 422) =>
  new Response(
    JSON.stringify({ code, message: "too many rows", correlationId: "44444444-4444-4444-8444-444444444444", retryable: false, ...(details ? { details } : {}) }),
    { status, headers: { "content-type": "application/json" } },
  );

describe("assets.exportIssues handler", () => {
  it("calls the export URL with exactly the query and the bearer", async () => {
    const { handler, fetch } = setup();
    await handler(cmd({ status: "OPEN", createdBy: USER, awaitingMyReview: true }));
    const [url, init] = fetch.mock.calls[0] as unknown as [string, { headers: Record<string, string>; method: string }];
    expect(url).toBe(`https://api.example.com/v2/projects/${PROJECT}/issues/export?status=OPEN&createdBy=${USER}&awaitingMyReview=true`);
    expect(init.method).toBe("GET");
    expect(init.headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
  });

  it("rejects unknown query keys without fetching", async () => {
    const { handler, fetch, showSaveDialog } = setup();
    expect(await handler(cmd({ status: "OPEN", evil: "1" }))).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    expect(fetch).not.toHaveBeenCalled();
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it("is disabled when signed out", async () => {
    const { handler, fetch } = setup({ signedIn: false });
    expect(await handler(cmd())).toMatchObject({ ok: false, statusCode: 403, error: { code: "CAPABILITY_NOT_ENABLED" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("maps a 422 EXPORT_TOO_LARGE to its code and details without opening the dialog", async () => {
    const { handler, showSaveDialog } = setup({ response: () => errorBody("EXPORT_TOO_LARGE", { limit: 50000 }) });
    expect(await handler(cmd())).toMatchObject({
      ok: false,
      statusCode: 422,
      error: { code: "EXPORT_TOO_LARGE", details: { limit: 50000 } },
    });
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it("answers a network failure with a retryable error", async () => {
    const { handler, fetch } = setup();
    fetch.mockRejectedValueOnce(new Error(`boom ${TOKEN}`));
    const outcome = await handler(cmd());
    expect(outcome).toMatchObject({ ok: false, error: { retryable: true } });
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  it("saves through temp + rename and returns neither path nor token", async () => {
    const { handler, fs, written, showSaveDialog } = setup({
      response: () => csv([new TextEncoder().encode("a,b\n")], { "content-disposition": 'attachment; filename="issues-2026.csv"' }),
    });
    const outcome = await handler(cmd());
    expect(outcome).toEqual({ ok: true, statusCode: 200, result: { cancelled: false, saved: true } });
    expect(showSaveDialog.mock.calls[0]![1]).toEqual({
      defaultPath: "issues-2026.csv",
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    expect(fs.openTemp).toHaveBeenCalledWith("/out");
    expect(fs.rename).toHaveBeenCalledWith("/out/.tmp.part", "/out/issues.csv");
    expect(written).toHaveLength(1);
    const text = JSON.stringify(outcome);
    expect(text).not.toContain("/out");
    expect(text).not.toContain(TOKEN);
  });

  it("cancel writes nothing", async () => {
    const { handler, fs } = setup({ filePath: null });
    expect(await handler(cmd())).toEqual({ ok: true, statusCode: 200, result: { cancelled: true, saved: false } });
    expect(fs.openTemp).not.toHaveBeenCalled();
    expect(fs.rename).not.toHaveBeenCalled();
  });

  it("aborts over the cap, removes the temp file and leaves the target alone", async () => {
    const { handler, fs } = setup({
      maxBytes: 8,
      response: () => csv([new Uint8Array(5), new Uint8Array(5)]),
    });
    expect(await handler(cmd())).toMatchObject({ ok: false, statusCode: 413, error: { code: "IPC_LIMIT_EXCEEDED" } });
    expect(fs.unlink).toHaveBeenCalledWith("/out/.tmp.part");
    expect(fs.rename).not.toHaveBeenCalled();
  });

  it("writes nothing when the bridge deadline passes while the save dialog is open", async () => {
    const t = setup();
    t.showSaveDialog.mockImplementationOnce(async () => {
      await new Promise((r) => setTimeout(r, 150));
      return { canceled: false, filePath: "/out/issues.csv" };
    });
    const outcome = await t.handler({ ...cmd(), timeoutMs: EXPORT_DEADLINE_MARGIN_MS + 50 });
    expect(outcome).toMatchObject({ ok: false, statusCode: 504, error: { code: "DEADLINE_EXCEEDED" } });
    expect(t.fs.openTemp).not.toHaveBeenCalled();
    expect(t.fs.rename).not.toHaveBeenCalled();
  });

  it("writes nothing when signed out while the save dialog is open", async () => {
    const t = setup();
    t.showSaveDialog.mockImplementationOnce(async () => {
      t.abortAll();
      return { canceled: false, filePath: "/out/issues.csv" };
    });
    expect(await t.handler(cmd())).toMatchObject({ ok: false, statusCode: 499, error: { code: "CANCELLED" } });
    expect(t.fs.openTemp).not.toHaveBeenCalled();
    expect(t.fs.rename).not.toHaveBeenCalled();
  });

  it("rejects a second concurrent export with 409 EXPORT_IN_PROGRESS", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup();
    t.fetch.mockImplementationOnce(async () => {
      await gate;
      return csv([new Uint8Array(1)]);
    });
    const first = t.handler(cmd());
    expect(await t.handler(cmd())).toMatchObject({ ok: false, statusCode: 409, error: { code: "EXPORT_IN_PROGRESS" } });
    release();
    expect(await first).toMatchObject({ ok: true });
  });
});

describe("exportFilename", () => {
  it.each([
    ["attachment; filename=\"../../evil.exe\"", "issues.csv"],
    ["attachment; filename=\"../../evil.csv\"", "evil.csv"],
    ["attachment; filename=\"a b.csv\"", "issues.csv"],
    ["attachment; filename*=UTF-8''report%202.csv", "issues.csv"],
    ["attachment; filename*=UTF-8''report-2.csv", "report-2.csv"],
    ["attachment", "issues.csv"],
    [null, "issues.csv"],
  ])("%s -> %s", (header, expected) => {
    expect(exportFilename(header)).toBe(expected);
  });
});
