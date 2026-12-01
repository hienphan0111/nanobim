import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts/browser";
import type { BridgeMethod } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import type { BridgeResponse } from "@mach-bim/desktop-preload";
import { createMockBridge } from "./mock-bridge.js";
import { closeAssignedToB, makeSession, userId } from "./mock-issue-test-helpers.js";
import type { MockBridgeOptions } from "./mock-bridge.js";
import { evaluateRuleset } from "@mach-bim/check-core";
import { BASELINE_RULESET } from "../src/renderer/pages/model-rules-baseline.js";
import { MOCK_SETTINGS_SCOPE_IDS, MOCK_USER_ID } from "./fixtures.js";
import { CaptureController } from "../src/renderer/pages/capture-controller.js";
import { ISSUE_SEVERITIES, ISSUE_STATUSES, MOCK_REVIT, createFixtures } from "./fixtures.js";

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

describe("mock current user", () => {
  it("?mockUser=B gives the same id in desktop.bootstrap and shared.getCurrentUser, and it is B's membership.userId", async () => {
    const bridge = make({ readUser: () => "B" });
    const boot = await bridge.desktop.bootstrap({});
    const me = await bridge.shared.getCurrentUser({});
    expectValid(boot);
    expectValid(me);
    if (!boot.ok || !me.ok) throw new Error("unexpected error frame");
    expect(me.result.userId).toBe(boot.result.userId);
    expect(boot.result.enabledMethods).toContain("shared.getCurrentUser");
    const projects = await allProjects(bridge);
    const memberIds = new Set<string>();
    for (const projectId of projects.ids) {
      const members = await bridge.shared.listMembers({ path: { projectId } });
      if (members.ok) for (const row of members.result.items) memberIds.add(row.userId);
    }
    expect(memberIds.has(me.result.userId)).toBe(true);
    expect(me.result.userId).not.toBe(MOCK_USER_ID);
  });

  it("is refused when signed out", async () => {
    const bridge = make({ signedOut: true });
    expect(await bridge.shared.getCurrentUser({})).toMatchObject({ ok: false });
  });
});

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
        severities.add(r.issue.severity!);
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

describe("mock bridge issue workflow and project pages", () => {
  const fixtures = createFixtures();
  const withIssues = fixtures.projects.find((p) => (fixtures.issuesByProject.get(p.project.id)?.length ?? 0) > 0)!.project;
  const projectId = withIssues.id;
  const issueId = fixtures.issuesByProject.get(projectId)![0]!.issue.id;
  const path = { projectId, issueId };
  const transition = (header: { "If-Match": string }, intentId: string, note = "n") =>
    (bridge: ReturnType<typeof make>) =>
      bridge.shared.transitionIssue(
        { path, header, body: { action: "START", note, evidenceRevisionIds: [] } },
        { intentId },
      );
  const etagOf = (frame: { ok: boolean; etag?: string }) => {
    if (!frame.ok || frame.etag === undefined) throw new Error("expected etag");
    return frame.etag;
  };

  /** The mock only offers legal transitions: this bridge serves the issue as TRIAGED and assigned to the mock user, so START is legal. */
  const makeStartable = () => {
    const data = createFixtures();
    const rows = data.issuesByProject.get(projectId)!.map((r, i) => (i === 0 ? { ...r, issue: { ...r.issue, status: "TRIAGED" as const, assigneeId: MOCK_USER_ID } } : r));
    return make({ fixtures: { ...data, issuesByProject: new Map([...data.issuesByProject, [projectId, rows]]) } });
  };

  it("gates transitions on If-Match: current succeeds, stale 409, missing 428", async () => {
    const bridge = makeStartable();
    const got = await bridge.shared.getIssue({ path });
    expectValid(got);
    const etag = etagOf(got);
    const ok = await transition({ "If-Match": etag }, "i-1")(bridge);
    expectValid(ok);
    expect(ok).toMatchObject({ ok: true, result: { status: "IN_PROGRESS" } });
    expect(etagOf(ok)).not.toBe(etag);
    const stale = await transition({ "If-Match": etag }, "i-2")(bridge);
    expectValid(stale);
    expect(stale).toMatchObject({ ok: false, statusCode: 409 });
    if (!ok.ok) throw new Error("expected successful transition");
    expect(stale).toMatchObject({ error: { details: { currentRevision: ok.result.revision } } });
    const missing = await transition({} as { "If-Match": string }, "i-3")(bridge);
    expectValid(missing);
    expect(missing).toMatchObject({ ok: false, statusCode: 428 });
    expect(etagOf(await bridge.shared.getIssue({ path }))).toBe(etagOf(ok));
  });

  it("applies the same If-Match rule to comments and authors them as the mock user", async () => {
    const bridge = makeStartable();
    const etag = etagOf(await bridge.shared.getIssue({ path }));
    const body = { text: "hi", attachmentRevisionIds: [] };
    const comment = await bridge.shared.addIssueComment({ path, header: { "If-Match": etag }, body }, { intentId: "c-1" });
    expectValid(comment);
    expect(comment).toMatchObject({ ok: true, result: { authorId: MOCK_USER_ID, issueId } });
    expect(await bridge.shared.addIssueComment({ path, header: { "If-Match": etag }, body }, { intentId: "c-1" })).toEqual(comment);
    const conflict = await bridge.shared.addIssueComment({ path, header: { "If-Match": etag }, body: { ...body, text: "changed" } }, { intentId: "c-1" });
    expectValid(conflict);
    expect(conflict).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
    const bad = await bridge.shared.addIssueComment({ path, header: { "If-Match": "W/\"x\"" }, body }, { intentId: "c-2" });
    expectValid(bad);
    expect(bad).toMatchObject({ ok: false, statusCode: 409 });
    const none = await bridge.shared.addIssueComment({ path, header: {} as { "If-Match": string }, body }, { intentId: "c-3" });
    expectValid(none);
    expect(none).toMatchObject({ ok: false, statusCode: 428 });
  });

  it("replays by intentId and conflicts on a different body", async () => {
    const bridge = makeStartable();
    const etag = etagOf(await bridge.shared.getIssue({ path }));
    const first = await transition({ "If-Match": etag }, "same")(bridge);
    const again = await transition({ "If-Match": etag }, "same")(bridge);
    expect(again).toEqual(first);
    const other = await transition({ "If-Match": etag }, "same", "different")(bridge);
    expectValid(other);
    expect(other).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
  });

  it("replays equivalent bodies regardless of object property order", async () => {
    const bridge = makeStartable();
    const header = { "If-Match": etagOf(await bridge.shared.getIssue({ path })) };
    const first = await transition(header, "reordered")(bridge);
    const replay = await bridge.shared.transitionIssue({
      path: { issueId, projectId }, header,
      body: { evidenceRevisionIds: [], note: "n", action: "START" },
    }, { intentId: "reordered" });
    expectValid(replay);
    expect(replay).toEqual(first);
  });

  it("retains failed intent results and rejects a changed body after failure", async () => {
    const bridge = makeStartable();
    const header = { "If-Match": 'W/"stale"' };
    const first = await transition(header, "failed")(bridge);
    expectValid(first);
    expect(first).toMatchObject({ ok: false, statusCode: 409 });
    expect(await transition(header, "failed")(bridge)).toEqual(first);
    const changed = await transition(header, "failed", "changed")(bridge);
    expectValid(changed);
    expect(changed).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
  });

  it("resumes new lists after the last key when earlier rows disappear", async () => {
    const data = createFixtures();
    const families = [...data.families];
    const documentsByProject = new Map([...data.documentsByProject].map(([id, rows]) => [id, [...rows]]));
    const devices = [...data.devices];
    const bridge = make({ fixtures: { ...data, families, documentsByProject, devices } });
    const documentProject = [...documentsByProject].find(([, rows]) => rows.length >= 3)!;
    const cases = [
      { rows: families, call: (cursor?: string) => bridge.shared.listFamilies({ query: { limit: 2, ...(cursor ? { cursor } : {}) } }) },
      { rows: documentProject[1], call: (cursor?: string) => bridge.shared.listDocuments({ path: { projectId: documentProject[0] }, query: { limit: 2, ...(cursor ? { cursor } : {}) } }) },
      { rows: devices, call: (cursor?: string) => bridge.shared.listDevices({ query: { limit: 2, ...(cursor ? { cursor } : {}) } }) },
    ];
    for (const { rows, call } of cases) {
      const expectedNext = rows[2];
      const first = await call();
      expectValid(first);
      if (!first.ok || !first.result.nextCursor) throw new Error("expected next page");
      rows.shift();
      const next = await call(first.result.nextCursor);
      expectValid(next);
      expect(next.ok && next.result.items[0]).toEqual(expectedNext);
    }
  });

  it("appends a GENERAL issue with createIssue and replays it", async () => {
    const bridge = make();
    const request = {
      path: { projectId },
      header: {},
      body: { title: "Mới", description: "d", severity: "LOW" as const, assigneeId: MOCK_USER_ID, source: { kind: "GENERAL" as const } },
    };
    const created = await bridge.shared.createIssue(request, { intentId: "new-1" });
    expectValid(created);
    expect(created).toMatchObject({ ok: true, result: { title: "Mới", source: { kind: "GENERAL" } } });
    expect(await bridge.shared.createIssue(request, { intentId: "new-1" })).toEqual(created);
    const conflict = await bridge.shared.createIssue({ ...request, body: { ...request.body, title: "Changed" } }, { intentId: "new-1" });
    expectValid(conflict);
    expect(conflict).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
    const list = await bridge.shared.listIssues({ path: { projectId }, query: { q: "Mới" } });
    expect(list).toMatchObject({ ok: true, result: { items: [{ title: "Mới" }] } });
  });

  it("pages the audit log by keyset: 150 unique ids, then null, and honours q", async () => {
    const bridge = make();
    const ids: string[] = [];
    let cursor: string | undefined;
    let last: string | null = "unset";
    do {
      const frame = await bridge.shared.readAudit({ path: { projectId }, query: { limit: 50, ...(cursor ? { cursor } : {}) } });
      expectValid(frame);
      if (!frame.ok) throw new Error("unexpected error frame");
      ids.push(...frame.result.items.map((e) => e.id));
      last = frame.result.nextCursor;
      cursor = last ?? undefined;
    } while (cursor);
    expect(ids).toHaveLength(150);
    expect(new Set(ids).size).toBe(150);
    expect(last).toBeNull();
    const found = await bridge.shared.readAudit({ path: { projectId }, query: { q: "issue.comment", limit: 100 } });
    expect(found.ok && found.result.items.length > 0 && found.result.items.every((e) => e.action === "issue.comment")).toBe(true);
    expect(await bridge.shared.readAudit({ path: { projectId }, query: { cursor: "bad" } })).toMatchObject({ statusCode: 422 });
  });

  it("serves 90 families, bounded documents and 3 devices, all valid", async () => {
    const bridge = make();
    let total = 0;
    let cursor: string | undefined;
    do {
      const frame = await bridge.shared.listFamilies({ query: { limit: 100, ...(cursor ? { cursor } : {}) } });
      expectValid(frame);
      if (!frame.ok) throw new Error("unexpected error frame");
      total += frame.result.items.length;
      for (const f of frame.result.items) expect(f.types.length).toBeGreaterThanOrEqual(1);
      cursor = frame.result.nextCursor ?? undefined;
    } while (cursor);
    expect(total).toBe(90);
    const states = new Set(fixtures.families.map((f) => f.qaState));
    expect(states.size).toBeGreaterThan(1);

    const counts = fixtures.projects.map((p) => fixtures.documentsByProject.get(p.project.id)!.length);
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...counts)).toBeLessThanOrEqual(40);
    const docs = await bridge.shared.listDocuments({ path: { projectId }, query: { limit: 100 } });
    expectValid(docs);
    const all = fixtures.projects.flatMap((p) => fixtures.documentsByProject.get(p.project.id)!);
    expect(all.some((d) => d.pageCount === undefined)).toBe(true);
    expect(new Set(all.map((d) => d.kind)).size).toBeGreaterThan(1);

    const devices = await bridge.shared.listDevices({});
    expectValid(devices);
    expect(devices.ok && devices.result.items.map((d) => d.status).sort()).toEqual(["ACTIVE", "EXPIRED", "REVOKED"]);
    expect(devices.ok && devices.result.items.every((d) => d.userId === MOCK_USER_ID)).toBe(true);
  });

  it("revokes a device idempotently and 404s for an unknown one", async () => {
    const bridge = make();
    const list = await bridge.shared.listDevices({ query: { status: "ACTIVE" } });
    if (!list.ok) throw new Error("unexpected error frame");
    const deviceId = list.result.items[0]!.deviceId;
    const first = await bridge.shared.revokeDevice({ path: { deviceId } }, { intentId: "r1" });
    expectValid(first);
    expect(first.ok && first.result.status).toBe("REVOKED");
    expect(await bridge.shared.revokeDevice({ path: { deviceId } }, { intentId: "r1" })).toEqual(first);
    const repeated = await bridge.shared.revokeDevice({ path: { deviceId } }, { intentId: "r3" });
    expectValid(repeated);
    expect(repeated).toMatchObject({ ok: true, result: { deviceId, status: "REVOKED" } });
    const conflict = await bridge.shared.revokeDevice(
      { path: { deviceId: "00000000-0000-4000-8000-0000000000ff" } },
      { intentId: "r1" },
    );
    expectValid(conflict);
    expect(conflict).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
    const after = await bridge.shared.listDevices({ query: { status: "REVOKED" } });
    expect(after.ok && after.result.items.some((d) => d.deviceId === deviceId)).toBe(true);
    const missing = await bridge.shared.revokeDevice({ path: { deviceId: "00000000-0000-4000-8000-0000000000ff" } }, { intentId: "r2" });
    expectValid(missing);
    expect(missing.ok).toBe(false);
    expect(!missing.ok && missing.statusCode).toBe(404);
  });

  it("keeps device revocation local to each bridge without mutating supplied fixtures", async () => {
    const fixtures = createFixtures();
    const bridge = make({ fixtures });
    const other = make({ fixtures });
    const device = fixtures.devices.find((d) => d.status === "ACTIVE")!;
    await bridge.shared.revokeDevice({ path: { deviceId: device.deviceId } }, { intentId: "revoke-local" });
    expect(fixtures.devices.find((d) => d.deviceId === device.deviceId)?.status).toBe("ACTIVE");
    const untouched = await other.shared.listDevices({ query: { status: "ACTIVE" } });
    expect(untouched.ok && untouched.result.items.some((d) => d.deviceId === device.deviceId)).toBe(true);
  });

  it("injects errors into the new read methods with valid frames", async () => {
    const calls = {
      getIssue: (b: ReturnType<typeof make>) => b.shared.getIssue({ path }),
      readAudit: (b: ReturnType<typeof make>) => b.shared.readAudit({ path: { projectId } }),
      listFamilies: (b: ReturnType<typeof make>) => b.shared.listFamilies({}),
      listDocuments: (b: ReturnType<typeof make>) => b.shared.listDocuments({ path: { projectId } }),
      listDevices: (b: ReturnType<typeof make>) => b.shared.listDevices({}),
    } as const;
    for (const [name, call] of Object.entries(calls) as [keyof typeof calls, (typeof calls)[keyof typeof calls]][]) {
      for (const status of [403, 422, 500] as const) {
        const frame = await call(make({ errorStatus: status, errorMethod: name }));
        expectValid(frame);
        expect(frame).toMatchObject({ ok: false, statusCode: status });
      }
      expect((await call(make({ errorStatus: 500, errorMethod: "listProjects" }))).ok).toBe(true);
    }
  });

  describe("models, references, documents, createProject and export", () => {
    const owner = MOCK_USER_ID;
    const body = { code: "NEW-1", name: "Mới", ownerId: owner, mode: "DESIGN" as const, timezone: "UTC" };
    const header = {};

    async function pageAll<T extends { id: string }>(
      call: (cursor?: string) => Promise<{ ok: boolean; result?: { items: T[]; nextCursor: string | null } }>,
    ): Promise<string[]> {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const frame = await call(cursor);
        expectValid(frame);
        if (!frame.ok || !frame.result) throw new Error("unexpected error frame");
        ids.push(...frame.result.items.map((i) => i.id));
        cursor = frame.result.nextCursor ?? undefined;
      } while (cursor);
      return ids;
    }

    it("covers all binding and reference states for every project", () => {
      for (const p of fixtures.projects) {
        expect(new Set(fixtures.modelsByProject.get(p.project.id)!.map((m) => m.state))).toEqual(
          new Set(["UNBOUND", "CLOSED", "MATCHED", "MISMATCH", "AMBIGUOUS", "STALE"]),
        );
        expect(new Set(fixtures.referencesByProject.get(p.project.id)!.map((r) => r.state))).toEqual(
          new Set(["DRAFT", "IN_REVIEW", "APPROVED_ACTIVE", "SUPERSEDED", "ARCHIVED"]),
        );
      }
    });

    it("pages models and references exactly once and rejects bad cursors, limits and projects", async () => {
      const bridge = make();
      const big = fixtures.projects.find((p) => fixtures.modelsByProject.get(p.project.id)!.length > 50 && fixtures.referencesByProject.get(p.project.id)!.length > 50)!.project.id;
      const path = { projectId: big };
      const models = await pageAll((cursor) => bridge.shared.listModels({ path, query: { limit: 20, ...(cursor ? { cursor } : {}) } }));
      expect(models).toEqual(fixtures.modelsByProject.get(big)!.map((m) => m.id));
      const refs = await pageAll((cursor) => bridge.shared.listReferences({ path, query: { limit: 20, ...(cursor ? { cursor } : {}) } }));
      expect(refs).toEqual(fixtures.referencesByProject.get(big)!.map((r) => r.id));
      for (const call of [
        () => bridge.shared.listModels({ path, query: { cursor: btoa("k:unknown") } }),
        () => bridge.shared.listReferences({ path, query: { cursor: "bad" } }),
      ]) {
        const frame = await call();
        expectValid(frame);
        expect(frame).toMatchObject({ ok: false, statusCode: 422 });
      }
      const unknown = { projectId: "00000000-0000-4000-8000-0000000000ee" };
      for (const frame of [await bridge.shared.listModels({ path: unknown }), await bridge.shared.listReferences({ path: unknown })]) {
        expectValid(frame);
        expect(frame).toMatchObject({ ok: false, statusCode: 404 });
      }
      for (const limit of [0, 101]) {
        const frame = await bridge.shared.listModels({ path, query: { limit } });
        expectValid(frame);
        expect(frame).toMatchObject({ ok: false, statusCode: 422 });
        const refs = await bridge.shared.listReferences({ path, query: { limit } });
        expect(refs).toMatchObject({ ok: false, statusCode: 422 });
      }
    });

    it("filters references by status and models by q", async () => {
      const bridge = make();
      const refs = await bridge.shared.listReferences({ path: { projectId }, query: { status: "SUPERSEDED", limit: 100 } });
      expectValid(refs);
      expect(refs.ok && refs.result.items.length > 0 && refs.result.items.every((r) => r.state === "SUPERSEDED")).toBe(true);
      const models = await bridge.shared.listModels({ path: { projectId }, query: { q: "mẫu 1-2" } });
      expectValid(models);
      expect(models.ok && models.result.items.every((m) => m.displayName.includes("mẫu 1-2"))).toBe(true);
    });

    it("getDocument returns the fixture, 404 for another project's id", async () => {
      const bridge = make();
      const [doc] = fixtures.documentsByProject.get(projectId)!;
      const found = await bridge.shared.getDocument({ path: { projectId, documentId: doc!.id } });
      expectValid(found);
      expect(found).toMatchObject({ ok: true, result: doc });
      const otherProject = fixtures.projects.find((p) => p.project.id !== projectId && fixtures.documentsByProject.get(p.project.id)!.length > 0)!.project.id;
      const foreign = await bridge.shared.getDocument({ path: { projectId: otherProject, documentId: doc!.id } });
      expectValid(foreign);
      expect(foreign).toMatchObject({ ok: false, statusCode: 404 });
    });

    it("createProject validates, rejects duplicate codes and replays by intent", async () => {
      const bridge = make();
      const created = await bridge.shared.createProject({ header, body }, { intentId: "p-1" });
      expectValid(created);
      expect(created).toMatchObject({ ok: true, statusCode: 201, result: { code: "NEW-1", archived: false, revision: 1 } });
      expect(await bridge.shared.createProject({ header, body }, { intentId: "p-1" })).toEqual(created);
      const listed = await bridge.shared.listProjects({ query: { q: "NEW-1" } });
      expect(listed.ok && listed.result.items).toHaveLength(1);

      const conflict = await bridge.shared.createProject({ header, body: { ...body, name: "Khác" } }, { intentId: "p-1" });
      expectValid(conflict);
      expect(conflict).toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });

      const duplicate = await bridge.shared.createProject({ header, body }, { intentId: "p-2" });
      expectValid(duplicate);
      expect(duplicate).toMatchObject({ ok: false, statusCode: 409 });
      const again = await bridge.shared.listProjects({ query: { q: "NEW-1" } });
      expect(again.ok && again.result.items).toHaveLength(1);

      const invalid = await bridge.shared.createProject({ header, body: { ...body, code: "", mode: "X" as never } }, { intentId: "p-3" });
      expectValid(invalid);
      expect(invalid).toMatchObject({ ok: false, statusCode: 422 });

      // The new project is usable by the project-scoped reads.
      const projectId = created.ok ? created.result.id : "";
      const models = await bridge.shared.listModels({ path: { projectId } });
      expect(models).toMatchObject({ ok: true, result: { items: [], nextCursor: null } });
    });

    it("does not leak created projects into shared fixtures", async () => {
      await make().shared.createProject({ header, body }, { intentId: "p-9" });
      expect(fixtures.projects.some((p) => p.project.code === "NEW-1")).toBe(false);
    });

    it("assets.export succeeds and honours mockError for assets.export only", async () => {
      const payload = { projectId, assetRevisionId: "00000000-0000-4000-8000-0000000000aa" };
      const done = await make().assets.export(payload);
      expectValid(done);
      expect(done).toMatchObject({ ok: true, result: { cancelled: false, saved: true } });
      const busy = await make({ errorStatus: 409, errorMethod: "assets.export" }).assets.export(payload);
      expectValid(busy);
      expect(busy).toMatchObject({ ok: false, statusCode: 409, error: { code: "EXPORT_IN_PROGRESS" } });
      expect((await make({ errorStatus: 500 }).assets.export(payload)).ok).toBe(true);
      expect((await make({ errorStatus: 409, errorMethod: "listDocuments" }).assets.export(payload)).ok).toBe(true);
      expect((await make({ errorStatus: 409 }).shared.listDocuments({ path: { projectId } })).ok).toBe(true);
      expect((await make({ errorStatus: 409, errorMethod: "listDocuments" }).shared.listDocuments({ path: { projectId } })).ok).toBe(true);
    });

    it("lists the new methods as enabled", async () => {
      const boot = await make().desktop.bootstrap({});
      expect(boot.ok && boot.result.enabledMethods).toEqual(
        expect.arrayContaining(["shared.listModels", "shared.listReferences", "shared.getDocument", "shared.createProject", "assets.export"]),
      );
    });
  });
});

