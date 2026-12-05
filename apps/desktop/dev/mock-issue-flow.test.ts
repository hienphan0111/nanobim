import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts/browser";
import { createFixtures, ISSUE_STATUSES, MOCK_USERS } from "./fixtures.js";
import type { MockIssueRecord, MockUserKey } from "./fixtures.js";
import { closeAssignedToB, makeSession, pngFile, step, uploadEvidence, userId } from "./mock-issue-test-helpers.js";
import type { Session } from "./mock-issue-test-helpers.js";
import type { IssueDto } from "../src/renderer/pages/issue-detail-controller.js";
import { IssueEditController, type EditDetail } from "../src/renderer/pages/issue-edit-controller.js";

const expectValid = (frame: unknown) => expect(validate("desktop-result", frame)).toEqual({ ok: true });

/**
 * Copied from the backend agreement test of brief Decision 3: apps/backend/tests/test_issue_allowed_actions.py,
 * evaluated with domain/issues.py allowed_actions over every status x role x "caller is the assignee".
 * [role, caller is the assignee, status, allowedActions]
 */
const BACKEND_TABLE: readonly (readonly [string, boolean, string, readonly string[]])[] = [
  ["PROJECT_MANAGER", true, "OPEN", ["TRIAGE", "REASSIGN"]],
  ["PROJECT_MANAGER", true, "TRIAGED", ["START", "REASSIGN"]],
  ["PROJECT_MANAGER", true, "IN_PROGRESS", ["SUBMIT", "REASSIGN"]],
  ["PROJECT_MANAGER", true, "RESOLVED_PENDING_CHECK", ["REASSIGN"]],
  ["PROJECT_MANAGER", true, "CLOSED", []],
  ["PROJECT_MANAGER", true, "REOPENED", ["START", "REASSIGN"]],
  ["PROJECT_MANAGER", false, "OPEN", ["TRIAGE", "REASSIGN"]],
  ["PROJECT_MANAGER", false, "TRIAGED", ["REASSIGN"]],
  ["PROJECT_MANAGER", false, "IN_PROGRESS", ["REASSIGN"]],
  ["PROJECT_MANAGER", false, "RESOLVED_PENDING_CHECK", ["VERIFY_CLOSE", "REOPEN", "REASSIGN"]],
  ["PROJECT_MANAGER", false, "CLOSED", ["REOPEN"]],
  ["PROJECT_MANAGER", false, "REOPENED", ["REASSIGN"]],
  ["REVIEWER", true, "OPEN", ["TRIAGE", "REASSIGN"]],
  ["REVIEWER", true, "TRIAGED", ["START", "REASSIGN"]],
  ["REVIEWER", true, "IN_PROGRESS", ["SUBMIT", "REASSIGN"]],
  ["REVIEWER", true, "RESOLVED_PENDING_CHECK", ["REASSIGN"]],
  ["REVIEWER", true, "CLOSED", []],
  ["REVIEWER", true, "REOPENED", ["START", "REASSIGN"]],
  ["REVIEWER", false, "OPEN", ["TRIAGE", "REASSIGN"]],
  ["REVIEWER", false, "TRIAGED", ["REASSIGN"]],
  ["REVIEWER", false, "IN_PROGRESS", ["REASSIGN"]],
  ["REVIEWER", false, "RESOLVED_PENDING_CHECK", ["VERIFY_CLOSE", "REOPEN", "REASSIGN"]],
  ["REVIEWER", false, "CLOSED", ["REOPEN"]],
  ["REVIEWER", false, "REOPENED", ["REASSIGN"]],
  ["ENGINEER", true, "OPEN", []],
  ["ENGINEER", true, "TRIAGED", ["START"]],
  ["ENGINEER", true, "IN_PROGRESS", ["SUBMIT"]],
  ["ENGINEER", true, "RESOLVED_PENDING_CHECK", []],
  ["ENGINEER", true, "CLOSED", []],
  ["ENGINEER", true, "REOPENED", ["START"]],
  ["ENGINEER", false, "OPEN", []],
  ["ENGINEER", false, "TRIAGED", []],
  ["ENGINEER", false, "IN_PROGRESS", []],
  ["ENGINEER", false, "RESOLVED_PENDING_CHECK", []],
  ["ENGINEER", false, "CLOSED", []],
  ["ENGINEER", false, "REOPENED", []],
  ["VIEWER", true, "OPEN", []],
  ["VIEWER", true, "TRIAGED", []],
  ["VIEWER", true, "IN_PROGRESS", []],
  ["VIEWER", true, "RESOLVED_PENDING_CHECK", []],
  ["VIEWER", true, "CLOSED", []],
  ["VIEWER", true, "REOPENED", []],
  ["VIEWER", false, "OPEN", []],
  ["VIEWER", false, "TRIAGED", []],
  ["VIEWER", false, "IN_PROGRESS", []],
  ["VIEWER", false, "RESOLVED_PENDING_CHECK", []],
  ["VIEWER", false, "CLOSED", []],
  ["VIEWER", false, "REOPENED", []],
];
/** The mock user that holds each role in the seeded roster (A holds PROJECT_MANAGER and REVIEWER). */
const USER_OF_ROLE: Record<string, MockUserKey> = { PROJECT_MANAGER: "A", REVIEWER: "A", ENGINEER: "B", VIEWER: "V" };

