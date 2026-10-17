import { describe, expect, it } from "vitest";
import { toAddinLaneViewModel, type AddinLaneStatusDto } from "./addin-lane-status.js";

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
});
