export const EXPECTED_ADAPTER_HASH_KEY = "machbim.dev.expectedAdapterBuildHash";

const HASH_PATTERN = /^[a-f0-9]{64}$/;

type HashStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface ExpectedAdapterHashState {
  draft: string;
  hash: string | null;
}

/** Trim surrounding whitespace and lowercase (Get-FileHash prints uppercase). */
function normalise(value: string): string {
  return value.trim().toLowerCase();
}

/** True when the value, after trim + lowercase, is 64 lowercase hex characters. */
export function isAdapterBuildHash(value: string): boolean {
  return HASH_PATTERN.test(normalise(value));
}

// shortcut: dev-entered expected hash; replace with the signed release manifest in P7.
export class ExpectedAdapterHashStore {
  private state: ExpectedAdapterHashState = { draft: "", hash: null };
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage?: HashStorage) {
    let stored: string | null = null;
    try {
      stored = this.storage?.getItem(EXPECTED_ADAPTER_HASH_KEY) ?? null;
    } catch {
      stored = null;
    }
    if (stored !== null && isAdapterBuildHash(stored)) {
      const hash = normalise(stored);
      this.state = { draft: hash, hash };
    }
  }

  getState(): ExpectedAdapterHashState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setDraft(text: string): void {
    const normalised = normalise(text);
    const hash = HASH_PATTERN.test(normalised) ? normalised : null;
    this.persist(normalised, hash);
    this.update({ draft: text, hash });
  }

  use(hash: string): void {
    this.setDraft(hash);
  }

  private persist(normalised: string, hash: string | null): void {
    try {
      if (hash !== null) this.storage?.setItem(EXPECTED_ADAPTER_HASH_KEY, hash);
      else if (normalised === "") this.storage?.removeItem(EXPECTED_ADAPTER_HASH_KEY);
    } catch {
      // storage unavailable or full: keep working in memory
    }
  }

  private update(next: ExpectedAdapterHashState): void {
    if (next.draft === this.state.draft && next.hash === this.state.hash) return;
    this.state = next;
    for (const l of [...this.listeners]) l();
  }
}