const TRIPLE = { title: "Mới", description: "d", severity: "LOW" as const, source: { kind: "GENERAL" as const } };

async function firstProject(session: Session): Promise<string> {
  const list = await session.bridge.shared.listProjects({ query: { limit: 1 } });
  if (!list.ok) throw new Error("no projects");
  return list.result.items[0]!.id;
}

async function create(session: Session, projectId: string, extra: Record<string, unknown> = {}, intentId = crypto.randomUUID()) {
  const frame = await session.bridge.shared.createIssue({ path: { projectId }, body: { ...TRIPLE, assigneeId: userId("B"), ...extra } }, { intentId });
  expectValid(frame);
  if (!frame.ok) throw new Error(`create failed: ${JSON.stringify(frame)}`);
  return frame.result;
}

describe("mock issue transition table", () => {
  it("offers exactly the backend's allowedActions for every status x role x assignee", async () => {
    const data = createFixtures();
    const projectId = [...data.issuesByProject.keys()][0]!;
    const forced: MockIssueRecord[] = [];
    const seen: string[] = [];
    for (const [role, isAssignee, status] of BACKEND_TABLE) {
      const user = userId(USER_OF_ROLE[role]!);
      const key = `${role}|${String(isAssignee)}|${status}`;
      seen.push(key);
      const template = data.issuesByProject.get(projectId)![0]!;
      forced.push({ ...template, issue: { ...template.issue, id: `00000000-0000-4000-8000-${(0x900000 + forced.length).toString(16).padStart(12, "0")}`, code: `ISS-${900 + forced.length}`, title: key, status: status as MockIssueRecord["issue"]["status"], assigneeId: isAssignee ? user : userId("C") } });
    }
    const session = makeSession({ fixtures: { ...data, issuesByProject: new Map([[projectId, forced]]) } });
    const byUser = new Map<MockUserKey, Map<string, readonly string[]>>();
    for (const key of ["A", "B", "V"] as const) {
      session.as(key);
      const frame = await session.bridge.shared.listIssues({ path: { projectId }, query: { limit: 100 } });
      expectValid(frame);
      if (!frame.ok) throw new Error("list failed");
      byUser.set(key, new Map(frame.result.items.map((i) => [i.title, i.allowedActions])));
    }
    expect(forced).toHaveLength(48);
    for (const [role, isAssignee, status, actions] of BACKEND_TABLE) {
      const key = `${role}|${String(isAssignee)}|${status}`;
      expect(byUser.get(USER_OF_ROLE[role]!)!.get(key), key).toEqual(actions);
    }
    expect(new Set(seen).size).toBe(48);
    expect(ISSUE_STATUSES).toHaveLength(6);
  });

  it("gives B nothing and A triage and reassign on a fresh OPEN issue, and refuses an illegal call with 409 or 403", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    expect(issue.allowedActions).toEqual(["TRIAGE", "REASSIGN"]);
    session.as("B");
    const asB = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
    expectValid(asB);
    expect(asB).toMatchObject({ ok: true, result: { allowedActions: [] } });
    expect(await step(session.bridge, projectId, issue.id, { action: "TRIAGE" })).toMatchObject({ ok: false, statusCode: 403, error: { code: "FORBIDDEN" } });
    session.as("A");
    expect(await step(session.bridge, projectId, issue.id, { action: "START" })).toMatchObject({ ok: false, statusCode: 409, error: { code: "ISSUE_TRANSITION_INVALID" } });
  });
});

