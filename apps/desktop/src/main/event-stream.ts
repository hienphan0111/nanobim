import { randomUUID } from "node:crypto";
import { BRIDGE_LIMITS, BRIDGE_VERSION, BackendRequestError, buildBackendRequest } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler, HandlerOutcome, RendererSessionRegistry } from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import { EVENT_CHANNEL } from "@mach-bim/desktop-preload";
import type { SubscriptionSource } from "./events.js";

export const MAX_SUBSCRIPTIONS_PER_SESSION = 8;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const MAX_EVENT_ID_LENGTH = 1024;

export interface SseMessage {
  id: string | undefined;
  data: string;
}

/** Thrown when a line or event exceeds the byte cap; the caller closes the stream. */
export class SseOverflowError extends Error {
  constructor() {
    super("SSE event exceeds the size limit");
    this.name = "SseOverflowError";
  }
}

/**
 * Minimal SSE parser: `id:` and `data:` fields (multi-line data joined by `\n`), comment and
 * heartbeat lines ignored. Both the unterminated line and the pending event are capped.
 */
export class SseParser {
  private buffer = "";
  private skipLf = false;
  private data: string[] = [];
  private dataBytes = 0;
  private id: string | undefined;

  constructor(private readonly maxBytes: number = BRIDGE_LIMITS.maxFrameBytes) {}

  push(text: string): SseMessage[] {
    const out: SseMessage[] = [];
    let start = 0;
    if (this.skipLf && text.startsWith("\n")) start = 1;
    if (text.length > 0) this.skipLf = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (ch !== "\n" && ch !== "\r") continue;
      this.line(this.buffer + text.slice(start, i), out);
      this.buffer = "";
      if (ch === "\r") {
        if (text[i + 1] === "\n") i++;
        else if (i + 1 === text.length) this.skipLf = true;
      }
      start = i + 1;
    }
    this.buffer += text.slice(start);
    if (Buffer.byteLength(this.buffer, "utf8") > this.maxBytes) throw new SseOverflowError();
    return out;
  }

  private line(line: string, out: SseMessage[]): void {
    if (Buffer.byteLength(line, "utf8") > this.maxBytes) throw new SseOverflowError();
    if (line === "") {
      if (this.data.length > 0) out.push({ id: this.id, data: this.data.join("\n") });
      this.data = [];
      this.dataBytes = 0;
      this.id = undefined;
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.dataBytes += Buffer.byteLength(value, "utf8") + 1;
      if (this.dataBytes > this.maxBytes) throw new SseOverflowError();
      this.data.push(value);
    } else if (field === "id" && !value.includes("\0")) {
      this.id = value;
    }
  }
}

/** The part of Electron's WebContents the relay needs. */
export interface EventSink {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, frame: unknown): void;
  once(event: "destroyed", listener: () => void): unknown;
  removeListener(event: "destroyed", listener: () => void): unknown;
}

export interface EventStreamInit {
  method: "GET";
  headers: Record<string, string>;
  redirect: "error";
  signal: AbortSignal;
}

