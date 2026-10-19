import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts/browser";
import { createMockBridge } from "./mock-bridge.js";
import type { MockBridgeOptions } from "./mock-bridge.js";
import { MOCK_USER_ID } from "./fixtures.js";
import { ISSUE_SEVERITIES, ISSUE_STATUSES, createFixtures } from "./fixtures.js";

const make = (options: MockBridgeOptions = {}) => createMockBridge({ latencyMs: 0, ...options });
const expectValid = (frame: unknown) => expect(validate("desktop-result", frame)).toEqual({ ok: true });

async function allProjects(bridge: ReturnType<typeof make>, limit = 50) {
  const ids: string[] = [];
  let cursor: string | undefined;
  let last: unknown;
  do {
    const frame = await bridge.shared.listProjects({ query: { limit, ...(cursor ? { cursor } : {}) } });
    expectValid(frame);
    if (!frame.ok) throw new Error("unexpected error frame");
    ids.push(...frame.result.items.map((p) => p.id));
    cursor = frame.result.nextCursor ?? undefined;
    last = frame.result.nextCursor;
  } while (cursor);
  return { ids, last };
}

describe("mock bridge frames", () => {
  it("validates bootstrap, sign-in and sign-out frames and mimics the sign-in flow", async () => {
    const bridge = make({ signedOut: true });
    const boot = await bridge.desktop.bootstrap({});
    expectValid(boot);
    expect(boot).toMatchObject({ result: { authState: "SIGNED_OUT", userId: null } });
    const signIn = await bridge.auth.signIn({});
    expectValid(signIn);
    expect(signIn).toMatchObject({ result: { authState: "AUTHENTICATING" } });
    const next = await bridge.desktop.bootstrap({});
    expectValid(next);
    expect(next).toMatchObject({ result: { authState: "SIGNED_IN", userId: MOCK_USER_ID } });
    const out = await bridge.auth.signOut({});
    expectValid(out);
    expect(out).toMatchObject({ result: { authState: "SIGNED_OUT" } });
  });

  it("starts signed in by default", async () => {
    expect(await make().desktop.bootstrap({})).toMatchObject({ result: { authState: "SIGNED_IN" } });
  });

  it("pages all 120 projects with limit 50 and ends with nextCursor null", async () => {
    const { ids, last } = await allProjects(make());
    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
    expect(last).toBeNull();
  });

  it("includes archived projects and honours q and memberOnly", async () => {
    const bridge = make();
    const { ids } = await allProjects(bridge, 100);
    const archived = createFixtures().projects.filter((p) => p.project.archived);
    expect(archived.length).toBeGreaterThan(0);
    expect(ids).toHaveLength(120);
    const found = await bridge.shared.listProjects({ query: { q: "PRJ-007" } });
    expectValid(found);
    expect(found.ok && found.result.items.map((p) => p.code)).toEqual(["PRJ-007"]);
    const members = await bridge.shared.listProjects({ query: { memberOnly: true, limit: 100 } });
    expect(members.ok && members.result.items.length).toBe(60);
  });

  it("caps a project page at the contract maximum of 100", async () => {
    const frame = await make().shared.listProjects({ query: { limit: 200 } });
    expectValid(frame);
    expect(frame.ok && frame.result.items).toHaveLength(100);
    expect(frame.ok && frame.result.nextCursor).not.toBeNull();
  });

  it("serves issues covering every status and severity with filters", async () => {
    const fixtures = createFixtures();
    const bridge = make({ fixtures });
    const statuses = new Set<string>();
    const severities = new Set<string>();
    for (const records of fixtures.issuesByProject.values()) {
      for (const r of records) {
        statuses.add(r.issue.status);
        severities.add(r.severity);
      }
    }
    expect([...statuses].sort()).toEqual([...ISSUE_STATUSES].sort());
    expect([...severities].sort()).toEqual([...ISSUE_SEVERITIES].sort());
    const [projectId] = [...fixtures.issuesByProject.entries()].find(([, v]) => v.length > 60)!;
    const all = await bridge.shared.listIssues({ path: { projectId }, query: { limit: 50 } });
    expectValid(all);
    expect(all.ok && all.result.nextCursor).not.toBeNull();
    const mine = await bridge.shared.listIssues({ path: { projectId }, query: { assigneeId: MOCK_USER_ID } });
    expectValid(mine);
    expect(mine.ok && mine.result.items.every((i) => i.assigneeId === MOCK_USER_ID)).toBe(true);
    const overdue = await bridge.shared.listIssues({ path: { projectId }, query: { overdue: true } });
    expectValid(overdue);
    expect(overdue.ok && overdue.result.items.length).toBeGreaterThan(0);
    expectValid(await bridge.shared.listIssues({ path: { projectId: "00000000-0000-4000-8000-0000000000ff" } }));
  });

  it("pages notifications and acks idempotently", async () => {
    const bridge = make();
    const list = await bridge.shared.getNotifications({ query: { limit: 50 } });
    expectValid(list);
    if (!list.ok) throw new Error("unexpected error frame");
    expect(list.result.items).toHaveLength(30);
    expect(list.result.items.some((n) => n.readAt !== null)).toBe(true);
    const unread = list.result.items.find((n) => n.readAt === null)!;
    const payload = { path: { notificationId: unread.id } };
    const first = await bridge.shared.ackNotification(payload, { intentId: "i1" });
    expectValid(first);
    const second = await bridge.shared.ackNotification(payload, { intentId: "i1" });
    expectValid(second);
    expect(first.ok && second.ok && first.result.readAt).toBeTruthy();
    expect(first.ok && second.ok && second.result.readAt).toBe(first.ok && first.result.readAt);
    expectValid(await bridge.shared.ackNotification({ path: { notificationId: "00000000-0000-4000-8000-0000000000ff" } }, { intentId: "i2" }));
  });

  it("answers CAPABILITY_NOT_ENABLED for other methods", async () => {
    const frame = await make().shared.getEntitlements({} as never);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, error: { code: "CAPABILITY_NOT_ENABLED" } });
  });

  it("subscribes without ever emitting", async () => {
    const bridge = make();
    const unsubscribe = await bridge.events.subscribe({} as never, () => {
      throw new Error("must not emit");
    });
    unsubscribe();
  });

  it.each([
    [403, "FORBIDDEN"],
    [422, "UNPROCESSABLE_ENTITY"],
    [500, "INTERNAL"],
  ] as const)("injects a sticky %i error on every list call", async (status, code) => {
    const bridge = make({ errorStatus: status });
    for (let i = 0; i < 2; i += 1) {
      for (const frame of [
        await bridge.shared.listProjects({}),
        await bridge.shared.listIssues({ path: { projectId: "00000000-0000-4000-8000-000000000001" } }),
        await bridge.shared.getNotifications({}),
      ]) {
        expectValid(frame);
        expect(frame).toMatchObject({ ok: false, statusCode: status, error: { code } });
      }
    }
  });

  it("limits an injected error to errorMethod", async () => {
    const bridge = make({ errorStatus: 500, errorMethod: "listIssues" });
    expect((await bridge.shared.listProjects({})).ok).toBe(true);
    expect((await bridge.shared.getNotifications({})).ok).toBe(true);
    expect(await bridge.shared.listIssues({ path: { projectId: "00000000-0000-4000-8000-000000000001" } })).toMatchObject({ ok: false });
  });

  it("keeps handler types tied to the bridge types", () => {
    const bridge = make();
    // @ts-expect-error a project list handler result must not be assignable to the issue list type
    const wrong: ReturnType<typeof bridge.shared.listIssues> = bridge.shared.listProjects({});
    void wrong.catch(() => undefined);
    const mismatched = {
      ...bridge,
      // @ts-expect-error a handler whose result type belongs to another method fails the bridge type check
      shared: { ...bridge.shared, listIssues: bridge.shared.listProjects },
    } satisfies Window["machBim"];
    void mismatched;
  });

  it("rejects a malformed cursor with 422", async () => {
    const frame = await make().shared.listProjects({ query: { cursor: "not-a-cursor" } });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 422 });
  });
});