describe("mock issue lifecycle rules", () => {
  it("refuses SUBMIT without evidence with a pointer, unknown evidence, and VERIFY_CLOSE without note or evidence", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    await step(session.bridge, projectId, issue.id, { action: "TRIAGE" });
    session.as("B");
    await step(session.bridge, projectId, issue.id, { action: "START" });
    const noEvidence = await step(session.bridge, projectId, issue.id, { action: "SUBMIT" });
    expectValid(noEvidence);
    expect(noEvidence).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/evidenceRevisionIds" }] } });
    const unknown = await step(session.bridge, projectId, issue.id, { action: "SUBMIT", evidenceRevisionIds: ["00000000-0000-4000-8000-0000000000ee"] });
    expect(unknown).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/evidenceRevisionIds/0" }] } });
    const noNote = await step(session.bridge, projectId, issue.id, { action: "SUBMIT", note: " ", evidenceRevisionIds: [await uploadEvidence(session.bridge, projectId)] });
    expect(noNote).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/note" }] } });
    const submitted = await step(session.bridge, projectId, issue.id, { action: "SUBMIT", evidenceRevisionIds: [await uploadEvidence(session.bridge, projectId)] });
    expectValid(submitted);
    expect(submitted).toMatchObject({ ok: true, result: { status: "RESOLVED_PENDING_CHECK", allowedActions: [] } });
    // The assignee never closes their own issue.
    expect(await step(session.bridge, projectId, issue.id, { action: "VERIFY_CLOSE", evidenceRevisionIds: [await uploadEvidence(session.bridge, projectId)] })).toMatchObject({ ok: false, statusCode: 403 });
    session.as("A");
    expect(await step(session.bridge, projectId, issue.id, { action: "VERIFY_CLOSE" })).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/evidenceRevisionIds" }] } });
    expect(await step(session.bridge, projectId, issue.id, { action: "REOPEN", note: "" })).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/note" }] } });
    const reopened = await step(session.bridge, projectId, issue.id, { action: "REOPEN", note: "chưa đạt" });
    expect(reopened).toMatchObject({ ok: true, result: { status: "REOPENED" } });
  });

  it("reassigns to C with a reason, refuses an ineligible or unchanged assignee, and offers no reassign once closed", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    const viewer = await step(session.bridge, projectId, issue.id, { action: "REASSIGN", newAssigneeId: userId("V") });
    expect(viewer).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/newAssigneeId" }] } });
    expect(await step(session.bridge, projectId, issue.id, { action: "REASSIGN", newAssigneeId: userId("B") })).toMatchObject({ ok: false, statusCode: 422 });
    const moved = await step(session.bridge, projectId, issue.id, { action: "REASSIGN", newAssigneeId: userId("C"), note: "C nhận" });
    expect(moved).toMatchObject({ ok: true, result: { status: "TRIAGED", assigneeId: userId("C") } });
    expect(await step(session.bridge, projectId, issue.id, { action: "REASSIGN", newAssigneeId: userId("B"), note: "lại" })).toMatchObject({ ok: true, result: { status: "TRIAGED", assigneeId: userId("B") } });
    session.as("B");
    expect(await step(session.bridge, projectId, issue.id, { action: "START" })).toMatchObject({ ok: true });
    expect(await step(session.bridge, projectId, issue.id, { action: "SUBMIT", evidenceRevisionIds: [await uploadEvidence(session.bridge, projectId)] })).toMatchObject({ ok: true });
    session.as("A");
    expect(await step(session.bridge, projectId, issue.id, { action: "VERIFY_CLOSE", evidenceRevisionIds: [await uploadEvidence(session.bridge, projectId)] })).toMatchObject({ ok: true, result: { status: "CLOSED", allowedActions: ["REOPEN"] } });
    const closed = await step(session.bridge, projectId, issue.id, { action: "REASSIGN", newAssigneeId: userId("C"), note: "muộn" });
    expect(closed).toMatchObject({ ok: false, statusCode: 409, error: { code: "ISSUE_TRANSITION_INVALID" } });
  });

  it("folds repeated comment attachments and accepts up to the backend's 20", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    const ids: string[] = [];
    for (let i = 0; i < 21; i += 1) ids.push(await uploadEvidence(session.bridge, projectId));
    const comment = async (attachmentRevisionIds: string[], intentId: string) => {
      const got = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
      return session.bridge.shared.addIssueComment({ path: { projectId, issueId: issue.id }, header: { "If-Match": got.ok && got.etag ? got.etag : "" }, body: { text: "ảnh", attachmentRevisionIds } }, { intentId });
    };
    const twenty = await comment(ids.slice(0, 20), "att-20");
    expectValid(twenty);
    expect(twenty.ok && twenty.result.attachmentRevisionIds).toHaveLength(20);
    expect(await comment(ids, "att-21")).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/attachmentRevisionIds" }] } });
    const folded = await comment([ids[0]!, ids[0]!], "att-dup");
    expect(folded.ok && folded.result.attachmentRevisionIds).toEqual([ids[0]]);
  });

  it("numbers codes per project, finds a code by q exactly, and filters by sourceKind and open", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const first = await create(session, projectId);
    const second = await create(session, projectId);
    const n = Number(first.code.slice(4));
    expect(second.code).toBe(`ISS-${n + 1}`);
    const q = await session.bridge.shared.listIssues({ path: { projectId }, query: { q: first.code.toLowerCase(), limit: 100 } });
    expectValid(q);
    expect(q.ok && q.result.items.map((i) => i.code)).toEqual([first.code]);
    const exact = await session.bridge.shared.listIssues({ path: { projectId }, query: { q: "iss-3", limit: 100 } });
    expect(exact.ok && exact.result.items.map((i) => i.code)).toEqual(["ISS-3"]);
    const general = await session.bridge.shared.listIssues({ path: { projectId }, query: { sourceKind: "GENERAL", limit: 100 } });
    expect(general.ok && general.result.items.length > 0 && general.result.items.every((i) => i.source.kind === "GENERAL")).toBe(true);
    const bad = await session.bridge.shared.listIssues({ path: { projectId }, query: { sourceKind: "OTHER" as never } });
    expect(bad).toMatchObject({ ok: false, statusCode: 422 });
    const all = await session.bridge.shared.listIssues({ path: { projectId }, query: { open: true, limit: 100 } });
    const counts = await session.bridge.shared.getIssueCounts({ path: { projectId }, query: { sourceKind: "GENERAL" } });
    const allCounts = await session.bridge.shared.getIssueCounts({ path: { projectId } });
    expectValid(counts);
    expect(all.ok && all.result.items.every((i) => i.status !== "CLOSED")).toBe(true);
    expect(counts.ok && allCounts.ok && counts.result.open <= allCounts.result.open).toBe(true);
    expect(counts.ok && counts.result.open).toBe(general.ok ? general.result.items.filter((i) => i.status !== "CLOSED").length : -1);
    const exported = await session.bridge.assets.exportIssues({ projectId, query: { sourceKind: "NOPE" as never } });
    expect(exported).toMatchObject({ ok: false, statusCode: 422 });
  });
});

