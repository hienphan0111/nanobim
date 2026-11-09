import type { Duplex } from "node:stream";
import {
  AgentChannelClient,
  AgentChannelError,
  FrameError,
  createHello,
  verifyHelloAck,
  type ChannelClock,
} from "@mach-bim/agent-channel";
import { validate } from "@mach-bim/contracts";
import type { ListeningContext, ListeningReport } from "./agent-supervisor";

export const HELLO_DEADLINE_MS = 10_000;
export const PING_INTERVAL_MS = 30_000;
export const PING_DEADLINE_MS = 5_000;
export const CREDENTIAL_DEADLINE_MS = 5_000;
export const LOCAL_DEADLINE_MS = 5_000;
/** Image export in Revit is slow; the whole capture round trip gets 25 s. */
export const CAPTURE_DEADLINE_MS = 25_000;
/** Focus waits up to 20 s in the agent for the add-in; main allows 25 s for the round trip. */
export const FOCUS_DEADLINE_MS = 25_000;
/** Budget for reading a whole viewpoint image (all chunks) in main; each chunk request has LOCAL_DEADLINE_MS. */
export const IMAGE_DEADLINE_MS = 10_000;
export const BINDINGS_DEADLINE_MS = 5_000;

const SET_CAPABILITY = "agent.setDeviceCredential";
const CLEAR_CAPABILITY = "agent.clearDeviceCredential";
const BINDINGS_CAPABILITY = "agent.setProjectBindings";

export type ProjectBindingsResult = "OK" | "UNSUPPORTED" | { kind: "FAILED"; code: string };

export interface ProjectBindingsChannel {
  setProjectBindings(payload: {
    projectId: string;
    bindings: { bindingId: string; identityKind: string; documentKey: string }[];
  }): Promise<ProjectBindingsResult>;
}

export type DeviceCredentialResult = "OK" | "UNSUPPORTED" | "FAILED";

export interface DeviceCredentialChannel {
  set(credential: { deviceId: string; token: string; expiresAt: string }): Promise<DeviceCredentialResult>;
  clear(): Promise<DeviceCredentialResult>;
}

export type LocalMethod =
  | "local.localHandshake"
  | "local.localContext"
  | "local.listOpenDocuments"
  | "local.startSnapshot"
  | "local.getSnapshotPage"
  | "local.captureViewpoint"
  | "local.focusViewpoint"
  | "agent.readViewpointImage"
  | "agent.focusTarget";

export type LocalRequestOutcome =
  | { kind: "OK"; result: unknown } // already validated against the method's result schema
  | { kind: "UNSUPPORTED" } // capability not in the ack
  | { kind: "UNAVAILABLE" } // link not ready/ended, channel closed, invalid payload, late reply
  | { kind: "AGENT_ERROR"; code: string } // agent error reply code, or client-side DEADLINE_EXCEEDED/BACKPRESSURE
  | { kind: "PROTOCOL_VIOLATION" }; // link has been failed as incompatible

export interface LocalAgentChannel {
  request(method: LocalMethod, payload: object): Promise<LocalRequestOutcome>;
}

