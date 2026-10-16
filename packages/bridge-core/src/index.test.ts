import { describe, expect, it } from "vitest";
import { BRIDGE_CORE_NAME } from "./index.js";

describe("bridge-core", () => {
  it("exposes the package name", () => {
    expect(BRIDGE_CORE_NAME).toBe("@mach-bim/bridge-core");
  });
});
