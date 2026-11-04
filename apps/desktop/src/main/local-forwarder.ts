import type { AgentState, BridgeHandler, HandlerOutcome } from "@mach-bim/bridge-core";
import type { LocalAgentChannel, LocalMethod } from "./agent-link.js";

export interface LocalForwarderOptions {
  agentState: () => AgentState;
  channel: () => LocalAgentChannel | undefined;
  /** Receives only `local.forward <method> <code|OK>`. */
  log: (line: string) => void;
}

const fail = (statusCode: number, code: string, message: string, retryable: boolean, fieldErrors?: { path: string; code: string; message: string }[]): HandlerOutcome => ({
  ok: false,
  statusCode,
  error: { code, message, retryable, ...(fieldErrors ? { fieldErrors } : {}) },
});

const unavailable = (retryable: boolean) => fail(503, "AGENT_UNAVAILABLE", "Local agent is unavailable", retryable);

/** Agent error codes surfaced to the renderer as 409 with the same code. */
const CONFLICT_MESSAGES = new Map([
  ["AGENT_BUILD_HASH_MISMATCH", "Local agent build does not match"],
  ["LOCAL_HANDSHAKE_REQUIRED", "Local handshake is required"],
  ["DEVICE_NOT_ENROLLED", "Device is not enrolled"],
]);

function isLocalMethod(method: string): method is LocalMethod {
  return method === "local.localHandshake" || method === "local.localContext" || method === "local.listOpenDocuments";
}

/** Serves `local.localHandshake`, `local.localContext` and `local.listOpenDocuments` over the agent link; never logs payload values. */
export function createLocalForwarder(options: LocalForwarderOptions): BridgeHandler {
  return async (command) => {
    const method: string = command.method;
    if (!isLocalMethod(method)) return fail(500, "INTERNAL", "Internal error", false);
    const logged = (code: string, outcome: HandlerOutcome): HandlerOutcome => {
      options.log(`local.forward ${method} ${code}`);
      return outcome;
    };
    // The read has no body/path envelope: the payload itself is the empty object.
    const body = method === "local.listOpenDocuments" ? {} : command.payload["body"];
    if (typeof body !== "object" || body === null) return logged("INTERNAL", fail(500, "INTERNAL", "Internal error", false));
    if (method === "local.localContext") {
      const pathProject = (command.payload["path"] as { projectId?: unknown } | undefined)?.projectId;
      if (pathProject !== (body as { projectId?: unknown }).projectId) {
        return logged(
          "VALIDATION_FAILED",
          fail(400, "VALIDATION_FAILED", "Request is invalid", false, [
            { path: "/body/projectId", code: "mismatch", message: "body.projectId must equal path.projectId" },
          ]),
        );
      }
    }
    const channel = options.channel();
    if (options.agentState() !== "READY" || !channel) return logged("AGENT_UNAVAILABLE", unavailable(true));
    const outcome = await channel.request(method, body);
    switch (outcome.kind) {
      case "OK":
        options.log(`local.forward ${method} OK`);
        return { ok: true, statusCode: 200, result: outcome.result };
      case "UNSUPPORTED":
      case "UNAVAILABLE":
        return logged(outcome.kind, unavailable(true));
      case "PROTOCOL_VIOLATION":
        return logged(outcome.kind, unavailable(false));
      case "AGENT_ERROR": {
        const code = outcome.code;
        const conflict = CONFLICT_MESSAGES.get(code);
        if (conflict !== undefined) return logged(code, fail(409, code, conflict, false));
        if (code === "INVALID_REQUEST") return logged(code, fail(400, "VALIDATION_FAILED", "Request is invalid", false));
        return logged(code, unavailable(code === "DEADLINE_EXCEEDED" || code === "BACKPRESSURE"));
      }
    }
  };
}
