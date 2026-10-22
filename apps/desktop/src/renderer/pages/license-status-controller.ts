import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validate } from "@mach-bim/contracts/browser";

export type EntitlementSummary = BridgeResult<"shared.getEntitlements">;
export type LicenseStatusApi = Pick<BridgeApi["shared"], "getEntitlements">;

export interface LicenseStatusState {
  status: "idle" | "loading" | "ready" | "error";
  entitlements: EntitlementSummary | null;
  error: string | null;
}

/**
 * Display-only license status. A result that fails `entitlement-summary` validation is
 * never kept, so nothing unvalidated (e.g. a stray token) can reach the renderer tree.
 * Late replies (older epoch or after dispose) are dropped.
 */
export class LicenseStatusController {
  private state: LicenseStatusState = { status: "idle", entitlements: null, error: null };
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  private disposed = false;

  constructor(
    private readonly api: LicenseStatusApi,
    /** Called after a successful load so the bootstrap (and its settingsScopeIds) is re-read. */
    private readonly onLoaded?: () => void | Promise<void>,
  ) {}

  getState = (): LicenseStatusState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async load(): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.epoch;
    this.set({ status: "loading", entitlements: null, error: null });
    let next: LicenseStatusState;
    try {
      const frame = await this.api.getEntitlements({});
      if ("error" in frame) {
        next = { status: "error", entitlements: null, error: frame.error.code };
      } else if (!validate("entitlement-summary", frame.result).ok) {
        next = { status: "error", entitlements: null, error: "INVALID_RESPONSE" };
      } else {
        next = { status: "ready", entitlements: frame.result, error: null };
      }
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
      next = { status: "error", entitlements: null, error: code };
    }
    if (this.disposed || epoch !== this.epoch) return;
    this.set(next);
    if (next.status === "ready") void this.onLoaded?.();
  }

  dispose(): void {
    this.disposed = true;
    this.epoch++;
    this.listeners.clear();
  }

  private set(next: LicenseStatusState): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