describe("mock upload flow", () => {
  const flow = async (bridge: ReturnType<typeof make>) => {
    const picked = await bridge.assets.pick({ projectId: "p", purpose: "DOCUMENT" });
    if (!picked.ok || !picked.result.file) throw new Error("pick");
    const up = await bridge.assets.upload({ projectId: "p", handleId: picked.result.file.handleId, purpose: "DESIGN_DOCUMENT" });
    if (!up.ok) throw new Error("upload");
    return bridge.shared.finalizeUpload(
      { path: { projectId: "p", uploadId: up.result.uploadId }, body: { sha256: up.result.sha256, sizeBytes: up.result.sizeBytes } },
      { intentId: "i1" },
    );
  };

  it("finalizes as READY and injects REJECTED on demand", async () => {
    const ready = await flow(make());
    expect(ready.ok && ready.result.state).toBe("READY");
    const rejected = await flow(make({ rejectUploads: () => true }));
    expect(rejected.ok && rejected.result.state).toBe("REJECTED");
  });
});

describe("project config", () => {
  const projectId = createFixtures().projects[0]!.project.id;
  const path = { projectId };
  const publish = (bridge: ReturnType<typeof make>, ifMatch: string | undefined, body: { baseVersionId: string | null; values: { key: string; value: string | number | boolean | null }[]; reason?: string }, key = "k-1") =>
    bridge.shared.publishProjectConfig(
      { path, header: { "Idempotency-Key": key, ...(ifMatch === undefined ? {} : { "If-Match": ifMatch }) } as { "Idempotency-Key": string; "If-Match": string }, body: { reason: "test", ...body } },
      { intentId: key },
    );
  const head = async (bridge: ReturnType<typeof make>) => {
    const frame = await bridge.shared.getConfigVersion({ path });
    expectValid(frame);
    if (!frame.ok) throw new Error("unexpected error frame");
    return { version: frame.result, etag: frame.etag as string };
  };

  it("serves the fixture version with an etag", async () => {
    const { version, etag } = await head(make());
    expect(version).toMatchObject({ projectId, sequence: 1, state: "APPROVED" });
    expect(version.effectiveHash).toMatch(/^[a-f0-9]{64}$/);
    expect(version.values.map((v) => v.key)).toHaveLength(4);
    expect(version.values.some((v) => v.origin === "PROJECT_OVERRIDE")).toBe(true);
    expect(version.values.some((v) => v.origin === "TENANT_DEFAULT")).toBe(true);
    expect(etag).toBeTruthy();
    expectValid(await make().shared.getConfigVersion({ path: { projectId: "00000000-0000-4000-8000-0000000000ff" } }));
  });

  it("publishes a patch, bumps sequence and etag, and null restores the tenant default", async () => {
    const bridge = make();
    const first = await head(bridge);
    const override = first.version.values.find((v) => v.origin === "PROJECT_OVERRIDE")!;
    const published = await publish(bridge, first.etag, { baseVersionId: first.version.id, values: [{ key: "rounding.volume.decimals", value: 5 }] });
    expectValid(published);
    expect(published).toMatchObject({ ok: true, statusCode: 201, result: { sequence: 2 } });
    const second = await head(bridge);
    expect(second.version.sequence).toBe(2);
    expect(second.version.id).not.toBe(first.version.id);
    expect(second.version.effectiveHash).not.toBe(first.version.effectiveHash);
    expect(second.etag).not.toBe(first.etag);
    expect(second.version.values.find((v) => v.key === "rounding.volume.decimals")).toMatchObject({ value: 5, origin: "PROJECT_OVERRIDE" });
    expect(second.version.values.find((v) => v.key === override.key)).toMatchObject({ value: override.value });

    const cleared = await publish(bridge, second.etag, { baseVersionId: second.version.id, values: [{ key: override.key, value: null }] }, "k-2");
    expectValid(cleared);
    expect(cleared.ok && cleared.result.values.find((v) => v.key === override.key)).toMatchObject({ origin: "TENANT_DEFAULT" });
  });

  it("rejects a missing, stale or mismatched precondition", async () => {
    const bridge = make();
    const { version, etag } = await head(bridge);
    const values = [{ key: "rounding.mode", value: "HALF_UP" }];
    const missing = await publish(bridge, undefined, { baseVersionId: version.id, values });
    expectValid(missing);
    expect(missing).toMatchObject({ ok: false, statusCode: 428 });
    const stale = await publish(bridge, 'W/"stale"', { baseVersionId: version.id, values }, "k-2");
    expectValid(stale);
    expect(stale).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
    const mismatch = await publish(bridge, etag, { baseVersionId: "00000000-0000-4000-8000-0000000000aa", values }, "k-3");
    expectValid(mismatch);
    expect(mismatch).toMatchObject({ ok: false, statusCode: 409, error: { code: "CONFIG_BASE_MISMATCH" } });
    expect((await head(bridge)).version.sequence).toBe(1);
  });

  it("reports bad values with /values/<i>/value pointers", async () => {
    const bridge = make();
    const { version, etag } = await head(bridge);
    const frame = await publish(bridge, etag, {
      baseVersionId: version.id,
      values: [
        { key: "rounding.mode", value: "HALF_UP" },
        { key: "rounding.area.decimals", value: 9 },
        { key: "rounding.mode", value: 3 },
      ],
    });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED" } });
    const paths = !frame.ok ? frame.error.fieldErrors?.map((e) => e.path) : [];
    expect(paths).toEqual(expect.arrayContaining(["/values/1/value", "/values/2/value"]));
    expect((await head(bridge)).version.sequence).toBe(1);
  });

  it("rejects republishing the same values as CONFIG_UNCHANGED", async () => {
    const bridge = make();
    const { version, etag } = await head(bridge);
    const same = version.values.filter((v) => v.origin === "PROJECT_OVERRIDE").map((v) => ({ key: v.key, value: v.value }));
    const frame = await publish(bridge, etag, { baseVersionId: version.id, values: same });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 409, error: { code: "CONFIG_UNCHANGED" } });
  });

  it("publishes origin changes even when the effective value stays equal to the default", async () => {
    const bridge = make();
    const first = await head(bridge);
    const key = "rounding.volume.decimals";
    const published = await publish(bridge, first.etag, { baseVersionId: first.version.id, values: [{ key, value: 3 }] });
    expectValid(published);
    expect(published).toMatchObject({ ok: true, statusCode: 201, result: { sequence: 2 } });
    const second = await head(bridge);
    expect(second.version.values.find((v) => v.key === key)).toMatchObject({ value: 3, origin: "PROJECT_OVERRIDE" });
    expect(second.version.effectiveHash).not.toBe(first.version.effectiveHash);
    expect(second.etag).not.toBe(first.etag);

    const cleared = await publish(bridge, second.etag, { baseVersionId: second.version.id, values: [{ key, value: null }] }, "k-2");
    expectValid(cleared);
    expect(cleared).toMatchObject({ ok: true, statusCode: 201, result: { sequence: 3, effectiveHash: first.version.effectiveHash } });
    const third = await head(bridge);
    expect(third.version.values.find((v) => v.key === key)).toMatchObject({ value: 3, origin: "TENANT_DEFAULT" });
  });

  it("rejects inherited object property names as unknown keys without applying the patch", async () => {
    const bridge = make();
    const { version, etag } = await head(bridge);
    const frame = await publish(bridge, etag, {
      baseVersionId: version.id,
      values: [
        { key: "rounding.volume.decimals", value: 5 },
        { key: "constructor", value: 1 },
        { key: "__proto__", value: null },
      ],
    });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 422, error: {
      code: "VALIDATION_FAILED",
      fieldErrors: [
        { path: "/values/1/key", code: "additionalProperties" },
        { path: "/values/2/key", code: "additionalProperties" },
      ],
    } });
    expect((await head(bridge)).version).toEqual(version);
  });

  it("gives each runtime project's initial config a distinct, stable version id", async () => {
    const bridge = make();
    const ids: string[] = [];
    for (const code of ["CONFIG-1", "CONFIG-2"]) {
      const created = await bridge.shared.createProject({
        header: {},
        body: { code, name: code, ownerId: MOCK_USER_ID, mode: "DESIGN", timezone: "UTC" },
      }, { intentId: code });
      expectValid(created);
      if (!created.ok) throw new Error("unexpected create error frame");
      const path = { projectId: created.result.id };
      const frame = await bridge.shared.getConfigVersion({ path });
      expectValid(frame);
      if (!frame.ok) throw new Error("unexpected config error frame");
      expect(frame.result).toMatchObject({ projectId: path.projectId, sequence: 1 });
      expect(frame.result.values.every((v) => v.origin === "TENANT_DEFAULT")).toBe(true);
      ids.push(frame.result.id);
      const again = await bridge.shared.getConfigVersion({ path });
      expect(again.ok && again.result.id).toBe(frame.result.id);
    }
    expect(new Set(ids).size).toBe(2);
  });
});

