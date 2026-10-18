import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts";
import { EventSequencer, type DesktopEvent } from "./event-sequencer.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session = uuid(1);
const sub = uuid(2);

const frame = (sequence: number, over: Partial<DesktopEvent> = {}, eventN = 1000 + sequence): DesktopEvent => ({
  bridgeVersion: 1,
  rendererSessionId: session,
  subscriptionId: sub,
  sequence,
  event: {
    eventId: uuid(eventN),
    type: "issue.created",
    schemaVersion: "2.1",
    aggregateId: uuid(3),
    aggregateRevision: 1,
    projectId: uuid(4),
    occurredAt: "2026-10-14T14:00:00Z",
    correlationId: uuid(5),
    causationId: null,
    payload: { issueId: uuid(6) },
  },
  ...over,
});

describe("EventSequencer", () => {
  it("fixture is a valid desktop-event", () => {
    expect(validate("desktop-event", frame(1))).toEqual({ ok: true });
  });

  it("delivers in-order events", () => {
    const s = new EventSequencer(session);
    expect(s.accept(frame(1)).kind).toBe("deliver");
    expect(s.accept(frame(2)).kind).toBe("deliver");
  });

  it("flags a repeated eventId as duplicate", () => {
    const s = new EventSequencer(session);
    s.accept(frame(1));
    expect(s.accept(frame(2, {}, 1001))).toEqual({ kind: "duplicate" });
    expect(s.accept(frame(3)).kind).toBe("deliver");
  });

  it("advances each subscription when an eventId is shared", () => {
    const s = new EventSequencer(session);
    s.accept(frame(1));
    expect(s.accept(frame(1, { subscriptionId: uuid(9) }))).toEqual({ kind: "duplicate" });
    expect(s.accept(frame(2, { subscriptionId: uuid(9) })).kind).toBe("deliver");
  });

  it("detects a gap even when the eventId was already delivered", () => {
    const s = new EventSequencer(session);
    s.accept(frame(1));
    expect(s.accept(frame(3, {}, 1001))).toEqual({ kind: "gap", expected: 2, received: 3 });
    expect(s.accept(frame(2))).toEqual({ kind: "gap", expected: 2, received: 2 });
    s.resync(sub, 3);
    expect(s.accept(frame(3, {}, 1001))).toEqual({ kind: "duplicate" });
    expect(s.accept(frame(4)).kind).toBe("deliver");
  });

  it("keeps returning gap for known eventIds until resync", () => {
    const s = new EventSequencer(session);
    s.accept(frame(1));
    s.accept(frame(3));
    expect(s.accept(frame(2, {}, 1001))).toEqual({ kind: "gap", expected: 2, received: 2 });
  });

  it("does not advance the sequence when an old frame is repeated", () => {
    const s = new EventSequencer(session);
    s.accept(frame(1));
    expect(s.accept(frame(1))).toEqual({ kind: "duplicate" });
    expect(s.accept(frame(2)).kind).toBe("deliver");
  });

  it("reports a gap and blocks until resync", () => {
    const s = new EventSequencer(session);
    s.accept(frame(1));
    expect(s.accept(frame(3))).toEqual({ kind: "gap", expected: 2, received: 3 });
    expect(s.accept(frame(2))).toEqual({ kind: "gap", expected: 2, received: 2 });
    s.resync(sub, 5);
    expect(s.accept(frame(4))).toEqual({ kind: "duplicate" });
    expect(s.accept(frame(5)).kind).toBe("deliver");
  });

  it("tracks sequences per subscription", () => {
    const s = new EventSequencer(session);
    s.accept(frame(1));
    expect(s.accept(frame(1, { subscriptionId: uuid(9) }, 2000)).kind).toBe("deliver");
  });

  it("rejects another session", () => {
    const s = new EventSequencer(session);
    expect(s.accept(frame(1, { rendererSessionId: uuid(77) }))).toEqual({ kind: "stale-session" });
  });

  it("returns stale-session after dispose", () => {
    const s = new EventSequencer(session);
    s.dispose();
    expect(s.accept(frame(1))).toEqual({ kind: "stale-session" });
  });

  it("bounds the dedup set", () => {
    const s = new EventSequencer(session, 3);
    for (let i = 1; i <= 10; i++) s.accept(frame(i));
    s.resync(sub, 1);
    // oldest ids were evicted, so a replay is no longer recognised by eventId
    expect(s.accept(frame(1)).kind).toBe("deliver");
    // most recent ids are still remembered
    s.resync(sub, 10);
    expect(s.accept(frame(10)).kind).toBe("duplicate");
  });

  it.each([["NaN", Number.NaN], ["string", "5" as unknown as number], ["negative", -1], ["fraction", 1.5], ["Infinity", Infinity]])(
    "rejects a %s sequence as malformed",
    (_n, sequence) => {
      const seq = new EventSequencer(session);
      expect(seq.accept(frame(sequence))).toEqual({ kind: "malformed" });
      expect(seq.accept(frame(1)).kind).toBe("deliver");
    },
  );
});
