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

  constructor(options: AuthSessionOptions) {
    this.#vault = options.vault;
    this.#now = options.now;
  }

  async signIn(tokenSet: TokenSet): Promise<void> {
    const previousUserId = this.#userId;
    if (previousUserId !== undefined && previousUserId !== tokenSet.userId) {
      await this.#vault.delete(refreshTokenKey(previousUserId));
    }
    const key = refreshTokenKey(tokenSet.userId);
    if (tokenSet.refreshToken !== undefined) {
      await this.#vault.set(key, tokenSet.refreshToken);
    } else {
      await this.#vault.delete(key);
    }
    this.#accessToken = tokenSet.accessToken;
    this.#expiresAt = tokenSet.expiresAt;
    this.#userId = tokenSet.userId;
    this.#capabilities = [...tokenSet.capabilities];
  }

  getAccessToken(): string | undefined {
    return this.state() === "SIGNED_IN" ? this.#accessToken : undefined;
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
    const userId = this.#userId;
    this.#accessToken = undefined;
    this.#expiresAt = 0;
    this.#userId = undefined;
    this.#capabilities = [];
    if (userId !== undefined) await this.#vault.delete(refreshTokenKey(userId));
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
