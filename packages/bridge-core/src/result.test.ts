import { describe, expect, it } from "vitest";
import { validate } from "@mach-bim/contracts";
import { ResponseGate, buildError, buildSuccess, stripCredentialHeaders } from "./result.js";

const ids = () => ({
  requestId: "00000000-0000-4000-8000-000000000008",
  rendererSessionId: "00000000-0000-4000-8000-000000000009",
});
const nextSessionId = "00000000-0000-4000-8000-000000000010";
const issue = {
  id: "00000000-0000-4000-8000-000000000006",
  projectId: "00000000-0000-4000-8000-000000000007",
  revision: 1,
  code: "ISS-1",
  allowedActions: [],
  attachmentRevisionIds: [],
  status: "OPEN",
  title: "Issue fixture",
  assigneeId: "00000000-0000-4000-8000-000000000003",
  source: {
    kind: "MODEL",
    snapshotId: "00000000-0000-4000-8000-000000000004",
    bindingId: "00000000-0000-4000-8000-000000000001",
  },
  createdAt: "2026-10-14T10:00:00Z",
};

describe("result frames", () => {
  it("builds a success frame valid against desktop-result", () => {
    const frame = buildSuccess({ ...ids(), method: "shared.getIssue", statusCode: 200, result: issue });
    expect(validate("desktop-result", frame)).toEqual({ ok: true });
  });

  it("builds an error frame with a generated correlation id", () => {
    const frame = buildError({
      ...ids(),
      method: "shared.getIssue",
      statusCode: 404,
      code: "NOT_FOUND",
      message: "Issue not found",
      retryable: false,
      fieldErrors: [{ path: "/id", code: "unknown", message: "no such issue" }],
    });
    expect(frame.error.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(validate("desktop-result", frame)).toEqual({ ok: true });
  });

  it("keeps a supplied correlation id", () => {
    const correlationId = "00000000-0000-4000-8000-000000000011";
    const frame = buildError({
      ...ids(),
      method: "shared.getIssue",
      statusCode: 500,
      code: "X",
      message: "m",
      retryable: true,
      correlationId,
    });
    expect(frame.error.correlationId).toBe(correlationId);
  });
});

describe("stripCredentialHeaders", () => {
  it("removes credential headers case-insensitively", () => {
    expect(
      stripCredentialHeaders({
        Authorization: "x",
        "Set-Cookie": "y",
        "X-Refresh-Token": "z",
        "Proxy-Authorization": "p",
        Cookie: "c",
        "Content-Type": "a",
      }),
    ).toEqual({ "Content-Type": "a" });
  });
});

describe("ResponseGate", () => {
  const frameFor = (requestId: string, rendererSessionId: string) =>
    buildSuccess({ requestId, rendererSessionId, method: "shared.getIssue", statusCode: 200, result: issue });

  it("delivers a pending request once", () => {
    const { requestId, rendererSessionId } = ids();
    const gate = new ResponseGate(rendererSessionId);
    gate.expect(requestId);
    const frame = frameFor(requestId, rendererSessionId);
    expect(gate.accept(frame)).toEqual({ deliver: true, result: frame });
    expect(gate.accept(frame)).toEqual({ deliver: false, reason: "unknown-request" });
  });

  it("does not deliver unknown requests", () => {
    const { requestId, rendererSessionId } = ids();
    const gate = new ResponseGate(rendererSessionId);
    expect(gate.accept(frameFor(requestId, rendererSessionId))).toEqual({
      deliver: false,
      reason: "unknown-request",
    });
  });

  it("drops results from the previous session after reset", () => {
    const { requestId, rendererSessionId } = ids();
    const gate = new ResponseGate(rendererSessionId);
    gate.expect(requestId);
    gate.reset(nextSessionId);
    expect(gate.accept(frameFor(requestId, rendererSessionId))).toEqual({
      deliver: false,
      reason: "stale-session",
    });
  });

  it("clears pending requests when the session resets", () => {
    const { requestId, rendererSessionId } = ids();
    const gate = new ResponseGate(rendererSessionId);
    gate.expect(requestId);
    gate.reset(nextSessionId);
    expect(gate.accept(frameFor(requestId, nextSessionId))).toEqual({
      deliver: false,
      reason: "unknown-request",
    });
  });

  it("keeps a current pending request after dropping a stale response with the same id", () => {
    const { requestId, rendererSessionId } = ids();
    const gate = new ResponseGate(rendererSessionId);
    gate.reset(nextSessionId);
    gate.expect(requestId);
    expect(gate.accept(frameFor(requestId, rendererSessionId))).toEqual({
      deliver: false,
      reason: "stale-session",
    });
    const currentFrame = frameFor(requestId, nextSessionId);
    expect(gate.accept(currentFrame)).toEqual({ deliver: true, result: currentFrame });
  });
});
