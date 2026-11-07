import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validate } from "@mach-bim/contracts/browser";
import { focusErrorMessage, focusSuccessLines } from "./focus-messages";
import type { RevitContext } from "./revit-connection-controller";

export type FocusApi = Pick<BridgeApi["local"], "focusViewpoint">;
export type FocusResult = BridgeResult<"local.focusViewpoint">;

export interface FocusDeps {
  api: FocusApi;
  newIntentId(): string;
}

export interface FocusInput {
  projectId: string;
  viewpointId: string;
  viewName: string;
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

  constructor(private readonly deps: FocusDeps) {}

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

  async focus(input: FocusInput): Promise<void> {
    if (this.state.kind === "busy") return;
    const generation = ++this.generation;
    this.setState({ kind: "busy" });
    const { projectId, viewpointId, viewName, context } = input;
    const intentId = this.deps.newIntentId();
    const send = () =>
      this.deps.api.focusViewpoint(
        { path: { projectId }, header: {}, body: { viewpointId, expectedContext: context } },
        { intentId },
      );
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
      this.setState({ kind: "error", message: focusErrorMessage("AGENT_UNAVAILABLE") });
      return;
    }
    if ("error" in frame) {
      this.setState({ kind: "error", message: focusErrorMessage(frame.error.code) });
      return;
    }
    const result: unknown = frame.result;
    if (!validate("focus-result", result).ok || (result as { state?: unknown }).state !== "APPLIED") {
      this.setState({ kind: "error", message: focusErrorMessage("UNKNOWN") });
      return;
    }
    const applied = result as FocusResult;
    this.setState({
      kind: "success",
      lines: focusSuccessLines(viewName, applied.selectedUniqueIds.length, applied.warnings),
    });
  }

  private setState(state: FocusState): void {
    this.state = state;
    for (const l of this.listeners) l();
  }
}
