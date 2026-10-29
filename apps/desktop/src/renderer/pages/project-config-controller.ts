import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { projectSettingsMessages as msg } from "./project-settings-messages.js";

export type ProjectConfigApi = { shared: Pick<BridgeApi["shared"], "getConfigVersion" | "publishProjectConfig"> };

export type ConfigVersionDto = BridgeResult<"shared.getConfigVersion">;
export type ConfigValue = ConfigVersionDto["values"][number]["value"];

export const DECIMAL_KEYS = ["rounding.length.decimals", "rounding.area.decimals", "rounding.volume.decimals"] as const;
export const KNOWN_CONFIG_KEYS: readonly string[] = [...DECIMAL_KEYS, "rounding.mode"];
export const ROUNDING_MODES = ["HALF_UP", "HALF_EVEN"] as const;
const REASON_MAX = 2000;
const VALUE_PATH = /^\/values\/(\d+)\/value$/;

export interface ProjectConfigState {
  status: "idle" | "loading" | "ready" | "error";
  version: ConfigVersionDto | null;
  etag: string | null;
  /** Keys the server returned that this page does not know: read-only, never sent. */
  unknown: readonly { key: string; value: ConfigValue; origin: string }[];
  /** Draft per known key; `null` means "dùng mặc định". Absent keys are untouched. */
  draft: Readonly<Record<string, unknown>>;
  reason: string;
  /** Message per key (client validation plus server 422 pointers). */
  fieldErrors: Readonly<Record<string, string>>;
  changedKeys: readonly string[];
  saving: boolean;
  archived: boolean;
  canPublish: boolean;
  /** Vietnamese text of the last outcome, or null. */
  message: string | null;
  /** The last failure can be retried under the same intent. */
  retryable: boolean;
}

function validateValue(key: string, value: unknown): string | null {
  if (key === "rounding.mode") return value === "HALF_UP" || value === "HALF_EVEN" ? null : msg.invalidMode;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6) return null;
  return msg.invalidInteger;
}

/**
 * Draft + publish for one project's effective config. A publish is a patch of the changed known keys
 * with `If-Match` from the last getConfigVersion frame. Late replies (after dispose, other project) are dropped.
 */
export class ProjectConfigController {
  private readonly listeners = new Set<() => void>();
  private version: ConfigVersionDto | null = null;
  private etag: string | null = null;
  private status: ProjectConfigState["status"] = "idle";
  private draft: Record<string, unknown> = {};
  private reason = "";
  private serverErrors: Record<string, string> = {};
  private saving = false;
  private archived = false;
  private message: string | null = null;
  private retryable = false;
  private intent: { id: string; key: string } | null = null;
  private loadSeq = 0;
  private disposed = false;
  private state: ProjectConfigState;
  private readonly newIntentId: () => string;
  private readonly canSubmit: () => boolean;

  constructor(
    private readonly api: ProjectConfigApi,
    private readonly projectId: string,
    options: { newIntentId?: () => string; canSubmit?: () => boolean } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.canSubmit = options.canSubmit ?? (() => true);
    this.state = this.snapshot();
  }

  getState = (): ProjectConfigState => {
    // The page's offline gate can change without a draft edit. Keep snapshots stable otherwise.
    if (!this.disposed) {
      const canPublish = this.computeCanPublish();
      if (canPublish !== this.state.canPublish) this.state = { ...this.state, canPublish };
    }
    return this.state;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Notify the view after its external submission gate changes, without losing the draft. */
  refreshAvailability(): void {
    if (!this.disposed) this.publishState();
  }

  async load(): Promise<void> {
    if (this.disposed || this.saving) return;
    this.message = null;
    this.retryable = false;
    await this.loadVersion();
  }

  private async loadVersion(): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.loadSeq;
    this.status = "loading";
    this.publishState();
    let version: ConfigVersionDto | null = null;
    let etag: string | null = null;
    let failure: string | null = null;
    try {
      const frame = await this.api.shared.getConfigVersion({ path: { projectId: this.projectId } });
      if ("error" in frame) failure = frame.statusCode === 403 ? msg.forbidden : msg.loadFailed;
      else if (frame.result.projectId !== this.projectId) failure = msg.loadFailed;
      else {
        version = frame.result;
        etag = frame.etag ?? null;
      }
    } catch {
      failure = msg.loadFailed;
    }
    if (this.disposed || seq !== this.loadSeq) return;
    if (version !== null) {
      this.version = version;
      this.etag = etag;
      this.status = "ready";
    } else {
      this.version = null;
      this.etag = null;
      this.status = "error";
      this.message = failure;
    }
    this.publishState();
  }

  setValue(key: string, value: unknown): void {
    if (!this.editable(key)) return;
    this.draft = { ...this.draft, [key]: value };
    this.afterEdit(key);
  }

  useDefault(key: string): void {
    this.setValue(key, null);
  }

  setReason(text: string): void {
    if (this.disposed || this.saving) return;
    this.reason = text;
    this.message = null;
    this.publishState();
  }

