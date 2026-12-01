import { randomBytes, randomUUID } from "node:crypto";
import {
  InFlightTracker,
  InMemoryIntentStore,
  RELEASE_PHASES,
  buildBootstrap,
  BridgeHandlerError,
  createDispatcher,
  systemClock,
} from "@mach-bim/bridge-core";
import { validate } from "@mach-bim/contracts";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { AgentState, BridgeHandler, CapabilityPolicy, Dispatcher, IntentStore, ReleasePhase } from "@mach-bim/bridge-core";
import { getDeviceId } from "@mach-bim/desktop-auth";
import type { AuthSession, CredentialVault } from "@mach-bim/desktop-auth";
import type { BrowserWindow } from "electron";
import { createBackendForwarder } from "./backend-forwarder.js";
import type { BackendFetch } from "./backend-forwarder.js";
import type { AuthController } from "./auth.js";
import { createAssetsPickHandler } from "./assets-handler.js";
import type { AssetsPickOptions } from "./assets-handler.js";
import { createGetEventsHandler } from "./event-stream.js";
import type { EventStreamSource } from "./event-stream.js";
import { createIssueEvidenceImageHandler } from "./issue-evidence-image-handler.js";
import { createViewpointImageHandler } from "./viewpoint-image-handler.js";
import type { ViewpointImageHandlerOptions } from "./viewpoint-image-handler.js";
import { createServerFocusHandler } from "./server-focus-handler.js";
import type { ServerFocusHandlerOptions } from "./server-focus-handler.js";
import { createSnapshotPublishHandler } from "./snapshot-publish-handler.js";
import type { SnapshotPublishHandlerOptions } from "./snapshot-publish-handler.js";
import { createAssetsExportHandler } from "./export-handler.js";
import type { AssetsExportOptions } from "./export-handler.js";
import { createIssueExportHandler } from "./issue-export-handler.js";
import { createViewpointUploadHandler } from "./viewpoint-upload-handler.js";
import type { ViewpointUploadOptions } from "./viewpoint-upload-handler.js";
import { createAssetsUploadHandler } from "./upload-handler.js";
import type { AssetsUploadOptions } from "./upload-handler.js";
import { createIntentHashInput } from "./intent-hash.js";
import { SettingsScopeHolder } from "./settings-scopes.js";
import { createOpenExternalHandler } from "./links-handler.js";
import type { OpenExternalOptions } from "./links-handler.js";
import { createLocalForwarder } from "./local-forwarder.js";
import type { LocalAgentChannel, ProjectBindingsChannel } from "./agent-link.js";
import type { ViewpointImageAssets } from "./viewpoint-image-assets.js";
import type { ProjectBindingsSource } from "./project-bindings-source.js";
import { createProjectBindingsSource } from "./project-bindings-source.js";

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
const AUTH_METHODS: readonly BridgeMethod[] = ["auth.signIn", "auth.signOut"];
/** Backend operations forwarded once signed in (all SCHEMA_BASELINE). */
export const FORWARDED_METHODS = [
  "shared.listProjects",
  "shared.listIssues",
  "shared.getIssue",
  "shared.getIssueFindingStatus",
  "shared.getJob",
  "shared.getNotifications",
  "shared.listDocuments",
  "shared.getDocument",
  "shared.getDocumentPages",
  "shared.listReferences",
  "shared.getSettings",
  "shared.readAudit",
  "shared.listDevices",
  "shared.listFindings",
  "shared.listFamilies",
  "shared.listQtoRows",
  "shared.getOperation",
  "shared.listModels",
  "shared.getConfigVersion",
  "shared.listBasisVersions",
  "shared.getProject",
  "shared.listMembers",
  "shared.getViewpoint",
  "shared.getModelSnapshot",
  "shared.listRulesetVersions",
  "shared.getCheckRun",
  "shared.listCheckRuns",
  "shared.getIssueCounts",
  "shared.listIssueActivity",
  "shared.getCurrentUser",
] as const satisfies readonly BridgeMethod[];

/** Bounds the backend user lookup a `desktop.bootstrap` waits on, well inside the renderer's bootstrap deadline. */
const CURRENT_USER_LOOKUP_TIMEOUT_MS = 10_000;

