import { describe, expect, it, vi } from "vitest";
import { ProjectEventsController } from "./project-events.js";
import { fakeEvents } from "./project-events.test-helpers.js";

const P = "p1";
const TYPES = ["issue.created", "issue.assigned"] as const;
const flush = () => new Promise((r) => setTimeout(r, 0));

async function setup() {
  const events = fakeEvents();
  const c = new ProjectEventsController(events, P, TYPES);
  await flush();
  return { events, c };
}

describe("ProjectEventsController", () => {
  it("subscribes once with the project filter and becomes live", async () => {
    const { events, c } = await setup();
    expect(events.subscribe).toHaveBeenCalledTimes(1);
    expect(events.subscribe.mock.calls[0]![0]).toEqual({ path: { projectId: P } });
    expect(events.subscribe.mock.calls[0]![2]?.type).toBeUndefined();
    expect(c.getState()).toEqual({ status: "live", pending: false, lastEventId: null });
  });

  it("sets pending only for matching type and project", async () => {
    const { events, c } = await setup();
    events.emit({ eventId: "a", type: "issue.created", projectId: "other" });
    events.emit({ eventId: "b", type: "document.updated", projectId: P });
    expect(c.getState().pending).toBe(false);
    events.emit({ eventId: "c", type: "issue.assigned", projectId: P });
    expect(c.getState()).toMatchObject({ pending: true, lastEventId: "c" });
  });

  it("does not publish again for a repeated eventId", async () => {
    const { events, c } = await setup();
    const listener = vi.fn();
    c.subscribe(listener);
    events.emit({ eventId: "c", type: "issue.created", projectId: P });
    events.emit({ eventId: "c", type: "issue.created", projectId: P });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(c.getState().pending).toBe(true);
  });

  it("acknowledge clears pending without resubscribing when there was no gap", async () => {
    const { events, c } = await setup();
    events.emit({ eventId: "c", type: "issue.created", projectId: P });
    c.acknowledge();
    expect(c.getState().pending).toBe(false);
    expect(events.subscribe).toHaveBeenCalledTimes(1);
    expect(events.unsubscribes[0]).not.toHaveBeenCalled();
  });

  it("sets pending on gap; acknowledge replaces the paused subscription", async () => {
    const { events, c } = await setup();
    events.gap();
    expect(c.getState().pending).toBe(true);
    c.acknowledge();
    expect(events.unsubscribes[0]).toHaveBeenCalledTimes(1);
    expect(events.subscribe).toHaveBeenCalledTimes(2);
    expect(events.subscribe.mock.calls[1]![0]).toEqual(events.subscribe.mock.calls[0]![0]);
    await flush();
    events.emit({ eventId: "n", type: "issue.created", projectId: P });
    expect(c.getState().pending).toBe(true);
    c.acknowledge();
    expect(events.subscribe).toHaveBeenCalledTimes(2);
  });

  it("ignores events after dispose and unsubscribes once", async () => {
    const { events, c } = await setup();
    c.dispose();
    c.dispose();
    events.emit({ eventId: "c", type: "issue.created", projectId: P });
    expect(c.getState().pending).toBe(false);
    expect(events.unsubscribes[0]).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes once when subscribe resolves after dispose", async () => {
    const unsubscribe = vi.fn();
    let resolve!: (u: () => void) => void;
    const events = {
      subscribe: vi.fn(() => new Promise<() => void>((r) => { resolve = r; })),
    };
    const c = new ProjectEventsController(events, P, TYPES);
    c.dispose();
    resolve(unsubscribe);
    await flush();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("goes failed when subscribe rejects, without retrying", async () => {
    const events = { subscribe: vi.fn().mockRejectedValue(new Error("x")) };
    const c = new ProjectEventsController(events, P, TYPES);
    await flush();
    expect(c.getState().status).toBe("failed");
    expect(events.subscribe).toHaveBeenCalledTimes(1);
  });
});
