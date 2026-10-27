import type { BridgeApi } from "@mach-bim/desktop-preload";
import {
  PROVIDER_SETTING_KEYS,
  buildProviderConnectionTestPayload,
  buildSaveProviderSettingsPayload,
  readProviderSettings,
  type ProviderKind,
  type ProviderSettingsInput,
} from "@mach-bim/settings-core";
import { markClean, markDirty } from "../dirty-state.js";

export type ProviderSettingsApi = { shared: Pick<BridgeApi["shared"], "getSettings" | "saveSettings" | "putProviderCredential" | "testConnection"> };

export const PROVIDER_DIRTY_KEY = "provider-settings";

export interface ProviderDraft {
  kind: ProviderKind | "";
  baseUrl: string;
  defaultModel: string;
  egressProjectDocuments: boolean;
  /** Text as typed; "" means no limit. */
  monthlyTokens: string;
  monthlyCostUsd: string;
}

export type ProviderDraftField = keyof ProviderDraft;
export type ProviderSettingsMessage = "forbidden" | "reloaded" | "kindNeedsNewKey" | "keyStoreUnavailable" | "offline";

/** The parts of a connection-test frame worth keeping; message/details are dropped (DEC2-08). */
export interface ProviderTestResult {
  state: string;
  errorCode: string | null;
  retryable: boolean | null;
  checkedAt: string;
  testedConfigHash: string;
}

export interface ProviderSettingsState {
  status: "idle" | "loading" | "ready" | "error";
  draft: ProviderDraft;
  loaded: ProviderDraft | null;
  etag: string | null;
  credentialRefs: readonly string[];
  dirty: boolean;
  saving: boolean;
  canSave: boolean;
  /** Loaded `effectiveHash` the connection test is pinned to. */
  effectiveHash: string | null;
  testing: boolean;
  canTest: boolean;
  testResult: ProviderTestResult | null;
  /** Request-level test failure: FORBIDDEN, CONFIG_HASH_MISMATCH, offline or an unknown code. */
  testError: string | null;
  /** Error code per draft field (ProviderErrorCode, or "invalid" for an unknown server code). */
  fieldErrors: Readonly<Partial<Record<ProviderDraftField, string>>>;
  /** Form-level error code (load/save failure or an unmappable field error). */
  error: string | null;
  message: ProviderSettingsMessage | null;
}

const EMPTY_DRAFT: ProviderDraft = {
  kind: "", baseUrl: "", defaultModel: "", egressProjectDocuments: false, monthlyTokens: "", monthlyCostUsd: "",
};

/** Drops the result and abandons any in-flight test (paired with a `testGeneration` bump). */
const NO_TEST = { testing: false, testResult: null, testError: null } as const;

const KEY_TO_FIELD: Readonly<Record<string, ProviderDraftField>> = {
  "provider.kind": "kind",
  "provider.baseUrl": "baseUrl",
  "provider.model.default": "defaultModel",
  "provider.egress.projectDocuments": "egressProjectDocuments",
  "provider.budget.monthlyTokens": "monthlyTokens",
  "provider.budget.monthlyCostUsd": "monthlyCostUsd",
};
// Guards the table above against drifting from settings-core.
for (const k of PROVIDER_SETTING_KEYS) if (!(k in KEY_TO_FIELD)) throw new Error(`Unmapped provider key ${k}`);

const HELPER_PATH_TO_FIELD: Readonly<Record<string, ProviderDraftField>> = {
  "/kind": "kind",
  "/baseUrl": "baseUrl",
  "/defaultModel": "defaultModel",
  "/egressProjectDocuments": "egressProjectDocuments",
  "/monthlyTokens": "monthlyTokens",
  "/monthlyCostUsd": "monthlyCostUsd",
};

const KNOWN_CODES: ReadonlySet<string> = new Set([
  "required", "invalidEnum", "invalidUrl", "notAllowed", "outOfRange", "notBoolean", "invalidCredentialRef",
]);

const VALUE_PATH = /^\/values\/(\d+)\/value$/;

function sameDraft(a: ProviderDraft, b: ProviderDraft): boolean {
  return a.kind === b.kind && a.baseUrl === b.baseUrl && a.defaultModel === b.defaultModel
    && a.egressProjectDocuments === b.egressProjectDocuments && a.monthlyTokens === b.monthlyTokens
    && a.monthlyCostUsd === b.monthlyCostUsd;
}

function errorCode(e: unknown): string {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
}

