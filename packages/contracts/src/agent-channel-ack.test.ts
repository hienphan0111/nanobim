import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";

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
