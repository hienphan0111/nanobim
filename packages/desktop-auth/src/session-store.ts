import { inspect } from "node:util";

export interface CredentialVault {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class InMemoryCredentialVault implements CredentialVault {
  readonly #entries = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.#entries.get(key);
  }

  async set(key: string, value: string): Promise<void> {
    this.#entries.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.#entries.delete(key);
  }
}

export type AuthState = "SIGNED_OUT" | "SIGNED_IN" | "EXPIRED";

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds, compared against the injected clock. */
  expiresAt: number;
  userId: string;
  capabilities: string[];
}

export interface PrincipalSummary {
  authState: AuthState;
  userId: string | undefined;
  capabilities: string[];
}

export interface AuthSessionOptions {
  vault: CredentialVault;
  /** Returns the current time in epoch milliseconds. */
  now: () => number;
}

export const refreshTokenKey = (userId: string): string => `mach-bim/refresh/${userId}`;

export class AuthSession {
  readonly #vault: CredentialVault;
  readonly #now: () => number;
  #accessToken: string | undefined;
  #expiresAt = 0;
  #userId: string | undefined;
  #capabilities: string[] = [];
  #vaultUserId: string | undefined;
  #generation = 0;
  #pending: Promise<void> = Promise.resolve();

  constructor(options: AuthSessionOptions) {
    this.#vault = options.vault;
    this.#now = options.now;
  }

  async signIn(tokenSet: TokenSet): Promise<void> {
    const { accessToken, refreshToken, expiresAt, userId } = tokenSet;
    const capabilities = [...tokenSet.capabilities];
    const generation = this.#generation;
    await this.#enqueue(async () => {
      if (generation !== this.#generation) return;
      if (this.#vaultUserId !== undefined && this.#vaultUserId !== userId) {
        await this.#vault.delete(refreshTokenKey(this.#vaultUserId));
      }
      // Retain the cleanup key even when the vault operation fails.
      this.#vaultUserId = userId;
      const key = refreshTokenKey(userId);
      if (refreshToken !== undefined) {
        await this.#vault.set(key, refreshToken);
      } else {
        await this.#vault.delete(key);
      }
      // clear() revokes memory immediately, including pending sign-ins.
      if (generation !== this.#generation) return;
      this.#accessToken = accessToken;
      this.#expiresAt = expiresAt;
      this.#userId = userId;
      this.#capabilities = capabilities;
    });
  }

  getAccessToken(): string | undefined {
    return this.state() === "SIGNED_IN" ? this.#accessToken : undefined;
  }

  /** Reads the refresh token from the vault without caching it on the session. */
  async getRefreshToken(): Promise<string | undefined> {
    await this.#pending;
    if (this.#vaultUserId === undefined) return undefined;
    return this.#vault.get(refreshTokenKey(this.#vaultUserId));
  }

  state(): AuthState {
    if (this.#accessToken === undefined) return "SIGNED_OUT";
    return this.#now() < this.#expiresAt ? "SIGNED_IN" : "EXPIRED";
  }

  principalSummary(): PrincipalSummary {
    return {
      authState: this.state(),
      userId: this.#userId,
      capabilities: [...this.#capabilities],
    };
  }

  async clear(): Promise<void> {
    this.#generation += 1;
    this.#accessToken = undefined;
    this.#expiresAt = 0;
    this.#userId = undefined;
    this.#capabilities = [];
    await this.#enqueue(async () => {
      if (this.#vaultUserId !== undefined) {
        await this.#vault.delete(refreshTokenKey(this.#vaultUserId));
        this.#vaultUserId = undefined;
      }
    });
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#pending.then(operation);
    // Report failure to the caller without blocking later cleanup or sign-in.
    this.#pending = result.catch(() => {});
    return result;
  }

  toJSON(): PrincipalSummary {
    return this.principalSummary();
  }

  toString(): string {
    return JSON.stringify(this.principalSummary());
  }

  [inspect.custom](): PrincipalSummary {
    return this.principalSummary();
  }
}