/**
 * Draft + Save/Revert for the tenant AI provider settings (DEC2-08). Saves with `If-Match` from the
 * last `getSettings` frame. Keys pass only through `saveWithKey` locals; state holds opaque refs.
 * Late replies (older epoch or after dispose) are dropped; the draft is discarded on dispose.
 */
export class ProviderSettingsController {
  private state: ProviderSettingsState = {
    status: "idle", draft: EMPTY_DRAFT, loaded: null, etag: null, credentialRefs: [], dirty: false,
    saving: false, canSave: false, effectiveHash: null, testing: false, canTest: false, testResult: null, testError: null,
    fieldErrors: {}, error: null, message: null,
  };
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  /** Bumped by every edit, reload, save and dispose; a test reply from an older value is dropped. */
  private testGeneration = 0;
  private disposed = false;
  private scopeId: string | null = null;
  private readonly newIntentId: () => string;
  private readonly canSubmit: () => boolean;

  constructor(
    private readonly api: ProviderSettingsApi,
    options: { newIntentId?: () => string; canSubmit?: () => boolean } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.canSubmit = options.canSubmit ?? (() => true);
  }

  getState = (): ProviderSettingsState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async load(scopeId: string): Promise<void> {
    if (this.disposed) return;
    await this.fetch(scopeId, null);
  }

  setField<K extends ProviderDraftField>(field: K, value: ProviderDraft[K]): void {
    if (this.disposed || this.state.saving || this.state.status !== "ready") return;
    const { [field]: _cleared, ...fieldErrors } = this.state.fieldErrors;
    this.testGeneration++;
    this.set({ draft: { ...this.state.draft, [field]: value }, fieldErrors, message: null, ...NO_TEST });
  }

  revert(): void {
    if (this.disposed || this.state.loaded === null || this.state.saving) return;
    this.testGeneration++;
    this.set({ draft: this.state.loaded, fieldErrors: {}, error: null, message: null, ...NO_TEST });
  }

  async testConnection(): Promise<void> {
    const s = this.state;
    const scopeId = this.scopeId;
    if (this.disposed || !s.canTest || s.effectiveHash === null || scopeId === null) return;
    if (!this.canSubmit()) {
      this.set({ testResult: null, testError: "offline" });
      return;
    }
    const sentHash = s.effectiveHash;
    const generation = ++this.testGeneration;
    this.set({ testing: true, testResult: null, testError: null });
    let testResult: ProviderTestResult | null = null;
    let testError: string | null = null;
    let reload = false;
    try {
      const frame = await this.api.shared.testConnection(
        buildProviderConnectionTestPayload({ scopeId, configHash: sentHash }),
      );
      if ("error" in frame) {
        const code = frame.error.code;
        if (frame.statusCode === 403) testError = "FORBIDDEN";
        else if (frame.statusCode === 409 && code === "CONFIG_HASH_MISMATCH") reload = true;
        // Main maps fetch failures to retryable INTERNAL and timeouts to DEADLINE_EXCEEDED.
        else if (code === "OFFLINE" || code === "DEADLINE_EXCEEDED" || (code === "INTERNAL" && frame.error.retryable)) testError = "offline";
        else testError = code;
      } else {
        const r = frame.result;
        testResult = {
          state: r.state, errorCode: r.error?.code ?? null, retryable: r.error?.retryable ?? null,
          checkedAt: r.checkedAt, testedConfigHash: r.testedConfigHash,
        };
      }
    } catch {
      testError = "offline";
    }
    if (this.disposed || generation !== this.testGeneration) return;
    if (testResult !== null && testResult.testedConfigHash !== this.state.effectiveHash) testResult = null;
    this.set({ testing: false, testResult, testError: reload ? null : testError });
    if (reload) await this.fetch(scopeId, "reloaded");
  }