describe("project basis", () => {
  const fixtures = createFixtures();
  const projectId = fixtures.projects[0]!.project.id;
  const path = { projectId };
  const sourceId = fixtures.referencesByProject.get(projectId)!.find((r) => r.state === "APPROVED_ACTIVE")!.sourceRevisionId;
  const list = async (bridge: ReturnType<typeof make>) => {
    const frame = await bridge.shared.listBasisVersions({ path });
    expectValid(frame);
    if (!frame.ok) throw new Error("unexpected error frame");
    return frame.result.items;
  };
  const decide = (bridge: ReturnType<typeof make>, row: { id: string; etag: string }, decision: "APPROVE" | "REJECT" = "APPROVE", over: { ifMatch?: string; revisionId?: string } = {}) =>
    bridge.shared.approveBasis(
      {
        path: { projectId, versionId: row.id },
        header: { "If-Match": over.ifMatch ?? row.etag },
        body: { decision, revisionId: over.revisionId ?? row.id, note: "ok" },
      },
    );

  it("serves one active and two in-review rows with etags, paged by keyset", async () => {
    const bridge = make();
    const items = await list(bridge);
    expect(items.map((r) => r.state)).toEqual(["IN_REVIEW", "IN_REVIEW", "APPROVED_ACTIVE"]);
    expect(items.map((r) => r.sequence)).toEqual([3, 2, 1]);
    expect(items.filter((r) => r.createdBy === MOCK_USER_ID).map((r) => r.state)).toEqual(["IN_REVIEW"]);
    expect(items.every((r) => r.etag.length > 0)).toBe(true);
    const first = await bridge.shared.listBasisVersions({ path, query: { limit: 2 } });
    expectValid(first);
    if (!first.ok || !first.result.nextCursor) throw new Error("expected a second page");
    const second = await bridge.shared.listBasisVersions({ path, query: { limit: 2, cursor: first.result.nextCursor } });
    expectValid(second);
    expect(second.ok && second.result).toMatchObject({ items: [{ sequence: 1 }], nextCursor: null });
    const bad = await bridge.shared.listBasisVersions({ path, query: { limit: 0 } });
    expect(bad).toMatchObject({ ok: false, statusCode: 422 });
  });

  it("approving another user's row supersedes the active one", async () => {
    const bridge = make();
    const other = (await list(bridge)).find((r) => r.state === "IN_REVIEW" && r.createdBy !== MOCK_USER_ID)!;
    const frame = await decide(bridge, other);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, statusCode: 201, result: { resourceId: other.id, revisionId: other.id, decision: "APPROVE", actorId: MOCK_USER_ID } });
    const after = await list(bridge);
    expect(after.map((r) => r.state)).toEqual(["APPROVED_ACTIVE", "IN_REVIEW", "SUPERSEDED"]);
    const approved = after[0]!;
    expect(approved.revision).toBe(other.revision + 1);
    expect(approved.etag).not.toBe(other.etag);
    expect(frame).toMatchObject({ etag: approved.etag });
  });

  it("rejects a row without touching the active one", async () => {
    const bridge = make();
    const other = (await list(bridge)).find((r) => r.state === "IN_REVIEW" && r.createdBy !== MOCK_USER_ID)!;
    expectValid(await decide(bridge, other, "REJECT"));
    expect((await list(bridge)).map((r) => r.state)).toEqual(["REJECTED", "IN_REVIEW", "APPROVED_ACTIVE"]);
  });

  it("refuses the mock user's own row with DUAL_CONTROL and keeps the state", async () => {
    const bridge = make();
    const before = await list(bridge);
    const mine = before.find((r) => r.createdBy === MOCK_USER_ID)!;
    const frame = await decide(bridge, mine);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 403, error: { code: "FORBIDDEN", details: { reason: "DUAL_CONTROL" } } });
    expect(await list(bridge)).toEqual(before);
  });

  it("maps stale, missing, state and revision failures", async () => {
    const bridge = make();
    const items = await list(bridge);
    const other = items.find((r) => r.state === "IN_REVIEW" && r.createdBy !== MOCK_USER_ID)!;
    const stale = await decide(bridge, other, "APPROVE", { ifMatch: 'W/"old"' });
    expectValid(stale);
    expect(stale).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
    expect(await decide(bridge, other, "APPROVE", { ifMatch: "" })).toMatchObject({ ok: false, statusCode: 428 });
    const active = items.find((r) => r.state === "APPROVED_ACTIVE")!;
    const mismatch = await decide(bridge, other, "APPROVE", { revisionId: active.id });
    expect(mismatch).toMatchObject({ ok: false, statusCode: 409, error: { code: "BASIS_REVISION_MISMATCH" } });
    const invalid = await decide(bridge, active);
    expectValid(invalid);
    expect(invalid).toMatchObject({ ok: false, statusCode: 409, error: { code: "BASIS_STATE_INVALID" } });
    expect(await list(bridge)).toEqual(items);
  });

  it("creates an IN_REVIEW version owned by the mock user and rejects non-active sources", async () => {
    const bridge = make();
    const body = { sourceRevisionIds: [sourceId] as [string, ...string[]], effectiveDate: "2026-11-01" };
    const created = await bridge.shared.createBasisVersion({ path, body }, { intentId: "c" });
    expectValid(created);
    expect(created).toMatchObject({ ok: true, statusCode: 201, result: { state: "IN_REVIEW", sequence: 4, createdBy: MOCK_USER_ID, revision: 1, assumptions: null } });
    expect(await list(bridge)).toHaveLength(4);
    const draft = fixtures.referencesByProject.get(projectId)!.find((r) => r.state === "IN_REVIEW")!.sourceRevisionId;
    const failed = await bridge.shared.createBasisVersion(
      { path, body: { ...body, sourceRevisionIds: [sourceId, draft] } },
      { intentId: "d" },
    );
    expectValid(failed);
    expect(failed).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: "/sourceRevisionIds/1" }] } });
    expect(await list(bridge)).toHaveLength(4);
  });

  it("keeps the next page stable when a newer version is created", async () => {
    const bridge = make();
    const first = await bridge.shared.listBasisVersions({ path, query: { limit: 2 } });
    if (!first.ok || !first.result.nextCursor) throw new Error("expected a second page");
    expectValid(await bridge.shared.createBasisVersion({ path, body: { sourceRevisionIds: [sourceId], effectiveDate: "2026-11-01" } }));
    const second = await bridge.shared.listBasisVersions({ path, query: { limit: 2, cursor: first.result.nextCursor } });
    expectValid(second);
    expect(second).toMatchObject({ ok: true, result: { items: [{ sequence: 1 }], nextCursor: null } });
    expect((await list(bridge)).map((r) => r.sequence)).toEqual([4, 3, 2, 1]);
    expect(await bridge.shared.listBasisVersions({ path, query: { cursor: "invalid" } })).toMatchObject({ ok: false, statusCode: 422 });
  });

  it.each([
    { sourceRevisionIds: [], effectiveDate: "2026-11-01" },
    { sourceRevisionIds: [sourceId], effectiveDate: "not-a-date" },
    { sourceRevisionIds: [sourceId], effectiveDate: "2026-11-01", assumptions: "a".repeat(4001) },
  ])("rejects invalid create body %# before changing state", async (body) => {
    const bridge = make();
    const before = await list(bridge);
    // Exercise malformed runtime input without asserting it satisfies the bridge type.
    const frame = await Reflect.apply(bridge.shared.createBasisVersion, undefined, [{ path, body }]);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED" } });
    expect(await list(bridge)).toEqual(before);
  });

  it.each([
    { decision: "APPROVE", note: "" },
    { decision: "UNKNOWN", note: "ok" },
  ])("rejects invalid approval bodies before changing state: %j", async (body) => {
    const bridge = make();
    const before = await list(bridge);
    const other = before.find((r) => r.state === "IN_REVIEW" && r.createdBy !== MOCK_USER_ID)!;
    const frame = await Reflect.apply(bridge.shared.approveBasis, undefined, [{
      path: { projectId, versionId: other.id },
      header: { "If-Match": other.etag },
      body: { ...body, revisionId: other.id },
    }]);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 400, error: { code: "VALIDATION_FAILED" } });
    expect(await list(bridge)).toEqual(before);
  });

  it("requires If-Match even on the creator's own row", async () => {
    const bridge = make();
    const before = await list(bridge);
    const mine = before.find((r) => r.createdBy === MOCK_USER_ID)!;
    const frame = await Reflect.apply(bridge.shared.approveBasis, undefined, [{
      path: { projectId, versionId: mine.id },
      body: { decision: "APPROVE", revisionId: mine.id, note: "ok" },
    }]);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 428 });
    expect(await list(bridge)).toEqual(before);
  });

  it("replays create and approval intents and rejects changed payloads", async () => {
    const bridge = make();
    const createPayload = { path, body: { sourceRevisionIds: [sourceId] as [string, ...string[]], effectiveDate: "2026-11-01" } };
    const created = await bridge.shared.createBasisVersion(createPayload, { intentId: "create" });
    expect(await bridge.shared.createBasisVersion(createPayload, { intentId: "create" })).toEqual(created);
    expect(await bridge.shared.createBasisVersion({ ...createPayload, body: { ...createPayload.body, effectiveDate: "2026-11-02" } }, { intentId: "create" }))
      .toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
    expect(await list(bridge)).toHaveLength(4);

    const other = (await list(bridge)).find((r) => r.state === "IN_REVIEW" && r.createdBy !== MOCK_USER_ID)!;
    const approval = { path: { projectId, versionId: other.id }, header: { "If-Match": other.etag }, body: { decision: "APPROVE" as const, revisionId: other.id, note: "ok" } };
    const approved = await bridge.shared.approveBasis(approval, { intentId: "approve" });
    expect(await bridge.shared.approveBasis(approval, { intentId: "approve" })).toEqual(approved);
    expect(await bridge.shared.approveBasis({ ...approval, body: { ...approval.body, note: "changed" } }, { intentId: "approve" }))
      .toMatchObject({ ok: false, statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
    expect((await list(bridge)).find((r) => r.id === other.id)?.revision).toBe(other.revision + 1);
  });
});

describe("project detail, clone and members", () => {
  const archivedId = createFixtures().projects.find((r) => r.project.archived)!.project.id;
  const activeId = createFixtures().projects.find((r) => !r.project.archived)!.project.id;
  const uuidN = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  const get = async (bridge: ReturnType<typeof make>, projectId = activeId) => {
    const frame = await bridge.shared.getProject({ path: { projectId } });
    expectValid(frame);
    if (!frame.ok || frame.etag === undefined) throw new Error("expected project with etag");
    return { project: frame.result, etag: frame.etag };
  };
  const roster = async (bridge: ReturnType<typeof make>, projectId = activeId) => {
    const frame = await bridge.shared.listMembers({ path: { projectId } });
    expectValid(frame);
    if (!frame.ok || frame.etag === undefined) throw new Error("expected members with etag");
    return { items: frame.result.items, etag: frame.etag };
  };
  const manage = (
    bridge: ReturnType<typeof make>,
    etag: string | undefined,
    changes: { action: "ADD" | "UPDATE" | "REMOVE"; userId: string; roles?: string[]; handoverUserId?: string }[],
    projectId = activeId,
  ) =>
    Reflect.apply(bridge.shared.manageMembers, undefined, [{
      path: { projectId },
      ...(etag === undefined ? {} : { header: { "If-Match": etag } }),
      body: { changes: changes.map((c) => ({ reason: "test", ...c })) },
    }]) as ReturnType<typeof bridge.shared.manageMembers>;
  const update = (bridge: ReturnType<typeof make>, etag: string | undefined, body: object, projectId = activeId) =>
    Reflect.apply(bridge.shared.updateProject, undefined, [{ path: { projectId }, ...(etag === undefined ? {} : { header: { "If-Match": etag } }), body }]) as ReturnType<typeof bridge.shared.updateProject>;
  const archive = (bridge: ReturnType<typeof make>, etag: string, projectId = activeId) =>
    Reflect.apply(bridge.shared.archiveProject, undefined, [{ path: { projectId }, header: { "If-Match": etag }, body: { reason: "done" } }]) as ReturnType<typeof bridge.shared.archiveProject>;
  const clone = (bridge: ReturnType<typeof make>, etag: string, newCode: string, projectId = activeId) =>
    Reflect.apply(bridge.shared.cloneProject, undefined, [{ path: { projectId }, header: { "If-Match": etag }, body: { newCode, newName: "Clone", copyConfig: true, copyTemplates: false } }]) as ReturnType<typeof bridge.shared.cloneProject>;

  it("gets a project with an etag, archived ones too, and 404s unknown ids", async () => {
    const bridge = make();
    expect((await get(bridge)).project.id).toBe(activeId);
    expect((await get(bridge, archivedId)).project.archived).toBe(true);
    const missing = await bridge.shared.getProject({ path: { projectId: uuidN(9) } });
    expectValid(missing);
    expect(missing).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND" } });
  });

  it("updates with the current etag, then rejects the old one and a missing one", async () => {
    const bridge = make();
    const { etag } = await get(bridge);
    const updated = await update(bridge, etag, { name: "Tên mới" });
    expectValid(updated);
    expect(updated).toMatchObject({ ok: true, result: { name: "Tên mới" } });
    expect(updated.ok && updated.etag).not.toBe(etag);
    expect((await get(bridge)).etag).toBe(updated.ok ? updated.etag : "");
    const stale = await update(bridge, etag, { name: "Lại" });
    expectValid(stale);
    expect(stale).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE", details: { currentRevision: updated.ok ? updated.result.revision : 0 } } });
    const missing = await update(bridge, undefined, { name: "Lại" });
    expectValid(missing);
    expect(missing).toMatchObject({ ok: false, statusCode: 428 });
  });

  it("rejects duplicate codes and an endDate before startDate on update", async () => {
    const bridge = make();
    const { etag } = await get(bridge);
    const other = createFixtures().projects.find((r) => r.project.id !== activeId)!.project.code;
    const dup = await update(bridge, etag, { code: other });
    expectValid(dup);
    expect(dup).toMatchObject({ ok: false, statusCode: 409, error: { code: "PROJECT_CODE_CONFLICT" } });
    const dates = await update(bridge, etag, { startDate: "2026-05-02", endDate: "2026-05-01" });
    expectValid(dates);
    expect(dates).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: "/body/endDate" }] } });
    expect((await get(bridge)).etag).toBe(etag);
  });

  it("archives, then refuses updates and member writes but still clones", async () => {
    const bridge = make();
    const { etag } = await get(bridge);
    const members = await roster(bridge);
    const archived = await archive(bridge, etag);
    expectValid(archived);
    expect(archived).toMatchObject({ ok: true, result: { archived: true } });
    const next = await get(bridge);
    expect(next.etag).not.toBe(etag);
    const refused = await update(bridge, next.etag, { name: "x" });
    expectValid(refused);
    expect(refused).toMatchObject({ ok: false, statusCode: 409, error: { code: "PROJECT_ARCHIVED" } });
    const refusedMembers = await manage(bridge, members.etag, [{ action: "ADD", userId: uuidN(77), roles: ["VIEWER"] }]);
    expectValid(refusedMembers);
    expect(refusedMembers).toMatchObject({ ok: false, statusCode: 409, error: { code: "PROJECT_ARCHIVED" } });
    const cloned = await clone(bridge, next.etag, "ARCHIVE-CLONE");
    expectValid(cloned);
    expect(cloned).toMatchObject({ ok: true, statusCode: 201, result: { code: "ARCHIVE-CLONE", archived: false } });
  });

  it("rejects an invalid archive body without changing the project or etag", async () => {
    const bridge = make();
    const before = await get(bridge);
    const frame = await Reflect.apply(bridge.shared.archiveProject, undefined, [{
      path: { projectId: activeId }, header: { "If-Match": before.etag }, body: { reason: "" },
    }]);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: "/body/reason" }] } });
    expect(await get(bridge)).toEqual(before);
  });

  it.each([
    { newCode: "X".repeat(41), newName: "Clone", field: "newCode" },
    { newCode: "LONG-NAME", newName: "X".repeat(201), field: "newName" },
  ])("rejects a clone with an overlong $field before registering it", async ({ newCode, newName, field }) => {
    const bridge = make();
    const before = await get(bridge);
    const frame = await Reflect.apply(bridge.shared.cloneProject, undefined, [{
      path: { projectId: activeId }, header: { "If-Match": before.etag },
      body: { newCode, newName, copyConfig: true, copyTemplates: false },
    }]);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: `/body/${field}` }] } });
    const listed = await bridge.shared.listProjects({ query: { q: newCode } });
    expect(listed).toMatchObject({ ok: true, result: { items: [] } });
    expect(await get(bridge)).toEqual(before);
  });

  it("lists a clone, makes the caller its manager, and rejects duplicate codes", async () => {
    const bridge = make();
    const { etag, project } = await get(bridge);
    const dup = await clone(bridge, etag, project.code);
    expectValid(dup);
    expect(dup).toMatchObject({ ok: false, statusCode: 409, error: { code: "PROJECT_CODE_CONFLICT" } });
    const stale = await clone(bridge, "W/\"p-old\"", "NEW-1");
    expect(stale).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE", details: { currentRevision: project.revision } } });
    const cloned = await clone(bridge, etag, "NEW-1");
    expectValid(cloned);
    if (!cloned.ok) throw new Error("clone failed");
    const listed = await bridge.shared.listProjects({ query: { q: "NEW-1" } });
    expect(listed.ok && listed.result.items.map((p) => p.id)).toEqual([cloned.result.id]);
    const members = await roster(bridge, cloned.result.id);
    expect(members.items).toEqual([{ userId: MOCK_USER_ID, roles: ["PROJECT_MANAGER"], active: true, revision: 1, displayName: "An (Reviewer)" }]);
    expect((await get(bridge)).etag).toBe(etag);
  });

  it("pages members by keyset and ends with nextCursor null", async () => {
    const bridge = make();
    const all = (await roster(bridge)).items;
    expect(all.length).toBeGreaterThan(3);
    const seen: string[] = [];
    let cursor: string | undefined;
    let last: string | null = "start";
    do {
      const frame = await bridge.shared.listMembers({ path: { projectId: activeId }, query: { limit: 2, ...(cursor ? { cursor } : {}) } });
      expectValid(frame);
      if (!frame.ok) throw new Error("unexpected error");
      expect(frame.result.items.length).toBeLessThanOrEqual(2);
      seen.push(...frame.result.items.map((m) => m.userId));
      last = frame.result.nextCursor;
      cursor = last ?? undefined;
    } while (cursor);
    expect(last).toBeNull();
    expect(seen).toEqual(all.map((m) => m.userId));
  });

  it("adds, updates and removes members with a new etag each time", async () => {
    const bridge = make();
    const { etag } = await roster(bridge);
    const added = await manage(bridge, etag, [{ action: "ADD", userId: uuidN(77), roles: ["VIEWER"] }]);
    expectValid(added);
    if (!added.ok) throw new Error("add failed");
    expect(added.etag).not.toBe(etag);
    expect(added.result.members.find((m) => m.userId === uuidN(77))).toMatchObject({ active: true, roles: ["VIEWER"] });
    expect((await roster(bridge)).etag).toBe(added.etag);
    const again = await manage(bridge, added.etag, [{ action: "ADD", userId: uuidN(77), roles: ["VIEWER"] }]);
    expect(again).toMatchObject({ ok: false, statusCode: 409, error: { code: "MEMBER_ALREADY_ACTIVE" } });
    const updated = await manage(bridge, added.etag, [{ action: "UPDATE", userId: uuidN(77), roles: ["REVIEWER"] }]);
    expectValid(updated);
    expect(updated.ok && updated.result.members.find((m) => m.userId === uuidN(77))?.roles).toEqual(["REVIEWER"]);
    const removed = await manage(bridge, updated.ok ? updated.etag : undefined, [{ action: "REMOVE", userId: uuidN(77) }]);
    expectValid(removed);
    expect(removed.ok && removed.result.members.find((m) => m.userId === uuidN(77))?.active).toBe(false);
    const gone = await manage(bridge, removed.ok ? removed.etag : undefined, [{ action: "REMOVE", userId: uuidN(77) }]);
    expect(gone).toMatchObject({ ok: false, statusCode: 404, error: { code: "MEMBER_NOT_FOUND" } });
    const missing = await manage(bridge, undefined, [{ action: "REMOVE", userId: uuidN(77) }]);
    expect(missing).toMatchObject({ ok: false, statusCode: 428 });
    const stale = await manage(bridge, etag, [{ action: "REMOVE", userId: uuidN(77) }]);
    expect(stale).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE", details: { currentRevision: removed.ok ? removed.result.revision : 0 } } });
  });

  it("protects the last project manager and reports open work with counts", async () => {
    const bridge = make();
    const { etag, items } = await roster(bridge);
    const remove = await manage(bridge, etag, [{ action: "REMOVE", userId: MOCK_USER_ID }]);
    expectValid(remove);
    expect(remove).toMatchObject({ ok: false, statusCode: 409, error: { code: "LAST_PROJECT_MANAGER" } });
    const demote = await manage(bridge, etag, [{ action: "UPDATE", userId: MOCK_USER_ID, roles: ["VIEWER"] }]);
    expect(demote).toMatchObject({ ok: false, statusCode: 409, error: { code: "LAST_PROJECT_MANAGER" } });
    const open = await manage(bridge, etag, [{ action: "REMOVE", userId: userId("B") }]);
    expectValid(open);
    expect(open).toMatchObject({
      ok: false,
      statusCode: 409,
      error: { code: "MEMBER_HAS_OPEN_WORK", details: { openIssueCount: 3, pendingApprovalCount: 1 } },
    });
    expect((await roster(bridge)).etag).toBe(etag);
  });

  it("validates handoverUserId and resolves open work without implicitly granting manager roles", async () => {
    const bridge = make();
    const { etag, items } = await roster(bridge);
    const busy = userId("B");
    const peer = items.find((m) => m.userId.startsWith("00002000-0002"))!.userId;
    for (const handoverUserId of [uuidN(99), busy]) {
      const bad = await manage(bridge, etag, [{ action: "REMOVE", userId: busy, handoverUserId }]);
      expectValid(bad);
      expect(bad).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: "/body/changes/0/handoverUserId" }] } });
    }
    const handed = await manage(bridge, etag, [{ action: "REMOVE", userId: busy, handoverUserId: peer }]);
    expectValid(handed);
    expect(handed.ok && handed.result.members.find((m) => m.userId === busy)?.active).toBe(false);
    const before = await roster(bridge);
    for (const action of ["REMOVE", "UPDATE"] as const) {
      const step = await manage(bridge, before.etag, [{ action, userId: MOCK_USER_ID, roles: ["VIEWER"], handoverUserId: peer }]);
      expectValid(step);
      expect(step).toMatchObject({ ok: false, statusCode: 409, error: { code: "LAST_PROJECT_MANAGER" } });
      expect(await roster(bridge)).toEqual(before);
    }
  });

  it("replays mutations by intentId without an Idempotency-Key", async () => {
    const bridge = make();
    const { etag } = await get(bridge);
    const first = await update(bridge, etag, { name: "Một lần" });
    expect(first.ok).toBe(true);
    const fresh = make();
    const call = () => update(fresh, etag, { name: "Một lần" });
    const a = await Reflect.apply(fresh.shared.updateProject, undefined, [{ path: { projectId: activeId }, header: { "If-Match": etag }, body: { name: "Một lần" } }, { intentId: "u1" }]);
    const b = await Reflect.apply(fresh.shared.updateProject, undefined, [{ path: { projectId: activeId }, header: { "If-Match": etag }, body: { name: "Một lần" } }, { intentId: "u1" }]);
    expect(b).toEqual(a);
    expect(a.ok).toBe(true);
    expect(await call()).toMatchObject({ ok: false, statusCode: 409 });
  });
});

