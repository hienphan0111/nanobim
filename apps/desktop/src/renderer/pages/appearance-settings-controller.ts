import type { BridgeApi } from "@mach-bim/desktop-preload";
import {
  createPreferenceDraft,
  isValidTimezone,
  readPreferences,
  toSettingsUpdate,
  type PreferenceDraft,
  type UserPreferences,
} from "@mach-bim/settings-core";
import { applyAppearance } from "../appearance.js";
import { markClean, markDirty } from "../dirty-state.js";
import type { PreferencesStore } from "../preferences-store.js";

export type AppearanceSettingsApi = { shared: Pick<BridgeApi["shared"], "getSettings" | "saveSettings"> };

export const APPEARANCE_DIRTY_KEY = "appearance-settings";

export type AppearanceField = "density" | "theme" | "timezoneDisplay" | "language";
export type AppearanceEdit = Partial<Pick<UserPreferences, AppearanceField>>;
export type AppearanceSettingsMessage = "reloaded" | "forbidden" | "notFound" | "offline";

export interface AppearanceSettingsState {
  status: "idle" | "loading" | "ready" | "error";
  draft: UserPreferences;
  saved: UserPreferences;
  etag: string | null;
  dirty: boolean;
  saving: boolean;
  canSave: boolean;
  canRevert: boolean;
  fieldErrors: Readonly<Partial<Record<AppearanceField, string>>>;
  error: string | null;
  message: AppearanceSettingsMessage | null;
}

const KEY_TO_FIELD: Readonly<Record<string, AppearanceField>> = {
  "ui.density": "density",
  "ui.theme": "theme",
  "ui.timezoneDisplay": "timezoneDisplay",
  "ui.language": "language",
};
const KNOWN_CODES: ReadonlySet<string> = new Set(["invalidEnum", "invalidTimezone", "outOfRange", "emptyString"]);
const VALUE_PATH = /^\/values\/(\d+)\/value$/;
const FIELDS: readonly AppearanceField[] = ["density", "theme", "timezoneDisplay", "language"];

const EMPTY: UserPreferences = { density: "COMFORTABLE", theme: "system", language: "vi", timezoneDisplay: "Asia/Ho_Chi_Minh", panelRatio: 0.5, toast: {} };

function errorCode(e: unknown): string {
  return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
}

function validateField(field: AppearanceField, prefs: UserPreferences): string | null {
  if (field === "timezoneDisplay" && !isValidTimezone(prefs.timezoneDisplay)) return "invalidTimezone";
  if (field === "language" && prefs.language !== "vi") return "invalidEnum";
  return null;
}

/**
 * Draft + live preview + Save/Revert for the USER-scope Appearance preferences. Saves with `If-Match` from
 * the last `getSettings` frame. Late replies (older epoch or after dispose) are dropped.
 */
export class AppearanceSettingsController {
  private state: AppearanceSettingsState = {
    status: "idle", draft: EMPTY, saved: EMPTY, etag: null, dirty: false, saving: false, canSave: false,
    canRevert: false, fieldErrors: {}, error: null, message: null,
  };
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  private disposed = false;
  private draft: PreferenceDraft | null = null;
  private readonly store: PreferencesStore;
  private readonly apply: typeof applyAppearance;
  private readonly newIntentId: () => string;

  constructor(
    private readonly api: AppearanceSettingsApi,
    private readonly scopeId: string,
    deps: { store: PreferencesStore; apply?: typeof applyAppearance; newIntentId?: () => string },
  ) {
    this.store = deps.store;
    this.apply = deps.apply ?? applyAppearance;
    this.newIntentId = deps.newIntentId ?? (() => globalThis.crypto.randomUUID());
  }

  getState = (): AppearanceSettingsState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  async load(): Promise<void> {
    if (this.disposed) return;
    await this.fetch(false);
  }

  edit(patch: AppearanceEdit): void {
    const d = this.draft;
    if (this.disposed || d === null || this.state.saving || this.state.status !== "ready") return;
    const picked: AppearanceEdit = {};
    const fieldErrors = { ...this.state.fieldErrors };
    for (const f of FIELDS) {
      const v = patch[f];
      if (v === undefined) continue;
      Object.assign(picked, { [f]: v });
      delete fieldErrors[f];
    }
    d.edit(picked);
    const draft = d.current();
    for (const f of FIELDS) {
      const code = f in picked ? validateField(f, draft) : null;
      if (code !== null) fieldErrors[f] = code;
    }
    this.set({ draft, fieldErrors, error: null, message: null });
    this.apply(draft);
  }

  revert(): void {
    const d = this.draft;
    if (this.disposed || d === null || this.state.saving) return;
    d.discard();
    this.set({ draft: d.current(), fieldErrors: {}, error: null, message: null });
    this.apply(this.state.saved);
  }