  async publish(): Promise<void> {
    const version = this.version;
    const etag = this.etag;
    if (this.disposed || this.saving || version === null || etag === null || !this.computeCanPublish()) return;
    const values = this.changedKeys().map((key) => ({ key, value: this.draft[key] as ConfigValue }));
    const body = { baseVersionId: version.id, values, reason: this.reason.trim() };
    // Same body and ETag => same intent, so a retry after a lost reply is deduped by the server.
    const key = JSON.stringify({ body, etag });
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.saving = true;
    this.message = null;
    this.retryable = false;
    this.serverErrors = {};
    this.publishState();
    let reload = false;
    let created: { version: ConfigVersionDto; etag: string | null } | null = null;
    let fieldErrors: Record<string, string> = {};
    let message: string | null = null;
    let retryable = false;
    let archived = false;
    try {
      const frame = await this.api.shared.publishProjectConfig(
        { path: { projectId: this.projectId }, header: { "If-Match": etag }, body },
        { intentId },
      );
      if ("error" in frame) {
        const { statusCode } = frame;
        const code = frame.error.code;
        if ((statusCode === 409 && (code === "PRECONDITION_FAILED_STALE" || code === "CONFIG_BASE_MISMATCH")) || statusCode === 428) {
          reload = true;
          message = msg.stale;
        } else if (statusCode === 409 && code === "CONFIG_UNCHANGED") message = msg.unchanged;
        else if (statusCode === 409 && code === "PROJECT_ARCHIVED") {
          archived = true;
          message = msg.archived;
        } else if (statusCode === 403) message = msg.forbidden;
        else if (statusCode === 422 && code === "VALIDATION_FAILED") {
          ({ fieldErrors, message } = mapValidation(frame.error.fieldErrors, values));
        } else if (statusCode >= 500 || code === "OFFLINE" || code === "DEADLINE_EXCEEDED" || frame.error.retryable) {
          message = msg.retryable;
          retryable = true;
        } else message = msg.failed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else if (frame.result.projectId !== this.projectId) {
        // Not ours: drop it without touching the draft.
        if (!this.disposed) {
          this.saving = false;
          this.publishState();
        }
        return;
      } else {
        created = { version: frame.result, etag: frame.etag ?? null };
        this.intent = null;
      }
    } catch {
      message = msg.retryable;
      retryable = true;
    }
    if (this.disposed) return;
    if (created !== null) {
      this.version = created.version;
      this.etag = created.etag;
      this.status = "ready";
      this.draft = {};
      this.reason = "";
      this.message = null;
    } else {
      this.message = message;
      this.serverErrors = fieldErrors;
      this.retryable = retryable;
      if (archived) this.archived = true;
    }
    // Stay locked through the reload so nobody publishes with the old ETag.
    this.saving = reload;
    this.publishState();
    if (reload) {
      await this.loadVersion();
      if (this.disposed) return;
      this.saving = false;
      this.publishState();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private editable(key: string): boolean {
    return !this.disposed && !this.saving && KNOWN_CONFIG_KEYS.includes(key);
  }

  private afterEdit(key: string): void {
    const { [key]: _cleared, ...rest } = this.serverErrors;
    this.serverErrors = rest;
    this.message = null;
    this.publishState();
  }

  private effective(key: string) {
    return this.version?.values.find((v) => v.key === key);
  }

  private isChanged(key: string): boolean {
    if (!(key in this.draft)) return false;
    const draft = this.draft[key];
    const current = this.effective(key);
    if (draft === null) return current?.origin === "PROJECT_OVERRIDE";
    return current === undefined || current.value !== draft;
  }

  private changedKeys(): string[] {
    return KNOWN_CONFIG_KEYS.filter((k) => this.isChanged(k));
  }

  private clientErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of this.changedKeys()) {
      const draft = this.draft[key];
      if (draft === null) continue;
      const error = validateValue(key, draft);
      if (error !== null) out[key] = error;
    }
    return out;
  }

  private reasonValid(): boolean {
    const n = this.reason.trim().length;
    return n >= 1 && n <= REASON_MAX;
  }

  private computeCanPublish(): boolean {
    return this.status === "ready" && this.version !== null && this.etag !== null && !this.saving && !this.archived && this.canSubmit()
      && this.changedKeys().length > 0 && this.reasonValid() && Object.keys(this.clientErrors()).length === 0;
  }

  private snapshot(): ProjectConfigState {
    const known = new Set(KNOWN_CONFIG_KEYS);
    return {
      status: this.status,
      version: this.version,
      etag: this.etag,
      unknown: (this.version?.values ?? []).filter((v) => !known.has(v.key)),
      draft: this.draft,
      reason: this.reason,
      fieldErrors: { ...this.serverErrors, ...this.clientErrors() },
      changedKeys: this.changedKeys(),
      saving: this.saving,
      archived: this.archived,
      canPublish: this.computeCanPublish(),
      message: this.message,
      retryable: this.retryable,
    };
  }

  private publishState(): void {
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}

/** Maps `/values/<i>/value` pointers to the key sent at index i; anything else is a general error. */
function mapValidation(errors: unknown, sent: readonly { key: string }[]): { fieldErrors: Record<string, string>; message: string | null } {
  const fieldErrors: Record<string, string> = {};
  let general = false;
  const items = Array.isArray(errors) ? errors : [];
  for (const item of items) {
    const { path } = (typeof item === "object" && item !== null ? item : {}) as { path?: unknown };
    const index = typeof path === "string" ? VALUE_PATH.exec(path)?.[1] : undefined;
    const key = index === undefined ? undefined : sent[Number(index)]?.key;
    if (key !== undefined) fieldErrors[key] ??= msg.invalidValue;
    else general = true;
  }
  return { fieldErrors, message: general || items.length === 0 ? msg.validationFailed : null };
}
