import { randomBytes } from "node:crypto";
import { timingSafeEqual } from "node:crypto";
import type { AgentChannelHello } from "./generated/hello.js";
import type { AgentChannelHelloAck } from "./generated/hello-ack.js";
import { validate, type ValidationResult } from "@mach-bim/contracts";

export type HelloMessage = AgentChannelHello;

export type HelloInput = Omit<HelloMessage, "channelVersion" | "nonce">;

export function createHello(input: HelloInput): HelloMessage {
  return {
    channelVersion: 1,
    clientInstanceId: input.clientInstanceId,
    clientBuildHash: input.clientBuildHash,
    expectedAgentBuildHash: input.expectedAgentBuildHash,
    clientProcessId: input.clientProcessId,
    nonce: randomBytes(32).toString("hex"),
    requestedCapabilities: input.requestedCapabilities,
  };
}

export function validateHello(obj: unknown): ValidationResult {
  return validate("agent-channel-hello", obj);
}

export type HelloAck = AgentChannelHelloAck;

export type HelloAckRejectCode = "ACK_INVALID" | "NONCE_MISMATCH" | "AGENT_BUILD_HASH_MISMATCH";

export type HelloAckVerdict =
  | { ok: true; ack: HelloAck }
  | { ok: false; code: HelloAckRejectCode };

export function validateHelloAck(obj: unknown): ValidationResult {
  return validate("agent-channel-hello-ack", obj);
}

/** Accepts the agent's ack only if it matches the schema and echoes the hello nonce and expected build hash. */
export function verifyHelloAck(hello: HelloMessage, ack: unknown): HelloAckVerdict {
  if (!validateHelloAck(ack).ok) return { ok: false, code: "ACK_INVALID" };
  const checked = ack as HelloAck;
  if (!constantTimeEqual(checked.nonce, hello.nonce)) return { ok: false, code: "NONCE_MISMATCH" };
  if (checked.agentBuildHash !== hello.expectedAgentBuildHash) {
    return { ok: false, code: "AGENT_BUILD_HASH_MISMATCH" };
  }
  return { ok: true, ack: checked };
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
