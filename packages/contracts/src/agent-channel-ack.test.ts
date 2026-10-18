import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, getValidator, validate } from "./index.js";

const example = JSON.parse(
  readFileSync(join(CONTRACTS_DIR, "examples", "agent-channel-hello-ack.json"), "utf8"),
) as Record<string, unknown>;

describe("agent-channel-hello-ack", () => {
  it("accepts the synthetic example", () => {
    expect(validate("agent-channel-hello-ack", example)).toEqual({ ok: true });
  });

  it("accepts an optional base64 Ed25519 signature", () => {
    const signature = `${"A".repeat(86)}==`;
    expect(validate("agent-channel-hello-ack", { ...example, signature }).ok).toBe(true);
  });

  it.each([
    ["short nonce", { nonce: "abc" }],
    ["long nonce", { nonce: "c".repeat(65) }],
    ["non-hex agentBuildHash", { agentBuildHash: "z".repeat(64) }],
    ["uppercase agentBuildHash", { agentBuildHash: "B".repeat(64) }],
    ["wrong bridgeVersion", { bridgeVersion: 2 }],
    ["bad acceptedAt", { acceptedAt: "yesterday" }],
    ["malformed signature", { signature: "not-base64!" }],
    ["unknown field", { extra: true }],
  ])("rejects %s", (_name, patch) => {
    expect(validate("agent-channel-hello-ack", { ...example, ...patch }).ok).toBe(false);
  });

  it("requires every mandatory field", () => {
    for (const key of ["bridgeVersion", "nonce", "agentBuildHash", "capabilities", "acceptedAt"]) {
      const rest = Object.fromEntries(Object.entries(example).filter(([k]) => k !== key));
      expect(validate("agent-channel-hello-ack", rest).ok).toBe(false);
    }
  });
});

describe("agent-channel notification frame", () => {
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  ajv.addSchema(getValidator("agent-channel-hello-ack").schema, "helloAck");
  const validateFrame = ajv.compile({ $ref: "helloAck#/$defs/notificationFrame" });
  const frame = { kind: "notification", type: "agent.status", payload: { state: "READY" } };

  it("accepts a notification without a requestId", () => {
    expect(validateFrame(frame)).toBe(true);
  });

  it.each([
    ["requestId", { ...frame, requestId: "00000000-0000-4000-8000-000000000001" }],
    ["wrong kind", { ...frame, kind: "reply" }],
    ["empty type", { ...frame, type: "" }],
    ["unknown field", { ...frame, extra: true }],
  ])("rejects a notification with %s", (_name, value) => {
    expect(validateFrame(value)).toBe(false);
  });

  it.each(["kind", "type", "payload"])("requires %s", (key) => {
    const rest = Object.fromEntries(Object.entries(frame).filter(([k]) => k !== key));
    expect(validateFrame(rest)).toBe(false);
  });
});
