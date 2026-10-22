export interface SettingsScopeIds {
  user: string;
  tenant: string;
}

export interface AccountView {
  authState: string;
  userId: string | undefined;
}

/** Identifies an account for the lifetime of one sign-in: the subject plus a sign-in generation. */
export interface AccountKey {
  userId: string;
  generation: number;
}

/**
 * Main-side, memory-only holder of the settings scope ids from the last validated `getEntitlements`.
 * It stores only the two ids (never the policy or license token) and drops them as soon as the
 * account that owned them is no longer the signed-in one.
 */
export class SettingsScopeHolder {
  #generation = 0;
  #stored: { key: AccountKey; ids: SettingsScopeIds } | undefined;

  constructor(private readonly account: () => AccountView) {}

  /** Invalidates stored ids and every request that started before this call. */
  reset(): void {
    this.#generation += 1;
    this.#stored = undefined;
  }

  /** Captures the current account when a request starts; undefined unless signed in. */
  begin(): AccountKey | undefined {
    const { authState, userId } = this.account();
    if (authState !== "SIGNED_IN" || userId === undefined) return undefined;
    return { userId, generation: this.#generation };
  }

  /** Stores the ids only if the account captured by `begin` is still the signed-in one. */
  record(key: AccountKey | undefined, ids: SettingsScopeIds): void {
    if (key === undefined || !this.#current(key)) return;
    this.#stored = { key, ids: { user: ids.user, tenant: ids.tenant } };
  }

  /** The ids for the current account, or undefined (clearing stale ones) when it changed. */
  read(): SettingsScopeIds | undefined {
    const stored = this.#stored;
    if (!stored) return undefined;
    if (!this.#current(stored.key)) {
      this.#stored = undefined;
      return undefined;
    }
    return { user: stored.ids.user, tenant: stored.ids.tenant };
  }

  #current(key: AccountKey): boolean {
    const { authState, userId } = this.account();
    return authState === "SIGNED_IN" && userId === key.userId && key.generation === this.#generation;
  }
}