describe("mock issue activity", () => {
  it("logs create, transitions, edit and comments in order, pages by keyset, and validates limit", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    await step(session.bridge, projectId, issue.id, { action: "TRIAGE", note: "ok" });
    session.as("B");
    await step(session.bridge, projectId, issue.id, { action: "START" });
    const etag = (await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } }));
    const comment = await session.bridge.shared.addIssueComment({ path: { projectId, issueId: issue.id }, header: { "If-Match": etag.ok && etag.etag ? etag.etag : "" }, body: { text: "đã xem", attachmentRevisionIds: [] } }, { intentId: "cm-1" });
    expectValid(comment);
    const all = await session.bridge.shared.listIssueActivity({ path: { projectId, issueId: issue.id } });
    expectValid(all);
    expect(all.ok && all.result.items.map((e) => e.kind)).toEqual(["CREATED", "TRIAGED", "STARTED", "COMMENTED"]);
    expect(all.ok && all.result.items[3]).toMatchObject({ actorId: userId("B"), note: "đã xem" });
    const paged: string[] = [];
    let cursor: string | undefined;
    do {
      const frame = await session.bridge.shared.listIssueActivity({ path: { projectId, issueId: issue.id }, query: { limit: 3, ...(cursor ? { cursor } : {}) } });
      expectValid(frame);
      if (!frame.ok) throw new Error("page failed");
      paged.push(...frame.result.items.map((e) => e.kind));
      cursor = frame.result.nextCursor ?? undefined;
    } while (cursor);
    expect(paged).toEqual(["CREATED", "TRIAGED", "STARTED", "COMMENTED"]);
    for (const limit of [0, 101]) {
      expect(await session.bridge.shared.listIssueActivity({ path: { projectId, issueId: issue.id }, query: { limit } })).toMatchObject({ ok: false, statusCode: 422 });
    }
    expect(await session.bridge.shared.listIssueActivity({ path: { projectId, issueId: "00000000-0000-4000-8000-0000000000ee" } })).toMatchObject({ ok: false, statusCode: 404 });
    // A seeded issue gets its CREATED entry on first read.
    const seeded = await session.bridge.shared.listIssues({ path: { projectId }, query: { limit: 100 } });
    const old = seeded.ok ? seeded.result.items.find((i) => i.id !== issue.id)! : undefined;
    const log = await session.bridge.shared.listIssueActivity({ path: { projectId, issueId: old!.id } });
    expectValid(log);
    expect(log.ok && log.result.items.map((e) => e.kind)).toEqual(["CREATED"]);
  });

  it("refuses a comment from the viewer", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    session.as("V");
    const got = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
    const frame = await session.bridge.shared.addIssueComment({ path: { projectId, issueId: issue.id }, header: { "If-Match": got.ok && got.etag ? got.etag : "" }, body: { text: "x", attachmentRevisionIds: [] } }, { intentId: "v-1" });
    expect(frame).toMatchObject({ ok: false, statusCode: 403 });
    expect(await create(session, projectId).catch((e: unknown) => String(e))).toContain("403");
  });
});