/** Collaboration mutations forwarded once signed in; the dispatcher owns `intentId` and `Idempotency-Key`. */
export const FORWARDED_MUTATIONS = [
  "shared.createIssue",
  "shared.transitionIssue",
  "shared.updateIssue",
  "shared.addIssueComment",
  "shared.ackNotification",
  "shared.cancelJob",
  "shared.createProject",
  "shared.updateProject",
  "shared.archiveProject",
  "shared.cloneProject",
  "shared.createDocument",
  "shared.createReference",
  "shared.archiveReference",
  "shared.saveSettings",
  "shared.putProviderCredential",
  "shared.testConnection",
  "shared.manageMembers",
  "shared.publishProjectConfig",
  "shared.createBasisVersion",
  "shared.approveBasis",
  "shared.approveReference",
  "shared.createDocumentRevision",
  "shared.bindModel",
  "shared.startCheck",
  "shared.startQto",
  "shared.exportQto",
  "shared.calculate",
  "shared.sendChatMessage",
  "shared.createViewpoint",
  "shared.finalizeUpload",
] as const satisfies readonly BridgeMethod[];
/** Read forwarded through a dedicated handler that strips the license token. */
const ENTITLEMENTS_METHOD = "shared.getEntitlements" satisfies BridgeMethod;
/** Mutation forwarded through a handler that cleans up when the revoked device is this machine. */
const REVOKE_DEVICE_METHOD = "shared.revokeDevice" satisfies BridgeMethod;
/** Agent-served methods, enabled only when signed in (the mutation path needs an actor). */
const LOCAL_METHODS = [
  "local.localHandshake",
  "local.localContext",
  "local.listOpenDocuments",
  "local.startSnapshot",
  "local.getSnapshotPage",
  "local.captureViewpoint",
  "local.focusViewpoint",
  "local.getViewpointImage",
] as const satisfies readonly BridgeMethod[];
const ALL_FORWARDED: readonly BridgeMethod[] = [...FORWARDED_METHODS, ...FORWARDED_MUTATIONS, ENTITLEMENTS_METHOD];

/**
 * Validates the backend EntitlementPolicy, drops `licenseToken` and validates the remainder as an
 * EntitlementSummary. The token is never stored; an invalid body yields undefined (500 INTERNAL).
 */
function toEntitlementSummary(body: unknown): unknown {
  if (!validate("entitlement-policy", body).ok) return undefined;
  const { licenseToken: _token, ...summary } = body as Record<string, unknown>;
  return validate("entitlement-summary", summary).ok ? summary : undefined;
}

