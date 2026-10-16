/* GENERATED from docs/prd/contracts/schemas/desktop-release-manifest.json by scripts/generate-types.mjs. Do not edit. */

export interface DesktopReleaseManifest {
  manifestVersion: 1;
  releaseId: string;
  channel: "DEV" | "PILOT" | "STABLE";
  issuedAt: string;
  bridgeVersion: 1;
  revitWireVersion: "2.1";
  electronVersion: string;
  chromiumVersion: string;
  nodeVersion: string;
  agentChannelVersion: 1;
  dbCompatibility: {
    minimumSchema: number;
    maximumSchema: number;
    rollbackSafe: boolean;
  };
  /**
   * @minItems 3
   * @maxItems 10
   */
  artifacts: {
    role: "DESKTOP" | "AGENT" | "ADDIN";
    version: string;
    runtime: string;
    runtimeVersion: string;
    sha256: string;
    downloadUrl: string;
    expectedPublisher: string;
    revitMajor: number | null;
  }[];
  signatureKeyId: string;
  detachedSignatureUrl: string;
}
