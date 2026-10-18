import {
  InFlightTracker,
  InMemoryIntentStore,
  RELEASE_PHASES,
  buildBootstrap,
  createDispatcher,
  systemClock,
} from "@mach-bim/bridge-core";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeHandler, CapabilityPolicy, Dispatcher, ReleasePhase } from "@mach-bim/bridge-core";

/** Signed-out P0 policy: only the methods usable before sign-in are enabled. */
export function signedOutPolicy(enabledPhases: ReadonlySet<ReleasePhase> = new Set(RELEASE_PHASES)): CapabilityPolicy {
  return {
    enabledPhases: new Set(enabledPhases),
    // Only methods with a registered handler are advertised and dispatchable.
    enabledMethods: new Set(IMPLEMENTED_METHODS),
    authState: "SIGNED_OUT",
    userCapabilities: new Set(),
  };
}

const IMPLEMENTED_METHODS: readonly BridgeMethod[] = ["desktop.bootstrap"];

const SIGNED_OUT_ACTOR = "signed-out";

export function createAppDispatcher(enabledPhases?: ReadonlySet<ReleasePhase>): Dispatcher {
  const policy = signedOutPolicy(enabledPhases);
  const bootstrap: BridgeHandler = async (command) => ({
    ok: true,
    statusCode: 200,
    result: buildBootstrap({
      rendererSessionId: command.rendererSessionId,
      policy,
      userId: null,
      agentState: "OFFLINE",
    }),
  });
  return createDispatcher({
    policy,
    intentStore: new InMemoryIntentStore(),
    inFlight: new InFlightTracker(),
    clock: systemClock,
    actorId: SIGNED_OUT_ACTOR,
    handlers: { "desktop.bootstrap": bootstrap },
  });
}