describe("mock notifications", () => {
  const unread = async (session: Session, projectId: string, key: MockUserKey) => {
    session.as(key);
    const frame = await session.bridge.shared.getNotifications({ query: { limit: 100 } });
    expectValid(frame);
    if (!frame.ok) throw new Error("notifications failed");
    return frame.result.items.filter((n) => n.projectId === projectId);
  };

  it("notifies per the brief, never the actor, and each user sees only their own inbox", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const baseline = new Map<MockUserKey, number>();
    for (const u of MOCK_USERS) baseline.set(u.key, (await unread(session, projectId, u.key)).length);
    session.as("A");
    const issue = await create(session, projectId);
    const delta = async (key: MockUserKey) => (await unread(session, projectId, key)).length - baseline.get(key)!;
    expect(await delta("B")).toBe(1);
    expect(await delta("A")).toBe(0);
    const inbox = await unread(session, projectId, "B");
    expect(inbox[0]).toMatchObject({ type: "issue.assigned", issueId: issue.id, issueCode: issue.code, issueTitle: issue.title, recipientId: userId("B"), readAt: null });
    // A reads B's notification: not found.
    session.as("A");
    expect(await session.bridge.shared.ackNotification({ path: { notificationId: inbox[0]!.id } })).toMatchObject({ ok: false, statusCode: 404 });
    session.as("B");
    expect(await session.bridge.shared.ackNotification({ path: { notificationId: inbox[0]!.id } })).toMatchObject({ ok: true });
    await closeAssignedToB(session, projectId, issue.id);
    // submitted -> reviewers other than the assignee and actor: nobody but A holds issue.verify, and A is not the actor of SUBMIT.
    const forA = (await unread(session, projectId, "A")).filter((n) => n.issueId === issue.id).map((n) => n.type);
    expect(forA).toEqual(["issue.submitted"]);
    const forB = (await unread(session, projectId, "B")).filter((n) => n.issueId === issue.id).map((n) => n.type).sort();
    expect(forB).toEqual(["issue.assigned", "issue.closed"]);
    expect(await delta("C")).toBe(0);
    expect(await delta("V")).toBe(0);
  });

  it("notifies the old and the new assignee on reassign, reopen and comment go to assignee and creator", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    await step(session.bridge, projectId, issue.id, { action: "REASSIGN", newAssigneeId: userId("C"), note: "đổi" });
    const typesFor = async (key: MockUserKey) => (await unread(session, projectId, key)).filter((n) => n.issueId === issue.id).map((n) => n.type);
    // B was assigned at creation; as the previous assignee B is told the issue went to someone else (newest first).
    expect(await typesFor("B")).toEqual(["issue.unassigned", "issue.assigned"]);
    expect(await typesFor("C")).toEqual(["issue.assigned"]);
    session.as("C");
    const got = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
    await session.bridge.shared.addIssueComment({ path: { projectId, issueId: issue.id }, header: { "If-Match": got.ok && got.etag ? got.etag : "" }, body: { text: "c", attachmentRevisionIds: [] } }, { intentId: "cc" });
    expect(await typesFor("A")).toEqual(["issue.commented"]);
    expect(await typesFor("C")).toEqual(["issue.assigned"]);
  });

  it("only produces contract notification types", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    await closeAssignedToB(session, projectId, issue.id);
    const types = new Set<string>();
    for (const u of MOCK_USERS) for (const n of await unread(session, projectId, u.key)) types.add(n.type ?? "");
    const allowed = ["issue.assigned", "issue.submitted", "issue.closed", "issue.reopened", "issue.commented", "issue.unassigned"];
    expect([...types].every((t) => allowed.includes(t))).toBe(true);
    // The seeded fixtures use the same strings.
    for (const n of createFixtures().notifications) expect(allowed).toContain(n.type);
  });
});

