/** Renderer-only one-shot hand-off: the id of an issue the issue list should open once on mount. */
let pending: string | null = null;

export const pendingIssueOpen = {
  request(id: string): void {
    pending = id;
  },
  /** Returns the requested id and clears it, so a later visit never reopens it. */
  take(): string | null {
    const id = pending;
    pending = null;
    return id;
  },
};
