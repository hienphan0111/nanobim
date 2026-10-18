export const DEDUP_LRU_SIZE = 1024;

export interface EventEnvelope {
  eventId: string;
  [key: string]: unknown;
}

export interface DesktopEvent<E extends EventEnvelope = EventEnvelope> {
  bridgeVersion: 1;
  rendererSessionId: string;
  subscriptionId: string;
  sequence: number;
  event: E;
}

export type SequencerDecision<E extends EventEnvelope = EventEnvelope> =
  | { kind: "deliver"; event: DesktopEvent<E> }
  | { kind: "duplicate" }
  | { kind: "stale-session" }
  | { kind: "malformed" }
  | { kind: "gap"; expected: number; received: number };

/** Renderer-side ordering: session filter, eventId dedup and per-subscription gap detection. */
export class EventSequencer {
  private readonly seen = new Set<string>();
  private readonly expected = new Map<string, number>();
  private readonly awaitingResync = new Set<string>();
  private disposed = false;

  constructor(
    private readonly sessionId: string,
    private readonly dedupSize: number = DEDUP_LRU_SIZE,
  ) {}

  accept<E extends EventEnvelope>(frame: DesktopEvent<E>): SequencerDecision<E> {
    if (this.disposed || frame.rendererSessionId !== this.sessionId) return { kind: "stale-session" };

    const { subscriptionId, sequence } = frame;
    if (!Number.isInteger(sequence) || sequence < 0) return { kind: "malformed" };
    const eventId = frame.event.eventId;
    const expected = this.expected.get(subscriptionId) ?? 1;
    if (this.awaitingResync.has(subscriptionId)) return { kind: "gap", expected, received: sequence };
    if (sequence < expected) {
      if (this.seen.has(eventId)) this.touch(eventId);
      return { kind: "duplicate" };
    }
    if (sequence > expected) {
      this.awaitingResync.add(subscriptionId);
      return { kind: "gap", expected, received: sequence };
    }

    // A duplicate event still consumes its position in this subscription's stream.
    this.expected.set(subscriptionId, sequence + 1);
    const duplicate = this.seen.has(eventId);
    this.touch(eventId);
    if (duplicate) return { kind: "duplicate" };
    return { kind: "deliver", event: frame };
  }

  /** Resume a subscription after a gap; the next accepted sequence is `nextSequence`. */
  resync(subscriptionId: string, nextSequence: number): void {
    this.expected.set(subscriptionId, nextSequence);
    this.awaitingResync.delete(subscriptionId);
  }

  dispose(): void {
    this.disposed = true;
    this.seen.clear();
    this.expected.clear();
    this.awaitingResync.clear();
  }

  private touch(eventId: string): void {
    this.seen.delete(eventId);
    this.seen.add(eventId);
    while (this.seen.size > this.dedupSize) {
      const oldest = this.seen.values().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }
}
