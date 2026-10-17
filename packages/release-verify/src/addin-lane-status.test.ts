import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SCHEMAS_DIR } from "@mach-bim/contracts";
import {
  toAddinLaneViewModel,
  type AddinLaneHandshakeState,
  type AddinLaneStatusDto,
} from "./addin-lane-status.js";

const base: AddinLaneStatusDto = {
  revitMajor: 2025,
  installedBuildHash: "aaa",
  expectedBuildHash: "aaa",
  revitRunning: false,
  handshakeState: "READY",
};

describe("toAddinLaneViewModel", () => {
  it("shows up to date when hashes match", () => {
    const vm = toAddinLaneViewModel(base);
    expect(vm.messageKey).toBe("addin.lane.upToDate");
    expect(vm.hashMatches).toBe(true);
  });

  it("shows up to date when hashes match even while Revit runs", () => {
    expect(toAddinLaneViewModel({ ...base, revitRunning: true }).messageKey).toBe("addin.lane.upToDate");
  });

  it("shows restart required on hash mismatch while Revit runs", () => {
    const vm = toAddinLaneViewModel({ ...base, installedBuildHash: "bbb", revitRunning: true });
    expect(vm.messageKey).toBe("addin.lane.restartRevitRequired");
    expect(vm.installedBuildHash).toBe("bbb");
    expect(vm.expectedBuildHash).toBe("aaa");
  });

  it("shows restart required when the handshake says so", () => {
    const vm = toAddinLaneViewModel({ ...base, installedBuildHash: "bbb", handshakeState: "RESTART_REVIT_REQUIRED" });
    expect(vm.messageKey).toBe("addin.lane.restartRevitRequired");
  });

  it("shows pending upgrade on mismatch with Revit closed", () => {
    expect(toAddinLaneViewModel({ ...base, installedBuildHash: "bbb" }).messageKey).toBe("addin.lane.upgradePending");
  });

  it("shows not installed when no hash is installed", () => {
    const vm = toAddinLaneViewModel({ ...base, installedBuildHash: null });
    expect(vm.messageKey).toBe("addin.lane.notInstalled");
    expect(vm.hashMatches).toBe(false);
  });

  it("shows unsupported lanes", () => {
    expect(toAddinLaneViewModel({ ...base, handshakeState: "UNSUPPORTED" }).messageKey).toBe("addin.lane.unsupported");
  });

  it("mirrors the handshake states of the context-result contract", () => {
    const schema = JSON.parse(readFileSync(`${SCHEMAS_DIR}/context-result.json`, "utf8")) as {
      properties: { state: { enum: string[] } };
    };
    const states: Record<AddinLaneHandshakeState, true> = {
      READY: true,
      NO_REVIT: true,
      BUSY: true,
      UNSUPPORTED: true,
      RESTART_REVIT_REQUIRED: true,
    };
    expect(Object.keys(states).sort()).toEqual([...schema.properties.state.enum].sort());
  });

  it("is renderer-safe: imports nothing, so no process, file or install access", () => {
    const source = readFileSync(new URL("./addin-lane-status.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\b|\brequire\s*\(|\bimport\s*\(/m);
  });
});
