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
import type { BrowserWindow } from "electron";
import { createAssetsPickHandler } from "./assets-handler.js";
import type { AssetsPickOptions } from "./assets-handler.js";
import { createOpenExternalHandler } from "./links-handler.js";
import type { OpenExternalOptions } from "./links-handler.js";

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

const IMPLEMENTED_METHODS: readonly BridgeMethod[] = ["desktop.bootstrap", "links.openExternal", "assets.pick"];

const SIGNED_OUT_ACTOR = "signed-out";

export interface AppDispatcherDeps {
  openExternal?: OpenExternalOptions["openExternal"];
  allowedHosts?: readonly string[];
  /** Without it `assets.pick` has no handler and answers CAPABILITY_NOT_ENABLED. */
  assets?: AssetsPickOptions<BrowserWindow>;
}

const unavailableOpenExternal: OpenExternalOptions["openExternal"] = () => Promise.reject(new Error("openExternal unavailable"));

export function createAppDispatcher(enabledPhases?: ReadonlySet<ReleasePhase>, deps: AppDispatcherDeps = {}): Dispatcher {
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
    handlers: {
      "desktop.bootstrap": bootstrap,
      "links.openExternal": createOpenExternalHandler({
        openExternal: deps.openExternal ?? unavailableOpenExternal,
        allowedHosts: deps.allowedHosts,
      }),
      ...(deps.assets ? { "assets.pick": createAssetsPickHandler(deps.assets) } : {}),
    },
  });
}
