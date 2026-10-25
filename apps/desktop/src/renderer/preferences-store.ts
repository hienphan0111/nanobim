import { DEFAULT_PREFERENCES, readPreferences, type UserPreferences } from "@mach-bim/settings-core";
import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { AuthStateSource } from "./current-project.js";

type PreferencesAuth = {
  getState(): { bootstrap: { authState: string; userId?: string | null } };
  subscribe: AuthStateSource["subscribe"];
  readonly settingsScopeIds?: { user?: string | null } | null;
};

type PreferencesApi = { shared: Pick<BridgeApi["shared"], "getSettings"> };

const freeze = (prefs: UserPreferences): UserPreferences =>
  Object.freeze({ ...prefs, toast: Object.freeze({ ...prefs.toast }) });

const DEFAULTS = freeze(DEFAULT_PREFERENCES);

/**
 * App-wide USER-scope preferences, loaded once per sign-in. Framework-free and in memory only
 * (no browser storage); defaults stay in place until a load succeeds.
 */
export class PreferencesStore {
  private state: UserPreferences = DEFAULTS;
  private readonly listeners = new Set<() => void>();
  /** Bumped on every reset and new load so late replies are discarded. */
  private epoch = 0;

  getState = (): UserPreferences => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  set(prefs: UserPreferences): void {
    this.epoch++;
    this.publish(freeze(prefs));
  }

  reset(): void {
    this.epoch++;
    this.publish(DEFAULTS);
  }

  /** Loads the USER preferences once per (sign-in, userId, scopeId). Returns an unsubscribe function. */
  bindToAuth(auth: PreferencesAuth, api: PreferencesApi): () => void {
    let sessionKey: string | null = null;
    const check = (): void => {
      const { authState, userId } = auth.getState().bootstrap;
      const scopeId = auth.settingsScopeIds?.user;
      if (authState !== "SIGNED_IN" || typeof scopeId !== "string" || scopeId === "") {
        sessionKey = null;
        this.reset();
        return;
      }
      const key = JSON.stringify([userId ?? null, scopeId]);
      if (key === sessionKey) return;
      sessionKey = key;
      this.reset();
      void this.load(api, scopeId, this.epoch);
    };
    check();
    const unsubscribe = auth.subscribe(check);
    return () => {
      unsubscribe();
      this.epoch++;
    };
  }

  private async load(api: PreferencesApi, scopeId: string, epoch: number): Promise<void> {
    try {
      const frame = await api.shared.getSettings({ path: { scopeId } });
      if ("error" in frame || typeof frame.etag !== "string" || frame.etag === "") return;
      const { preferences } = readPreferences(frame.result);
      if (epoch === this.epoch) this.publish(freeze(preferences));
    } catch {
      // Defaults stay; a failed load is not retried within the same sign-in.
    }
  }

  private publish(next: UserPreferences): void {
    if (next === this.state) return;
    this.state = next;
    for (const l of [...this.listeners]) l();
  }
}
