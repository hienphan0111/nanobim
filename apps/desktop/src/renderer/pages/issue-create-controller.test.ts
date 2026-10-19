import { describe, expect, it, vi } from "vitest";
import { IssueCreateController } from "./issue-create-controller.js";

const P = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";
const V = "44444444-4444-4444-8444-444444444444";

function setup(userId: string | null = U) {
  const createIssue = vi.fn();
  const onCreated = vi.fn();
  let n = 0;
  const c = new IssueCreateController({ shared: { createIssue } }, P, userId, onCreated, () => `intent-${++n}`);
  return { c, createIssue, onCreated };
}
const fill = (c: IssueCreateController) => c.setField("title", "Nứt tường");

describe("IssueCreateController", () => {
  it("defaults the assignee to the signed-in user", () => {
    expect(setup().c.getState().values.assigneeId).toBe(U);
  });

  it("sends nothing and reports field errors for bad input", async () => {
    const { c, createIssue } = setup();
    await c.submit();
    expect(c.getState().fieldErrors["/title"]).toBeDefined();
    fill(c);
    c.setField("title", "x".repeat(201));
    await c.submit();
    expect(c.getState().fieldErrors["/title"]).toBeDefined();
    c.setField("title", "ok");
    c.setField("assigneeId", "nope");
    await c.submit();
    expect(c.getState().fieldErrors["/assigneeId"]).toBeDefined();
    c.setField("assigneeId", U);
    c.setField("dueDate", "2026-13-40");
    await c.submit();
    expect(c.getState().fieldErrors["/dueDate"]).toBeDefined();
    expect(createIssue).not.toHaveBeenCalled();
  });

  it("sends the exact payload with an intentId and reloads on success", async () => {
    const { c, createIssue, onCreated } = setup();
    createIssue.mockResolvedValue({ result: {} });
    fill(c);
    c.setField("dueDate", "2026-12-31");
    await c.submit();
    expect(createIssue).toHaveBeenCalledExactlyOnceWith(
      {
        path: { projectId: P },
        body: {
          title: "Nứt tường",
          description: "",
          severity: "MEDIUM",
          assigneeId: U,
          source: { kind: "GENERAL" },
          dueDate: "2026-12-31",
        },
      },
      { intentId: "intent-1" },
    );
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("sends dueDate unchanged on a machine with a negative UTC offset", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    try {
      expect(new Date(2026, 11, 31).getTimezoneOffset()).toBeGreaterThan(0);
      const { c, createIssue } = setup();
      createIssue.mockResolvedValue({ result: {} });
      fill(c);
      c.setField("dueDate", "2026-12-31");
      await c.submit();
      expect(createIssue.mock.calls[0]![0].body.dueDate).toBe("2026-12-31");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("omits dueDate when blank", async () => {
    const { c, createIssue } = setup();
    createIssue.mockResolvedValue({ result: {} });
    fill(c);
    await c.submit();
    expect(createIssue.mock.calls[0]![0].body).not.toHaveProperty("dueDate");
  });

  it("sends one call for a double submit", async () => {
    const { c, createIssue } = setup();
    createIssue.mockResolvedValue({ result: {} });
    fill(c);
    await Promise.all([c.submit(), c.submit()]);
    expect(createIssue).toHaveBeenCalledTimes(1);
  });

  it("keeps input, shows the code, reuses the intent on retry and renews it after an edit", async () => {
    const { c, createIssue, onCreated } = setup();
    createIssue.mockResolvedValueOnce({ ok: false, statusCode: 503, error: { code: "IDEMPOTENCY_CONFLICT" } });
    createIssue.mockRejectedValueOnce(new Error("net"));
    createIssue.mockResolvedValue({ result: {} });
    fill(c);
    await c.submit();
    expect(c.getState().error).toBe("IDEMPOTENCY_CONFLICT");
    expect(c.getState().values.title).toBe("Nứt tường");
    await c.submit();
    expect(c.getState().error).toBe("REQUEST_FAILED");
    c.setField("assigneeId", V);
    await c.submit();
    expect(createIssue.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1", "intent-2"]);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("ends the intent on a 4xx frame but keeps it after a 5xx frame or a thrown rejection", async () => {
    const { c, createIssue } = setup();
    createIssue.mockResolvedValueOnce({ ok: false, statusCode: 409, error: { code: "CONFLICT" } });
    createIssue.mockResolvedValueOnce({ ok: false, statusCode: 503, error: { code: "UNAVAILABLE" } });
    createIssue.mockRejectedValueOnce(new Error("net"));
    createIssue.mockResolvedValue({ result: {} });
    fill(c);
    await c.submit();
    await c.submit();
    await c.submit();
    await c.submit();
    expect(createIssue.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-2", "intent-2", "intent-2"]);
  });

  it("ignores a late reply after dispose", async () => {
    const { c, createIssue, onCreated } = setup();
    let release!: (v: unknown) => void;
    createIssue.mockReturnValue(new Promise((r) => (release = r)));
    fill(c);
    const p = c.submit();
    c.dispose();
    release({ result: {} });
    await p;
    expect(onCreated).not.toHaveBeenCalled();
  });
});

describe("IssueCreateController canSubmit guard", () => {
  it("sends nothing while canSubmit is false, then sends once", async () => {
    const createIssue = vi.fn().mockResolvedValue({ result: {}, statusCode: 201 });
    let allowed = false;
    const c = new IssueCreateController({ shared: { createIssue } }, "p", "33333333-3333-4333-8333-333333333333", () => {}, undefined, () => allowed);
    c.setField("title", "t");
    await c.submit();
    expect(createIssue).not.toHaveBeenCalled();
    expect(c.getState().values.title).toBe("t");
    allowed = true;
    await c.submit();
    expect(createIssue).toHaveBeenCalledTimes(1);
  });
});