export interface EventStreamSourceOptions {
  baseUrl: string;
  getAccessToken: () => string | undefined;
  fetch: (url: string, init: EventStreamInit) => Promise<Response>;
  registry: Pick<RendererSessionRegistry, "current" | "onSessionClosed">;
  /** The webContents bound to a renderer session, if it is still alive. */
  getSink: (rendererSessionId: string) => EventSink | undefined;
  allowInsecureLoopback?: boolean;
  log?: (line: string) => void;
  /** Resolves after `ms`, or immediately once `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  maxSubscriptionsPerSession?: number;
}

export type OpenResult = { ok: true; subscriptionId: string } | { ok: false; reason: "limit" | "no-session" | "no-token" };

export interface EventStreamSource extends SubscriptionSource {
  open(command: BridgeCommand, lastEventId: string | undefined): OpenResult;
  closeAll(): void;
}

interface Entry {
  rendererSessionId: string;
  abort: AbortController;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

type Outcome = "dropped" | "closed";

export function createEventStreamSource(opts: EventStreamSourceOptions): EventStreamSource {
  const sleep = opts.sleep ?? defaultSleep;
  const maxPerSession = opts.maxSubscriptionsPerSession ?? MAX_SUBSCRIPTIONS_PER_SESSION;
  const entries = new Map<string, Entry>();

  const countFor = (sessionId: string): number => {
    let n = 0;
    for (const e of entries.values()) if (e.rendererSessionId === sessionId) n++;
    return n;
  };

  const abortWhere = (pred: (e: Entry) => boolean): void => {
    for (const [id, e] of [...entries]) {
      if (!pred(e)) continue;
      entries.delete(id);
      e.abort.abort();
    }
  };

  // A reload or replaced binding issues a new session id: the old subscriptions die with it.
  opts.registry.onSessionClosed((sessionId) => abortWhere((e) => e.rendererSessionId === sessionId));

  // Log lines never carry payloads, URLs or headers.
  const log = (line: string): void => opts.log?.(line);

  async function run(subscriptionId: string, entry: Entry, command: BridgeCommand, initial: string | undefined): Promise<void> {
    const { rendererSessionId } = entry;
    const { signal } = entry.abort;
    const projectId = (command.payload["path"] as { projectId: string }).projectId;
    const initialQuery = command.payload["query"];
    let lastEventId = initial;
    let firstRequest = true;
    let sequence = 0;
    let gapPending = false;
    let dropped = 0;
    let attempt = 0;

    const sink = (): EventSink | undefined => {
      if (signal.aborted) return undefined;
      const wc = opts.getSink(rendererSessionId);
      if (!wc || wc.isDestroyed() || opts.registry.current(wc.id) !== rendererSessionId) return undefined;
      return wc;
    };

    const drop = (reason: string): void => {
      dropped += 1;
      log(JSON.stringify({ event: "desktop.events.frame.dropped", reason, dropped }));
    };

    const relay = (message: SseMessage): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.data);
      } catch {
        return drop("invalid-json");
      }
      if (!validate("event-envelope", parsed).ok) return drop("invalid-envelope");
      const envelope = parsed as { eventId: string; projectId: string };
      if (envelope.projectId !== projectId) return drop("wrong-project");
      const target = sink();
      if (!target) return;
      sequence += 1;
      gapPending = false;
      attempt = 0;
      lastEventId = envelope.eventId;
      target.send(EVENT_CHANNEL, { bridgeVersion: BRIDGE_VERSION, rendererSessionId, subscriptionId, sequence, event: parsed });
    };

    const connect = async (): Promise<Outcome> => {
      const token = opts.getAccessToken();
      if (token === undefined || token === "") return "closed";
      let request;
      try {
        // Only the first connection honors the renderer's afterEventId; later ones resume by Last-Event-ID.
        const payload: Record<string, unknown> = { path: { projectId } };
        if (firstRequest && initialQuery !== undefined) payload["query"] = initialQuery;
        request = buildBackendRequest(
          { ...command, payload },
          {
            baseUrl: opts.baseUrl,
            accessToken: token,
            ...(opts.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: opts.allowInsecureLoopback } : {}),
          },
        );
      } catch {
        return "closed";
      }
      firstRequest = false;
      const headers: Record<string, string> = { ...request.headers, Accept: "text/event-stream" };
      if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
      let response: Response;
      try {
        response = await opts.fetch(request.url, { method: "GET", headers, redirect: "error", signal });
      } catch {
        return "dropped";
      }
      if (response.status === 410) {
        await response.body?.cancel().catch(() => undefined);
        // The cursor expired. Reopen from the live tail and deliberately skip one sequence number:
        // the renderer's sequencer sees the jump, pauses and calls onGap, which refetches a snapshot
        // and resyncs. That way events lost to the expired cursor are never dropped silently (ch. 05:63).
        lastEventId = undefined;
        if (!gapPending) {
          sequence += 1;
          gapPending = true;
        }
        return "dropped";
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        return "closed";
      }
      if (response.status >= 500) {
        await response.body?.cancel().catch(() => undefined);
        return "dropped";
      }
      if (response.status !== 200 || response.body === null) {
        await response.body?.cancel().catch(() => undefined);
        return "closed";
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      const parser = new SseParser();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || signal.aborted) return "dropped";
          for (const message of parser.push(decoder.decode(value, { stream: true }))) {
            if (signal.aborted) return "dropped";
            relay(message);
          }
        }
      } catch (error) {
        return error instanceof SseOverflowError ? "closed" : "dropped";
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    };

    try {
      while (!signal.aborted) {
        const outcome = await connect();
        if (outcome === "closed" || signal.aborted) return;
        await sleep(Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS), signal);
        attempt += 1;
      }
    } finally {
      if (entries.get(subscriptionId) === entry) entries.delete(subscriptionId);
      entry.abort.abort();
    }
  }

  return {
    open(command, lastEventId) {
      const rendererSessionId = command.rendererSessionId;
      if (!opts.getSink(rendererSessionId)) return { ok: false, reason: "no-session" };
      if (!opts.getAccessToken()) return { ok: false, reason: "no-token" };
      if (countFor(rendererSessionId) >= maxPerSession) return { ok: false, reason: "limit" };
      const subscriptionId = randomUUID();
      const entry: Entry = { rendererSessionId, abort: new AbortController() };
      entries.set(subscriptionId, entry);
      const wc = opts.getSink(rendererSessionId);
      if (wc) {
        const onDestroyed = () => abortWhere((e) => e === entry);
        wc.once("destroyed", onDestroyed);
        entry.abort.signal.addEventListener("abort", () => wc.removeListener("destroyed", onDestroyed), { once: true });
      }
      void run(subscriptionId, entry, command, lastEventId).catch(() => undefined);
      return { ok: true, subscriptionId };
    },
    cancel(rendererSessionId, subscriptionId) {
      const entry = entries.get(subscriptionId);
      if (entry?.rendererSessionId !== rendererSessionId) return;
      entries.delete(subscriptionId);
      entry.abort.abort();
    },
    closeAll() {
      abortWhere(() => true);
    },
  };
}

const fail = (statusCode: number, code: string, message: string): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable: false },
});

const validId = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_EVENT_ID_LENGTH && !/[\r\n\0]/.test(v);

/** `shared.getEvents`: opens a stream for the calling renderer session and answers with its id and cursor. */
export function createGetEventsHandler(source: EventStreamSource): BridgeHandler {
  return async (command) => {
    const { path, query, header } = command.payload as {
      path?: { projectId?: unknown };
      query?: { afterEventId?: unknown };
      header?: { "Last-Event-ID"?: unknown };
    };
    const headerId = header?.["Last-Event-ID"];
    const afterId = query?.afterEventId;
    if (typeof path?.projectId !== "string" || (headerId !== undefined && !validId(headerId)) || (afterId !== undefined && !validId(afterId))) {
      return fail(400, "VALIDATION_FAILED", "Command failed validation");
    }
    // Last-Event-ID wins over the query cursor, as for a reconnecting EventSource.
    const cursor = headerId ?? afterId;
    try {
      const opened = source.open(command, cursor);
      if (opened.ok) return { ok: true, statusCode: 200, result: { subscriptionId: opened.subscriptionId, cursor: cursor ?? null } };
      if (opened.reason === "limit") return fail(429, "IPC_LIMIT_EXCEEDED", "Too many open subscriptions");
      return fail(403, "CAPABILITY_NOT_ENABLED", "Method is not enabled");
    } catch (error) {
      if (error instanceof BackendRequestError) return fail(400, "VALIDATION_FAILED", "Command failed validation");
      return fail(500, "INTERNAL", "Internal error");
    }
  };
}
