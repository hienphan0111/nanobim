import { describe, expect, it, vi } from "vitest";
import { ProjectCreateController } from "./project-create-controller.js";

const U = "33333333-3333-4333-8333-333333333333";
const errFrame = (statusCode: number, code: string) => ({ ok: false, statusCode, error: { code, message: "m" } });

function setup(userId: string | null = U) {
  const createProject = vi.fn();
  const onCreated = vi.fn();
  let n = 0;
  const c = new ProjectCreateController(
    { shared: { createProject } },
    userId,
    onCreated,
    () => `intent-${++n}`,
    () => "Asia/Ho_Chi_Minh",
  );
  return { c, createProject, onCreated };
}
const fill = (c: ProjectCreateController) => {
  c.setField("code", "P-001");
  c.setField("name", "Tòa nhà A");
};

describe("ProjectCreateController", () => {
  it("defaults the timezone", () => {
    expect(setup().c.getState().values.timezone).toBe("Asia/Ho_Chi_Minh");
  });

  it("sends nothing and sets field errors for invalid input", async () => {
    const { c, createProject } = setup();
    await c.submit();
    expect(c.getState().fieldErrors["/code"]).toBeDefined();
    fill(c);
    c.setField("timezone", "Not/AZone");
    await c.submit();
    expect(c.getState().fieldErrors["/timezone"]).toBeDefined();
    c.setField("timezone", "Asia/Ho_Chi_Minh");
    c.setField("startDate", "2026-05-02");
    c.setField("endDate", "2026-05-01");
    await c.submit();
    expect(c.getState().fieldErrors["/endDate"]).toBeDefined();
    expect(createProject).not.toHaveBeenCalled();
  });

  it("does not submit without a signed-in user", async () => {
    const { c, createProject } = setup(null);
    fill(c);
    await c.submit();
    expect(createProject).not.toHaveBeenCalled();
  });

  it("sends the payload with an intentId only, then reloads and resets on success", async () => {
    const { c, createProject, onCreated } = setup();
    createProject.mockResolvedValue({ result: {} });
    fill(c);
    c.setField("phase", "P2");
    await c.submit();
    expect(createProject).toHaveBeenCalledExactlyOnceWith(
      {
        body: {
          code: "P-001",
          name: "Tòa nhà A",
          ownerId: U,
          mode: "DESIGN",
          timezone: "Asia/Ho_Chi_Minh",
          phase: "P2",
        },
      },
      { intentId: "intent-1" },
    );
    expect(JSON.stringify(createProject.mock.calls)).not.toMatch(/idempotency-key/i);
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(c.getState().values.code).toBe("");
    expect(c.getState().values.phase).toBe("");
  });

  it("sends one call for a double submit", async () => {
    const { c, createProject } = setup();
    createProject.mockResolvedValue({ result: {} });
    fill(c);
    await Promise.all([c.submit(), c.submit()]);
    expect(createProject).toHaveBeenCalledTimes(1);
  });

  it("reuses the intent after a rejection and renews it after an edit", async () => {
    const { c, createProject } = setup();
    createProject.mockRejectedValueOnce(new Error("net"));
    createProject.mockRejectedValueOnce(new Error("net"));
    createProject.mockResolvedValue({ result: {} });
    fill(c);
    await c.submit();
    expect(c.getState().error).toBe("REQUEST_FAILED");
    await c.submit();
    c.setField("name", "Khác");
    await c.submit();
    expect(createProject.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-1", "intent-2"]);
  });

  it("keeps the values and shows the code on an error frame; a 4xx ends the intent, a 5xx keeps it", async () => {
    const { c, createProject, onCreated } = setup();
    createProject.mockResolvedValueOnce(errFrame(409, "CONFLICT"));
    createProject.mockResolvedValueOnce(errFrame(503, "UNAVAILABLE"));
    createProject.mockResolvedValueOnce(errFrame(503, "UNAVAILABLE"));
    fill(c);
    await c.submit();
    expect(c.getState().error).toBe("CONFLICT");
    expect(c.getState().values.code).toBe("P-001");
    await c.submit();
    await c.submit();
    expect(createProject.mock.calls.map((x) => x[1].intentId)).toEqual(["intent-1", "intent-2", "intent-2"]);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it("ignores a late reply after dispose", async () => {
    const { c, createProject, onCreated } = setup();
    let release!: (v: unknown) => void;
    createProject.mockReturnValue(new Promise((r) => (release = r)));
    fill(c);
    const p = c.submit();
    const before = c.getState();
    c.dispose();
    release({ result: {} });
    await p;
    expect(onCreated).not.toHaveBeenCalled();
    expect(c.getState()).toBe(before);
  });
});
