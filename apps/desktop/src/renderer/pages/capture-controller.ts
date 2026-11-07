import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { snapshotScopeHash } from "./snapshot-scope-hash";
import type { CaptureErrorKind } from "./capture-messages";
import type { RevitContext } from "./revit-connection-controller";

export type CaptureApi = Pick<BridgeApi["local"], "captureViewpoint" | "getViewpointImage">;
export type CaptureViewpoint = BridgeResult<"local.captureViewpoint">;
export type CaptureImage = BridgeResult<"local.getViewpointImage">;

export interface CaptureDeps {
  api: CaptureApi;
  newIntentId(): string;
  hashScope?(input: Parameters<typeof snapshotScopeHash>[0]): string | Promise<string>;
}

export interface CaptureInput {
  projectId: string;
  context: RevitContext;
  activeView: { uniqueId: string; name: string };
  includeSelection: boolean;
}

export type CaptureState =
  | { kind: "idle" }
  | { kind: "capturing" }
  | { kind: "done"; viewpoint: CaptureViewpoint; image: CaptureImage; viewName: string }
  | { kind: "error"; errorKind: CaptureErrorKind };

const DIRECT_KINDS: ReadonlySet<string> = new Set<CaptureErrorKind>([
  "SNAPSHOT_STALE",
  "CONTEXT_MISMATCH",
  "REVIT_BUSY",
  "DEADLINE_EXCEEDED",
  "CAPTURE_FAILED",
  "NOT_FOUND",
  "SCOPE_UNSUPPORTED",
  "LOCAL_HANDSHAKE_REQUIRED",
  "DEVICE_NOT_ENROLLED",
  "AGENT_UNAVAILABLE",
]);

function mapError(statusCode: number, code: string): CaptureErrorKind {
  if (code === "CAPABILITY_NOT_ENABLED") return "SIGNED_OUT";
  if (DIRECT_KINDS.has(code)) return code as CaptureErrorKind;
  if (statusCode === 400) return "INVALID";
  return "UNKNOWN";
}

type Outcome<T> = { ok: true; result: T } | { ok: false; errorKind: CaptureErrorKind };

async function classify<T>(
  call: () => Promise<{ result: T } | { statusCode: number; error: { code: string } }>,
): Promise<Outcome<T>> {
  try {
    const frame = await call();
    if ("error" in frame) {
      return { ok: false, errorKind: mapError(frame.statusCode, frame.error.code) };
    }
    return { ok: true, result: frame.result };
  } catch {
    return { ok: false, errorKind: "AGENT_UNAVAILABLE" };
  }
}

/** Captures the active Revit view as a local viewpoint, one capture at a time. */
export class CaptureController {
  private state: CaptureState = { kind: "idle" };
  private readonly listeners = new Set<() => void>();
  private generation = 0;

  constructor(private readonly deps: CaptureDeps) {}

  getState = (): CaptureState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Call on a model or project change: drops the result and any late reply. */
  reset(): void {
    this.generation++;
    this.setState({ kind: "idle" });
  }

  async capture(input: CaptureInput): Promise<void> {
    if (this.state.kind === "capturing") return;
    const generation = ++this.generation;
    this.setState({ kind: "capturing" });
    const { projectId, context, activeView, includeSelection } = input;
    const kind = includeSelection ? "SELECTED_ELEMENTS" : "ACTIVE_VIEW";
    let scopeHash: string;
    try {
      scopeHash = await (this.deps.hashScope ?? snapshotScopeHash)({
        kind,
        elementRefs: [],
        includeLinks: false,
        fields: [],
      });
    } catch {
      if (generation === this.generation) this.setState({ kind: "error", errorKind: "UNKNOWN" });
      return;
    }
    if (generation !== this.generation) return;
    const intentId = this.deps.newIntentId();
    const captured = await classify(() =>
      this.deps.api.captureViewpoint(
        {
          path: { projectId },
          header: {},
          body: {
            expectedContext: context,
            viewUniqueId: activeView.uniqueId,
            scope: { kind, elementRefs: [], includeLinks: false, scopeHash },
          },
        },
        { intentId },
      ),
    );
    if (generation !== this.generation) return;
    if (!captured.ok) {
      this.setState({ kind: "error", errorKind: captured.errorKind });
      return;
    }
    const viewpoint = captured.result;
    const image = await classify(() =>
      this.deps.api.getViewpointImage({ path: { projectId, viewpointId: viewpoint.id } }),
    );
    if (generation !== this.generation) return;
    if (!image.ok) {
      this.setState({ kind: "error", errorKind: image.errorKind });
      return;
    }
    this.setState({ kind: "done", viewpoint, image: image.result, viewName: activeView.name });
  }

  private setState(state: CaptureState): void {
    this.state = state;
    for (const l of this.listeners) l();
  }
}