  async save(attachRef?: string): Promise<void> {
    const s = this.state;
    const scopeId = this.scopeId;
    if (this.disposed || s.saving || s.status !== "ready" || s.etag === null || scopeId === null) return;
    this.testGeneration++;
    this.set(NO_TEST);
    if (!this.canSubmit()) {
      this.set({ message: "offline" });
      return;
    }
    const built = this.build(s, scopeId, attachRef);
    if (built === null) return;
    const d = s.draft;
    const { payload } = built;
    // PATCH omission preserves a stored value; clearing an existing limit needs a null removal.
    if (s.loaded?.monthlyTokens && d.monthlyTokens.trim() === "") {
      payload.body.values.push({ key: "provider.budget.monthlyTokens", value: null });
    }
    if (s.loaded?.monthlyCostUsd && d.monthlyCostUsd.trim() === "") {
      payload.body.values.push({ key: "provider.budget.monthlyCostUsd", value: null });
    }
    const sent = payload.body.values;
    const body = { ...payload.body, credentialRefs: attachRef !== undefined ? [attachRef] : [...s.credentialRefs] };
    const epoch = ++this.epoch;
    this.set({ saving: true, fieldErrors: {}, error: null, message: null, ...NO_TEST });
    let failure: Partial<ProviderSettingsState> | null = null;
    let reload = false;
    let ok = false;
    try {
      const frame = await this.api.shared.saveSettings(
        { path: payload.path, header: payload.header, body },
        { intentId: this.newIntentId() },
      );
      if ("error" in frame) {
        const e = frame.error;
        if (frame.statusCode === 403) failure = { message: "forbidden" };
        else if (frame.statusCode === 409 || frame.statusCode === 428) reload = true;
        else if (frame.statusCode === 422 && e.code === "CREDENTIAL_REF_INVALID") failure = { message: "kindNeedsNewKey" };
        else if (frame.statusCode === 422 && e.code === "VALIDATION_FAILED") failure = mapValidation(e.fieldErrors, sent);
        else failure = { error: e.code };
      } else {
        ok = true;
      }
    } catch (e) {
      failure = { error: errorCode(e) };
    }
    try {
      if (this.disposed || epoch !== this.epoch) return;
      if (ok || reload) {
        await this.fetch(scopeId, reload ? "reloaded" : null);
        return;
      }
      this.set({ ...failure });
    } finally {
      // The lock belongs to this request, even if a newer load superseded its result.
      // Keep it through the follow-up read so subscribers cannot save with the old ETag.
      if (!this.disposed) this.set({ saving: false });
    }
  }

  /**
   * Put the typed key in the vault, then save with the returned ref in one request. The key lives only in
   * this call's stack and is not referenced once the put settles; the caller has already cleared its own copy.
   * `onBlocked` runs synchronously when nothing was started (validation, offline, busy), so the caller can
   * restore the key. A failed or superseded save abandons the ref: the next call mints a new one.
   */
  async saveWithKey(apiKey: string, onBlocked?: () => void): Promise<void> {
    const s = this.state;
    const scopeId = this.scopeId;
    if (this.disposed || s.saving || s.status !== "ready" || s.etag === null || scopeId === null) return onBlocked?.();
    this.testGeneration++;
    this.set(NO_TEST);
    if (!this.canSubmit()) {
      this.set({ message: "offline" });
      return onBlocked?.();
    }
    if (this.build(s, scopeId) === null || s.draft.kind === "") return onBlocked?.();
    const providerKind = s.draft.kind;
    const generation = this.epoch;
    this.set({ saving: true, fieldErrors: {}, error: null, message: null, ...NO_TEST });
    let ref: string | null = null;
    let failure: Partial<ProviderSettingsState> = {};
    try {
      const frame = await this.api.shared.putProviderCredential(
        { header: {}, body: { providerKind, apiKey } },
        { intentId: this.newIntentId() },
      );
      if ("error" in frame) {
        if (frame.statusCode === 503) failure = { message: "keyStoreUnavailable" };
        else if (frame.statusCode === 403) failure = { message: "forbidden" };
        else if (frame.statusCode === 422) failure = { error: "VALIDATION_FAILED" };
        else failure = { error: frame.error.code };
      } else {
        ref = frame.result.credentialRef;
        if (ref === null) failure = { error: "INVALID_RESPONSE" };
      }
    } catch (e) {
      failure = { error: errorCode(e) };
    }
    if (this.disposed) return;
    this.set({ saving: false });
    // A newer load replaced the draft and ETag: abandon the result (and its ref) without a retry.
    if (this.epoch !== generation) return;
    if (ref === null) {
      this.set(failure);
      return;
    }
    await this.save(ref);
  }

  /** Client validation of the draft; on failure records the errors and returns null. */
  private build(s: ProviderSettingsState, scopeId: string, attachRef?: string) {
    if (s.etag === null) return null;
    const d = s.draft;
    const input: ProviderSettingsInput = { kind: d.kind, defaultModel: d.defaultModel, egressProjectDocuments: d.egressProjectDocuments };
    if (d.kind === "openai_compatible") input.baseUrl = d.baseUrl;
    if (d.monthlyTokens.trim() !== "") input.monthlyTokens = Number(d.monthlyTokens);
    if (d.monthlyCostUsd.trim() !== "") input.monthlyCostUsd = Number(d.monthlyCostUsd);
    if (attachRef !== undefined) input.credentialRef = attachRef;
    const built = buildSaveProviderSettingsPayload({ scopeId, ifMatch: s.etag, input });
    if (!built.ok) {
      const fieldErrors: Partial<Record<ProviderDraftField, string>> = {};
      let error: string | null = null;
      for (const e of built.errors) {
        const field = HELPER_PATH_TO_FIELD[e.path];
        if (field) fieldErrors[field] ??= e.code;
        else error ??= e.code;
      }
      this.set({ fieldErrors, error, message: null });
      return null;
    }
    return built;
  }

