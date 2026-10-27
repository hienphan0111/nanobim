import type { DeviceCredentialChannel } from "./agent-link.js";
import type { DeviceEnrollment, HandOffCredential } from "./device-enrollment.js";

export const ENROLLMENT_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export interface DeviceAgentSyncDeps {
  enrollment: Pick<DeviceEnrollment, "check" | "resetSession" | "revokeLocal">;
  isSignedIn(): boolean;
  clock: {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
    now(): number;
  };
  log(line: string): void;
}

export interface DeviceAgentSync {
  agentReady(channel: DeviceCredentialChannel): void;
  agentGone(): void;
  signedIn(): void;
  signedOut(): Promise<void>;
  /** This device was revoked: stop the hourly check, clear the agent channel and block re-enrollment. */
  revokedLocally(): Promise<"OK" | "CLEANUP_FAILED">;
  /** The enrollment manager's `handOff` port. */
  handOff: { set(cred: HandOffCredential): Promise<void>; clear(): Promise<"OK" | "FAILED"> };
}

/** Runs enrollment while (signed in ∧ agent READY) holds: on entry and then hourly. */
export function createDeviceAgentSync(deps: DeviceAgentSyncDeps): DeviceAgentSync {
  const { enrollment, clock, log } = deps;
  let channel: DeviceCredentialChannel | undefined;
  let agentOnlineSince: number | undefined;
  let timer: unknown;
  let running = false;
  // Logout disposers run before AuthSession.clear(), so its state alone is not a fence.
  let signedOut = false;
  let entry = 0;
  let pendingCheck: Promise<unknown> | undefined;
  let pendingCheckEntry = 0;

  const isSignedIn = (): boolean => !signedOut && deps.isSignedIn();

  // UNSUPPORTED means the agent never received a credential, so there is nothing to clear.
  const clearChannel = async (): Promise<"OK" | "FAILED"> => {
    if (channel === undefined) return "OK";
    try {
      const result = await channel.clear();
      return result === "FAILED" ? "FAILED" : "OK";
    } catch {
      return "FAILED";
    }
  };

  const stopTimer = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    running = false;
  };

  const tick = (): void => {
    // Hourly is measured from the check start; the manager is single-flight.
    timer = clock.setTimeout(() => {
      if (!running || channel === undefined || !isSignedIn()) {
        stopTimer();
        return;
      }
      tick();
    }, ENROLLMENT_CHECK_INTERVAL_MS);
    const check = enrollment.check({ agentOnlineSince });
    if (pendingCheck === undefined) pendingCheckEntry = entry;
    pendingCheck = check;
    const completed = (): void => {
      if (pendingCheck !== check) return;
      pendingCheck = undefined;
      // A READY/sign-in may have joined a check already handing off to the old
      // agent/session. Recheck once after it settles so that entry is not lost.
      if (pendingCheckEntry !== entry && running && channel !== undefined && isSignedIn()) start();
    };
    check.then(
      completed,
      () => { log("device.sync CHECK_FAILED"); completed(); },
    );
  };

  const start = (): void => {
    entry += 1;
    stopTimer();
    if (channel === undefined || !isSignedIn()) return;
    running = true;
    tick();
  };

  return {
    agentReady(next) {
      channel = next;
      agentOnlineSince = clock.now();
      start();
    },
    agentGone() {
      channel = undefined;
      agentOnlineSince = undefined;
      stopTimer();
    },
    signedIn() {
      signedOut = false;
      enrollment.resetSession();
      // A successful reauthentication is a new entry even if the old timer has not fired.
      start();
    },
    async signedOut() {
      signedOut = true;
      stopTimer();
      if ((await clearChannel()) === "FAILED") log("device.sync CLEAR_FAILED");
    },
    async revokedLocally() {
      stopTimer();
      return enrollment.revokeLocal();
    },
    handOff: {
      async set(cred) {
        if (!isSignedIn() || channel === undefined) return;
        const result = await channel.set(cred);
        if (result !== "OK") log(`device.sync SET_${result}`);
      },
      async clear() {
        return clearChannel();
      },
    },
  };
}