describe("mock evidence", () => {
  it("carries the picked file through upload and finalize to a revision whose image is served and 404s when unknown", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    const file = pngFile(7, "ảnh.png");
    session.queuePick(file);
    // desktop-result has no branch for assets.pick, so its shape is asserted below (it matches the registry's Result73).
    const picked = await session.bridge.assets.pick({ projectId, purpose: "ISSUE_EVIDENCE" });
    expect(picked).toMatchObject({ ok: true, result: { cancelled: false, file: { name: "ảnh.png", mimeType: "image/png", sizeBytes: file.size } } });
    if (!picked.ok || !picked.result.file) throw new Error("pick failed");
    const uploaded = await session.bridge.assets.upload({ projectId, handleId: picked.result.file.handleId, purpose: "ISSUE_EVIDENCE" });
    if (!uploaded.ok) throw new Error("upload failed");
    expect(uploaded.result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(uploaded.result.sha256).not.toBe("0".repeat(64));
    const done = await session.bridge.shared.finalizeUpload({ path: { projectId, uploadId: uploaded.result.uploadId }, body: { sha256: uploaded.result.sha256, sizeBytes: uploaded.result.sizeBytes } }, { intentId: "f-1" });
    expectValid(done);
    if (!done.ok) throw new Error("finalize failed");
    const image = await session.bridge.assets.getIssueEvidenceImage({ projectId, issueId: issue.id, sourceRevisionId: done.result.sourceRevisionId });
    expectValid(image);
    expect(image).toMatchObject({ ok: true, result: { mediaType: "image/png", sha256: uploaded.result.sha256, byteLength: file.size } });
    const unknown = await session.bridge.assets.getIssueEvidenceImage({ projectId, issueId: issue.id, sourceRevisionId: "00000000-0000-4000-8000-0000000000ee" });
    expectValid(unknown);
    expect(unknown).toMatchObject({ ok: false, statusCode: 404, error: { code: "NOT_FOUND" } });
    // It can back a comment attachment, and an unknown id cannot.
    const got = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
    const header = { "If-Match": got.ok && got.etag ? got.etag : "" };
    const good = await session.bridge.shared.addIssueComment({ path: { projectId, issueId: issue.id }, header, body: { text: "ảnh", attachmentRevisionIds: [done.result.sourceRevisionId] } }, { intentId: "a-1" });
    expect(good).toMatchObject({ ok: true });
    const bad = await session.bridge.shared.addIssueComment({ path: { projectId, issueId: issue.id }, header, body: { text: "ảnh", attachmentRevisionIds: ["00000000-0000-4000-8000-0000000000ee"] } }, { intentId: "a-2" });
    expect(bad).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/attachmentRevisionIds/0" }] } });
  });

  it("answers a closed dialog with cancelled and keeps other purposes as before", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    session.queuePick(null);
    const cancelled = await session.bridge.assets.pick({ projectId, purpose: "ISSUE_EVIDENCE" });
    expect(cancelled).toMatchObject({ ok: true, result: { cancelled: true, file: null } });
    const doc = await session.bridge.assets.pick({ projectId, purpose: "DOCUMENT" });
    expect(doc).toMatchObject({ ok: true, result: { cancelled: false, file: { name: "mock.pdf" } } });
  });

  it("attaches creation images to the issue and its CREATED entry", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const revision = await uploadEvidence(session.bridge, projectId);
    const issue = await create(session, projectId, { attachmentRevisionIds: [revision] });
    expect(issue.attachmentRevisionIds).toEqual([revision]);
    const log = await session.bridge.shared.listIssueActivity({ path: { projectId, issueId: issue.id } });
    expect(log.ok && log.result.items[0]).toMatchObject({ kind: "CREATED", evidenceRevisionIds: [revision] });
    const bad = await session.bridge.shared.createIssue({ path: { projectId }, body: { ...TRIPLE, assigneeId: userId("B"), attachmentRevisionIds: ["00000000-0000-4000-8000-0000000000ee"] } }, { intentId: "bad-att" });
    expect(bad).toMatchObject({ ok: false, statusCode: 422, error: { fieldErrors: [{ path: "/body/attachmentRevisionIds/0" }] } });
  });

  it("serves blob: URLs when asked and revokes them on dispose", async () => {
    const created: string[] = [];
    const revoked: string[] = [];
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = () => {
      const url = `blob:mock/${created.length}`;
      created.push(url);
      return url;
    };
    URL.revokeObjectURL = (url: string) => void revoked.push(url);
    try {
      const session = makeSession({ blobImageUrls: true });
      const projectId = await firstProject(session);
      const issue = await create(session, projectId);
      const revision = await uploadEvidence(session.bridge, projectId);
      const frame = await session.bridge.assets.getIssueEvidenceImage({ projectId, issueId: issue.id, sourceRevisionId: revision });
      expect(frame).toMatchObject({ ok: true, result: { imageUrl: "blob:mock/0" } });
      const again = await session.bridge.assets.getIssueEvidenceImage({ projectId, issueId: issue.id, sourceRevisionId: revision });
      expect(again).toMatchObject({ ok: true, result: { imageUrl: "blob:mock/0" } });
      session.bridge.events.disposeAll();
      expect(revoked).toEqual(["blob:mock/0"]);
    } finally {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
    }
  });
});

