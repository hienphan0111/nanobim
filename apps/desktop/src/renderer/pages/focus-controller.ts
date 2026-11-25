import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validate } from "@mach-bim/contracts/browser";
import { focusErrorMessage, focusSuccessLines, type FocusMessageVariant } from "./focus-messages";
import type { RevitContext } from "./revit-connection-controller";

export type FocusApi = Pick<BridgeApi["local"], "focusViewpoint">;
export type ServerFocusApi = Pick<BridgeApi["desktop"], "focusServerViewpoint">;
export type FocusResult = BridgeResult<"local.focusViewpoint">;
export type FocusFrame =
  | Awaited<ReturnType<FocusApi["focusViewpoint"]>>
  | Awaited<ReturnType<ServerFocusApi["focusServerViewpoint"]>>;
export type FocusVariant = FocusMessageVariant;

/** Sends one focus request. May reject on a transport failure; the controller retries once. */
export type FocusSend = (input: FocusInput, intentId: string) => Promise<FocusFrame>;

export interface FocusDeps {
  send: FocusSend;
  newIntentId(): string;
  variant?: FocusVariant;
}

/** Local capture focus: `local.focusViewpoint`, keeping the intentId stable across the retry. */
export function localFocusSend(api: FocusApi): FocusSend {
  return ({ projectId, viewpointId, context }, intentId) =>
    api.focusViewpoint(
      { path: { projectId }, header: {}, body: { viewpointId, expectedContext: context } },
      { intentId },
    );
}

/** Server viewpoint focus: a non-mutation desktop method, so no intentId, options or header. */
export function serverFocusSend(api: ServerFocusApi): FocusSend {
  return ({ projectId, viewpointId, context }) =>
    api.focusServerViewpoint({ projectId, viewpointId, expectedContext: context });
}

export interface FocusInput {
  projectId: string;
  viewpointId: string;
  viewName?: string;
  context: RevitContext;
}

export type FocusState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "success"; lines: string[] }
  | { kind: "error"; message: string };

/** Re-opens a captured viewpoint in Revit, one focus at a time. Success only after the APPLIED reply. */
export class FocusController {
  private state: FocusState = { kind: "idle" };
  private readonly listeners = new Set<() => void>();
  private generation = 0;

  private readonly variant: FocusVariant;

  constructor(private readonly deps: FocusDeps) {
    this.variant = deps.variant ?? "capture";
  }

  getState = (): FocusState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Call on a model change, project change or new capture: drops the state and any late reply. */
  reset(): void {
    this.generation++;
    this.setState({ kind: "idle" });
  }

  /** Shows an error without any bridge call, through the same state and generation logic. */
  failWithoutSend(code: string): void {
    this.generation++;
    this.setState({ kind: "error", message: focusErrorMessage(code, this.variant) });
  }

  async focus(input: FocusInput): Promise<void> {
    if (this.state.kind === "busy") return;
    const generation = ++this.generation;
    this.setState({ kind: "busy" });
    const { viewName } = input;
    const intentId = this.deps.newIntentId();
    const send = () => this.deps.send(input, intentId);
    let frame: Awaited<ReturnType<typeof send>> | undefined;
    for (let attempt = 0; attempt < 2 && frame === undefined; attempt++) {
      try {
        frame = await send();
      } catch {
        // transport failure: retry once with the same intentId
      }
      if (generation !== this.generation) return;
    }
    if (generation !== this.generation) return;
    if (frame === undefined) {
      this.setState({ kind: "error", message: focusErrorMessage("AGENT_UNAVAILABLE", this.variant) });
      return;
    }
    if ("error" in frame) {
      this.setState({ kind: "error", message: focusErrorMessage(frame.error.code, this.variant) });
      return;
    }
    const result: unknown = frame.result;
    if (!validate("focus-result", result).ok || (result as { state?: unknown }).state !== "APPLIED") {
      this.setState({ kind: "error", message: focusErrorMessage("UNKNOWN", this.variant) });
      return;
    }
    const applied = result as FocusResult;
    this.setState({
      kind: "success",
      lines: focusSuccessLines(viewName, applied.selectedUniqueIds.length, applied.warnings, this.variant),
    });
  }

  private setState(state: FocusState): void {
    this.state = state;
    for (const l of this.listeners) l();
  }
}
