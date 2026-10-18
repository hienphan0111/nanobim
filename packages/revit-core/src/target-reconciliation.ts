/**
 * Revit focus planning (R2-REVIT-08, `TargetReconciliation`).
 *
 * The client never computes mappings: old/new/mapping/token come from the
 * agent. A focus request is only produced for a connected, matched (or
 * user-confirmed) target and never carries a file path to open.
 */
import { validate } from "@mach-bim/contracts/browser";
import type { BridgeCommandPayload, BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { ConnectionSnapshot, RevitContext } from "./connection-store.js";

type ModelBindingDto = BridgeResult<"local.listModels">["items"][number];
type FocusRequestDto = BridgeCommandPayload<"local.focusViewpoint">["body"];

export type BindingState = ModelBindingDto["state"];

/** Subset of `model-binding.json` used for planning. */
export type ModelBinding = Readonly<Pick<ModelBindingDto, "documentKey" | "displayName" | "state">>;

export type SourceRef = Readonly<Pick<FocusRequestDto, "viewpointId">>;

/** Agent-supplied reconciliation data (`focus-request.json` `reconciliationToken`). */
export interface Reconciliation {
  readonly old: Readonly<Record<string, string>>;
  readonly new: Readonly<Record<string, string>>;
  readonly mapping: Readonly<Record<string, string>>;
  readonly token: string;
}

/** Mirrors `focus-request.json`. */
export interface FocusRequest extends Readonly<Required<FocusRequestDto>> {
  readonly expectedContext: RevitContext;
}

export type FocusPlan =
  | { readonly kind: "NOT_CONNECTED" }
  | { readonly kind: "OPEN_FILE_GUIDANCE"; readonly displayName: string }
  | {
      readonly kind: "NEEDS_CONFIRMATION";
      readonly old: Reconciliation["old"];
      readonly new: Reconciliation["new"];
      readonly mapping: Reconciliation["mapping"];
      readonly focusRequest: FocusRequest;
    }
  | { readonly kind: "AMBIGUOUS" }
  | { readonly kind: "READY"; readonly focusRequest: FocusRequest };

export type FocusDecision = "CONFIRM" | "CANCEL";
export type FocusOutcome = "PENDING" | "SUCCEEDED";

export function planFocus(input: {
  binding: ModelBinding;
  sourceRef: SourceRef;
  connection: ConnectionSnapshot;
  reconciliation?: Reconciliation | null;
}): FocusPlan {
  const { binding, sourceRef, connection, reconciliation } = input;
  if (connection.status !== "CONNECTED") return { kind: "NOT_CONNECTED" };

  switch (binding.state) {
    case "CLOSED":
    case "UNBOUND":
      return { kind: "OPEN_FILE_GUIDANCE", displayName: binding.displayName };
    case "AMBIGUOUS":
      return { kind: "AMBIGUOUS" };
    case "MATCHED":
    case "MISMATCH":
    case "STALE":
      break;
  }

  const token = reconciliation?.token;
  if (!reconciliation || !token) return { kind: "AMBIGUOUS" };
  const contexts = connection.contexts.filter(
    (c) => c.documentKey === binding.documentKey,
  );
  // A document key can occur in several sessions; array order is not a selection.
  if (contexts.length > 1) return { kind: "AMBIGUOUS" };
  const expectedContext = contexts[0];
  if (!expectedContext) return { kind: "NOT_CONNECTED" };
  const focusRequest: FocusRequest = {
    viewpointId: sourceRef.viewpointId,
    expectedContext,
    reconciliationToken: token,
  };

  if (binding.state === "MATCHED") return { kind: "READY", focusRequest };
  if (Object.keys(reconciliation.mapping).length === 0) return { kind: "AMBIGUOUS" };
  return {
    kind: "NEEDS_CONFIRMATION",
    old: reconciliation.old,
    new: reconciliation.new,
    mapping: reconciliation.mapping,
    focusRequest,
  };
}

/** Returns the focus request to send, or `null` when nothing may be sent. */
export function confirmFocus(plan: FocusPlan, decision: FocusDecision): FocusRequest | null {
  if (decision !== "CONFIRM") return null;
  if (plan.kind === "READY" || plan.kind === "NEEDS_CONFIRMATION") return plan.focusRequest;
  return null;
}

/** SUCCEEDED only for a schema-valid focus-result in state APPLIED; otherwise PENDING. */
export function focusOutcome(result: unknown): FocusOutcome {
  if (!validate("focus-result", result).ok) return "PENDING";
  return typeof result === "object" && result !== null && "state" in result && result.state === "APPLIED"
    ? "SUCCEEDED"
    : "PENDING";
}