  dispose(): void {
    this.disposed = true;
    this.epoch++;
    this.testGeneration++;
    this.listeners.clear();
    this.state = { ...this.state, ...NO_TEST, canTest: false };
    markClean(PROVIDER_DIRTY_KEY);
  }

  private async fetch(scopeId: string, message: ProviderSettingsMessage | null): Promise<void> {
    const epoch = ++this.epoch;
    this.testGeneration++;
    const scopeChanged = this.scopeId !== scopeId;
    this.scopeId = scopeId;
    this.set({
      status: "loading", fieldErrors: {}, error: null, message: null, testing: false, testError: null,
      ...(scopeChanged ? { testResult: null } : {}),
    });
    let next: Partial<ProviderSettingsState>;
    try {
      const frame = await this.api.shared.getSettings({ path: { scopeId } });
      if ("error" in frame) {
        next = { status: "error", error: frame.error.code };
      } else if (typeof frame.etag !== "string" || frame.etag === "") {
        next = { status: "error", error: "ETAG_MISSING" };
      } else {
        const p = readProviderSettings(frame.result);
        const draft: ProviderDraft = {
          kind: p.kind ?? "",
          baseUrl: p.baseUrl ?? "",
          defaultModel: p.defaultModel,
          egressProjectDocuments: p.egressProjectDocuments,
          monthlyTokens: p.monthlyTokens === undefined ? "" : String(p.monthlyTokens),
          monthlyCostUsd: p.monthlyCostUsd === undefined ? "" : String(p.monthlyCostUsd),
        };
        const credentialRefs = [...frame.result.credentialRefs];
        const keep = this.state.testResult !== null && this.state.testResult.testedConfigHash === p.effectiveHash
          && credentialRefs.length === this.state.credentialRefs.length
          && credentialRefs.every((ref, i) => ref === this.state.credentialRefs[i]);
        next = {
          status: "ready", draft, loaded: draft, etag: frame.etag, credentialRefs, effectiveHash: p.effectiveHash,
          error: null, message, ...(keep ? {} : NO_TEST),
        };
      }
    } catch (e) {
      next = { status: "error", error: e instanceof Error && e.message.startsWith("Invalid settings") ? "INVALID_RESPONSE" : errorCode(e) };
    }
    if (this.disposed || epoch !== this.epoch) return;
    this.set(next);
  }

  private set(patch: Partial<ProviderSettingsState>): void {
    const merged = { ...this.state, ...patch };
    const dirty = merged.loaded !== null && !sameDraft(merged.draft, merged.loaded);
    this.state = {
      ...merged, dirty,
      canSave: merged.status === "ready" && merged.etag !== null && !merged.saving,
      canTest: merged.status === "ready" && !merged.saving && !merged.testing && !dirty && merged.effectiveHash !== null
        && this.scopeId !== null,
    };
    if (dirty) markDirty(PROVIDER_DIRTY_KEY);
    else markClean(PROVIDER_DIRTY_KEY);
    for (const l of [...this.listeners]) l();
  }
}

function mapValidation(errors: unknown, sent: readonly { key: string }[]): Partial<ProviderSettingsState> {
  const fieldErrors: Partial<Record<ProviderDraftField, string>> = {};
  let error: string | null = null;
  const items = Array.isArray(errors) ? errors : [];
  for (const item of items) {
    const { path, code } = (typeof item === "object" && item !== null ? item : {}) as { path?: unknown; code?: unknown };
    const index = typeof path === "string" ? VALUE_PATH.exec(path)?.[1] : undefined;
    const key = index === undefined ? undefined : sent[Number(index)]?.key;
    const field = key === undefined ? undefined : KEY_TO_FIELD[key];
    if (field) fieldErrors[field] ??= typeof code === "string" && KNOWN_CODES.has(code) ? code : "invalid";
    else error ??= "VALIDATION_FAILED";
  }
  if (items.length === 0) error = "VALIDATION_FAILED";
  return { fieldErrors, error };
}