const LOCAL_METHODS: readonly LocalMethod[] = [
  "local.localHandshake",
  "local.localContext",
  "local.listOpenDocuments",
  "local.startSnapshot",
  "local.getSnapshotPage",
  "local.captureViewpoint",
  "local.focusViewpoint",
  "agent.readViewpointImage",
  "agent.focusTarget",
];
const LOCAL_DEADLINE: Partial<Record<LocalMethod, number>> = {
  "local.captureViewpoint": CAPTURE_DEADLINE_MS,
  "local.focusViewpoint": FOCUS_DEADLINE_MS,
  "agent.focusTarget": FOCUS_DEADLINE_MS,
};
/** Snapshot/capture methods carry a {path, header?, body? | query?} envelope that validLocalRequest checks itself. */
type EnvelopeLocalMethod = "local.startSnapshot" | "local.getSnapshotPage" | "local.captureViewpoint" | "local.focusViewpoint";
const LOCAL_REQUEST_SCHEMA: Record<Exclude<LocalMethod, EnvelopeLocalMethod>, string> = {
  "local.localHandshake": "bridge-handshake-request",
  "local.localContext": "context-request",
  // Strict empty object (the same schema as the pipe-only empty payloads).
  "local.listOpenDocuments": "agent-device-credential-clear",
  "agent.readViewpointImage": "agent-viewpoint-image-read",
  "agent.focusTarget": "agent-focus-target",
};
const LOCAL_RESULT_SCHEMA: Record<LocalMethod, string> = {
  "local.localHandshake": "context-result",
  "local.localContext": "context-result",
  "local.listOpenDocuments": "open-document-list",
  "local.startSnapshot": "snapshot-page",
  "local.getSnapshotPage": "snapshot-page",
  "local.captureViewpoint": "viewpoint",
  "local.focusViewpoint": "focus-result",
  "agent.readViewpointImage": "agent-viewpoint-image-chunk",
  "agent.focusTarget": "focus-result",
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasOnlyKeys = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
  isRecord(v) && Object.keys(v).every((k) => keys.includes(k));

/** Request-side validation; the agent re-validates, this only rejects malformed envelopes before sending. */
function validLocalRequest(method: LocalMethod, payload: object): boolean {
  if (method === "local.startSnapshot") {
    if (!hasOnlyKeys(payload, ["path", "header", "body"])) return false;
    const { path, header, body } = payload;
    return (
      hasOnlyKeys(path, ["projectId"]) &&
      typeof path["projectId"] === "string" &&
      hasOnlyKeys(header, ["Idempotency-Key"]) &&
      typeof header["Idempotency-Key"] === "string" &&
      validate("snapshot-request", body).ok
    );
  }
  if (method === "local.captureViewpoint" || method === "local.focusViewpoint") {
    if (!hasOnlyKeys(payload, ["path", "header", "body"])) return false;
    const { path, header, body } = payload;
    return (
      hasOnlyKeys(path, ["projectId"]) &&
      typeof path["projectId"] === "string" &&
      hasOnlyKeys(header, ["Idempotency-Key"]) &&
      typeof header["Idempotency-Key"] === "string" &&
      validate(method === "local.focusViewpoint" ? "focus-request" : "capture-request", body).ok
    );
  }
  if (method === "local.getSnapshotPage") {
    if (!hasOnlyKeys(payload, ["path", "query"])) return false;
    const { path, query } = payload;
    if (!hasOnlyKeys(path, ["projectId", "snapshotId"])) return false;
    if (typeof path["projectId"] !== "string" || typeof path["snapshotId"] !== "string") return false;
    return query === undefined || (hasOnlyKeys(query, ["cursor"]) && (query["cursor"] === undefined || typeof query["cursor"] === "string"));
  }
  return validate(LOCAL_REQUEST_SCHEMA[method], payload).ok;
}

export interface AgentLinkDeps {
  connect(pipePath: string): Duplex;
  clock: ChannelClock;
  clientInstanceId: string;
  clientBuildHash(): Promise<string>;
  clientProcessId: number;
  log(line: string): void;
  /** Called right after report.ready() on each new verified hello, while the link is ready. */
  onReady?(channel: DeviceCredentialChannel, local: LocalAgentChannel, bindings: ProjectBindingsChannel): void;
  /** Called once when a ready link ends (offline, incompatible or close()). */
  onClosed?(): void;
}

const HELLO_ERROR_CODES = new Set(["AGENT_BUILD_HASH_MISMATCH", "PEER_MISMATCH", "HELLO_INVALID"]);

function replyError(reply: unknown): string | undefined {
  if (!validate("agent-channel-reply", reply).ok) return undefined;
  const r = reply as { ok: boolean; error?: { code?: unknown } };
  if (r.ok) return "";
  return typeof r.error?.code === "string" ? r.error.code : undefined;
}

// The agent accepts only canonical lowercase uuids; the schema's uuid format is case-insensitive.
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validBindingsPayload(payload: Parameters<ProjectBindingsChannel["setProjectBindings"]>[0]): boolean {
  return (
    validate("agent-project-bindings", payload).ok &&
    CANONICAL_UUID.test(payload.projectId) &&
    payload.bindings.every((b) => CANONICAL_UUID.test(b.bindingId))
  );
}

/** The client destroys the channel with a FrameError cause on protocol violations. */
function isViolation(err: unknown): boolean {
  return err instanceof AgentChannelError && err.cause instanceof FrameError;
}

export function createAgentLink(
  deps: AgentLinkDeps,
): (ctx: ListeningContext, report: ListeningReport) => { close(): void } {
  return (ctx, report) => {
    // "hello": awaiting the ack; "ready": ack accepted; "ended": a terminal
    // report was made or close() was called. Only one transition out of each.
    let phase: "hello" | "ready" | "ended" = "hello";
    let pingTimer: unknown;
    let stream: Duplex | undefined;
    let granted = { set: false, clear: false };
    let grantedBindings = false;
    const grantedLocal = new Set<LocalMethod>();

    const clearPing = () => {
      if (pingTimer !== undefined) deps.clock.clearTimeout(pingTimer);
      pingTimer = undefined;
    };

    const end = () => {
      const wasReady = phase === "ready";
      phase = "ended";
      clearPing();
      stream?.destroy();
      if (wasReady) {
        try {
          deps.onClosed?.();
        } catch {
          // A consumer failure must not prevent the terminal report.
        }
      }
    };

    const fail = (kind: "offline" | "incompatible", reason: string) => {
      if (phase === "ended") return;
      end();
      deps.log(`agent.link ${kind} ${reason}`);
      report[kind](reason);
    };

    const close = () => {
      if (phase !== "ended") end();
    };

    /**
     * Sends a request whose success result must be the empty object
     * (agent-device-credential-clear). Returns the failure code, or "CLOSED"
     * when the link left ready before the reply (a late reply is ignored).
     */
    const emptyResultRequest = async (
      c: AgentChannelClient,
      method: string,
      payload: object,
      deadlineMs: number,
    ): Promise<"OK" | "CLOSED" | { code: string }> => {
      let res;
      try {
        res = await c.request({ method, payload }, deadlineMs);
      } catch (err) {
        if (phase === "ready" && isViolation(err)) fail("incompatible", "PROTOCOL_VIOLATION");
        return { code: err instanceof AgentChannelError ? err.code : "REQUEST_FAILED" };
      }
      if (phase !== "ready") return "CLOSED";
      const error = replyError(res.reply);
      if (error === undefined) {
        fail("incompatible", "PROTOCOL_VIOLATION");
        return { code: "REPLY_INVALID" };
      }
      const reply = res.reply as { ok: boolean; result?: unknown };
      if (!reply.ok) return { code: error };
      if (!validate("agent-device-credential-clear", reply.result).ok) {
        fail("incompatible", "PROTOCOL_VIOLATION");
        return { code: "REPLY_INVALID" };
      }
      return "OK";
    };

    const credentialRequest = async (
      c: AgentChannelClient,
      method: string,
      payload: object,
    ): Promise<DeviceCredentialResult> => {
      const outcome = await emptyResultRequest(c, method, payload, CREDENTIAL_DEADLINE_MS);
      if (outcome === "OK") return "OK";
      if (outcome === "CLOSED") return "FAILED";
      deps.log(`agent.link credential FAILED ${outcome.code}`);
      return "FAILED";
    };

    const credentialChannel = (c: AgentChannelClient): DeviceCredentialChannel => {
      const run = (
        allowed: boolean,
        method: string,
        payload: object,
        schema: string,
      ): Promise<DeviceCredentialResult> => {
        if (phase !== "ready") return Promise.resolve("FAILED");
        if (!allowed) {
          deps.log("agent.link credential UNSUPPORTED");
          return Promise.resolve("UNSUPPORTED");
        }
        if (!validate(schema, payload).ok) {
          deps.log("agent.link credential FAILED PAYLOAD_INVALID");
          return Promise.resolve("FAILED");
        }
        return credentialRequest(c, method, payload);
      };
      return {
        set: ({ deviceId, token, expiresAt }) =>
          run(granted.set, SET_CAPABILITY, { deviceId, token, expiresAt }, "agent-device-credential-set"),
        clear: () => run(granted.clear, CLEAR_CAPABILITY, {}, "agent-device-credential-clear"),
      };
    };

    const localChannel = (c: AgentChannelClient): LocalAgentChannel => {
      const done = (method: LocalMethod, outcome: LocalRequestOutcome): LocalRequestOutcome => {
        const code = outcome.kind === "AGENT_ERROR" ? ` ${outcome.code}` : "";
        deps.log(`agent.link local ${method} ${outcome.kind}${code}`);
        return outcome;
      };
      const violation = (method: LocalMethod): LocalRequestOutcome => {
        fail("incompatible", "PROTOCOL_VIOLATION");
        return done(method, { kind: "PROTOCOL_VIOLATION" });
      };
      return {
        request: async (method, payload) => {
          if (phase !== "ready") return done(method, { kind: "UNAVAILABLE" });
          if (!grantedLocal.has(method)) return done(method, { kind: "UNSUPPORTED" });
          if (!validLocalRequest(method, payload)) {
            return done(method, { kind: "UNAVAILABLE" });
          }
          let res;
          try {
            res = await c.request({ method, payload }, LOCAL_DEADLINE[method] ?? LOCAL_DEADLINE_MS);
          } catch (err) {
            if (phase === "ready" && isViolation(err)) return violation(method);
            if (
              err instanceof AgentChannelError &&
              (err.code === "DEADLINE_EXCEEDED" || err.code === "BACKPRESSURE")
            ) {
              return done(method, { kind: "AGENT_ERROR", code: err.code });
            }
            return done(method, { kind: "UNAVAILABLE" });
          }
          // A late reply after the link left ready is ignored.
          if (phase !== "ready") return done(method, { kind: "UNAVAILABLE" });
          const error = replyError(res.reply);
          if (error === undefined) return violation(method);
          const reply = res.reply as { ok: boolean; result?: unknown };
          if (!reply.ok) return done(method, { kind: "AGENT_ERROR", code: error });
          if (!validate(LOCAL_RESULT_SCHEMA[method], reply.result).ok) return violation(method);
          return done(method, { kind: "OK", result: reply.result });
        },
      };
    };

    const bindingsChannel = (c: AgentChannelClient): ProjectBindingsChannel => {
      // Only the code is logged, never the payload.
      const failed = (code: string): ProjectBindingsResult => {
        deps.log(`agent.link bindings FAILED ${code}`);
        return { kind: "FAILED", code };
      };
      return {
        setProjectBindings: async (payload) => {
          if (phase !== "ready" || !grantedBindings) return "UNSUPPORTED";
          if (!validBindingsPayload(payload)) return failed("INVALID_PAYLOAD");
          const outcome = await emptyResultRequest(c, BINDINGS_CAPABILITY, payload, BINDINGS_DEADLINE_MS);
          if (outcome === "OK") return "OK";
          return failed(outcome === "CLOSED" ? "CHANNEL_CLOSED" : outcome.code);
        },
      };
    };

    const schedulePing = (c: AgentChannelClient) => {
      pingTimer = deps.clock.setTimeout(() => sendPing(c), PING_INTERVAL_MS);
    };

    const sendPing = (c: AgentChannelClient) => {
      pingTimer = undefined;
      c.request({ method: "agent.ping", payload: {} }, PING_DEADLINE_MS).then(
        (res) => {
          if (phase !== "ready") return;
          if (replyError(res.reply) !== "") fail("offline", "PING_FAILED");
          else schedulePing(c);
        },
        (err: unknown) => {
          if (phase !== "ready") return;
          if (isViolation(err)) {
            fail("incompatible", "PROTOCOL_VIOLATION");
            return;
          }
          const closedByPeer = err instanceof AgentChannelError && err.code === "CHANNEL_CLOSED";
          fail("offline", closedByPeer ? "PIPE_CLOSED" : "PING_FAILED");
        },
      );
    };

    const hello = async (c: AgentChannelClient) => {
      let hash: string;
      try {
        hash = await deps.clientBuildHash();
      } catch {
        fail("offline", "CLIENT_HASH_FAILED");
        return;
      }
      if (phase !== "hello") return;
      const msg = createHello({
        clientInstanceId: deps.clientInstanceId,
        clientBuildHash: hash,
        expectedAgentBuildHash: ctx.expectedAgentBuildHash,
        clientProcessId: deps.clientProcessId,
        requestedCapabilities: ["agent.ping", SET_CAPABILITY, CLEAR_CAPABILITY, BINDINGS_CAPABILITY, ...LOCAL_METHODS],
      });
      let res;
      try {
        res = await c.request({ method: "channel.hello", payload: msg }, HELLO_DEADLINE_MS);
      } catch (err) {
        const code = err instanceof AgentChannelError ? err.code : undefined;
        if (isViolation(err)) fail("incompatible", "PROTOCOL_VIOLATION");
        else fail("offline", code === "DEADLINE_EXCEEDED" ? "HELLO_TIMEOUT" : "PIPE_CLOSED");
        return;
      }
      if (phase !== "hello") return;
      const error = replyError(res.reply);
      if (error === undefined) {
        fail("incompatible", "HELLO_REJECTED");
      } else if (error !== "") {
        fail("incompatible", HELLO_ERROR_CODES.has(error) ? error : "HELLO_REJECTED");
      } else {
        const verdict = verifyHelloAck(msg, (res.reply as { result: unknown }).result);
        if (!verdict.ok) {
          fail("incompatible", verdict.code);
          return;
        }
        phase = "ready";
        granted = {
          set: verdict.ack.capabilities.includes(SET_CAPABILITY),
          clear: verdict.ack.capabilities.includes(CLEAR_CAPABILITY),
        };
        grantedBindings = verdict.ack.capabilities.includes(BINDINGS_CAPABILITY);
        grantedLocal.clear();
        for (const m of LOCAL_METHODS) {
          if (verdict.ack.capabilities.includes(m)) grantedLocal.add(m);
        }
        report.ready();
        // report.ready() may have re-entered close().
        if (phase === "ready") {
          try {
            deps.onReady?.(credentialChannel(c), localChannel(c), bindingsChannel(c));
          } catch {
            // A consumer failure must not tear down the link.
          }
        }
        // onReady may also have re-entered close().
        if (phase === "ready") schedulePing(c);
      }
    };

    try {
      stream = deps.connect(ctx.pipePath);
    } catch {
      fail("offline", "PIPE_CLOSED");
      return { close };
    }
    // Deferred so a protocol-violation rejection (which destroys the stream)
    // is classified before the resulting "close" event.
    const onGone = (cause?: Error) => {
      setImmediate(() => {
        if (cause instanceof FrameError) fail("incompatible", "PROTOCOL_VIOLATION");
        else fail("offline", "PIPE_CLOSED");
      });
    };
    stream.on("close", onGone);
    stream.on("end", onGone);
    stream.on("error", onGone);
    void hello(new AgentChannelClient(stream, deps.clock));

    return { close };
  };
}
