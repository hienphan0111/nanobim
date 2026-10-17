/** Handshake state as reported by the agent; the renderer only displays it. */
export type AddinLaneHandshakeState = "READY" | "NO_REVIT" | "BUSY" | "UNSUPPORTED" | "RESTART_REVIT_REQUIRED";

/** Lane status DTO reported by the C# installer/agent. Hashes are compared for display only. */
export interface AddinLaneStatusDto {
  revitMajor: number;
  installedBuildHash: string | null;
  expectedBuildHash: string;
  revitRunning: boolean;
  handshakeState: AddinLaneHandshakeState;
}

export type AddinLaneMessageKey =
  | "addin.lane.upToDate"
  | "addin.lane.restartRevitRequired"
  | "addin.lane.upgradePending"
  | "addin.lane.notInstalled"
  | "addin.lane.unsupported";

export interface AddinLaneViewModel {
  revitMajor: number;
  installedBuildHash: string | null;
  expectedBuildHash: string;
  revitRunning: boolean;
  hashMatches: boolean;
  messageKey: AddinLaneMessageKey;
}

export function toAddinLaneViewModel(dto: AddinLaneStatusDto): AddinLaneViewModel {
  const hashMatches = dto.installedBuildHash !== null && dto.installedBuildHash === dto.expectedBuildHash;
  return {
    revitMajor: dto.revitMajor,
    installedBuildHash: dto.installedBuildHash,
    expectedBuildHash: dto.expectedBuildHash,
    revitRunning: dto.revitRunning,
    hashMatches,
    messageKey: messageKeyFor(dto, hashMatches),
  };
}

function messageKeyFor(dto: AddinLaneStatusDto, hashMatches: boolean): AddinLaneMessageKey {
  if (dto.handshakeState === "RESTART_REVIT_REQUIRED") return "addin.lane.restartRevitRequired";
  if (dto.handshakeState === "UNSUPPORTED") return "addin.lane.unsupported";
  if (hashMatches) return "addin.lane.upToDate";
  if (dto.installedBuildHash === null) return "addin.lane.notInstalled";
  return dto.revitRunning ? "addin.lane.restartRevitRequired" : "addin.lane.upgradePending";
}
