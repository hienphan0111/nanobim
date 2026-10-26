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

export interface AgentLinkDeps {
  connect(pipePath: string): Duplex;
  clock: ChannelClock;
  clientInstanceId: string;
  clientBuildHash(): Promise<string>;
  clientProcessId: number;
  log(line: string): void;
}

const HELLO_ERROR_CODES = new Set(["AGENT_BUILD_HASH_MISMATCH", "PEER_MISMATCH", "HELLO_INVALID"]);

function replyError(reply: unknown): string | undefined {
  if (!validate("agent-channel-reply", reply).ok) return undefined;
  const r = reply as { ok: boolean; error?: { code?: unknown } };
  if (r.ok) return "";
  return typeof r.error?.code === "string" ? r.error.code : undefined;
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

    const clearPing = () => {
      if (pingTimer !== undefined) deps.clock.clearTimeout(pingTimer);
      pingTimer = undefined;
    };

    const end = () => {
      phase = "ended";
      clearPing();
      stream?.destroy();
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
        requestedCapabilities: ["agent.ping"],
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
        report.ready();
        // report.ready() may have re-entered close().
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
