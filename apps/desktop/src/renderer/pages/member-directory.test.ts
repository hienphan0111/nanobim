import { describe, expect, it, vi } from "vitest";
import { MemberDirectory, ROLE_CAPABILITIES, type DirectoryMember } from "./member-directory.js";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-1111-4111-8111-111111111111";
const C = "cccccccc-1111-4111-8111-111111111111";
const member = (userId: string, displayName: string, roles: DirectoryMember["roles"], active = true): DirectoryMember => ({
  userId, displayName, roles, active, revision: 1,
});
const page = (items: DirectoryMember[], nextCursor: string | null = null) => ({ result: { items, nextCursor } });
const api = (listMembers: unknown) => ({ shared: { listMembers } }) as never;

describe("member directory", () => {
  it("follows every page and resolves names", async () => {
    const listMembers = vi.fn()
      .mockResolvedValueOnce(page([member(A, "An", ["ENGINEER"])], "c1"))
      .mockResolvedValueOnce(page([member(B, "", ["VIEWER"])]));
    const d = new MemberDirectory(api(listMembers), null);
    await d.load(P1);
    expect(listMembers).toHaveBeenCalledTimes(2);
    expect(listMembers.mock.calls[1]![0].query.cursor).toBe("c1");
    expect(d.nameOf(A)).toBe("An");
    expect(d.label(B)).toEqual({ text: "bbbbbbbb", title: "bbbbbbbb" });
    expect(d.label(C)).toEqual({ text: "Người dùng đã rời dự án", title: "cccccccc" });
  });

  it("assignableMembers excludes inactive members and VIEWERs, sorted by name", async () => {
    const d = new MemberDirectory(api(vi.fn().mockResolvedValue(page([
      member(A, "Zed", ["ENGINEER"]), member(B, "Bao", ["REVIEWER"]), member(C, "Cam", ["VIEWER"]),
      member("dddddddd-1111-4111-8111-111111111111", "Dung", ["ENGINEER"], false),
    ]))), null);
    await d.load(P1);
    expect(d.assignableMembers().map((x) => x.displayName)).toEqual(["Bao", "Zed"]);
  });

  it("drops replies for a previous project", async () => {
    let first!: (v: unknown) => void;
    const listMembers = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { first = r; }))
      .mockResolvedValueOnce(page([member(B, "Second", ["ENGINEER"])]));
    const d = new MemberDirectory(api(listMembers), null);
    const p1 = d.load(P1);
    await d.load(P2);
    first(page([member(A, "First", ["ENGINEER"])]));
    await p1;
    expect(d.getState().projectId).toBe(P2);
    expect(d.nameOf(A)).not.toBe("First");
    expect(d.nameOf(B)).toBe("Second");
  });

  it("a failed load shows short ids and keeps every control", async () => {
    const d = new MemberDirectory(api(vi.fn().mockResolvedValue({ statusCode: 500, error: { code: "X" } })), A);
    await d.load(P1);
    expect(d.label(A)).toEqual({ text: "aaaaaaaa" });
    expect(d.currentUserCan("issue.manage")).toBe(true);
    expect(d.currentUserCan("member.write")).toBe(true);
  });

  it("currentUserCan follows roles; absent users keep everything", async () => {
    const d = new MemberDirectory(api(vi.fn().mockResolvedValue(page([
      member(A, "A", ["VIEWER"]), member(B, "B", ["ENGINEER"]), member(C, "C", ["PROJECT_MANAGER"]),
    ]))), A);
    await d.load(P1);
    expect([d.currentUserCan("issue.manage"), d.currentUserCan("member.write")]).toEqual([false, false]);
    const eng = new MemberDirectory(api(vi.fn().mockResolvedValue(page([member(B, "B", ["ENGINEER"])]))), B);
    await eng.load(P1);
    expect([eng.currentUserCan("issue.manage"), eng.currentUserCan("member.write")]).toEqual([false, true]);
    const stranger = new MemberDirectory(api(vi.fn().mockResolvedValue(page([member(B, "B", ["VIEWER"])]))), A);
    await stranger.load(P1);
    expect(stranger.currentUserCan("issue.manage")).toBe(true);
  });

  it("role table matches 02_PRD_vai_tro_va_quyen.md:44-45 and the backend role defaults", () => {
    expect(ROLE_CAPABILITIES).toEqual({
      PROJECT_MANAGER: ["issue.manage", "member.write"],
      REVIEWER: ["issue.manage", "member.write"],
      ENGINEER: ["member.write"],
      VIEWER: [],
    });
  });
});
