import { describe, expect, it } from "vitest";
import { evaluateAction, type OfflineAction, type OfflineState } from "./action-matrix.js";

const base: OfflineState = {
  online: true,
  tokenValid: true,
  cacheWithinTtl: true,
  localSessionValid: true,
  policyAllowsCache: true,
  draftAcked: true,
};
const offlineValid: OfflineState = { ...base, online: false };
const offlineExpired: OfflineState = { ...base, online: false, tokenValid: false };

const table: [string, OfflineAction, OfflineState, ReturnType<typeof evaluateAction>][] = [
  ["VIEW online", "VIEW_CACHE", base, { allowed: true, backgroundRefresh: true }],
  ["VIEW offline valid", "VIEW_CACHE", offlineValid, { allowed: true, banner: "STALE" }],
  ["VIEW offline expired", "VIEW_CACHE", offlineExpired, { allowed: true, banner: "SIGN_IN_REQUIRED" }],
  ["DRAFT online", "SAVE_DRAFT", base, { allowed: true }],
  ["DRAFT offline valid acked", "SAVE_DRAFT", offlineValid, { allowed: true, draftLabel: "UNSENT" }],
  ["DRAFT offline valid unacked", "SAVE_DRAFT", { ...offlineValid, draftAcked: false }, { allowed: true, draftLabel: "DIRTY" }],
  ["DRAFT offline expired", "SAVE_DRAFT", offlineExpired, { allowed: true, banner: "SIGN_IN_REQUIRED" }],
  ["MUTATION online", "ISSUE_MUTATION", base, { allowed: true }],
  ["MUTATION offline valid", "ISSUE_MUTATION", offlineValid, { allowed: false, queueToOutbox: true }],
  ["MUTATION offline expired", "ISSUE_MUTATION", offlineExpired, { allowed: false, banner: "SIGN_IN_REQUIRED", queueToOutbox: false }],
  ["CAPTURE online", "REVIT_CAPTURE_FOCUS", base, { allowed: true }],
  ["CAPTURE offline valid", "REVIT_CAPTURE_FOCUS", offlineValid, { allowed: true }],
  ["CAPTURE offline valid, no session", "REVIT_CAPTURE_FOCUS", { ...offlineValid, localSessionValid: false }, { allowed: false }],
  ["CAPTURE offline valid, TTL out", "REVIT_CAPTURE_FOCUS", { ...offlineValid, cacheWithinTtl: false }, { allowed: false }],
  ["CAPTURE offline expired", "REVIT_CAPTURE_FOCUS", offlineExpired, { allowed: false, banner: "SIGN_IN_REQUIRED" }],
  ["DOWNLOAD online", "DOWNLOAD_NEW_BYTES", base, { allowed: true }],
  ["DOWNLOAD offline valid", "DOWNLOAD_NEW_BYTES", offlineValid, { allowed: false }],
  ["DOWNLOAD offline expired", "DOWNLOAD_NEW_BYTES", offlineExpired, { allowed: false, banner: "SIGN_IN_REQUIRED" }],
  ["LOGOUT online", "LOGOUT", base, { allowed: true }],
  ["LOGOUT offline valid", "LOGOUT", offlineValid, { allowed: true, revokeDeferred: true }],
  ["LOGOUT offline expired", "LOGOUT", offlineExpired, { allowed: true, revokeDeferred: true }],
];

describe("evaluateAction matrix", () => {
  it.each(table)("%s", (_name, action, state, expected) => {
    expect(evaluateAction(action, state)).toEqual(expected);
  });

  it("denies VIEW_CACHE offline+expired when cache is out of TTL", () => {
    expect(evaluateAction("VIEW_CACHE", { ...offlineExpired, cacheWithinTtl: false }).allowed).toBe(false);
  });

  it("denies VIEW_CACHE offline+expired when policy disallows cache", () => {
    expect(evaluateAction("VIEW_CACHE", { ...offlineExpired, policyAllowsCache: false }).allowed).toBe(false);
  });

  it("online with an expired token requires sign-in", () => {
    const d = evaluateAction("ISSUE_MUTATION", { ...base, tokenValid: false });
    expect(d).toEqual({ allowed: false, banner: "SIGN_IN_REQUIRED", queueToOutbox: false });
  });

  it("offline mutations are never allowed and queue only with a valid token", () => {
    for (const draftAcked of [true, false]) {
      expect(evaluateAction("ISSUE_MUTATION", { ...offlineValid, draftAcked })).toMatchObject({
        allowed: false,
        queueToOutbox: true,
      });
      expect(evaluateAction("ISSUE_MUTATION", { ...offlineExpired, draftAcked }).queueToOutbox).toBe(false);
    }
  });
});