describe("mock edit conflict and user switch", () => {
  it("answers 409 once with currentRevision after changing the stored issue, then succeeds with the new ETag", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    const got = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
    if (!got.ok || got.etag === undefined) throw new Error("get failed");
    session.setConflict(true);
    const update = (etag: string, intentId: string) => session.bridge.shared.updateIssue({ path: { projectId, issueId: issue.id }, header: { "If-Match": etag }, body: { severity: "HIGH" } }, { intentId });
    const conflict = await update(got.etag, "u-1");
    expectValid(conflict);
    expect(conflict).toMatchObject({ ok: false, statusCode: 409, error: { code: "PRECONDITION_FAILED_STALE", details: { currentRevision: issue.revision + 1 } } });
    const now = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
    expect(now).toMatchObject({ ok: true, result: { revision: issue.revision + 1 } });
    expect(now.ok && now.result.title).not.toBe(issue.title);
    if (!now.ok || now.etag === undefined) throw new Error("get failed");
    const retry = await update(now.etag, "u-2");
    expectValid(retry);
    expect(retry).toMatchObject({ ok: true, result: { severity: "HIGH", revision: issue.revision + 2 } });
    // The flag is still on, but the conflict is one-shot.
    const next = await update(retry.ok && retry.etag ? retry.etag : "", "u-3");
    expect(next).toMatchObject({ ok: true });
  });

  it("drives IssueEditController through ?mockConflict: diff after 409, then 'Lưu bản của tôi' saves with the new ETag", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const created = await create(session, projectId);
    const path = { projectId, issueId: created.id };
    const opened = await session.bridge.shared.getIssue({ path });
    if (!opened.ok || opened.etag === undefined) throw new Error("get failed");
    let issue: IssueDto = opened.result;
    let etag: string = opened.etag;
    const detail: EditDetail = {
      ifMatch: () => ({ "If-Match": etag }),
      applyIssue: (next, nextEtag) => {
        issue = next;
        if (nextEtag !== undefined) etag = nextEtag;
      },
      reload: async () => {},
    };
    const edit = new IssueEditController(session.bridge, detail, () => issue, projectId, created.id);
    edit.openForm();
    edit.edit({ severity: "CRITICAL" });
    session.setConflict(true);
    await edit.submit();
    const conflict = edit.getState().conflict;
    expect(edit.getState()).toMatchObject({ open: true, values: { severity: "CRITICAL" } });
    expect(conflict?.fields.map((f) => [f.field, f.changedBy])).toEqual([["title", "server"], ["severity", "local"]]);
    await edit.keepMine();
    expect(edit.getState()).toMatchObject({ open: false, conflict: null, message: null });
    const saved = await session.bridge.shared.getIssue({ path });
    expect(saved).toMatchObject({ ok: true, result: { severity: "CRITICAL", title: issue.title, revision: opened.result.revision + 2 } });
    expect(issue.title).toContain("(sửa bởi người khác)");
  });

  it("signs in as the chosen user and only A, not B or V, may edit", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    for (const key of ["B", "C", "V"] as const) {
      session.as(key);
      const boot = await session.bridge.desktop.bootstrap({});
      expect(boot).toMatchObject({ ok: true, result: { userId: userId(key) } });
      const got = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
      const frame = await session.bridge.shared.updateIssue({ path: { projectId, issueId: issue.id }, header: { "If-Match": got.ok && got.etag ? got.etag : "" }, body: { severity: "HIGH" } }, { intentId: `e-${key}` });
      expect(frame).toMatchObject({ ok: false, statusCode: 403 });
    }
  });

  it("lists members with names", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const frame = await session.bridge.shared.listMembers({ path: { projectId } });
    expectValid(frame);
    expect(frame.ok && MOCK_USERS.every((u) => frame.result.items.some((m) => m.userId === u.id && m.displayName === u.displayName && m.roles.join() === u.roles.join()))).toBe(true);
  });
});

