import { randomUUID } from "node:crypto";
import type { FrameContext, SenderInfo } from "./envelope.js";

export const MAX_RENDERER_SESSIONS = 64;

interface Binding {
  sessionId: string;
  frameId: number;
}

export type SessionClosedListener = (sessionId: string, webContentsId: number) => void;

/** Binds issued renderer session IDs to the exact webContents/main frame they were issued for. */
export class RendererSessionRegistry {
  private readonly bindings = new Map<number, Binding>();
  private readonly listeners = new Set<SessionClosedListener>();

  constructor(private readonly newId: () => string = randomUUID) {}

  /** Issues a fresh session for the webContents, replacing (and closing) any previous one. */
  open(webContentsId: number, frameId: number): string {
    if (!this.bindings.has(webContentsId) && this.bindings.size >= MAX_RENDERER_SESSIONS) {
      throw new Error(`renderer session limit of ${MAX_RENDERER_SESSIONS} reached`);
    }
    const previous = this.bindings.get(webContentsId);
    const sessionId = this.newId();
    this.bindings.set(webContentsId, { sessionId, frameId });
    if (previous) this.notify(previous.sessionId, webContentsId);
    return sessionId;
  }

  /** The frame context for a sender, or undefined when its webContents has no session. */
  contextFor(sender: SenderInfo): FrameContext | undefined {
    const binding = this.bindings.get(sender.webContentsId);
    if (!binding) return undefined;
    return {
      expectedSessionId: binding.sessionId,
      sender,
      boundWebContentsId: sender.webContentsId,
      boundFrameId: binding.frameId,
    };
  }

  current(webContentsId: number): string | undefined {
    return this.bindings.get(webContentsId)?.sessionId;
  }

  isCurrent(sessionId: string): boolean {
    for (const binding of this.bindings.values()) {
      if (binding.sessionId === sessionId) return true;
    }
    return false;
  }

  /** Removes the binding; returns the closed session ID, if there was one. */
  close(webContentsId: number): string | undefined {
    const binding = this.bindings.get(webContentsId);
    if (!binding) return undefined;
    this.bindings.delete(webContentsId);
    this.notify(binding.sessionId, webContentsId);
    return binding.sessionId;
  }

  /** Fires on replace and close. Returns an unsubscribe function. */
  onSessionClosed(listener: SessionClosedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(sessionId: string, webContentsId: number): void {
    for (const listener of [...this.listeners]) listener(sessionId, webContentsId);
  }
}