describe("reference lifecycle", () => {
  const fixtures = createFixtures();
  const projectId = fixtures.projects[0]!.project.id;
  const docs = fixtures.documentsByProject.get(projectId)!;
  const ready = docs.find((d) => d.state === "READY")!;
  const ownerId = fixtures.membersByProject.get(projectId)!.find((m) => m.member.roles.includes("ENGINEER"))!.member.userId;
  const viewerId = fixtures.membersByProject.get(projectId)!.find((m) => m.member.roles.includes("VIEWER"))!.member.userId;
  const body = (over: Record<string, unknown> = {}) => ({
    sourceRevisionId: ready.sourceRevisionId,
    code: "NEW-REF",
    title: "Tham chiếu mới",
    category: "guide" as const,
    ownerId,
    ...over,
  });
  const list = async (bridge: ReturnType<typeof make>) => {
    const frame = await bridge.shared.listReferences({ path: { projectId }, query: { limit: 100 } });
    expectValid(frame);
    if (!frame.ok) throw new Error("unexpected error frame");
    return frame.result.items;
  };
  const create = async (bridge: ReturnType<typeof make>, over: Record<string, unknown> = {}, intentId?: string) =>
    bridge.shared.createReference({ path: { projectId }, body: body(over) }, intentId ? { intentId } : undefined);
  const decide = (bridge: ReturnType<typeof make>, row: { id: string; etag: string; sourceRevisionId: string }, decision: "APPROVE" | "REJECT" = "APPROVE", over: { ifMatch?: string; revisionId?: string } = {}, intentId?: string) =>
    bridge.shared.approveReference({
      path: { projectId, referenceId: row.id },
      header: { "If-Match": over.ifMatch ?? row.etag },
      body: { decision, revisionId: over.revisionId ?? row.sourceRevisionId, note: "ok" },
    }, intentId ? { intentId } : undefined);
  const archive = (bridge: ReturnType<typeof make>, row: { id: string; etag: string }, reason = "no longer needed", ifMatch = row.etag, intentId?: string) =>
    bridge.shared.archiveReference({
      path: { projectId, referenceId: row.id },
      header: { "If-Match": ifMatch },
      body: { reason },
    }, intentId ? { intentId } : undefined);
  const errorOf = (frame: BridgeResponse<BridgeMethod>) => {
    expectValid(frame);
    if (frame.ok) throw new Error("expected error");
    return frame;
  };

  it("has an in-review reference owned by another member that shares a code with an active one", () => {
    const refs = fixtures.referencesByProject.get(projectId)!;
    const open = refs.find((r) => r.state === "IN_REVIEW" && r.ownerId !== MOCK_USER_ID)!;
    expect(refs.some((r) => r.state === "APPROVED_ACTIVE" && r.code === open.code)).toBe(true);
    for (const p of fixtures.projects) {
      const documents = fixtures.documentsByProject.get(p.project.id)!;
      expect(documents.some((d) => d.state === "READY")).toBe(true);
      for (const reference of fixtures.referencesByProject.get(p.project.id)!.filter((r) => r.state === "IN_REVIEW")) {
        expect(documents.find((d) => d.sourceRevisionId === reference.sourceRevisionId)?.state).toBe("READY");
      }
    }
  });

  it("creates an in-review row and refuses a duplicate open code", async () => {
    const bridge = make();
    const frame = await create(bridge);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, statusCode: 201, result: { state: "IN_REVIEW", revision: 1, code: "NEW-REF" } });
    const items = await list(bridge);
    expect(items.find((r) => r.code === "NEW-REF")).toMatchObject({ state: "IN_REVIEW" });
    expect(items.find((r) => r.code === "NEW-REF")).not.toHaveProperty("createdBy");
    expect(errorOf(await create(bridge))).toMatchObject({ statusCode: 409, error: { code: "REFERENCE_CODE_CONFLICT" } });
  });

  it("allows the code of an approved-active reference once no open row holds it", async () => {
    const bridge = make();
    const items = await list(bridge);
    const draft = items.find((r) => r.state === "IN_REVIEW" && items.some((a) => a.state === "APPROVED_ACTIVE" && a.code === r.code))!;
    await decide(bridge, draft, "REJECT");
    const rejected = (await list(bridge)).find((r) => r.id === draft.id)!;
    expect(rejected.state).toBe("DRAFT");
    // The open duplicate blocks the code until it is archived; the active row never does.
    expect(errorOf(await create(bridge, { code: draft.code }))).toMatchObject({ statusCode: 409 });
    expect(await archive(bridge, rejected)).toMatchObject({ ok: true });
    expect(await create(bridge, { code: draft.code })).toMatchObject({ ok: true, statusCode: 201 });
  });

  it("validates create bodies, source, readiness and owner", async () => {
    const bridge = make();
    expect(errorOf(await create(bridge, { code: "   " }))).toMatchObject({ statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: "/code" }] } });
    expect(errorOf(await create(bridge, { title: "" }))).toMatchObject({ statusCode: 422, error: { code: "VALIDATION_FAILED" } });
    expect(errorOf(await create(bridge, { sourceRevisionId: "00000000-0000-4000-8000-0000000000ff" }))).toMatchObject({
      statusCode: 422,
      error: { code: "SOURCE_NOT_FOUND", fieldErrors: [{ path: "/sourceRevisionId" }] },
    });
    expect(errorOf(await create(bridge, { ownerId: viewerId }))).toMatchObject({ statusCode: 422, error: { code: "OWNER_NOT_ELIGIBLE" } });
    expect(errorOf(await create(bridge, { ownerId: "00000000-0000-4000-8000-0000000000fe" }))).toMatchObject({ statusCode: 422, error: { code: "OWNER_NOT_ELIGIBLE" } });
  });

  it("rejects non-ready and foreign-project sources and inactive owners", async () => {
    const invalidFixtures = createFixtures();
    const source = invalidFixtures.documentsByProject.get(projectId)!.find((d) => d.sourceRevisionId === ready.sourceRevisionId)!;
    source.state = "REJECTED";
    expect(errorOf(await create(make({ fixtures: invalidFixtures })))).toMatchObject({
      statusCode: 409, error: { code: "SOURCE_NOT_READY", details: { state: "REJECTED" } },
    });
    source.state = "READY";
    const owner = invalidFixtures.membersByProject.get(projectId)!.find((m) => m.member.userId === ownerId)!;
    owner.member.active = false;
    expect(errorOf(await create(make({ fixtures: invalidFixtures })))).toMatchObject({
      statusCode: 422, error: { code: "OWNER_NOT_ELIGIBLE", fieldErrors: [{ path: "/ownerId" }] },
    });
    const foreignProjectId = fixtures.projects[1]!.project.id;
    const foreignSource = fixtures.documentsByProject.get(foreignProjectId)![0]!;
    expect(errorOf(await create(make(), { sourceRevisionId: foreignSource.sourceRevisionId }))).toMatchObject({
      statusCode: 422, error: { code: "SOURCE_NOT_FOUND", fieldErrors: [{ path: "/sourceRevisionId" }] },
    });
  });

  it.each([null, undefined, [], "invalid"])("returns a validation frame for a malformed create body: %j", async (invalidBody) => {
    const bridge = make();
    // Exercise malformed runtime input that the typed renderer API cannot express.
    const frame = await Reflect.apply(bridge.shared.createReference, undefined, [{ path: { projectId }, body: invalidBody }]);
    expect(errorOf(frame)).toMatchObject({ statusCode: 422, error: { code: "VALIDATION_FAILED" } });
    expect(await list(bridge)).toHaveLength(fixtures.referencesByProject.get(projectId)!.length);
  });

  it("approves a same-code pair, superseding the old row, and rejects to draft", async () => {
    const bridge = make();
    const items = await list(bridge);
    const row = items.find((r) => r.state === "IN_REVIEW" && r.ownerId !== MOCK_USER_ID && items.some((a) => a.state === "APPROVED_ACTIVE" && a.code === r.code))!;
    const old = items.find((r) => r.state === "APPROVED_ACTIVE" && r.code === row.code)!;
    const frame = await decide(bridge, row);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, statusCode: 201, result: { resourceId: row.id, decision: "APPROVE", actorId: MOCK_USER_ID } });
    const after = await list(bridge);
    expect(after.find((r) => r.id === row.id)).toMatchObject({ state: "APPROVED_ACTIVE", revision: row.revision + 1 });
    expect(after.find((r) => r.id === row.id)!.etag).not.toBe(row.etag);
    expect(after.find((r) => r.id === old.id)).toMatchObject({ state: "SUPERSEDED", revision: old.revision + 1 });
    expect(after.find((r) => r.id === old.id)!.etag).not.toBe(old.etag);

    const other = make();
    const reject = await decide(other, row, "REJECT");
    expect(reject).toMatchObject({ ok: true, result: { decision: "REJECT" } });
    expect((await list(other)).find((r) => r.id === row.id)!.state).toBe("DRAFT");
  });

  it.each(["PROCESSING", "REJECTED", null] as const)("refuses approval without a READY source (%s), preserving both references", async (state) => {
    const data = createFixtures();
    const row = data.referencesByProject.get(projectId)!.find((r) => r.state === "IN_REVIEW")!;
    const document = data.documentsByProject.get(projectId)!.find((d) => d.sourceRevisionId === row.sourceRevisionId)!;
    if (state === null) row.sourceRevisionId = "00000000-0000-4000-8000-0000000000ff";
    else document.state = state;
    const bridge = make({ fixtures: data });
    const before = await list(bridge);
    expect(errorOf(await decide(bridge, row))).toMatchObject({
      statusCode: 409, error: { code: "SOURCE_NOT_READY", details: { state } },
    });
    expect(await list(bridge)).toEqual(before);
    // Rejecting an unusable source remains possible.
    expect(await decide(bridge, row, "REJECT")).toMatchObject({ ok: true, statusCode: 201 });
    expect((await list(bridge)).find((r) => r.id === row.id)!.state).toBe("DRAFT");
  });

  it("approves the pinned READY source after its document receives a newer revision", async () => {
    const bridge = make();
    const row = (await list(bridge)).find((r) => r.state === "IN_REVIEW")!;
    const document = await bridge.shared.getDocument({ path: { projectId, documentId: ready.id } });
    if (!document.ok || !document.etag) throw new Error("missing document");
    const upload = await bridge.shared.finalizeUpload({
      path: { projectId, uploadId: "00000000-0000-4000-8000-0000000000ff" },
      body: { sha256: "0".repeat(64), sizeBytes: 1024 },
    });
    if (!upload.ok) throw new Error("upload failed");
    expect(await bridge.shared.createDocumentRevision({
      path: { projectId },
      header: { "If-Match": document.etag },
      body: { documentId: ready.id, assetId: upload.result.assetId, revisionLabel: "new", ownerId },
    })).toMatchObject({ ok: true, statusCode: 201 });
    expect(await decide(bridge, row)).toMatchObject({
      ok: true, statusCode: 201, result: { revisionId: row.sourceRevisionId },
    });
  });

  it("enforces dual control for the owner and the creator", async () => {
    const bridge = make();
    // A fixture has no creator, so this proves the owner check independently.
    const ownedFixtures = createFixtures();
    const own = ownedFixtures.referencesByProject.get(projectId)!.find((r) => r.state === "IN_REVIEW")!;
    own.ownerId = MOCK_USER_ID;
    expect(errorOf(await decide(make({ fixtures: ownedFixtures }), own))).toMatchObject({
      statusCode: 403, error: { code: "FORBIDDEN", details: { reason: "DUAL_CONTROL" } },
    });
    const created = await create(bridge);
    if (!created.ok) throw new Error("create failed");
    expect(errorOf(await decide(bridge, created.result))).toMatchObject({ statusCode: 403, error: { code: "FORBIDDEN", details: { reason: "DUAL_CONTROL" } } });
    const mine = await create(bridge, { code: "MINE", ownerId: MOCK_USER_ID });
    if (!mine.ok) throw new Error("create failed");
    expect(errorOf(await decide(bridge, mine.result))).toMatchObject({ statusCode: 403, error: { details: { reason: "DUAL_CONTROL" } } });
  });

  it("guards approve with If-Match, state and revision", async () => {
    const bridge = make();
    const items = await list(bridge);
    const row = items.find((r) => r.state === "IN_REVIEW" && r.ownerId !== MOCK_USER_ID)!;
    // Deliberately omit a required header to exercise runtime validation.
    const missingMatch = await Reflect.apply(bridge.shared.approveReference, undefined, [{
      path: { projectId, referenceId: row.id }, header: {},
      body: { decision: "APPROVE", revisionId: row.sourceRevisionId, note: "ok" },
    }]);
    expect(errorOf(missingMatch)).toMatchObject({ statusCode: 428, error: { code: "PRECONDITION_REQUIRED" } });
    expect(errorOf(await decide(bridge, row, "APPROVE", { ifMatch: 'W/"stale"' }))).toMatchObject({ statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
    expect(errorOf(await decide(bridge, row, "APPROVE", { revisionId: "00000000-0000-4000-8000-0000000000ff" }))).toMatchObject({
      statusCode: 409,
      error: { code: "REFERENCE_REVISION_MISMATCH" },
    });
    const draft = items.find((r) => r.state === "DRAFT" && r.ownerId !== MOCK_USER_ID)!;
    expect(errorOf(await decide(bridge, draft))).toMatchObject({ statusCode: 409, error: { code: "REFERENCE_STATE_INVALID", details: { state: "DRAFT" } } });
    await decide(bridge, row);
    expect(errorOf(await decide(bridge, row))).toMatchObject({ statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
  });

  it("archives open and active rows only, and guards with If-Match", async () => {
    const bridge = make();
    const items = await list(bridge);
    const byState = (state: string) => items.find((r) => r.state === state)!;
    // Deliberately omit a required header to exercise runtime validation.
    const missingMatch = await Reflect.apply(bridge.shared.archiveReference, undefined, [{
      path: { projectId, referenceId: byState("DRAFT").id }, header: {}, body: { reason: "x" },
    }]);
    expect(errorOf(missingMatch)).toMatchObject({ statusCode: 428 });
    expect(errorOf(await archive(bridge, byState("DRAFT"), "x", 'W/"stale"'))).toMatchObject({ statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
    expect(errorOf(await archive(bridge, byState("DRAFT"), ""))).toMatchObject({ statusCode: 422, error: { code: "VALIDATION_FAILED" } });
    expect(errorOf(await archive(bridge, byState("DRAFT"), "x".repeat(2001)))).toMatchObject({ statusCode: 422 });
    for (const state of ["DRAFT", "IN_REVIEW", "APPROVED_ACTIVE"]) {
      const row = byState(state);
      const frame = await archive(bridge, row);
      expectValid(frame);
      expect(frame).toMatchObject({ ok: true, statusCode: 200, result: { state: "ARCHIVED", revision: row.revision + 1 } });
      expect(errorOf(await archive(bridge, row))).toMatchObject({ statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
    }
    const after = await list(bridge);
    for (const state of ["SUPERSEDED", "ARCHIVED"]) {
      const row = after.find((r) => r.state === state)!;
      expect(errorOf(await archive(bridge, row))).toMatchObject({ statusCode: 409, error: { code: "REFERENCE_STATE_INVALID", details: { state } } });
    }
  });

  it("replays by intentId and conflicts on a different body", async () => {
    const bridge = make();
    const first = await create(bridge, {}, "intent-1");
    const replay = await create(bridge, {}, "intent-1");
    expect(replay).toEqual(first);
    expect((await list(bridge)).filter((r) => r.code === "NEW-REF")).toHaveLength(1);
    expect(errorOf(await create(bridge, { title: "Khác" }, "intent-1"))).toMatchObject({ statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
  });

  it("replays approve and archive without another revision bump and conflicts on changed body or ETag", async () => {
    const bridge = make();
    const row = (await list(bridge)).find((r) => r.state === "IN_REVIEW")!;
    const approved = await decide(bridge, row, "APPROVE", {}, "approve-intent");
    expect(approved).toMatchObject({ ok: true, statusCode: 201 });
    expect(await decide(bridge, row, "APPROVE", {}, "approve-intent")).toEqual(approved);
    const active = (await list(bridge)).find((r) => r.id === row.id)!;
    expect(active.revision).toBe(row.revision + 1);
    expect(errorOf(await decide(bridge, row, "REJECT", {}, "approve-intent"))).toMatchObject({
      statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" },
    });
    expect(errorOf(await decide(bridge, active, "APPROVE", {}, "approve-intent"))).toMatchObject({
      statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" },
    });

    const archived = await archive(bridge, active, "done", active.etag, "archive-intent");
    expect(archived).toMatchObject({ ok: true, statusCode: 200 });
    expect(await archive(bridge, active, "done", active.etag, "archive-intent")).toEqual(archived);
    const final = (await list(bridge)).find((r) => r.id === row.id)!;
    expect(final.revision).toBe(active.revision + 1);
    expect(errorOf(await archive(bridge, active, "changed", active.etag, "archive-intent"))).toMatchObject({
      statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" },
    });
    expect(errorOf(await archive(bridge, final, "done", final.etag, "archive-intent"))).toMatchObject({
      statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" },
    });
  });

  it("refuses all three writes on an archived project", async () => {
    const bridge = make();
    const items = await list(bridge);
    const row = items.find((r) => r.state === "IN_REVIEW" && r.ownerId !== MOCK_USER_ID)!;
    const project = await bridge.shared.getProject({ path: { projectId } });
    if (!project.ok) throw new Error("no project");
    const archived = await bridge.shared.archiveProject({ path: { projectId }, header: { "If-Match": project.etag! }, body: { reason: "done" } });
    expect(archived).toMatchObject({ ok: true });
    for (const frame of [await create(bridge), await decide(bridge, row), await archive(bridge, row)]) {
      expect(errorOf(frame)).toMatchObject({ statusCode: 409, error: { code: "PROJECT_ARCHIVED" } });
    }
  });
});

describe("mock scan jobs and document pages", () => {
  const fixtures = createFixtures();
  const projectId = [...fixtures.documentsByProject.keys()][0]!;
  const docs = fixtures.documentsByProject.get(projectId)!;
  const ownerId = MOCK_USER_ID;

  const upload = async (bridge: ReturnType<typeof make>) => {
    const frame = await bridge.shared.finalizeUpload(
      { path: { projectId, uploadId: "00000000-0000-4000-8000-0000000000ff" }, body: { sha256: "0".repeat(64), sizeBytes: 1024 } },
      { intentId: "up-1" },
    );
    if (!frame.ok) throw new Error("upload failed");
    return frame.result;
  };
  const poll = async (bridge: ReturnType<typeof make>, jobId: string) => {
    const frame = await bridge.shared.getJob({ path: { projectId, jobId } });
    expectValid(frame);
    if (!frame.ok) throw new Error("getJob failed");
    return frame;
  };
  const cancel = (bridge: ReturnType<typeof make>, jobId: string, ifMatch?: string, intentId = "c-1") =>
    bridge.shared.cancelJob(
      { path: { projectId, jobId }, header: { ...(ifMatch !== undefined ? { "If-Match": ifMatch } : {}) } as { "Idempotency-Key": string; "If-Match": string }, body: { reason: "test" } },
      { intentId },
    );
  const create = (bridge: ReturnType<typeof make>, sourceRevisionId: string) =>
    bridge.shared.createDocument({ path: { projectId }, body: { code: "NEW-1", name: "n", kind: "PDF", sourceRevisionId, calcRunId: null, ownerId } });

  it("keeps a scan job RUNNING for the configured polls, then SUCCEEDED with revised etags", async () => {
    const bridge = make({ scanPolls: 2 });
    const { jobId } = await upload(bridge);
    const first = await poll(bridge, jobId);
    expect(first.result.state).toBe("RUNNING");
    expect(first.etag).toBeTruthy();
    expect((await poll(bridge, jobId)).result.state).toBe("RUNNING");
    const done = await poll(bridge, jobId);
    expect(done.result.state).toBe("SUCCEEDED");
    expect(done.etag).not.toBe(first.etag);
    expect((await poll(bridge, "00000000-0000-4000-8000-0000000000aa")).result.state).toBe("SUCCEEDED");
  });

  it("ends a scan job FAILED and rejects its source when scanFails is set at finalize", async () => {
    let fails = true;
    const bridge = make({ scanPolls: 2, scanFails: () => fails });
    const { jobId, sourceRevisionId, assetId } = await upload(bridge);
    fails = false;
    const first = await poll(bridge, jobId);
    expect(first.result.state).toBe("RUNNING");
    expect((await poll(bridge, jobId)).result.state).toBe("RUNNING");
    const failed = await poll(bridge, jobId);
    expect(failed.result.state).toBe("FAILED");
    expect(failed.result.error).toMatchObject({ code: "JOB_RETRY_EXHAUSTED", retryable: false });
    expect(failed.etag).not.toBe(first.etag);
    const again = await poll(bridge, jobId);
    expect(again.result.state).toBe("FAILED");
    expect(again.etag).toBe(failed.etag);
    expect(await create(bridge, sourceRevisionId)).toMatchObject({ ok: false, statusCode: 409, error: { code: "SOURCE_NOT_READY" } });
    const target = docs.find((d) => d.state === "READY")!;
    const document = await bridge.shared.getDocument({ path: { projectId, documentId: target.id } });
    if (!document.ok || !document.etag) throw new Error("missing document");
    expect(await bridge.shared.createDocumentRevision(
      { path: { projectId }, header: { "If-Match": document.etag }, body: { documentId: target.id, assetId, revisionLabel: "failed", ownerId } },
      { intentId: "rev-f" },
    )).toMatchObject({ ok: false, statusCode: 409, error: { code: "SOURCE_NOT_READY" } });
    expect(await cancel(bridge, jobId, failed.etag, "c-f")).toMatchObject({ ok: false, statusCode: 409, error: { code: "JOB_ALREADY_TERMINAL" } });
  });

  it("defaults to three RUNNING polls", async () => {
    const bridge = make();
    const { jobId } = await upload(bridge);
    for (let i = 0; i < 3; i += 1) expect((await poll(bridge, jobId)).result.state).toBe("RUNNING");
    expect((await poll(bridge, jobId)).result.state).toBe("SUCCEEDED");
  });

  it("cancels a running job, rejects its source and replays by intent", async () => {
    const bridge = make();
    const { jobId, sourceRevisionId } = await upload(bridge);
    const running = await poll(bridge, jobId);
    const frame = await cancel(bridge, jobId, running.etag);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, statusCode: 202, result: { jobId, state: "CANCELLED" } });
    if (!frame.ok) throw new Error("cancel failed");
    expect(frame.etag).toBeTruthy();
    expect(frame.etag).not.toBe(running.etag);
    const after = await poll(bridge, jobId);
    expect(after.result.state).toBe("CANCELLED");
    expect(after.etag).toBe(frame.etag);
    expect(await cancel(bridge, jobId, running.etag)).toEqual(frame);
    expect(await create(bridge, sourceRevisionId)).toMatchObject({ ok: false, statusCode: 409, error: { code: "SOURCE_NOT_READY" } });
  });

  it("rejects a new document revision from a cancelled upload's asset", async () => {
    const bridge = make();
    const { jobId, assetId } = await upload(bridge);
    const running = await poll(bridge, jobId);
    expect(await cancel(bridge, jobId, running.etag)).toMatchObject({ ok: true, statusCode: 202 });
    const target = docs.find((d) => d.state === "READY")!;
    const document = await bridge.shared.getDocument({ path: { projectId, documentId: target.id } });
    if (!document.ok || !document.etag) throw new Error("missing document");
    expect(await bridge.shared.createDocumentRevision(
      { path: { projectId }, header: { "If-Match": document.etag }, body: { documentId: target.id, assetId, revisionLabel: "cancelled", ownerId } },
      { intentId: "rev-1" },
    )).toMatchObject({ ok: false, statusCode: 409, error: { code: "SOURCE_NOT_READY" } });
  });

  it("guards cancel with If-Match, staleness and terminal state", async () => {
    const bridge = make();
    const { jobId } = await upload(bridge);
    const running = await poll(bridge, jobId);
    expect(await cancel(bridge, jobId, undefined, "c-a")).toMatchObject({ ok: false, statusCode: 428 });
    await poll(bridge, jobId);
    await poll(bridge, jobId);
    await poll(bridge, jobId);
    const done = await poll(bridge, jobId);
    expect(done.result.state).toBe("SUCCEEDED");
    expect(await cancel(bridge, jobId, running.etag, "c-b")).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
    expect(await cancel(bridge, jobId, done.etag, "c-c")).toMatchObject({
      ok: false,
      statusCode: 409,
      error: { code: "JOB_ALREADY_TERMINAL", details: { job: { state: "SUCCEEDED" } } },
    });
    expect(await cancel(bridge, "00000000-0000-4000-8000-0000000000aa", "x", "c-d")).toMatchObject({ ok: false, statusCode: 404 });
  });

  const pages = (bridge: ReturnType<typeof make>, revisionId: string) =>
    bridge.shared.getDocumentPages({ path: { projectId, revisionId } });

  it("serves page manifests by document kind", async () => {
    const bridge = make();
    const large = docs[0]!;
    const largeFrame = await pages(bridge, large.currentRevisionId);
    expectValid(largeFrame);
    expect(largeFrame.ok && largeFrame.result.pages.length).toBeGreaterThan(200);
    expect(largeFrame.ok && largeFrame.result.documentRevisionId).toBe(large.currentRevisionId);

    const pdf = docs.find((d) => d !== large && d.state === "READY" && d.kind !== "DRAWING")!;
    const pdfFrame = await pages(bridge, pdf.currentRevisionId);
    expectValid(pdfFrame);
    if (!pdfFrame.ok) throw new Error("pages failed");
    expect(pdfFrame.result.pages.some((p) => p.state === "NOT_EVALUATED")).toBe(true);
    expect(pdfFrame.result.pages.some((p) => p.rotation === 90)).toBe(true);

    const drawing = docs.find((d) => d.state === "READY" && d.kind === "DRAWING")!;
    const drawingFrame = await pages(bridge, drawing.currentRevisionId);
    expectValid(drawingFrame);
    expect(drawingFrame.ok && drawingFrame.result.pages).toEqual([]);
  });

  it("reports non-ready and unknown revisions", async () => {
    const bridge = make();
    const pending = docs.find((d) => d.state !== "READY")!;
    expect(await pages(bridge, pending.currentRevisionId)).toMatchObject({ ok: false, statusCode: 409, error: { code: "SOURCE_NOT_READY" } });
    expect(await pages(bridge, "00000000-0000-4000-8000-0000000000aa")).toMatchObject({ ok: false, statusCode: 404 });
  });
});

describe("viewpoint upload, create and image", () => {
  const projectId = [...createFixtures().issuesByProject.keys()][0]!;
  const otherProjectId = [...createFixtures().issuesByProject.keys()][1]!;
  const BINDING = "00000000-0000-4000-8000-0000000000b1";
  const context = { bindingId: BINDING, sessionId: "00000000-0000-4000-8000-0000000000b2", documentKey: "mau.rvt", epoch: 3, revitBuild: "2025" };

  const must = <T extends { ok: boolean }>(frame: T): Extract<T, { ok: true }> => {
    expectValid(frame);
    if (!frame.ok) throw new Error(`unexpected error frame ${JSON.stringify(frame)}`);
    return frame as Extract<T, { ok: true }>;
  };
  const errorOf = (frame: BridgeResponse<BridgeMethod>) => {
    expectValid(frame);
    if (frame.ok) throw new Error("expected an error frame");
    return frame;
  };

  const capture = async (bridge: ReturnType<typeof make>, intentId = "cap-1") =>
    must(await bridge.local.captureViewpoint({
      path: { projectId },
      body: {
        expectedContext: context,
        viewUniqueId: "view-1",
        scope: { kind: "ACTIVE_VIEW", elementRefs: ["e-1"], includeLinks: false, scopeHash: "h" },
      },
    }, { intentId })).result;

  const evidence = async (bridge: ReturnType<typeof make>) => {
    const local = await capture(bridge);
    const up = must(await bridge.assets.uploadViewpointImage({ projectId, viewpointId: local.id })).result;
    const asset = must(await bridge.shared.finalizeUpload({ path: { projectId, uploadId: up.uploadId }, body: { sha256: up.sha256, sizeBytes: up.sizeBytes } }, { intentId: "fin-1" }));
    return { local, up, asset: asset.result };
  };
  type ViewpointBody = Parameters<ReturnType<typeof make>["shared"]["createViewpoint"]>[0]["body"];
  type IssueBody = Parameters<ReturnType<typeof make>["shared"]["createIssue"]>[0]["body"];
  const create = (bridge: ReturnType<typeof make>, body: Pick<ViewpointBody, "imageRevisionId" | "imageSha256"> & Partial<ViewpointBody>, intentId = "vp-1") =>
    bridge.shared.createViewpoint({
      path: { projectId },
      body: { capturedAt: "2026-11-07T00:00:00Z", sourceKind: "REVIT_CAPTURE", target: { context, viewUniqueId: "view-1", elementUniqueIds: ["e-1"] }, ...body },
    }, { intentId });
  const issueBody = (extra: Partial<IssueBody>) => ({
    path: { projectId },
    header: {},
    body: { title: "T", description: "d", severity: "LOW" as const, assigneeId: MOCK_USER_ID, source: { kind: "GENERAL" as const }, ...extra },
  });

  it("runs upload -> finalize -> createViewpoint -> createIssue and loads the image on the second call", async () => {
    const bridge = make();
    const { local, up, asset } = await evidence(bridge);
    expect(up).toMatchObject({ sha256: local.imageSha256 });
    expect(asset.state).toBe("QUARANTINED");
    const vp = must(await create(bridge, { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256 }));
    expect(vp.statusCode).toBe(201);
    const issue = must(await bridge.shared.createIssue(issueBody({ source: { kind: "MODEL", bindingId: BINDING }, viewpointId: vp.result.id }), { intentId: "iss-1" }));
    expect(issue.result).toMatchObject({ viewpointId: vp.result.id, source: { kind: "MODEL", bindingId: BINDING } });
    expect(must(await bridge.shared.getIssue({ path: { projectId, issueId: issue.result.id } })).result.viewpointId).toBe(vp.result.id);
    expect(must(await bridge.shared.listIssues({ path: { projectId }, query: { limit: 1 } })).result.items[0]).toMatchObject({ viewpointId: vp.result.id });
    expect(must(await bridge.shared.getViewpoint({ path: { projectId, viewpointId: vp.result.id } })).result).toEqual(vp.result);
    // Dev aid: the first image call is SOURCE_NOT_READY, the second succeeds.
    expect(errorOf(await bridge.assets.getViewpointImage({ projectId, viewpointId: vp.result.id }))).toMatchObject({ error: { code: "SOURCE_NOT_READY" } });
    expect(must(await bridge.assets.getViewpointImage({ projectId, viewpointId: vp.result.id })).result).toMatchObject({ viewpointId: vp.result.id, mediaType: "image/png" });
  });

  it("answers an unknown capture id with NOT_FOUND", async () => {
    const bridge = make();
    await capture(bridge);
    expect(errorOf(await bridge.assets.uploadViewpointImage({ projectId, viewpointId: "00000000-0000-4000-8000-0000000000ee" }))).toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
  });

  it("returns the same viewpoint for the same intentId and 404 for unknown ones", async () => {
    const bridge = make();
    const { up, asset } = await evidence(bridge);
    const body = { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256 };
    expect(await create(bridge, body)).toEqual(await create(bridge, body));
    expect(errorOf(await create(bridge, { ...body, capturedAt: "2026-11-08T00:00:00Z" })))
      .toMatchObject({ statusCode: 409, error: { code: "IDEMPOTENCY_CONFLICT" } });
    const missing = "00000000-0000-4000-8000-0000000000ee";
    expect(errorOf(await bridge.shared.getViewpoint({ path: { projectId, viewpointId: missing } }))).toMatchObject({ statusCode: 404 });
  });

  it("mirrors the backend codes for createViewpoint", async () => {
    const bridge = make();
    const { up, asset } = await evidence(bridge);
    const good = { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256 };
    expect(errorOf(await create(bridge, { ...good, imageRevisionId: "00000000-0000-4000-8000-0000000000ee" }, "a"))).toMatchObject({ statusCode: 422, error: { code: "VIEWPOINT_IMAGE_INVALID" } });
    expect(errorOf(await create(bridge, { ...good, imageSha256: "1".repeat(64) }, "b"))).toMatchObject({ statusCode: 422, error: { code: "VIEWPOINT_IMAGE_INVALID" } });
    const unknownBinding = { target: { context: { ...context, bindingId: "00000000-0000-4000-8000-0000000000ee" }, viewUniqueId: "v", elementUniqueIds: [] } };
    expect(errorOf(await create(bridge, { ...good, ...unknownBinding }, "c"))).toMatchObject({ statusCode: 422, error: { code: "VIEWPOINT_BINDING_INVALID" } });
    expect(errorOf(await bridge.shared.createViewpoint({
      path: { projectId: otherProjectId },
      body: { ...good, capturedAt: "2026-11-07T00:00:00Z", sourceKind: "REVIT_CAPTURE", target: { context, viewUniqueId: "view-1", elementUniqueIds: [] } },
    }, { intentId: "foreign-revision" }))).toMatchObject({ statusCode: 422, error: { code: "VIEWPOINT_IMAGE_INVALID" } });
  });

  it("rejects a REJECTED image revision", async () => {
    const bridge = make({ rejectUploads: () => true });
    const local = await capture(bridge);
    const up = must(await bridge.assets.uploadViewpointImage({ projectId, viewpointId: local.id })).result;
    const asset = must(await bridge.shared.finalizeUpload({ path: { projectId, uploadId: up.uploadId }, body: { sha256: up.sha256, sizeBytes: up.sizeBytes } })).result;
    expect(asset.state).toBe("REJECTED");
    expect(errorOf(await create(bridge, { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256 }))).toMatchObject({ error: { code: "VIEWPOINT_IMAGE_INVALID" } });
  });

  describe("desktop.focusServerViewpoint", () => {
    const focus = (bridge: ReturnType<typeof make>, viewpointId: string, expectedContext = context, pid = projectId) =>
      bridge.desktop.focusServerViewpoint({ projectId: pid, viewpointId, expectedContext });
    const stored = async (bridge: ReturnType<typeof make>) => {
      const { up, asset } = await evidence(bridge);
      return must(await create(bridge, { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256 })).result;
    };

    it("applies a stored viewpoint with the stored view, elements and the model-changed warning", async () => {
      const bridge = make();
      const vp = await stored(bridge);
      const frame = must(await focus(bridge, vp.id));
      expect(frame.result).toMatchObject({
        state: "APPLIED",
        actualViewUniqueId: "view-1",
        selectedUniqueIds: ["e-1"],
        warnings: ["MODEL_CHANGED_SINCE_CAPTURE"],
      });
      expect(validate("focus-result", frame.result)).toEqual({ ok: true });
    });

    it("answers an unknown or foreign-project viewpoint with NOT_FOUND", async () => {
      const bridge = make();
      const vp = await stored(bridge);
      expect(errorOf(await focus(bridge, "00000000-0000-4000-8000-0000000000ee"))).toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
      expect(errorOf(await focus(bridge, vp.id, context, otherProjectId))).toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
    });

    it("answers another binding with CONTEXT_MISMATCH", async () => {
      const bridge = make();
      const vp = await stored(bridge);
      const other = { ...context, bindingId: "00000000-0000-4000-8000-0000000000ee" };
      expect(errorOf(await focus(bridge, vp.id, other))).toMatchObject({ statusCode: 409, error: { code: "CONTEXT_MISMATCH" } });
    });

    it("rejects an invalid payload with INVALID_REQUEST", async () => {
      const bridge = make();
      const bad = await bridge.desktop.focusServerViewpoint({ projectId: "nope", viewpointId: "x" } as never);
      expect(errorOf(bad)).toMatchObject({ statusCode: 400, error: { code: "INVALID_REQUEST" } });
    });

    it("is advertised only when signed in", async () => {
      const methods = async (signedOut: boolean) => {
        const boot = must(await make({ signedOut }).desktop.bootstrap({}));
        return boot.result.enabledMethods.includes("desktop.focusServerViewpoint");
      };
      expect(await methods(false)).toBe(true);
      expect(await methods(true)).toBe(false);
    });
  });

  it("mirrors the backend 422s for createIssue sources", async () => {
    const bridge = make();
    const { up, asset } = await evidence(bridge);
    const vp = must(await create(bridge, { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256 })).result;
    const model = { kind: "MODEL" as const, bindingId: BINDING };
    const paths = async (extra: Partial<IssueBody>) => {
      const frame = errorOf(await bridge.shared.createIssue(issueBody(extra)));
      expect(frame).toMatchObject({ statusCode: 422, error: { code: "ISSUE_SOURCE_UNAVAILABLE" } });
      return frame.error.fieldErrors?.map((f) => f.path);
    };
    expect(await paths({ source: model })).toEqual(["/body/viewpointId"]);
    expect(await paths({ source: { ...model, snapshotId: vp.id }, viewpointId: vp.id })).toEqual(["/body/source/snapshotId"]);
    expect(await paths({ source: { kind: "MODEL", bindingId: "00000000-0000-4000-8000-0000000000ee" }, viewpointId: vp.id })).toEqual(["/body/source/bindingId"]);
    expect(await paths({ source: model, viewpointId: "00000000-0000-4000-8000-0000000000ee" })).toEqual(["/body/viewpointId"]);
    expect(await paths({ source: { kind: "DOCUMENT" } })).toEqual(["/body/source/kind"]);
    expect(await paths({ source: { kind: "GENERAL" }, findingId: vp.id })).toEqual(["/body/findingId"]);
    // Another project's viewpoint is not usable.
    const other = errorOf(await bridge.shared.createIssue({ ...issueBody({ source: { kind: "GENERAL" }, viewpointId: vp.id }), path: { projectId: otherProjectId } }));
    expect(other).toMatchObject({ error: { code: "ISSUE_SOURCE_UNAVAILABLE" } });
    // A GENERAL issue may carry a checked viewpointId.
    expect(must(await bridge.shared.createIssue(issueBody({ source: { kind: "GENERAL" }, viewpointId: vp.id }))).result).toMatchObject({ viewpointId: vp.id });
  });

  it("serves local.getViewpointImage for a captured id and NOT_FOUND otherwise", async () => {
    const bridge = make();
    expect(must(await bridge.desktop.bootstrap({})).result.enabledMethods).toContain("local.getViewpointImage");
    const local = await capture(bridge);
    const image = must(await bridge.local.getViewpointImage({ path: { projectId, viewpointId: local.id } })).result;
    expect(image).toMatchObject({ viewpointId: local.id, mediaType: "image/png", sha256: local.imageSha256 });
    expect(image.imageUrl).toMatch(/^app:\/\/mach-bim\/__viewpoint-image\//);
    expect(errorOf(await bridge.local.getViewpointImage({ path: { projectId, viewpointId: "00000000-0000-4000-8000-0000000000ee" } }))).toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
  });

  it("reports a real SHA-256 and size of a PNG consistently across every method", async () => {
    const bridge = make();
    const { local, up, asset } = await evidence(bridge);
    // Independently computed SHA-256 (sha256sum) of the bundled 70-byte PNG.
    expect(local.imageSha256).toBe("b26679c9006f519b516401e0a0d2351bac2d3377ca99d83ad56135e1c4f9970d");
    expect(up.sha256).toBe(local.imageSha256);
    expect(asset.sha256).toBe(local.imageSha256);
    const vp = must(await create(bridge, { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256 })).result;
    const loc = must(await bridge.local.getViewpointImage({ path: { projectId, viewpointId: local.id } })).result;
    await bridge.assets.getViewpointImage({ projectId, viewpointId: vp.id });
    const remote = must(await bridge.assets.getViewpointImage({ projectId, viewpointId: vp.id })).result;
    expect(remote.sha256).toBe(up.sha256);
    expect(remote.byteLength).toBe(up.sizeBytes);
    expect(loc).toMatchObject({ sha256: up.sha256, byteLength: up.sizeBytes });
    expect(up.sizeBytes).toBe(70);
  });

  it("refuses a finalize under another project and a tampered hash or size", async () => {
    const bridge = make();
    const local = await capture(bridge);
    const up = must(await bridge.assets.uploadViewpointImage({ projectId, viewpointId: local.id })).result;
    expect(errorOf(await bridge.shared.finalizeUpload({ path: { projectId: otherProjectId, uploadId: up.uploadId }, body: { sha256: up.sha256, sizeBytes: up.sizeBytes } }, { intentId: "f1" })))
      .toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
    expect(errorOf(await bridge.shared.finalizeUpload({ path: { projectId, uploadId: up.uploadId }, body: { sha256: "1".repeat(64), sizeBytes: up.sizeBytes } }, { intentId: "f2" })))
      .toMatchObject({ statusCode: 409, error: { code: "UPLOAD_CHECKSUM_MISMATCH" } });
    const local2 = await capture(bridge, "cap-2");
    const up2 = must(await bridge.assets.uploadViewpointImage({ projectId, viewpointId: local2.id })).result;
    expect(errorOf(await bridge.shared.finalizeUpload({ path: { projectId, uploadId: up2.uploadId }, body: { sha256: up2.sha256, sizeBytes: up2.sizeBytes + 1 } }, { intentId: "f3" })))
      .toMatchObject({ statusCode: 409, error: { code: "UPLOAD_CHECKSUM_MISMATCH" } });
  });

  it("refuses a tampered sha256 at createViewpoint", async () => {
    const bridge = make();
    const { asset } = await evidence(bridge);
    expect(errorOf(await create(bridge, { imageRevisionId: asset.sourceRevisionId, imageSha256: "2".repeat(64) }))).toMatchObject({ statusCode: 422, error: { code: "VIEWPOINT_IMAGE_INVALID" } });
  });

  it("keeps failed uploads terminal and scoped to their recorded project on later finalize attempts", async () => {
    const bridge = make();
    const local = await capture(bridge);
    const up = must(await bridge.assets.uploadViewpointImage({ projectId, viewpointId: local.id })).result;
    const payload = { path: { projectId, uploadId: up.uploadId }, body: { sha256: up.sha256, sizeBytes: up.sizeBytes } };
    expect(errorOf(await bridge.shared.finalizeUpload({ ...payload, body: { ...payload.body, sha256: "1".repeat(64) } }, { intentId: "bad" })))
      .toMatchObject({ statusCode: 409, error: { code: "UPLOAD_CHECKSUM_MISMATCH" } });
    expect(errorOf(await bridge.shared.finalizeUpload(payload, { intentId: "retry" })))
      .toMatchObject({ statusCode: 409, error: { code: "UPLOAD_FAILED" } });
    expect(errorOf(await bridge.shared.finalizeUpload({ ...payload, path: { ...payload.path, projectId: otherProjectId } }, { intentId: "foreign" })))
      .toMatchObject({ statusCode: 404, error: { code: "NOT_FOUND" } });
  });

  it("replays a finalized upload only for the same intent and refuses a second finalization", async () => {
    const bridge = make();
    const { up, asset } = await evidence(bridge);
    const payload = { path: { projectId, uploadId: up.uploadId }, body: { sha256: up.sha256, sizeBytes: up.sizeBytes } };
    expect(must(await bridge.shared.finalizeUpload(payload, { intentId: "fin-1" })).result).toEqual(asset);
    expect(errorOf(await bridge.shared.finalizeUpload(payload, { intentId: "fin-2" })))
      .toMatchObject({ statusCode: 409, error: { code: "UPLOAD_ALREADY_FINALIZED" } });
  });

  it("drives a CaptureController to its done state", async () => {
    const bridge = make();
    let n = 0;
    const controller = new CaptureController({ api: bridge.local, newIntentId: () => `ci-${++n}` });
    await controller.capture({ projectId, context, activeView: { uniqueId: "view-1", name: "L1" }, includeSelection: false });
    expect(controller.getState()).toMatchObject({ kind: "done" });
  });
});

describe("mock bridge snapshot publish", () => {
  const baseline = JSON.parse(readFileSync(new URL("../../../docs/prd/contracts/examples/ruleset-version.baseline.json", import.meta.url), "utf8")) as unknown;
  const context = { bindingId: "00000000-0000-4000-8000-000000000101", sessionId: "00000000-0000-4000-8000-000000000101", documentKey: "doc-key-0001", epoch: 1, revitBuild: "20250101_1515(x64)" };
  const scope = { kind: "EXPLICIT_IDS" as const, elementRefs: ["a-1", "a-2", "a-3"], includeLinks: false, scopeHash: "0".repeat(64) };
  const fields: [string, ...string[]] = ["builtin:ALL_MODEL_MARK"];

  async function started(bridge: ReturnType<typeof make>) {
    const projectId = (await bridge.shared.listProjects({ query: { limit: 1 } }));
    if (!projectId.ok) throw new Error("no projects");
    const pid = projectId.result.items[0]!.id;
    const frame = await bridge.local.startSnapshot({ path: { projectId: pid }, body: { expectedContext: context, scope, fields } });
    expectValid(frame);
    if (!frame.ok) throw new Error("start failed");
    return { projectId: pid, snapshotId: frame.result.snapshotId };
  }
  const publish = (bridge: ReturnType<typeof make>, projectId: string, snapshotId: string, scopeOverride = scope) =>
    bridge.desktop.publishSnapshot({ projectId, snapshotId, expectedContext: context, scope: scopeOverride, fields });

  it("advertises the new methods", async () => {
    const boot = await make().desktop.bootstrap({});
    if (!boot.ok) throw new Error("bootstrap");
    expect(boot.result.enabledMethods).toEqual(expect.arrayContaining(["desktop.publishSnapshot", "shared.getModelSnapshot", "shared.listRulesetVersions"]));
  });

  it("publishes a completed snapshot as a valid model-snapshot with its element count", async () => {
    const bridge = make();
    const { projectId, snapshotId } = await started(bridge);
    const page = await bridge.local.getSnapshotPage({ path: { projectId, snapshotId } });
    expectValid(page);
    if (!page.ok) throw new Error("page");
    const frame = await publish(bridge, projectId, snapshotId);
    expectValid(frame);
    if (!frame.ok) throw new Error("publish failed");
    expect(validate("model-snapshot", frame.result)).toEqual({ ok: true });
    expect(frame.result).toMatchObject({ state: "COMPLETE", elementCount: page.result.elements.length, pageCount: 1, receivedPages: 1 });
    expect(frame.result.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(frame.result.completedAt).toBeTruthy();
  });

  it("derives the same contentSha256 from the same elements in another mock", async () => {
    const hashes = await Promise.all(
      [make(), make()].map(async (bridge) => {
        const { projectId, snapshotId } = await started(bridge);
        const frame = await publish(bridge, projectId, snapshotId);
        if (!frame.ok) throw new Error("publish failed");
        return frame.result.contentSha256;
      }),
    );
    expect(hashes[0]).toBe(hashes[1]);
  });

  it("returns the same id for a second publish and serves it by getModelSnapshot", async () => {
    const bridge = make();
    const { projectId, snapshotId } = await started(bridge);
    const first = await publish(bridge, projectId, snapshotId);
    const second = await publish(bridge, projectId, snapshotId);
    if (!first.ok || !second.ok) throw new Error("publish failed");
    expect(second.result.id).toBe(first.result.id);
    const got = await bridge.shared.getModelSnapshot({ path: { projectId, snapshotId: first.result.id } });
    expectValid(got);
    expect(got).toMatchObject({ ok: true, result: first.result });
    const unknown = await bridge.shared.getModelSnapshot({ path: { projectId, snapshotId: "00000000-0000-4000-8000-0000000000ff" } });
    expect(unknown).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND" } });
    const foreign = await bridge.shared.getModelSnapshot({ path: { projectId: "00000000-0000-4000-8000-0000000000aa", snapshotId: first.result.id } });
    expect(foreign).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND" } });
  });

  it("rejects unknown snapshots and a wrong scope hash", async () => {
    const bridge = make();
    const { projectId, snapshotId } = await started(bridge);
    expect(await publish(bridge, projectId, "00000000-0000-4000-8000-0000000000ff")).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await publish(bridge, "00000000-0000-4000-8000-0000000000aa", snapshotId)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    const wrong = await publish(bridge, projectId, snapshotId, { ...scope, scopeHash: "1".repeat(64) });
    expectValid(wrong);
    expect(wrong).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
  });

  it.each(["SNAPSHOT_STALE", "VALIDATION_FAILED"] as const)("fails with %s when publishFails says so", async (code) => {
    const bridge = make({ publishFails: () => code });
    const { projectId, snapshotId } = await started(bridge);
    const frame = await publish(bridge, projectId, snapshotId);
    expectValid(frame);
    expect(frame).toMatchObject({ ok: false, error: { code } });
  });

  it("lists the baseline ruleset version from the contract example", async () => {
    const bridge = make();
    const frame = await bridge.shared.listRulesetVersions({ path: { projectId: "00000000-0000-4000-8000-0000000000aa" } });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, result: { items: [baseline], nextCursor: null } });
  });
});

describe("mock bridge check runs", () => {
  const baselineId = "00000000-0000-4000-8000-0000000005a0";
  const context = { bindingId: "00000000-0000-4000-8000-000000000101", sessionId: "00000000-0000-4000-8000-000000000101", documentKey: "doc-key-0001", epoch: 1, revitBuild: "20250101_1515(x64)" };
  const mark: [string, ...string[]] = ["builtin:ALL_MODEL_MARK"];

  async function published(bridge: ReturnType<typeof make>, refs: string[] = ["a-1", "a-2", "a-3"], fields: [string, ...string[]] = mark) {
    const list = await bridge.shared.listProjects({ query: { limit: 1 } });
    if (!list.ok) throw new Error("no projects");
    const projectId = list.result.items[0]!.id;
    const scope = { kind: "EXPLICIT_IDS" as const, elementRefs: refs, includeLinks: false, scopeHash: "0".repeat(64) };
    const started = await bridge.local.startSnapshot({ path: { projectId }, body: { expectedContext: context, scope, fields } });
    if (!started.ok) throw new Error("start failed");
    const pub = await bridge.desktop.publishSnapshot({ projectId, snapshotId: started.result.snapshotId, expectedContext: context, scope, fields });
    if (!pub.ok) throw new Error("publish failed");
    return { projectId, snapshotId: pub.result.id };
  }
  const start = (bridge: ReturnType<typeof make>, projectId: string, snapshotId: string, rulesetVersionId = baselineId, intentId?: string) =>
    bridge.shared.startCheck(
      {
        path: { projectId },
        body: { kind: "MODEL", snapshotId, scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "0".repeat(64) }, rulesetVersionId },
      },
      intentId === undefined ? undefined : { intentId },
    );
  async function run(bridge: ReturnType<typeof make>, projectId: string, snapshotId: string) {
    const frame = await start(bridge, projectId, snapshotId);
    expectValid(frame);
    if (!frame.ok) throw new Error("startCheck failed");
    return frame.result.jobId;
  }
  async function pollUntilTerminal(bridge: ReturnType<typeof make>, projectId: string, jobId: string) {
    for (let n = 1; n <= 20; n++) {
      const job = await bridge.shared.getJob({ path: { projectId, jobId } });
      expectValid(job);
      if (!job.ok) throw new Error("getJob failed");
      if (!["QUEUED", "RUNNING", "CANCEL_REQUESTED"].includes(job.result.state)) return { polls: n, job: job.result };
    }
    throw new Error("never terminal");
  }
  async function allFindings(bridge: ReturnType<typeof make>, projectId: string, runId: string, limit: number, status?: string) {
    const items = [];
    let cursor: string | undefined;
    do {
      const frame = await bridge.shared.listFindings({ path: { projectId, runId }, query: { limit, ...(cursor ? { cursor } : {}), ...(status ? { status } : {}) } });
      expectValid(frame);
      if (!frame.ok) throw new Error("listFindings failed");
      items.push(...frame.result.items);
      cursor = frame.result.nextCursor ?? undefined;
    } while (cursor);
    return items;
  }

  it("advertises the four methods", async () => {
    const boot = await make().desktop.bootstrap({});
    if (!boot.ok) throw new Error("bootstrap");
    expect(boot.result.enabledMethods).toEqual(expect.arrayContaining(["shared.startCheck", "shared.getCheckRun", "shared.listCheckRuns", "shared.listFindings"]));
  });

  it("rejects an unpublished snapshot and an unknown ruleset with 422 field errors", async () => {
    const bridge = make();
    const { projectId, snapshotId } = await published(bridge);
    const unpublished = await start(bridge, projectId, "00000000-0000-4000-8000-0000000000ff");
    expectValid(unpublished);
    expect(unpublished).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/snapshotId" }] } });
    const ruleset = await start(bridge, projectId, snapshotId, "00000000-0000-4000-8000-0000000000fe");
    expectValid(ruleset);
    expect(ruleset).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/rulesetVersionId" }] } });
  });

  it("reaches SUCCEEDED-or-PARTIAL after N polls and serves a valid run", async () => {
    const bridge = make({ scanPolls: 2 });
    const { projectId, snapshotId } = await published(bridge);
    const started = await start(bridge, projectId, snapshotId);
    expect(started).toMatchObject({ ok: true, statusCode: 202, result: { state: "QUEUED" } });
    if (!started.ok) throw new Error("start");
    const runId = started.result.jobId;
    const queued = await bridge.shared.getCheckRun({ path: { projectId, runId } });
    expectValid(queued);
    expect(queued).toMatchObject({ ok: true, result: { id: runId, state: "RUNNING", coverage: null, ruleSummaries: null, findingCount: null } });
    const { polls, job } = await pollUntilTerminal(bridge, projectId, runId);
    expect(polls).toBe(2);
    expect(job.state).toBe("SUCCEEDED");
    const frame = await bridge.shared.getCheckRun({ path: { projectId, runId } });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, result: { state: "SUCCEEDED", snapshotId, findingCount: 3 } });
    expect(await bridge.shared.getCheckRun({ path: { projectId: "00000000-0000-4000-8000-0000000000aa", runId } })).toMatchObject({ ok: false, statusCode: 404 });
  });

  it("is idempotent for a repeated intent", async () => {
    const bridge = make();
    const { projectId, snapshotId } = await published(bridge);
    const first = await start(bridge, projectId, snapshotId, baselineId, "intent-1");
    const body = { path: { projectId }, body: { kind: "MODEL" as const, snapshotId, scope: { kind: "ALL_MODEL" as const, elementRefs: [], includeLinks: false, scopeHash: "0".repeat(64) }, rulesetVersionId: baselineId } };
    const a = await bridge.shared.startCheck(body, { intentId: "intent-2" });
    const b = await bridge.shared.startCheck(body, { intentId: "intent-2" });
    expect(a.ok && b.ok && a.result.jobId === b.result.jobId).toBe(true);
    expect(first.ok && a.ok && first.result.jobId !== a.result.jobId).toBe(true);
  });

  it("returns exactly the evaluator FAIL/NOT_EVALUATED rows with the server's expected strings", async () => {
    const bridge = make({ scanPolls: 0 });
    const { projectId, snapshotId } = await published(bridge, ["a-1", "a-1", "a-2"]);
    const runId = await run(bridge, projectId, snapshotId);
    await pollUntilTerminal(bridge, projectId, runId);
    const findings = await allFindings(bridge, projectId, runId, 100);
    const expected = evaluateRuleset(
      BASELINE_RULESET,
      { snapshotState: "COMPLETE", fields: mark, elements: ["a-1", "a-1", "a-2"].map((id) => ({ uniqueId: id, documentKey: context.documentKey, parameters: [{ parameterIdentity: mark[0], value: `mock ${id}` }] })) },
      { now: () => 0 },
    ).rows.filter((r) => r.status === "FAIL" || r.status === "NOT_EVALUATED");
    expect(findings.map((f) => [f.ruleId, f.elementUniqueId, f.status])).toEqual(expected.map((r) => [r.ruleId, r.uniqueId, r.status]));
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((f) => f.expected === "UNIQUE")).toBe(true);
    expect(findings.find((f) => f.ruleId === "mark-dinh-dang")).toMatchObject({ expected: "PATTERN: [A-Z]{1,4}-\\d{1,4}", actual: "mock a-1", evidenceRevisionIds: [], issueId: null, snapshotId, runId });
    expect(new Set(findings.map((f) => f.id)).size).toBe(findings.length);
  });

  it("pages findings exactly once, filters by status and rejects discipline", async () => {
    const bridge = make({ scanPolls: 0 });
    const { projectId, snapshotId } = await published(bridge, ["a-1", "a-1", "a-2", "a-3"]);
    const runId = await run(bridge, projectId, snapshotId);
    await pollUntilTerminal(bridge, projectId, runId);
    const all = await allFindings(bridge, projectId, runId, 100);
    const paged = await allFindings(bridge, projectId, runId, 2);
    expect(paged.map((f) => f.id)).toEqual(all.map((f) => f.id));
    expect(await allFindings(bridge, projectId, runId, 100, "FAIL")).toHaveLength(all.length);
    expect(await allFindings(bridge, projectId, runId, 100, "NOT_EVALUATED")).toHaveLength(0);
    const bad = await bridge.shared.listFindings({ path: { projectId, runId }, query: { discipline: "ARCH" } });
    expectValid(bad);
    expect(bad).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/query/discipline" }] } });
    const badCursor = await bridge.shared.listFindings({ path: { projectId, runId }, query: { cursor: "nope" } });
    expect(badCursor).toMatchObject({ ok: false, statusCode: 422 });
  });

  it("ends PARTIAL when rows are NOT_EVALUATED", async () => {
    const bridge = make({ scanPolls: 0 });
    const { projectId, snapshotId } = await published(bridge, ["a-1"], ["builtin:OTHER"]);
    const runId = await run(bridge, projectId, snapshotId);
    const { job } = await pollUntilTerminal(bridge, projectId, runId);
    expect(job.state).toBe("PARTIAL");
    const frame = await bridge.shared.getCheckRun({ path: { projectId, runId } });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, result: { state: "PARTIAL", findingCount: 3 } });
    const findings = await allFindings(bridge, projectId, runId, 100, "NOT_EVALUATED");
    expect(findings).toHaveLength(3);
    expect(findings.every((f) => f.actual === null || f.reason !== "PARAMETER_ABSENT")).toBe(true);
  });

  it("ends FAILED with null results when checkFails says so", async () => {
    const bridge = make({ scanPolls: 1, checkFails: () => true });
    const { projectId, snapshotId } = await published(bridge);
    const runId = await run(bridge, projectId, snapshotId);
    const { job } = await pollUntilTerminal(bridge, projectId, runId);
    expect(job).toMatchObject({ state: "FAILED", error: { code: "JOB_RETRY_EXHAUSTED" } });
    const frame = await bridge.shared.getCheckRun({ path: { projectId, runId } });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, result: { state: "FAILED", coverage: null, ruleSummaries: null, findingCount: null } });
    expect(await allFindings(bridge, projectId, runId, 100)).toEqual([]);
  });

  it("cancels a running check into CANCELLED with no findings", async () => {
    const bridge = make({ scanPolls: 5 });
    const { projectId, snapshotId } = await published(bridge);
    const runId = await run(bridge, projectId, snapshotId);
    const job = await bridge.shared.getJob({ path: { projectId, jobId: runId } });
    if (!job.ok) throw new Error("getJob");
    const cancelled = await bridge.shared.cancelJob({ path: { projectId, jobId: runId }, header: { "If-Match": job.etag ?? "" }, body: { reason: "test" } });
    expectValid(cancelled);
    expect(cancelled).toMatchObject({ ok: true, statusCode: 202, result: { state: "CANCELLED" } });
    const frame = await bridge.shared.getCheckRun({ path: { projectId, runId } });
    expectValid(frame);
    expect(frame).toMatchObject({ ok: true, result: { state: "CANCELLED", findingCount: null } });
    expect(await allFindings(bridge, projectId, runId, 100)).toEqual([]);
  });

  it("keeps check run ids apart from scan job ids and scopes them to their project", async () => {
    const bridge = make({ scanPolls: 3 });
    const { projectId, snapshotId } = await published(bridge);
    const upload = await bridge.shared.finalizeUpload(
      { path: { projectId, uploadId: "00000000-0000-4000-8000-0000000000ff" }, body: { sha256: "0".repeat(64), sizeBytes: 1024 } },
      { intentId: "up-check" },
    );
    if (!upload.ok) throw new Error("upload failed");
    const runId = await run(bridge, projectId, snapshotId);
    expect(runId).not.toBe(upload.result.jobId);
    const scan = await bridge.shared.getJob({ path: { projectId, jobId: upload.result.jobId } });
    expect(scan).toMatchObject({ ok: true, result: { jobId: upload.result.jobId, state: "RUNNING" } });
    const foreign = "00000000-0000-4000-8000-0000000000aa";
    expect(await bridge.shared.getJob({ path: { projectId: foreign, jobId: runId } })).toMatchObject({ ok: false, statusCode: 404 });
    expect(await bridge.shared.cancelJob({ path: { projectId: foreign, jobId: runId }, header: { "If-Match": "x" } as { "Idempotency-Key": string; "If-Match": string }, body: { reason: "t" } })).toMatchObject({
      ok: false,
      statusCode: 404,
    });
  });

  it("lists runs newest first with a keyset cursor and a snapshot filter", async () => {
    const bridge = make({ scanPolls: 0 });
    const a = await published(bridge);
    const b = await published(bridge, ["b-1"]);
    const ids = [await run(bridge, a.projectId, a.snapshotId), await run(bridge, a.projectId, a.snapshotId), await run(bridge, a.projectId, b.snapshotId)];
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const frame = await bridge.shared.listCheckRuns({ path: { projectId: a.projectId }, query: { limit: 2, ...(cursor ? { cursor } : {}) } });
      expectValid(frame);
      if (!frame.ok) throw new Error("listCheckRuns");
      seen.push(...frame.result.items.map((r) => r.id));
      cursor = frame.result.nextCursor ?? undefined;
    } while (cursor);
    // The seeded run (seq 1) is the oldest.
    expect(seen).toEqual([...ids].reverse().concat(MOCK_REVIT.runId));
    const filtered = await bridge.shared.listCheckRuns({ path: { projectId: a.projectId }, query: { snapshotId: b.snapshotId } });
    expect(filtered.ok && filtered.result.items.map((r) => r.id)).toEqual([ids[2]]);
    expect(await bridge.shared.listCheckRuns({ path: { projectId: a.projectId }, query: { cursor: "nope" } })).toMatchObject({ ok: false, statusCode: 422 });
  });
});

