import type { BridgeApi } from "@mach-bim/desktop-preload";
import { buildCreateProjectPayload } from "@mach-bim/project-core";

export type ProjectCreateApi = { shared: Pick<BridgeApi["shared"], "createProject"> };

export const PROJECT_MODES = ["DESIGN", "MODEL_FROM_DESIGN"] as const;

export interface ProjectCreateValues {
  code: string;
  name: string;
  mode: (typeof PROJECT_MODES)[number];
  timezone: string;
  phase: string;
  /** YYYY-MM-DD or empty; a plain calendar date, never converted through local time. */
  startDate: string;
  endDate: string;
}

export interface ProjectCreateState {
  values: ProjectCreateValues;
  /** Error code per JSON-pointer path (e.g. "/code"); nothing is sent while non-empty. */
  fieldErrors: Readonly<Record<string, string>>;
  submitting: boolean;
  /** Bridge/server error code of the last failed submit, or null. */
  error: string | null;
}

function defaultTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * Create-project form. dispose() makes a late reply a no-op, so it never triggers `onCreated`.
 * Validation is delegated entirely to buildCreateProjectPayload.
 */
export class ProjectCreateController {
  private state: ProjectCreateState;
  private readonly listeners = new Set<() => void>();
  private intent: { id: string; key: string } | null = null;
  private disposed = false;

  constructor(
    private readonly api: ProjectCreateApi,
    private readonly userId: string | null,
    private readonly onCreated: () => void,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
    private readonly timezone: () => string = defaultTimezone,
  ) {
    this.state = { values: this.emptyValues(), fieldErrors: {}, submitting: false, error: null };
  }

  getState = (): ProjectCreateState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setField<K extends keyof ProjectCreateValues>(field: K, value: ProjectCreateValues[K]): void {
    if (this.disposed || this.state.values[field] === value) return;
    this.set({ values: { ...this.state.values, [field]: value }, fieldErrors: {}, error: null });
  }

  async submit(): Promise<void> {
    if (this.disposed || this.state.submitting || this.userId === null) return;
    const checked = buildCreateProjectPayload({ ...this.state.values, ownerId: this.userId });
    if (!checked.ok) {
      const fieldErrors: Record<string, string> = {};
      for (const e of checked.errors) fieldErrors[e.path] ??= e.code;
      this.set({ fieldErrors, error: null });
      return;
    }
    // Same body => same intentId, so a retry after a network/5xx error is deduped by the server.
    const key = JSON.stringify(checked.payload.body);
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    this.set({ fieldErrors: {}, submitting: true, error: null });
    let error: string | null = null;
    // Only a lost reply or a 5xx may be retried under the same intent; any 4xx verdict ends it.
    let intentEnded = false;
    try {
      const frame = await this.api.shared.createProject(checked.payload, { intentId });
      if ("error" in frame) {
        error = frame.error.code;
        intentEnded = frame.statusCode < 500;
      } else {
        intentEnded = true;
      }
    } catch (e) {
      error = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
    }
    if (this.disposed) return;
    if (intentEnded) this.intent = null;
    if (error !== null) {
      this.set({ submitting: false, error });
      return;
    }
    this.set({ values: this.emptyValues(), fieldErrors: {}, submitting: false, error: null });
    this.onCreated();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private emptyValues(): ProjectCreateValues {
    return { code: "", name: "", mode: "DESIGN", timezone: this.timezone(), phase: "", startDate: "", endDate: "" };
  }

  private set(patch: Partial<ProjectCreateState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }
}
