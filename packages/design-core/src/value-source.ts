import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";

/** Contract type of common.json#/$defs/quantity (origin AUTO|MANUAL|INFERRED, independent reviewStatus). */
export type Quantity = BridgeResult<"shared.calculate">["outputs"][number];

/**
 * A manual edit sets origin to MANUAL only. reviewStatus is never touched:
 * review is a server-side technical.approve decision, independent from origin.
 */
export function setManualValue(prev: Quantity, value: number | null): Quantity {
  return { ...prev, value, origin: "MANUAL" };
}
