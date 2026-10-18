import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { authErrorMessage, desktopMessages } from "./messages.js";

export type Bootstrap = BridgeResult<"desktop.bootstrap">;

export interface AuthViewState {
  bootstrap: Bootstrap;
  /** True from the sign-in click until polling settles. */
  signingIn: boolean;
  error: string | null;
}

export const POLL_INTERVAL_MS = 1000;
export const POLL_LIMIT_MS = 130_000;

type AuthApi = Pick<BridgeApi, "auth" | "desktop">;

/**
 * Drives sign-in/sign-out against the bridge. The UI state only changes from a
 * verified main response, never optimistically. Framework-free so it can be tested without a DOM.
 */
export class AuthController {
  private state: AuthViewState;
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped by sign-out and dispose so stale in-flight calls are ignored. */
  private epoch = 0;
  private signInBusy = false;
  private signOutBusy = false;

  constructor(
    private readonly api: AuthApi,
    bootstrap: Bootstrap,
  ) {
    this.state = { bootstrap, signingIn: false, error: null };
  }

  getState = (): AuthViewState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose(): void {
    this.epoch += 1;
    this.stopTimer();
  }

  async signIn(): Promise<void> {
    if (this.signInBusy) return;
    this.signInBusy = true;
    const epoch = this.epoch;
    this.set({ signingIn: true, error: null });
    try {
      const frame = await this.api.auth.signIn({});
      if (epoch !== this.epoch) return;
      if (!frame || "error" in frame) {
        this.fail(frame ? authErrorMessage(frame.error.code) : desktopMessages.authFailed);
        return;
      }
      if (!this.accept(frame.result)) return this.fail(desktopMessages.authFailed);
      if (frame.result.authState === "AUTHENTICATING") this.poll(epoch, Date.now());
      else this.settle(frame.result);
    } catch {
      if (epoch === this.epoch) this.fail(desktopMessages.authFailed);
    }
  }

  async signOut(): Promise<void> {
    if (this.signOutBusy) return;
    this.signOutBusy = true;
    this.signInBusy = false;
    this.epoch += 1;
    const epoch = this.epoch;
    this.stopTimer();
    this.set({ signingIn: false, error: null });
    try {
      const frame = await this.api.auth.signOut({});
      if (epoch !== this.epoch) return;
      if (!frame || "error" in frame) {
        this.fail(frame ? authErrorMessage(frame.error.code) : desktopMessages.authFailed);
      } else if (!this.accept(frame.result)) {
        this.fail(desktopMessages.authFailed);
      } else {
        this.signOutBusy = false;
        this.set({ bootstrap: frame.result, signingIn: false });
      }
    } catch {
      if (epoch === this.epoch) this.fail(desktopMessages.authFailed);
    }
  }

  private accept(result: Bootstrap): boolean {
    return result.rendererSessionId === this.state.bootstrap.rendererSessionId;
  }

  private poll(epoch: number, startedAt: number): void {
    this.set({ bootstrap: this.state.bootstrap, signingIn: true });
    const tick = (): void => {
      this.timer = setTimeout(() => {
        void this.pollOnce(epoch, startedAt);
      }, POLL_INTERVAL_MS);
    };
    tick();
  }

  private async pollOnce(epoch: number, startedAt: number): Promise<void> {
    if (epoch !== this.epoch) return;
    let result: Bootstrap | null = null;
    try {
      const frame = await this.api.desktop.bootstrap({});
      if (epoch !== this.epoch) return;
      if (frame && !("error" in frame) && this.accept(frame.result)) result = frame.result;
    } catch {
      if (epoch !== this.epoch) return;
    }
    if (result && result.authState !== "AUTHENTICATING") return this.settle(result);
    if (Date.now() - startedAt >= POLL_LIMIT_MS) return this.fail(desktopMessages.signInFailed);
    this.poll(epoch, startedAt);
  }

  private settle(result: Bootstrap): void {
    this.signInBusy = false;
    this.set({
      bootstrap: result,
      signingIn: false,
      error: result.authState === "SIGNED_IN" ? null : desktopMessages.signInFailed,
    });
  }

  private fail(error: string): void {
    this.signInBusy = false;
    this.signOutBusy = false;
    this.stopTimer();
    this.set({ signingIn: false, error });
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private set(patch: Partial<AuthViewState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}
