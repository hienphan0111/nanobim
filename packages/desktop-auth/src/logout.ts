import type { AuthSession } from "./session-store.js";

export interface LogoutCoordinatorOptions {
  session: AuthSession;
  revokeRemote?: (refreshToken: string) => Promise<void>;
  /** Tear down renderer sessions and event subscriptions. */
  disposers: Array<() => void | Promise<void>>;
}

export interface LogoutOptions {
  checkpointTimeoutMs?: number;
}

export interface LogoutResult {
  disposed: number;
  disposerErrors: number;
  /** Commits still running at timeout; the caller reconciles them. They are never aborted. */
  pendingCommits: string[];
  remoteRevoked: boolean;
}

export class LogoutCoordinator {
  readonly #session: AuthSession;
  readonly #revokeRemote: ((refreshToken: string) => Promise<void>) | undefined;
  readonly #disposers: Array<() => void | Promise<void>>;
  readonly #commits = new Map<string, Promise<void>>();
  #logoutPromise: Promise<LogoutResult> | undefined;
  #commitSeq = 0;

  constructor(options: LogoutCoordinatorOptions) {
    this.#session = options.session;
    this.#revokeRemote = options.revokeRemote;
    this.#disposers = [...options.disposers];
  }

  registerCommit(id: string): { done(): void } {
    const key = `${this.#commitSeq++}:${id}`;
    let finish = () => {};
    this.#commits.set(key, new Promise<void>((resolve) => { finish = resolve; }));
    const commits = this.#commits;
    return {
      done(): void {
        commits.delete(key);
        finish();
      },
    };
  }

  canStartJob(): boolean {
    return this.#logoutPromise === undefined;
  }

  logout(options: LogoutOptions = {}): Promise<LogoutResult> {
    this.#logoutPromise ??= this.#run(options.checkpointTimeoutMs ?? 30_000);
    return this.#logoutPromise;
  }

  async #run(timeoutMs: number): Promise<LogoutResult> {
    // Read before clearing: clear() removes the refresh token from the vault.
    let refreshToken: string | undefined;
    if (this.#revokeRemote !== undefined) {
      try {
        refreshToken = await this.#session.getRefreshToken();
      } catch {
        refreshToken = undefined;
      }
    }

    let disposerErrors = 0;
    for (const dispose of this.#disposers) {
      try {
        await dispose();
      } catch {
        disposerErrors += 1;
      }
    }

    const pendingCommits = await this.#awaitCommits(timeoutMs);

    let remoteRevoked = false;
    if (this.#revokeRemote !== undefined && refreshToken !== undefined) {
      try {
        await this.#revokeRemote(refreshToken);
        remoteRevoked = true;
      } catch {
        remoteRevoked = false;
      }
    }

    await this.#session.clear();
    return {
      disposed: this.#disposers.length - disposerErrors,
      disposerErrors,
      pendingCommits,
      remoteRevoked,
    };
  }

  async #awaitCommits(timeoutMs: number): Promise<string[]> {
    const inFlight = [...this.#commits.entries()];
    if (inFlight.length === 0) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      await Promise.race([Promise.all(inFlight.map(([, p]) => p)), timeout]);
    } finally {
      clearTimeout(timer);
    }
    return [...this.#commits.keys()].map((key) => key.slice(key.indexOf(":") + 1));
  }
}