  async save(): Promise<void> {
    const s = this.state;
    const d = this.draft;
    if (this.disposed || d === null || s.saving || s.status !== "ready" || s.etag === null || !d.isDirty()) return;
    const current = d.current();
    const fieldErrors: Partial<Record<AppearanceField, string>> = {};
    for (const f of FIELDS) {
      const code = validateField(f, current);
      if (code !== null) fieldErrors[f] = code;
    }
    if (Object.keys(fieldErrors).length > 0) {
      this.set({ fieldErrors, error: null, message: null });
      return;
    }
    const body = toSettingsUpdate(current);
    const sent = body.values;
    const etag = s.etag;
    const epoch = ++this.epoch;
    this.set({ saving: true, fieldErrors: {}, error: null, message: null });
    let failure: Partial<AppearanceSettingsState> | null = null;
    let reload = false;
    let conflict = false;
    let newEtag: string | null = null;
    try {
      const frame = await this.api.shared.saveSettings(
        { path: { scopeId: this.scopeId }, header: { "If-Match": etag }, body },
        { intentId: this.newIntentId() },
      );
      if ("error" in frame) {
        const e = frame.error;
        if (frame.statusCode === 403) failure = { message: "forbidden", error: "FORBIDDEN" };
        else if (frame.statusCode === 404) failure = { message: "notFound", error: "NOT_FOUND" };
        else if (frame.statusCode === 409 || frame.statusCode === 428) {
          reload = true;
          conflict = true;
        }
        else if (frame.statusCode === 422 && e.code === "VALIDATION_FAILED") failure = mapValidation(e.fieldErrors, sent);
        else failure = { error: e.code };
      } else if (typeof frame.etag === "string" && frame.etag !== "") {
        newEtag = frame.etag;
      } else {
        reload = true;
      }
    } catch (e) {
      failure = { error: errorCode(e) };
    }
    try {
      if (this.disposed || epoch !== this.epoch) return;
      if (conflict) {
        await this.fetch(true);
        return;
      }
      if (failure !== null) {
        this.set(failure);
        this.apply(this.state.saved);
        return;
      }
      const saved = d.commit();
      this.store.set(saved);
      this.set({ draft: saved, saved, etag: newEtag });
      this.apply(saved);
      // The write succeeded even if the follow-up read cannot recover its ETag.
      if (reload) await this.fetch(false, true);
    } finally {
      if (!this.disposed) this.set({ saving: false });
    }
  }

  dispose(): void {
    if (!this.disposed && this.state.dirty) this.apply(this.state.saved);
    this.disposed = true;
    this.epoch++;
    this.listeners.clear();
    markClean(APPEARANCE_DIRTY_KEY);
  }

  private async fetch(conflict: boolean, updateStore = false): Promise<void> {
    const epoch = ++this.epoch;
    this.set({ status: "loading", fieldErrors: {}, error: null, message: null });
    let next: Partial<AppearanceSettingsState>;
    // A failed read must retain the dirty draft and its Revert/close guard.
    let draft = this.draft;
    try {
      const frame = await this.api.shared.getSettings({ path: { scopeId: this.scopeId } });
      if ("error" in frame) {
        next = { status: "error", error: frame.error.code };
      } else if (typeof frame.etag !== "string" || frame.etag === "") {
        next = { status: "error", error: "ETAG_MISSING" };
      } else {
        const { preferences } = readPreferences(frame.result);
        draft = createPreferenceDraft(preferences);
        const saved = draft.current();
        next = { status: "ready", draft: saved, saved, etag: frame.etag, message: conflict ? "reloaded" : null };
      }
    } catch (e) {
      next = { status: "error", error: e instanceof Error && e.message.startsWith("Invalid settings") ? "INVALID_RESPONSE" : errorCode(e) };
    }
    if (this.disposed || epoch !== this.epoch) return;
    this.draft = draft;
    this.set(next);
    if (updateStore && next.status === "ready") this.store.set(this.state.saved);
    if (draft !== null) this.apply(this.state.saved);
  }

  private set(patch: Partial<AppearanceSettingsState>): void {
    const merged = { ...this.state, ...patch };
    const dirty = this.draft !== null && this.draft.isDirty();
    const ready = merged.status === "ready";
    this.state = {
      ...merged, dirty, canSave: ready && dirty && !merged.saving, canRevert: dirty && !merged.saving,
    };
    if (dirty) markDirty(APPEARANCE_DIRTY_KEY);
    else markClean(APPEARANCE_DIRTY_KEY);
    for (const l of [...this.listeners]) l();
  }
}

function mapValidation(errors: unknown, sent: readonly { key: string }[]): Partial<AppearanceSettingsState> {
  const fieldErrors: Partial<Record<AppearanceField, string>> = {};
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