describe("mock bridge settings", () => {
  const ids = MOCK_SETTINGS_SCOPE_IDS;
  const SENTINEL = "sk-SENTINEL-do-not-leak";
  const key = (n: number) => `00000000-0000-4000-8000-${(0xa5000000 + n).toString(16).padStart(12, "0")}`;
  const get = async (bridge: ReturnType<typeof make>, scopeId: string) => {
    const frame = await bridge.shared.getSettings({ path: { scopeId } });
    expectValid(frame);
    return frame;
  };
  const save = (bridge: ReturnType<typeof make>, scopeId: string, etag: string, body: unknown, n = 1) =>
    bridge.shared.saveSettings(
      { path: { scopeId }, header: { "Idempotency-Key": key(n), "If-Match": etag }, body } as never,
      { intentId: key(n) },
    );

  it("lists the settings methods only when signed in", async () => {
    const boot = await make().desktop.bootstrap({});
    expect(boot.ok && boot.result.enabledMethods).toEqual(expect.arrayContaining(["shared.getSettings", "shared.saveSettings"]));
    const out = await make({ signedOut: true }).desktop.bootstrap({});
    expect(out.ok && out.result.enabledMethods).not.toContain("shared.getSettings");
    expect(out.ok && out.result.enabledMethods).not.toContain("shared.saveSettings");
  });

  it("serves schema-valid settings per scope and 404s unknown scopes", async () => {
    const bridge = make();
    for (const scopeId of Object.values(ids)) {
      const frame = await get(bridge, scopeId);
      expect(frame.ok).toBe(true);
      if (frame.ok) expect(validate("settings", frame.result)).toEqual({ ok: true });
    }
    const missing = await get(bridge, key(99));
    expect(!missing.ok && missing.statusCode).toBe(404);
  });

  it("applies a patch, bumps the revision and serves it back", async () => {
    const bridge = make();
    const before = await get(bridge, ids.user);
    if (!before.ok) throw new Error("get failed");
    const saved = await save(bridge, ids.user, before.etag!, { scope: "USER", values: [{ key: "ui.theme", value: "dark" }], credentialRefs: [] });
    expectValid(saved);
    if (!saved.ok) throw new Error("save failed");
    expect(validate("settings", saved.result)).toEqual({ ok: true });
    expect(saved.result.revision).toBe(before.result.revision + 1);
    expect(saved.result.values.find((v) => v.key === "ui.theme")?.value).toBe("dark");
    expect(saved.result.values.find((v) => v.key === "ui.density")).toBeDefined();
    const after = await get(bridge, ids.user);
    expect(after.ok && after.result).toEqual(saved.result);
  });

  it("rejects stale revisions and invalid payloads without mutating state", async () => {
    const bridge = make();
    const before = await get(bridge, ids.tenant);
    if (!before.ok) throw new Error("get failed");
    const good = { scope: "TENANT", values: [{ key: "provider.model.default", value: "other" }], credentialRefs: [] };
    const stale = await save(bridge, ids.tenant, 'W/"s-stale"', good, 1);
    expect(!stale.ok && stale.statusCode).toBe(409);
    expect(!stale.ok && stale.error.code).toBe("PRECONDITION_FAILED_STALE");
    const bad = await save(bridge, ids.tenant, before.etag!, { scope: "NOPE", values: [], credentialRefs: [] }, 2);
    expect(!bad.ok && bad.statusCode).toBe(422);
    const wrongScope = await save(bridge, ids.tenant, before.etag!, { ...good, scope: "USER" }, 3);
    expect(!wrongScope.ok && wrongScope.statusCode).toBe(422);
    const after = await get(bridge, ids.tenant);
    expect(after.ok && after.result).toEqual(before.result);
  });

  it("never exposes a secret value", async () => {
    const bridge = make();
    const frames: unknown[] = [];
    for (const scopeId of Object.values(ids)) frames.push(await get(bridge, scopeId));
    const tenant = await get(bridge, ids.tenant);
    if (!tenant.ok) throw new Error("get failed");
    frames.push(await save(bridge, ids.tenant, tenant.etag!, { scope: "TENANT", values: [{ key: "provider.kind", value: "OPENAI_COMPATIBLE" }], credentialRefs: tenant.result.credentialRefs }));
    expect(JSON.stringify(frames)).not.toContain(SENTINEL);
    expect(JSON.stringify(frames)).not.toMatch(/sk-|apiKey/i);
  });
});

