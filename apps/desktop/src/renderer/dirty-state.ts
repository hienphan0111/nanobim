const dirty = new Set<string>();

function guard(event: BeforeUnloadEvent): void {
  event.preventDefault();
}

function sync(): void {
  if (dirty.size > 0) window.addEventListener("beforeunload", guard);
  else window.removeEventListener("beforeunload", guard);
}

export function markDirty(key: string): void {
  dirty.add(key);
  sync();
}

export function markClean(key: string): void {
  dirty.delete(key);
  sync();
}

export function count(): number {
  return dirty.size;
}
