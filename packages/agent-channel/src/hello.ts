import { randomBytes } from "node:crypto";
import { validate, type ValidationResult } from "@mach-bim/contracts";

export interface HelloMessage {
  channelVersion: 1;
  clientInstanceId: string;
  clientBuildHash: string;
  expectedAgentBuildHash: string;
  clientProcessId: number;
  nonce: string;
  requestedCapabilities: string[];
}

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