describe("issue edit, counts and export", () => {
  const fixtures = createFixtures();
  const [projectId] = [...fixtures.issuesByProject.entries()].find(([, v]) => v.length > 30)!;
  const valid = (name: string, frame: unknown) => expect(validate(name, frame)).toEqual({ ok: true });
  const update = (bridge: ReturnType<typeof make>, issueId: string, ifMatch: string, body: Record<string, unknown>) =>
    bridge.shared.updateIssue({
      path: { projectId, issueId },
      header: { "If-Match": ifMatch },
      body: body as never,
    });
  const issueWith = (bridge: ReturnType<typeof make>, pred: (s: string) => boolean) =>
    bridge.shared.listIssues({ path: { projectId }, query: { limit: 100 } }).then((f) => (f.ok ? f.result.items.find((i) => pred(i.status)) : undefined)!);

  it("serves extended issues that validate", async () => {
    const bridge = make({ fixtures: createFixtures() });
    const list = await bridge.shared.listIssues({ path: { projectId }, query: { limit: 100 } });
    expectValid(list);
    const items = list.ok ? list.result.items : [];
    expect(items.some((i) => i.dueDate === null)).toBe(true);
    expect(items.some((i) => i.createdBy === MOCK_USER_ID)).toBe(true);
    expect(items.some((i) => i.createdBy !== MOCK_USER_ID)).toBe(true);
  });

  it("rejects a comma status and a discipline filter with 422", async () => {
    const bridge = make({ fixtures: createFixtures() });
    const comma = await bridge.shared.listIssues({ path: { projectId }, query: { status: "OPEN,CLOSED" } });
    expect(comma).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED" } });
    const disc = await bridge.shared.listIssues({ path: { projectId }, query: { discipline: "ARCH" } });
    expect(disc).toMatchObject({ ok: false, statusCode: 422, error: { code: "VALIDATION_FAILED", fieldErrors: [{ path: "/query/discipline" }] } });
  });

  it("filters by createdBy and awaitingMyReview", async () => {
    const bridge = make({ fixtures: createFixtures() });
    const by = await bridge.shared.listIssues({ path: { projectId }, query: { createdBy: MOCK_USER_ID, limit: 100 } });
    expect(by.ok && by.result.items.length).toBeGreaterThan(0);
    expect(by.ok && by.result.items.every((i) => i.createdBy === MOCK_USER_ID)).toBe(true);
    const review = await bridge.shared.listIssues({ path: { projectId }, query: { awaitingMyReview: true, limit: 100 } });
    expect(review.ok && review.result.items.length).toBeGreaterThan(0);
    expect(review.ok && review.result.items.every((i) => i.status === "RESOLVED_PENDING_CHECK" && i.assigneeId !== MOCK_USER_ID)).toBe(true);
  });

  it("counts equal the matching list lengths", async () => {
    const bridge = make({ fixtures: createFixtures() });
    const counts = await bridge.shared.getIssueCounts({ path: { projectId } });
    expectValid(counts);
    valid("issue-counts", counts.ok ? counts.result : null);
    const len = async (query: Record<string, string | boolean>) => {
      let n = 0;
      let cursor: string | undefined;
      do {
        const f = await bridge.shared.listIssues({ path: { projectId }, query: { ...query, limit: 100, ...(cursor ? { cursor } : {}) } });
        if (!f.ok) throw new Error("list failed");
        n += f.result.items.length;
        cursor = f.result.nextCursor ?? undefined;
      } while (cursor);
      return n;
    };
    if (!counts.ok) throw new Error("counts failed");
    expect(counts.result.overdue).toBeGreaterThan(0);
    expect(counts.result.overdue).toBe(await len({ overdue: true }));
    expect(counts.result.awaitingMyReview).toBe(await len({ awaitingMyReview: true }));
    const sumOverOpenStatuses = async (query: Record<string, string>) =>
      (await Promise.all(ISSUE_STATUSES.filter((s) => s !== "CLOSED").map((s) => len({ ...query, status: s })))).reduce((a, b) => a + b, 0);
    expect(counts.result.assignedToMe).toBe(await sumOverOpenStatuses({ assigneeId: MOCK_USER_ID }));
    expect(counts.result.open).toBe(await sumOverOpenStatuses({}));
  });

  it("updates an issue, bumping the revision once", async () => {
    const bridge = make({ fixtures: createFixtures() });
    const target = await issueWith(bridge, (s) => s !== "CLOSED");
    const baseRevision = target.revision; // the list serves the live record, so read it before the edit
    const got = await bridge.shared.getIssue({ path: { projectId, issueId: target.id } });
    if (!got.ok || !got.etag) throw new Error("getIssue failed");
    const done = await update(bridge, target.id, got.etag, { title: "Đổi tên", dueDate: null });
    expectValid(done);
    expect(done).toMatchObject({ ok: true, result: { title: "Đổi tên", dueDate: null, revision: baseRevision + 1 } });
    const again = await update(bridge, target.id, done.ok && done.etag ? done.etag : "", { title: "Đổi tên" });
    expect(again).toMatchObject({ ok: true, result: { revision: baseRevision + 1 } });
    expect(again.ok && again.etag).toBe(done.ok && done.etag);
    const later = await bridge.shared.getIssue({ path: { projectId, issueId: target.id } });
    expect(later).toMatchObject({ ok: true, result: { title: "Đổi tên", dueDate: null } });
    const stale = await update(bridge, target.id, got.etag, { title: "X" });
    expect(stale).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE" } });
  });

  it("refuses edits on CLOSED issues and bad bodies", async () => {
    const bridge = make({ fixtures: createFixtures() });
    const closed = await issueWith(bridge, (s) => s === "CLOSED");
    const c = await bridge.shared.getIssue({ path: { projectId, issueId: closed.id } });
    if (!c.ok || !c.etag) throw new Error("getIssue failed");
    expect(await update(bridge, closed.id, c.etag, { title: "X" })).toMatchObject({ ok: false, statusCode: 409, error: { code: "ISSUE_CLOSED" } });
    const open = await issueWith(bridge, (s) => s !== "CLOSED");
    const o = await bridge.shared.getIssue({ path: { projectId, issueId: open.id } });
    if (!o.ok || !o.etag) throw new Error("getIssue failed");
    expect(await update(bridge, open.id, o.etag, {})).toMatchObject({ ok: false, statusCode: 422 });
    expect(await update(bridge, open.id, o.etag, { status: "CLOSED" })).toMatchObject({ ok: false, statusCode: 422 });
    expect(await update(bridge, open.id, o.etag, { dueDate: "2026-02-30" })).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/dueDate" }] } });
  });

  it("exports issues and can simulate a too-large export", async () => {
    const ok = await make({ fixtures: createFixtures() }).assets.exportIssues({ projectId, query: {} });
    expect(ok).toMatchObject({ ok: true, result: { cancelled: false, saved: true } });
    expectValid(ok);
    const big = await make({ fixtures: createFixtures(), exportTooLarge: () => true }).assets.exportIssues({ projectId, query: {} });
    expect(big).toMatchObject({ ok: false, statusCode: 422, error: { code: "EXPORT_TOO_LARGE", details: { limit: 5000 } } });
  });

  it("enables the new methods", async () => {
    const boot = await make().desktop.bootstrap({});
    expect(boot.ok && boot.result.enabledMethods).toEqual(expect.arrayContaining(["shared.updateIssue", "shared.getIssueCounts", "assets.exportIssues"]));
  });
});

