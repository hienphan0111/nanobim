import type { DeviceCredentialChannel } from "./agent-link.js";
import type { DeviceEnrollment, HandOffCredential } from "./device-enrollment.js";

export const ENROLLMENT_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export interface DeviceAgentSyncDeps {
  enrollment: Pick<DeviceEnrollment, "check" | "resetSession">;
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
  /** The enrollment manager's `handOff` port. */
  handOff: { set(cred: HandOffCredential): Promise<void>; clear(): Promise<void> };
}

/** Runs enrollment while (signed in ∧ agent READY) holds: on entry and then hourly. */
export function createDeviceAgentSync(deps: DeviceAgentSyncDeps): DeviceAgentSync {
  const { enrollment, clock, log } = deps;
  let channel: DeviceCredentialChannel | undefined;
  let agentOnlineSince: number | undefined;
  let timer: unknown;
  let running = false;

  const stopTimer = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    running = false;
  };

  const tick = (): void => {
    // Hourly is measured from the check start; the manager is single-flight.
    timer = clock.setTimeout(() => {
      if (!running || channel === undefined || !deps.isSignedIn()) return;
      tick();
    }, ENROLLMENT_CHECK_INTERVAL_MS);
    enrollment.check({ agentOnlineSince }).then(
      () => undefined,
      () => log("device.sync CHECK_FAILED"),
    );
  };

  const start = (): void => {
    stopTimer();
    if (channel === undefined || !deps.isSignedIn()) return;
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
      enrollment.resetSession();
      if (!running) start();
    },
    async signedOut() {
      stopTimer();
      await channel?.clear().then(
        () => undefined,
        () => log("device.sync CLEAR_FAILED"),
      );
    },
    handOff: {
      async set(cred) {
        if (!deps.isSignedIn() || channel === undefined) return;
        const result = await channel.set(cred);
        if (result !== "OK") log(`device.sync SET_${result}`);
      },
      async clear() {
        await channel?.clear();
      },
    },
  };
}
