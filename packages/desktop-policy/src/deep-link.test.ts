import { describe, expect, it } from "vitest";
import { PendingDeepLink, parseDeepLink, toRoute } from "./index.js";

const P = "123e4567-e89b-12d3-a456-426614174000";
const I = "223e4567-e89b-12d3-a456-426614174001";

describe("parseDeepLink", () => {
  it("parses project and issue links", () => {
    expect(parseDeepLink(`mach-bim://projects/${P}`)).toEqual({ ok: true, target: { kind: "project", projectId: P } });
    expect(parseDeepLink(`mach-bim://projects/${P}/issues/${I}`)).toEqual({
      ok: true,
      target: { kind: "issue", projectId: P, issueId: I },
    });
  });

  it("accepts any case and normalizes IDs to lowercase", () => {
    expect(parseDeepLink(`MACH-BIM://Projects/${P.toUpperCase()}/ISSUES/${I.toUpperCase()}`)).toEqual({
      ok: true,
      target: { kind: "issue", projectId: P, issueId: I },
    });
  });

  it.each([
    `mach-bim://projects/${P}?token=abc`,
    `mach-bim://projects/${P}#x`,
    "mach-bim://projects/../../etc",
    "mach-bim://projects/%2F",
    "mach-bim://projects/%5C",
    `mach-bim://projects/${P}%2Fissues%2F${I}`,
    "mach-bim://run?cmd=x",
    `mach-bim://projects/${P}/`,
    `mach-bim://projects/${P}/issues/${I}/extra`,
    `mach-bim://projects/${P}/issues`,
    `mach-bim://projects/${P}\\issues\\${I}`,
    "mach-bim://projects/not-a-uuid",
    `https://projects/${P}`,
    `file:///projects/${P}`,
    ` mach-bim://projects/${P}`,
    `mach-bim://projects/${P}\n`,
    `mach-bim://projects/${P}/${"a".repeat(600)}`,
    "",
  ])("rejects %s", (raw) => {
    expect(parseDeepLink(raw)).toEqual({ ok: false, code: "DEEP_LINK_REJECTED" });
  });
});

describe("toRoute", () => {
  it("maps to client routes", () => {
    expect(toRoute({ kind: "project", projectId: P })).toBe(`/projects/${P}`);
    expect(toRoute({ kind: "issue", projectId: P, issueId: I })).toBe(`/projects/${P}/issues/${I}`);
  });
});

describe("PendingDeepLink", () => {
  const target = { kind: "project", projectId: P } as const;

  it("returns the target when ACL allows and clears it", async () => {
    const h = new PendingDeepLink();
    h.set(target);
    expect(await h.takeAfterAuth(async () => true)).toEqual(target);
    expect(await h.takeAfterAuth(async () => true)).toBeNull();
  });

  it("returns null when ACL denies and still clears", async () => {
    const h = new PendingDeepLink();
    h.set(target);
    expect(await h.takeAfterAuth(async () => false)).toBeNull();
    expect(await h.takeAfterAuth(async () => true)).toBeNull();
  });

  it("clears and returns null when ACL resolution throws", async () => {
    const h = new PendingDeepLink();
    h.set(target);
    expect(await h.takeAfterAuth(async () => { throw new Error("x"); })).toBeNull();
    expect(await h.takeAfterAuth(async () => true)).toBeNull();
  });

  it("keeps only the latest link and skips ACL when empty", async () => {
    const h = new PendingDeepLink();
    const later = { kind: "issue", projectId: P, issueId: I } as const;
    h.set(target);
    h.set(later);
    expect(await h.takeAfterAuth(async () => true)).toEqual(later);
    let called = false;
    await h.takeAfterAuth(async () => ((called = true), true));
    expect(called).toBe(false);
  });
});