describe("mock bridge finding-linked issues", () => {
  const baselineId = "00000000-0000-4000-8000-0000000005a0";
  const context = { bindingId: "00000000-0000-4000-8000-000000000101", sessionId: "00000000-0000-4000-8000-000000000101", documentKey: "doc-key-0001", epoch: 1, revitBuild: "20250101_1515(x64)" };
  const mark: [string, ...string[]] = ["builtin:ALL_MODEL_MARK"];

  async function setup(options: MockBridgeOptions = {}) {
    let partial = false;
    const session = makeSession({ scanPolls: 0, checkPartial: () => partial, ...options });
    const bridge = session.bridge;
    const list = await bridge.shared.listProjects({ query: { limit: 1 } });
    if (!list.ok) throw new Error("no projects");
    const projectId = list.result.items[0]!.id;
    const publish = async (refs: string[]) => {
      const scope = { kind: "EXPLICIT_IDS" as const, elementRefs: refs, includeLinks: false, scopeHash: "0".repeat(64) };
      const started = await bridge.local.startSnapshot({ path: { projectId }, body: { expectedContext: context, scope, fields: mark } });
      if (!started.ok) throw new Error("start failed");
      const pub = await bridge.desktop.publishSnapshot({ projectId, snapshotId: started.result.snapshotId, expectedContext: context, scope, fields: mark });
      if (!pub.ok) throw new Error("publish failed");
      return pub.result.id;
    };
    const snapshotId = await publish(["a-1", "a-2"]);
    const scan = async (isPartial = false, target = snapshotId) => {
      partial = isPartial;
      const frame = await bridge.shared.startCheck({
        path: { projectId },
        body: { kind: "MODEL", snapshotId: target, scope: { kind: "ALL_MODEL", elementRefs: [], includeLinks: false, scopeHash: "0".repeat(64) }, rulesetVersionId: baselineId },
      });
      if (!frame.ok) throw new Error("startCheck failed");
      const runId = frame.result.jobId;
      await bridge.shared.getJob({ path: { projectId, jobId: runId } });
      const findings = await bridge.shared.listFindings({ path: { projectId, runId }, query: { limit: 100 } });
      expectValid(findings);
      if (!findings.ok) throw new Error("listFindings failed");
      return { runId, findings: findings.result.items };
    };
    const body = (findingId: string | undefined, extra: Record<string, unknown> = {}) => ({
      path: { projectId },
      body: {
        title: "Từ phát hiện", description: "d", severity: "HIGH", assigneeId: userId("B"),
        source: { kind: "MODEL", bindingId: context.bindingId, snapshotId },
        ...(findingId === undefined ? {} : { findingId }),
        ...extra,
      },
    }) as Parameters<typeof bridge.shared.createIssue>[0];
    const status = async (issueId: string) => {
      const frame = await bridge.shared.getIssueFindingStatus({ path: { projectId, issueId } });
      expectValid(frame);
      return frame;
    };
    return { bridge, session, projectId, snapshotId, publish, scan, body, status };
  }

  it("creates from a FAIL finding, blocks a duplicate, allows it with a reason and after closing", async () => {
    const { bridge, session, projectId, scan, body } = await setup();
    const { findings } = await scan();
    const finding = findings.find((f) => f.status === "FAIL")!;
    const first = await bridge.shared.createIssue(body(finding.id));
    expectValid(first);
    expect(first).toMatchObject({ ok: true, statusCode: 201, result: { findingId: finding.id } });
    if (!first.ok) throw new Error("unreachable");
    const dup = await bridge.shared.createIssue(body(finding.id));
    expectValid(dup);
    expect(dup).toMatchObject({ ok: false, statusCode: 409, error: { code: "FINDING_ALREADY_LINKED", details: { issueId: first.result.id } } });
    const second = await bridge.shared.createIssue(body(finding.id, { duplicateReason: "khác" }));
    expectValid(second);
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("unreachable");
    for (const created of [first, second]) {
      await closeAssignedToB(session, projectId, created.result.id);
    }
    session.as("A");
    const again = await bridge.shared.createIssue(body(finding.id));
    expect(again.ok).toBe(true);
  });

  it("rejects unverifiable links with 422 on the offending field", async () => {
    const { bridge, snapshotId, scan, body } = await setup();
    const { findings } = await scan();
    const fail422 = async (request: Parameters<typeof bridge.shared.createIssue>[0], path: string) => {
      const frame = await bridge.shared.createIssue(request);
      expectValid(frame);
      expect(frame).toMatchObject({ ok: false, statusCode: 422 });
      expect(JSON.stringify(frame)).toContain(path);
    };
    await fail422(body("00000000-0000-4000-8000-0000000000ff"), "/body/findingId");
    await fail422(body(findings.find((f) => f.status === "FAIL")!.id, { source: { kind: "MODEL", bindingId: context.bindingId, snapshotId: "00000000-0000-4000-8000-0000000000fe" } }), "/body/source/snapshotId");
    await fail422(body(findings.find((f) => f.status === "FAIL")!.id, { source: { kind: "MODEL", bindingId: "00000000-0000-4000-8000-0000000000fc", snapshotId } }), "/body/source/bindingId");
    await fail422(body(findings.find((f) => f.status === "FAIL")!.id, { source: { kind: "GENERAL" } }), "/body/source/kind");
    await fail422(body(undefined, { duplicateReason: "x" }), "/body/duplicateReason");
    await fail422(body(undefined, { viewpointId: "00000000-0000-4000-8000-0000000000fd" }), "/body/source/snapshotId");
  });

  it("shows the issue on the same element in a rescan, newest non-CLOSED first", async () => {
    const { bridge, scan, body } = await setup();
    const first = await scan();
    const finding = first.findings.find((f) => f.status === "FAIL")!;
    const created = await bridge.shared.createIssue(body(finding.id));
    if (!created.ok) throw new Error("create failed");
    const second = await scan();
    const same = second.findings.find((f) => f.ruleId === finding.ruleId && f.elementUniqueId === finding.elementUniqueId)!;
    expect(same.id).not.toBe(finding.id);
    expect(same).toMatchObject({ issueId: created.result.id, issueStatus: "OPEN" });
  });

  it("reports the finding status over later runs", async () => {
    const { bridge, scan, body, status } = await setup();
    const origin = await scan();
    const finding = origin.findings.find((f) => f.status === "FAIL")!;
    const created = await bridge.shared.createIssue(body(finding.id));
    if (!created.ok) throw new Error("create failed");
    const issueId = created.result.id;
    expect(await status(issueId)).toMatchObject({ ok: true, result: { issueId, findingId: finding.id, originRunId: origin.runId, ruleId: finding.ruleId, latest: null } });
    const partial = await scan(true);
    expect(await status(issueId)).toMatchObject({ result: { latest: { runId: partial.runId, state: "PARTIAL", result: "NOT_EVALUATED" } } });
    const full = await scan();
    expect(await status(issueId)).toMatchObject({ result: { latest: { runId: full.runId, state: "SUCCEEDED", result: "STILL_FAILING", findingId: full.findings.find((f) => f.issueId === issueId)!.id } } });
  });

  it("reports NOT_FOUND when a full run of the binding no longer has the element, and 404 without a finding", async () => {
    const { bridge, projectId, publish, scan, body, status } = await setup();
    const origin = await scan();
    const finding = origin.findings.find((f) => f.status === "FAIL" && f.elementUniqueId === "a-1")!;
    const created = await bridge.shared.createIssue(body(finding.id));
    if (!created.ok) throw new Error("create failed");
    const full = await scan(false, await publish(["a-2"]));
    expect(await status(created.result.id)).toMatchObject({ ok: true, result: { latest: { runId: full.runId, state: "SUCCEEDED", result: "NOT_FOUND" } } });
    const general = await bridge.shared.createIssue({ path: { projectId }, body: { title: "t", description: "d", severity: "HIGH", assigneeId: MOCK_USER_ID, source: { kind: "GENERAL" } } });
    if (!general.ok) throw new Error("create failed");
    const missing = await bridge.shared.getIssueFindingStatus({ path: { projectId, issueId: general.result.id } });
    expectValid(missing);
    expect(missing).toMatchObject({ ok: false, statusCode: 404 });
  });
});

