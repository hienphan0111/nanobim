import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONTRACTS_DIR, validate } from "./index.js";
import { BRIDGE_REGISTRY } from "./generated/bridge-registry.js";

const example = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "examples", name), "utf8")) as Record<string, unknown>;

describe("getCurrentUser contracts", () => {
  const user = example("current-user.json");

  it("accepts the example and rejects missing, extra and oversize fields", () => {
    expect(validate("current-user", user).ok).toBe(true);
    const { email: _email, ...noEmail } = user;
    expect(validate("current-user", noEmail).ok).toBe(false);
    expect(validate("current-user", { ...user, roles: [] }).ok).toBe(false);
    expect(validate("current-user", { ...user, displayName: "x".repeat(201) }).ok).toBe(false);
    expect(validate("current-user", { ...user, email: "x".repeat(321) }).ok).toBe(false);
    expect(validate("current-user", { ...user, userId: "nope" }).ok).toBe(false);
  });

  it("registers shared.getCurrentUser as a non-mutating GET /me", () => {
    const entry = BRIDGE_REGISTRY["shared.getCurrentUser"];
    expect(entry.mutation).toBe(false);
    expect(entry.route).toBe("GET /me");
  });

  it("accepts the command (empty payload only) and result envelopes", () => {
    const command = example("desktop-command-get-current-user.json");
    expect(validate("desktop-command", command).ok).toBe(true);
    expect(validate("desktop-command", { ...command, payload: { x: 1 } }).ok).toBe(false);
    expect(validate("desktop-result", example("desktop-result-get-current-user.json")).ok).toBe(true);
  });
});