const AUTH_STATUS: Record<string, number> = {
  CAPABILITY_NOT_ENABLED: 403,
  STATE_MISMATCH: 400,
  INVALID_CALLBACK: 400,
  AUTH_DENIED: 403,
  AUTH_TIMEOUT: 408,
  AUTH_CANCELLED: 409,
  TOKEN_ENDPOINT_ERROR: 502,
  INVALID_TOKEN_RESPONSE: 502,
  ID_TOKEN_CLAIM_INVALID: 401,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AppDispatcherDeps {
  openExternal?: OpenExternalOptions["openExternal"];
  allowedHosts?: readonly string[];
  /** Without it `assets.pick` has no handler and answers CAPABILITY_NOT_ENABLED. */
  assets?: AssetsPickOptions<BrowserWindow>;
  /** With `auth` and `backend`, registers `assets.export` (signed-in only). */
  exporter?: Pick<AssetsExportOptions<BrowserWindow>, "showSaveDialog" | "fetch" | "fs" | "getWindow" | "now" | "log" | "clock" | "notify" | "subscribeAbort" | "registerDrain">;
  /** With `auth` and `backend`, registers `assets.upload` (signed-in only). */
  uploader?: Pick<AssetsUploadOptions, "registry" | "fs" | "fetch" | "clock" | "newKey" | "subscribeAbort" | "log">;
  /** With `auth`, `backend` and `local`, registers `assets.uploadViewpointImage` (signed-in only). */
  viewpointUploader?: Pick<ViewpointUploadOptions, "fetch" | "clock" | "newKey" | "subscribeAbort" | "log">;
  /** With `auth`, `backend` and `local.images`, registers `assets.getViewpointImage` (signed-in only). */
  viewpointImager?: Pick<ViewpointImageHandlerOptions, "fetch" | "subscribeAbort" | "log">;
  /** With `auth`, `backend` and `local.images`, registers `assets.getIssueEvidenceImage` (signed-in only). */
  evidenceImager?: Pick<ViewpointImageHandlerOptions, "fetch" | "subscribeAbort" | "log">;
  /** With `auth`, `backend` and `local`, registers `desktop.focusServerViewpoint` (signed in and agent link present). */
  serverFocuser?: Pick<ServerFocusHandlerOptions, "clock" | "newKey" | "subscribeAbort" | "log">;
  /** With `auth`, `backend` and `local`, registers `desktop.publishSnapshot` (signed in and agent link present). */
  snapshotPublisher?: Pick<SnapshotPublishHandlerOptions, "clock" | "subscribeAbort" | "log">;
  /** With `auth` and `backend`, registers `shared.getEvents` (signed-in only). */
  events?: EventStreamSource;
  /** Registers `auth.signIn`/`auth.signOut` and derives the policy from the session. */
  auth?: { controller: AuthController; session: AuthSession };
  /** Persistent intent table; defaults to memory. A throwing factory makes mutations fail closed. */
  createIntentStore?: () => IntentStore;
  /** Receives a sanitized line when the intent store cannot be opened. */
  log?: (line: string) => void;
  /** With `auth`, forwards the `shared.*` methods once signed in. */
  backend?: { baseUrl: string; fetch: BackendFetch; allowInsecureLoopback?: boolean };
  /** Live agent state for `desktop.bootstrap`; independent of authState. Defaults to OFFLINE. */
  agentState?: () => AgentState;
  /** Agent build hash verified in the hello ack; only reported while the agent is READY. Never logged. */
  agentBuildHash?: () => string | null;
  /** Registers `local.localHandshake`/`local.localContext` (signed-in only), served by the agent link. */
  local?: { agentState(): AgentState; channel(): LocalAgentChannel | undefined; bindings?(): ProjectBindingsChannel | undefined; images?: ViewpointImageAssets };
  /** With `auth` and `backend`, enables `shared.revokeDevice` (signed-in only) and cleans up when this device is revoked. */
  device?: { vault: CredentialVault; onThisDeviceRevoked(): Promise<"OK" | "CLEANUP_FAILED"> };
}

/** Stands in for an intent store that failed to open: every use throws, so mutations answer 500 INTERNAL. */
const failedIntentStore: IntentStore = {
  get: () => Promise.reject(new Error("Intent store unavailable")),
  claim: () => Promise.reject(new Error("Intent store unavailable")),
};

export function openIntentStore(create: (() => IntentStore) | undefined, log: (line: string) => void = () => undefined): IntentStore {
  if (!create) return new InMemoryIntentStore();
  try {
    return create();
  } catch {
    // Error properties can contain file contents or paths; log only a fixed message.
    log("Intent store unavailable; mutations are disabled");
    return failedIntentStore;
  }
}

const unavailableOpenExternal: OpenExternalOptions["openExternal"] = () => Promise.reject(new Error("openExternal unavailable"));

export function createAppDispatcher(enabledPhases?: ReadonlySet<ReleasePhase>, deps: AppDispatcherDeps = {}): Dispatcher {
  const { auth, backend } = deps;
  const forwarding = auth !== undefined && backend !== undefined;
  const exportHandler =
    forwarding && deps.exporter
      ? createAssetsExportHandler({
          ...deps.exporter,
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
          ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
        })
      : undefined;
  const issueExportHandler =
    forwarding && deps.exporter
      ? createIssueExportHandler({
          showSaveDialog: deps.exporter.showSaveDialog,
          fs: deps.exporter.fs,
          getWindow: deps.exporter.getWindow,
          ...(deps.exporter.log !== undefined ? { log: deps.exporter.log } : {}),
          ...(deps.exporter.subscribeAbort !== undefined ? { subscribeAbort: deps.exporter.subscribeAbort } : {}),
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
        })
      : undefined;
  const uploadHandler =
    forwarding && deps.uploader
      ? createAssetsUploadHandler({
          ...deps.uploader,
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
        })
      : undefined;
  const viewpointUploadHandler =
    forwarding && deps.viewpointUploader && deps.local
      ? createViewpointUploadHandler({
          ...deps.viewpointUploader,
          agentState: deps.local.agentState,
          channel: deps.local.channel,
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
        })
      : undefined;
  const viewpointImageHandler =
    forwarding && deps.viewpointImager && deps.local?.images
      ? createViewpointImageHandler({
          ...deps.viewpointImager,
          images: deps.local.images,
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
          ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
        })
      : undefined;
  const evidenceImageHandler =
    forwarding && deps.evidenceImager && deps.local?.images
      ? createIssueEvidenceImageHandler({
          ...deps.evidenceImager,
          images: deps.local.images,
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
          ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
        })
      : undefined;
  const serverFocusHandler =
    forwarding && deps.local
      ? createServerFocusHandler({
          ...deps.serverFocuser,
          agentState: deps.local.agentState,
          channel: deps.local.channel,
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
        })
      : undefined;
  const snapshotPublishHandler =
    forwarding && deps.local
      ? createSnapshotPublishHandler({
          ...deps.snapshotPublisher,
          agentState: deps.local.agentState,
          channel: deps.local.channel,
          actorId: () => {
            const principal = auth.session.principalSummary();
            return principal.authState === "SIGNED_IN" ? principal.userId : undefined;
          },
          backend: {
            baseUrl: backend.baseUrl,
            getAccessToken: () => auth.session.getAccessToken(),
            fetch: backend.fetch,
            ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
          },
        })
      : undefined;
  const policy = (): CapabilityPolicy => {
    const authState = auth?.controller.authState() ?? "SIGNED_OUT";
    const methods: BridgeMethod[] = [...IMPLEMENTED_METHODS, ...(auth ? AUTH_METHODS : [])];
    if (forwarding && authState === "SIGNED_IN") methods.push(...ALL_FORWARDED);
    if (forwarding && deps.device && authState === "SIGNED_IN") methods.push(REVOKE_DEVICE_METHOD);
    if (forwarding && deps.events && authState === "SIGNED_IN") methods.push("shared.getEvents");
    if (deps.local && authState === "SIGNED_IN") methods.push(...LOCAL_METHODS);
    if (exportHandler && authState === "SIGNED_IN") methods.push("assets.export");
    if (issueExportHandler && authState === "SIGNED_IN") methods.push("assets.exportIssues");
    if (uploadHandler && authState === "SIGNED_IN") methods.push("assets.upload");
    if (viewpointUploadHandler && authState === "SIGNED_IN" && deps.local?.channel() !== undefined) methods.push("assets.uploadViewpointImage");
    if (viewpointImageHandler && authState === "SIGNED_IN") methods.push("assets.getViewpointImage");
    if (evidenceImageHandler && authState === "SIGNED_IN") methods.push("assets.getIssueEvidenceImage");
    if (serverFocusHandler && authState === "SIGNED_IN" && deps.local?.channel() !== undefined) methods.push("desktop.focusServerViewpoint");
    if (snapshotPublishHandler && authState === "SIGNED_IN" && deps.local?.channel() !== undefined) methods.push("desktop.publishSnapshot");
    return { ...signedOutPolicy(enabledPhases), enabledMethods: new Set(methods), authState };
  };
  const scopes = new SettingsScopeHolder(() => {
    const principal = auth?.session.principalSummary();
    return { authState: principal?.authState ?? "SIGNED_OUT", userId: principal?.userId };
  });
  // The backend user id of the signed-in subject; memory only, never persisted.
  let backendUser: { subject: string; userId: string } | undefined;
  let lookup: { subject: string; promise: Promise<void> } | undefined;
  const currentSubject = (): string | undefined => {
    const principal = auth?.session.principalSummary();
    return principal?.authState === "SIGNED_IN" ? principal.userId : undefined;
  };
  const resolveBackendUser = async (rendererSessionId: string): Promise<void> => {
    const subject = currentSubject();
    if (subject === undefined || !forwarder) {
      backendUser = undefined;
      return;
    }
    if (backendUser?.subject === subject) return;
    backendUser = undefined;
    if (lookup?.subject !== subject) {
      const promise = (async () => {
        try {
          const outcome = await forwarder({
            bridgeVersion: 1,
            requestId: randomUUID(),
            rendererSessionId,
            method: "shared.getCurrentUser",
            timeoutMs: CURRENT_USER_LOOKUP_TIMEOUT_MS,
            payload: {},
          });
          const userId = outcome.ok ? (outcome.result as { userId?: unknown }).userId : undefined;
          // A sign-out or another account in the meantime discards the answer.
          if (typeof userId === "string" && UUID.test(userId) && currentSubject() === subject) backendUser = { subject, userId };
        } catch {
          // A failed lookup never signs out; the next bootstrap retries.
        } finally {
          if (lookup?.subject === subject) lookup = undefined;
        }
      })();
      lookup = { subject, promise };
    }
    await lookup.promise;
  };
  const bootstrapOf = (rendererSessionId: string) => {
    const subject = currentSubject();
    const settingsScopeIds = scopes.read();
    const agentState = deps.agentState?.() ?? "OFFLINE";
    return buildBootstrap({
      rendererSessionId,
      policy: policy(),
      userId: subject !== undefined && backendUser?.subject === subject ? backendUser.userId : null,
      agentState,
      agentBuildHash: agentState === "READY" ? (deps.agentBuildHash?.() ?? null) : null,
      ...(settingsScopeIds ? { settingsScopeIds } : {}),
    });
  };
  const bootstrap: BridgeHandler = async (command) => {
    await resolveBackendUser(command.rendererSessionId);
    return { ok: true, statusCode: 200, result: bootstrapOf(command.rendererSessionId) };
  };
  const signIn: BridgeHandler = async (command) => {
    if (!auth) throw new BridgeHandlerError(403, { code: "CAPABILITY_NOT_ENABLED", message: "Method is not enabled" });
    scopes.reset();
    backendUser = undefined;
    const outcome = await auth.controller.signIn();
    scopes.reset();
    if (!outcome.ok) {
      throw new BridgeHandlerError(AUTH_STATUS[outcome.code] ?? 500, {
        code: outcome.code,
        message: outcome.message,
        retryable: outcome.code === "AUTH_TIMEOUT" || outcome.code === "TOKEN_ENDPOINT_ERROR",
      });
    }
    await resolveBackendUser(command.rendererSessionId);
    return { ok: true, statusCode: 200, result: bootstrapOf(command.rendererSessionId) };
  };
  let bindingsSource: ProjectBindingsSource | undefined;
  const signOut: BridgeHandler = async (command) => {
    scopes.reset();
    backendUser = undefined;
    lookup = undefined;
    try {
      await auth?.controller.signOut();
    } finally {
      // Vault cleanup can fail after the in-memory session has been revoked.
      scopes.reset();
      bindingsSource?.clear();
    }
    return { ok: true, statusCode: 200, result: bootstrapOf(command.rendererSessionId) };
  };
  const forwarderOptions = forwarding
    ? {
        baseUrl: backend.baseUrl,
        getAccessToken: () => auth.session.getAccessToken(),
        fetch: backend.fetch,
        ...(backend.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: backend.allowInsecureLoopback } : {}),
      }
    : undefined;
  const forwarder = forwarderOptions ? createBackendForwarder(forwarderOptions) : undefined;
  bindingsSource =
    forwarder && auth
      ? createProjectBindingsSource({
          list: forwarder,
          userId: () => auth.session.principalSummary().userId,
          clock: { now: () => Date.now() },
          log: (line) => deps.log?.(line),
        })
      : undefined;
  const source = bindingsSource;
  // A successful bindModel changes the project's bindings, so the cached listing is stale.
  const bindModel: BridgeHandler | undefined =
    forwarder && source
      ? async (command) => {
          const outcome = await forwarder(command);
          const projectId = (command.payload["path"] as { projectId?: unknown } | undefined)?.projectId;
          if (outcome.ok && typeof projectId === "string") source.invalidate(projectId);
          return outcome;
        }
      : undefined;
  const entitlementsForwarder = forwarderOptions
    ? createBackendForwarder({ ...forwarderOptions, transformSuccess: toEntitlementSummary })
    : undefined;
  const entitlements: BridgeHandler | undefined = entitlementsForwarder
    ? async (command) => {
        const key = scopes.begin();
        const outcome = await entitlementsForwarder(command);
        // The result is the validated summary with the license token already dropped.
        if (outcome.ok) {
          const ids = (outcome.result as { settingsScopeIds?: { user: string; tenant: string } }).settingsScopeIds;
          if (ids) scopes.record(key, ids);
        }
        return outcome;
      }
    : undefined;
  const { device } = deps;
  const revokeDevice: BridgeHandler | undefined =
    forwarder && device
      ? async (command) => {
          const outcome = await forwarder(command);
          if (!outcome.ok) return outcome;
          // Only a success frame proves the server state is REVOKED; errors never trigger cleanup.
          try {
            const path = command.payload["path"] as { deviceId?: unknown } | undefined;
            const own = await getDeviceId(device.vault);
            if (own !== undefined && path?.deviceId === own && (await device.onThisDeviceRevoked()) !== "OK") {
              deps.log?.("device.revoke CLEANUP_FAILED");
            }
          } catch {
            // The server already revoked the device; a local cleanup failure must not turn this into an error.
            deps.log?.("device.revoke CLEANUP_FAILED");
          }
          return outcome;
        }
      : undefined;
  const localForwarder: BridgeHandler | undefined = deps.local
    ? createLocalForwarder({
        agentState: deps.local.agentState,
        channel: deps.local.channel,
        log: (line) => deps.log?.(line),
        ...(deps.local.images ? { images: deps.local.images } : {}),
        ...(source && deps.local.bindings ? { bindings: { source, channel: deps.local.bindings } } : {}),
      })
    : undefined;
  return createDispatcher({
    policy,
    intentStore: openIntentStore(deps.createIntentStore, deps.log),
    inFlight: new InFlightTracker(),
    intentHashInput: createIntentHashInput(randomBytes),
    clock: systemClock,
    actorId: () => {
      const principal = auth?.session.principalSummary();
      return principal?.authState === "SIGNED_IN" ? principal.userId : undefined;
    },
    handlers: {
      "desktop.bootstrap": bootstrap,
      ...(auth ? { "auth.signIn": signIn, "auth.signOut": signOut } : {}),
      ...(forwarder ? Object.fromEntries([...FORWARDED_METHODS, ...FORWARDED_MUTATIONS].map((m) => [m, forwarder])) : {}),
      ...(bindModel ? { "shared.bindModel": bindModel } : {}),
      ...(entitlements ? { [ENTITLEMENTS_METHOD]: entitlements } : {}),
      ...(revokeDevice ? { [REVOKE_DEVICE_METHOD]: revokeDevice } : {}),
      "links.openExternal": createOpenExternalHandler({
        openExternal: deps.openExternal ?? unavailableOpenExternal,
        allowedHosts: deps.allowedHosts,
      }),
      ...(localForwarder ? Object.fromEntries(LOCAL_METHODS.map((m) => [m, localForwarder])) : {}),
      ...(forwarding && deps.events ? { "shared.getEvents": createGetEventsHandler(deps.events) } : {}),
      ...(exportHandler ? { "assets.export": exportHandler } : {}),
      ...(issueExportHandler ? { "assets.exportIssues": issueExportHandler } : {}),
      ...(uploadHandler ? { "assets.upload": uploadHandler } : {}),
      ...(viewpointUploadHandler ? { "assets.uploadViewpointImage": viewpointUploadHandler } : {}),
      ...(viewpointImageHandler ? { "assets.getViewpointImage": viewpointImageHandler } : {}),
      ...(evidenceImageHandler ? { "assets.getIssueEvidenceImage": evidenceImageHandler } : {}),
      ...(serverFocusHandler ? { "desktop.focusServerViewpoint": serverFocusHandler } : {}),
      ...(snapshotPublishHandler ? { "desktop.publishSnapshot": snapshotPublishHandler } : {}),
      ...(deps.assets ? { "assets.pick": createAssetsPickHandler(deps.assets) } : {}),
    },
  });
}