describe("seeded fake Revit context", () => {
  const { projectId, context } = MOCK_REVIT;
  const must = <T extends { ok: boolean }>(frame: T): Extract<T, { ok: true }> => {
    expectValid(frame);
    if (!frame.ok) throw new Error(`unexpected error frame ${JSON.stringify(frame)}`);
    return frame as Extract<T, { ok: true }>;
  };
  /** A blob: URL is a dev-only deviation from the app:// pattern; everything else in the frame must still match the schema. */
  const mustBlobImage = (frame: BridgeResponse<"assets.getViewpointImage" | "local.getViewpointImage">, viewpointId: string) => {
    if (!frame.ok) throw new Error(`unexpected error frame ${JSON.stringify(frame)}`);
    expectValid({ ...frame, result: { ...frame.result, imageUrl: `app://mach-bim/__viewpoint-image/${viewpointId}` } });
    expect(frame.result.imageUrl).toMatch(/^blob:/);
    return frame.result;
  };
  const withBlobs = async (run: () => Promise<void>) => {
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    let n = 0;
    URL.createObjectURL = () => `blob:mock/${(n += 1)}`;
    URL.revokeObjectURL = () => undefined;
    try {
      await run();
    } finally {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
    }
  };

  it("reports READY with one open document through handshake and context", async () => {
    const bridge = make();
    const boot = must(await bridge.desktop.bootstrap({})).result;
    expect(boot).toMatchObject({ agentState: "READY" });
    expect(boot.enabledMethods).toEqual(expect.arrayContaining(["local.localHandshake", "local.localContext"]));
    const hash = "b".repeat(64);
    const shake = must(await bridge.local.localHandshake({ header: {}, body: { workerBuildHash: boot.agentBuildHash!, expectedAdapterBuildHash: hash, adapterContractVersion: "2.1", nonce: "0".repeat(64), projectId } }, { intentId: "hs" })).result;
    expect(shake).toMatchObject({ state: "READY", contexts: [context], adapterBuildHash: hash });
    const ctx = must(await bridge.local.localContext({ path: { projectId }, header: {}, body: { projectId } }, { intentId: "cx" })).result;
    expect(ctx).toMatchObject({ state: "READY", contexts: [context] });
  });

  it("captures, uploads, creates a viewpoint and a MODEL issue whose image is a blob: URL", async () => {
    await withBlobs(async () => {
      const bridge = make({ blobImageUrls: true });
      const cap = must(await bridge.local.captureViewpoint({
        path: { projectId },
        body: { expectedContext: context, viewUniqueId: "v", scope: { kind: "ACTIVE_VIEW", elementRefs: ["e"], includeLinks: false, scopeHash: "h" } },
      }, { intentId: "c" })).result;
      const up = must(await bridge.assets.uploadViewpointImage({ projectId, viewpointId: cap.id })).result;
      const asset = must(await bridge.shared.finalizeUpload({ path: { projectId, uploadId: up.uploadId }, body: { sha256: up.sha256, sizeBytes: up.sizeBytes } }, { intentId: "f" })).result;
      if (cap.target === undefined) throw new Error("capture has no target");
      const vp = must(await bridge.shared.createViewpoint({
        path: { projectId },
        body: { imageRevisionId: asset.sourceRevisionId, imageSha256: up.sha256, capturedAt: cap.capturedAt, sourceKind: "REVIT_CAPTURE", target: cap.target },
      }, { intentId: "vp" })).result;
      const issue = must(await bridge.shared.createIssue({
        path: { projectId }, header: {},
        body: { title: "T", description: "d", severity: "LOW", assigneeId: userId("B"), source: { kind: "MODEL", bindingId: context.bindingId }, viewpointId: vp.id },
      }, { intentId: "i" })).result;
      expect(issue.viewpointId).toBe(vp.id);
      expect(await bridge.assets.getViewpointImage({ projectId, viewpointId: vp.id })).toMatchObject({ ok: false, error: { code: "SOURCE_NOT_READY" } });
      mustBlobImage(await bridge.assets.getViewpointImage({ projectId, viewpointId: vp.id }), vp.id);
      mustBlobImage(await bridge.local.getViewpointImage({ path: { projectId, viewpointId: cap.id } }), cap.id);
    });
  });

  it("serves a seeded MODEL issue whose image paints at once and that can be focused", async () => {
    await withBlobs(async () => {
      const bridge = make({ blobImageUrls: true });
      const issue = must(await bridge.shared.getIssue({ path: { projectId, issueId: MOCK_REVIT.issueId } })).result;
      expect(issue).toMatchObject({ source: { kind: "MODEL", bindingId: context.bindingId }, viewpointId: MOCK_REVIT.viewpointId });
      mustBlobImage(await bridge.assets.getViewpointImage({ projectId, viewpointId: MOCK_REVIT.viewpointId }), MOCK_REVIT.viewpointId);
      const focus = must(await bridge.desktop.focusServerViewpoint({ projectId, viewpointId: MOCK_REVIT.viewpointId, expectedContext: context })).result;
      expect(focus).toMatchObject({ state: "APPLIED", actualViewUniqueId: MOCK_REVIT.viewUniqueId });
      expect(must(await bridge.shared.getViewpoint({ path: { projectId, viewpointId: MOCK_REVIT.viewpointId } })).result.target?.context).toEqual(context);
    });
  });

  it("seeds one check run with one FAIL finding that creates one issue, then answers FINDING_ALREADY_LINKED", async () => {
    const bridge = make();
    const runs = must(await bridge.shared.listCheckRuns({ path: { projectId } })).result.items;
    expect(runs.map((r) => r.id)).toEqual([MOCK_REVIT.runId]);
    expect(must(await bridge.shared.getCheckRun({ path: { projectId, runId: MOCK_REVIT.runId } })).result).toMatchObject({ state: "SUCCEEDED", findingCount: 1 });
    const findings = must(await bridge.shared.listFindings({ path: { projectId, runId: MOCK_REVIT.runId }, query: { status: "FAIL" } })).result.items;
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    const body = {
      path: { projectId }, header: {},
      body: { title: "Từ phát hiện", description: "d", severity: "HIGH" as const, assigneeId: userId("B"), source: { kind: "MODEL" as const, bindingId: context.bindingId, snapshotId: MOCK_REVIT.snapshotId }, findingId: finding.id },
    };
    const first = must(await bridge.shared.createIssue(body, { intentId: "a" }));
    expect(first.result.findingId).toBe(finding.id);
    expectValid(await bridge.shared.getIssueFindingStatus({ path: { projectId, issueId: first.result.id } }));
    const dup = await bridge.shared.createIssue(body, { intentId: "b" });
    expectValid(dup);
    expect(dup).toMatchObject({ ok: false, statusCode: 409, error: { code: "FINDING_ALREADY_LINKED", details: { issueId: first.result.id } } });
  });
});