describe("every mock issue result validates", () => {
  it("loops over all changed methods", async () => {
    const session = makeSession();
    const projectId = await firstProject(session);
    const issue = await create(session, projectId);
    const revision = await uploadEvidence(session.bridge, projectId);
    const frames: unknown[] = [
      await session.bridge.shared.listIssues({ path: { projectId }, query: { q: "iss", sourceKind: "GENERAL", open: true } }),
      await session.bridge.shared.getIssueCounts({ path: { projectId }, query: { open: true } }),
      await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } }),
      await session.bridge.shared.listIssueActivity({ path: { projectId, issueId: issue.id } }),
      await session.bridge.shared.getNotifications({}),
      await session.bridge.shared.listMembers({ path: { projectId } }),
      await session.bridge.assets.getIssueEvidenceImage({ projectId, issueId: issue.id, sourceRevisionId: revision }),
      await session.bridge.assets.getIssueEvidenceImage({ projectId, issueId: issue.id, sourceRevisionId: "00000000-0000-4000-8000-0000000000ee" }),
      await step(session.bridge, projectId, issue.id, { action: "TRIAGE" }),
      await step(session.bridge, projectId, issue.id, { action: "SUBMIT" }),
      await session.bridge.shared.createIssue({ path: { projectId }, body: { ...TRIPLE, assigneeId: userId("B"), attachmentRevisionIds: [revision] } }, { intentId: "all-create" }),
    ];
    const etag = async () => {
      const got = await session.bridge.shared.getIssue({ path: { projectId, issueId: issue.id } });
      return got.ok && got.etag ? got.etag : "";
    };
    frames.push(await session.bridge.shared.updateIssue({ path: { projectId, issueId: issue.id }, header: { "If-Match": await etag() }, body: { severity: "HIGH" } }, { intentId: "all-update" }));
    frames.push(await session.bridge.shared.addIssueComment({ path: { projectId, issueId: issue.id }, header: { "If-Match": await etag() }, body: { text: "c", attachmentRevisionIds: [revision] } }, { intentId: "all-comment" }));
    session.as("B");
    const inbox = await session.bridge.shared.getNotifications({ query: { limit: 1 } });
    frames.push(inbox);
    if (inbox.ok && inbox.result.items[0]) frames.push(await session.bridge.shared.ackNotification({ path: { notificationId: inbox.result.items[0].id } }));
    const picked = await session.bridge.assets.pick({ projectId, purpose: "ISSUE_EVIDENCE" });
    if (!picked.ok || !picked.result.file) throw new Error("pick failed");
    const uploaded = await session.bridge.assets.upload({ projectId, handleId: picked.result.file.handleId, purpose: "ISSUE_EVIDENCE" });
    if (!uploaded.ok) throw new Error("upload failed");
    frames.push(await session.bridge.shared.finalizeUpload({ path: { projectId, uploadId: uploaded.result.uploadId }, body: { sha256: uploaded.result.sha256, sizeBytes: uploaded.result.sizeBytes } }, { intentId: "all-finalize" }));
    for (const frame of frames) expectValid(frame);
  });
});
