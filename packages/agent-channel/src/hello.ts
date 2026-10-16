import { randomBytes } from "node:crypto";
import type { AgentChannelHello } from "./generated/hello.js";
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
