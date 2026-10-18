import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthController, type Bootstrap } from "./auth-controller.js";

const SESSION = "00000000-0000-4000-8000-000000000101";
const USER = "00000000-0000-4000-8000-0000000000aa";

const boot = (authState: Bootstrap["authState"], over: Partial<Bootstrap> = {}): Bootstrap => ({
  bridgeVersion: 1,
  specVersion: "2.2",
  rendererSessionId: SESSION,
  authState,
  userId: authState === "SIGNED_IN" ? USER : null,
  agentState: "OFFLINE",
  enabledMethods: ["desktop.bootstrap", "auth.signIn", "auth.signOut"],
  ...over,
});
const ok = (result: Bootstrap) => ({ result });
const err = (code: string) => ({ error: { code, message: "SERVER SECRET TEXT" } });

function setup(initial = boot("SIGNED_OUT")) {
  const signIn = vi.fn();
  const signOut = vi.fn();
  const bootstrap = vi.fn();
  const api = { auth: { signIn, signOut }, desktop: { bootstrap } };
  // The fakes only model the frame shapes the controller reads.
  const controller = new AuthController(api as never, initial);
  return { controller, signIn, signOut, bootstrap };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("AuthController", () => {
  it("sends one signIn on double click, polls, then shows SIGNED_IN with userId", async () => {
    const { controller, signIn, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    bootstrap
      .mockResolvedValueOnce(ok(boot("AUTHENTICATING")))
      .mockResolvedValueOnce(ok(boot("AUTHENTICATING")))
      .mockResolvedValueOnce(ok(boot("SIGNED_IN")));
    void controller.signIn();
    void controller.signIn();
    await vi.advanceTimersByTimeAsync(0);
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(controller.getState().signingIn).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(controller.getState().signingIn).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getState()).toMatchObject({ signingIn: false, error: null });
    expect(controller.getState().bootstrap.userId).toBe(USER);
    expect(controller.getState().bootstrap.authState).toBe("SIGNED_IN");
  });

  it("shows auth.signInFailed when polling ends SIGNED_OUT", async () => {
    const { controller, signIn, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    bootstrap.mockResolvedValue(ok(boot("SIGNED_OUT")));
    await controller.signIn();
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getState().error).toBe("Đăng nhập không thành công hoặc đã hết thời gian.");
    expect(controller.getState()).toMatchObject({ signingIn: false });
    expect(controller.getState().bootstrap.authState).toBe("SIGNED_OUT");
  });

  it("gives up after 130 s", async () => {
    const { controller, signIn, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    bootstrap.mockResolvedValue(ok(boot("AUTHENTICATING")));
    await controller.signIn();
    await vi.advanceTimersByTimeAsync(131_000);
    expect(controller.getState().signingIn).toBe(false);
    expect(controller.getState().error).toContain("Đăng nhập không thành công");
    const calls = bootstrap.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bootstrap).toHaveBeenCalledTimes(calls);
  });

  it("stops polling on dispose and on sign-out", async () => {
    const a = setup();
    a.signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    a.bootstrap.mockResolvedValue(ok(boot("AUTHENTICATING")));
    await a.controller.signIn();
    await vi.advanceTimersByTimeAsync(2000);
    a.controller.dispose();
    const n = a.bootstrap.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.bootstrap).toHaveBeenCalledTimes(n);

    const b = setup();
    b.signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    b.bootstrap.mockResolvedValue(ok(boot("AUTHENTICATING")));
    b.signOut.mockResolvedValue(ok(boot("SIGNED_OUT")));
    await b.controller.signIn();
    await b.controller.signOut();
    const m = b.bootstrap.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(b.bootstrap).toHaveBeenCalledTimes(m);
    expect(b.controller.getState().signingIn).toBe(false);
  });

  it("keeps state on an error frame and renders only the catalog message", async () => {
    const { controller, signIn } = setup();
    signIn.mockResolvedValue(err("CAPABILITY_NOT_ENABLED"));
    await controller.signIn();
    expect(controller.getState().error).toBe("Tính năng chưa được bật.");
    expect(controller.getState().bootstrap.authState).toBe("SIGNED_OUT");
    signIn.mockResolvedValue(err("WEIRD"));
    await controller.signIn();
    expect(controller.getState().error).toContain("(WEIRD)");
    expect(controller.getState().error).not.toContain("SECRET");
  });

  it("treats a rejection or a null result as a generic failure", async () => {
    const { controller, signIn } = setup();
    signIn.mockRejectedValue(new Error("boom"));
    await controller.signIn();
    expect(controller.getState().error).toBe("Thao tác xác thực không thành công.");
    signIn.mockResolvedValue(null);
    await controller.signIn();
    expect(controller.getState()).toMatchObject({ signingIn: false });
    expect(controller.getState().bootstrap.authState).toBe("SIGNED_OUT");
  });

  it("ignores a response from another renderer session", async () => {
    const { controller, signIn } = setup();
    signIn.mockResolvedValue(ok(boot("SIGNED_IN", { rendererSessionId: "other" })));
    await controller.signIn();
    expect(controller.getState().bootstrap.authState).toBe("SIGNED_OUT");
    expect(controller.getState().error).not.toBeNull();
  });

  it("signs out and renders SIGNED_OUT", async () => {
    const { controller, signOut } = setup(boot("SIGNED_IN"));
    signOut.mockResolvedValue(ok(boot("SIGNED_OUT")));
    await controller.signOut();
    expect(signOut).toHaveBeenCalledWith({});
    expect(controller.getState().bootstrap).toMatchObject({ authState: "SIGNED_OUT", userId: null });
  });
});
