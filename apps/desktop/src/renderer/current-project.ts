export interface CurrentProject {
  projectId: string;
  code: string;
  name: string;
  timezone: string;
}

/** Anything that exposes the bootstrap auth state, e.g. `AuthController`. */
export interface AuthStateSource {
  getState(): { bootstrap: { authState: string } };
  subscribe(listener: () => void): () => void;
}

/**
 * The single shared "current project" (the PRD forbids a second project store).
 * Framework-free, in memory only: the selection is not persisted across restarts.
 */
export class CurrentProjectStore {
  private state: CurrentProject | null = null;
  private readonly listeners = new Set<() => void>();

  getState = (): CurrentProject | null => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  select(project: CurrentProject): void {
    const { projectId, code, name, timezone } = project;
    this.set({ projectId, code, name, timezone });
  }

  clear(): void {
    if (this.state !== null) this.set(null);
  }

  /** Clears the selection whenever the auth state is not SIGNED_IN. Returns an unsubscribe function. */
  clearOnSignOut(auth: AuthStateSource): () => void {
    const check = (): void => {
      if (auth.getState().bootstrap.authState !== "SIGNED_IN") this.clear();
    };
    check();
    return auth.subscribe(check);
  }

  private set(next: CurrentProject | null): void {
    this.state = next;
    for (const l of this.listeners) l();
  }
}
