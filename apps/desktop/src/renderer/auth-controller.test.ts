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
  agentState: "OFFLINE", agentBuildHash: null,
  enabledMethods: ["desktop.bootstrap", "auth.signIn", "auth.signOut"],
  ...over,
});
const ok = (result: Bootstrap) => ({ result });
const err = (code: string) => ({ error: { code, message: "SERVER SECRET TEXT" } });

function setup(initial = boot("SIGNED_OUT")) {
  const signIn = vi.fn();
  const signOut = vi.fn();
  const bootstrap = vi.fn();
  const getEntitlements = vi.fn().mockResolvedValue({ result: {} });
  const api = { auth: { signIn, signOut }, desktop: { bootstrap }, shared: { getEntitlements } } as unknown as ConstructorParameters<typeof AuthController>[0];
  const controller = new AuthController(api, initial);
  return { controller, signIn, signOut, bootstrap, getEntitlements };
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
    expect(controller.getState().bootstrap.authState).toBe("AUTHENTICATING");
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

describe("polling boundaries", () => {
  it("resumes an initial AUTHENTICATING bootstrap, including after effect cleanup", async () => {
    const { controller, signIn, bootstrap } = setup(boot("AUTHENTICATING"));
    bootstrap.mockResolvedValue(ok(boot("SIGNED_IN")));
    expect(controller.getState().signingIn).toBe(true);
    controller.resumeSignIn();
    controller.dispose();
    controller.resumeSignIn();
    controller.resumeSignIn();
    await vi.advanceTimersByTimeAsync(1000);
    // One poll plus the post-sign-in refresh that picks up settingsScopeIds.
    expect(bootstrap).toHaveBeenCalledTimes(2);
    expect(signIn).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({
      signingIn: false,
      bootstrap: { authState: "SIGNED_IN", userId: USER },
    });
  });

  it("does not start sign-in while sign-out is pending", async () => {
    const { controller, signIn, signOut } = setup();
    let resolveSignOut!: (frame: ReturnType<typeof ok>) => void;
    signOut.mockReturnValue(new Promise<ReturnType<typeof ok>>((resolve) => { resolveSignOut = resolve; }));
    const pending = controller.signOut();
    await controller.signIn();
    expect(signIn).not.toHaveBeenCalled();
    resolveSignOut(ok(boot("SIGNED_OUT")));
    await pending;
  });

  it("shows catalog errors from polls without discarding the last verified bootstrap", async () => {
    const { controller, signIn, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    bootstrap.mockResolvedValue(err("CAPABILITY_NOT_ENABLED"));
    await controller.signIn();
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getState()).toMatchObject({
      signingIn: false,
      bootstrap: { authState: "AUTHENTICATING" },
      error: "Tính năng chưa được bật.",
    });
    await vi.advanceTimersByTimeAsync(130_000);
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it("shows a generic error when a poll rejects", async () => {
    const { controller, signIn, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    bootstrap.mockRejectedValue(new Error("SERVER SECRET TEXT"));
    await controller.signIn();
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getState()).toMatchObject({
      signingIn: false,
      error: "Thao tác xác thực không thành công.",
    });
  });

  it("updates the bootstrap fields on each AUTHENTICATING poll", async () => {
    const { controller, signIn, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    bootstrap.mockResolvedValue(ok(boot("AUTHENTICATING", { enabledMethods: ["desktop.bootstrap"] })));
    await controller.signIn();
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getState().bootstrap.enabledMethods).toEqual(["desktop.bootstrap"]);
    controller.dispose();
  });

  it("expires at 130 seconds even with a pending poll and ignores its late success", async () => {
    const { controller, signIn, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    let resolvePoll!: (frame: ReturnType<typeof ok>) => void;
    bootstrap.mockReturnValue(new Promise<ReturnType<typeof ok>>((resolve) => { resolvePoll = resolve; }));
    await controller.signIn();
    await vi.advanceTimersByTimeAsync(129_999);
    expect(controller.getState().signingIn).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(controller.getState()).toMatchObject({
      signingIn: false,
      error: "Đăng nhập không thành công hoặc đã hết thời gian.",
    });
    resolvePoll(ok(boot("SIGNED_IN")));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState().bootstrap.authState).toBe("AUTHENTICATING");
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it.each(["dispose", "signOut"] as const)("ignores an in-flight poll after %s", async (action) => {
    const { controller, signIn, signOut, bootstrap } = setup();
    signIn.mockResolvedValue(ok(boot("AUTHENTICATING")));
    signOut.mockResolvedValue(ok(boot("SIGNED_OUT")));
    let resolvePoll!: (frame: ReturnType<typeof ok>) => void;
    bootstrap.mockReturnValue(new Promise<ReturnType<typeof ok>>((resolve) => { resolvePoll = resolve; }));
    await controller.signIn();
    await vi.advanceTimersByTimeAsync(1000);
    await controller[action]();
    const state = controller.getState();
    resolvePoll(ok(boot("SIGNED_IN")));
    await vi.advanceTimersByTimeAsync(131_000);
    expect(controller.getState()).toBe(state);
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });
});

describe("AuthController settingsScopeIds", () => {
  const ids = { user: "11111111-1111-4111-8111-111111111111", tenant: "22222222-2222-4222-8222-222222222222" };

  it("exposes the ids from the latest bootstrap frame and undefined when absent", async () => {
    const { controller, signOut } = setup(boot("SIGNED_IN", { settingsScopeIds: ids }));
    expect(controller.settingsScopeIds).toEqual(ids);
    signOut.mockResolvedValue(ok(boot("SIGNED_OUT")));
    await controller.signOut();
    expect(controller.settingsScopeIds).toBeUndefined();
  });

  describe("settingsScopeIds refresh", () => {
    const IDS = { user: "00000000-0000-4000-8000-0000000000b1", tenant: "00000000-0000-4000-8000-0000000000b2" };

    it("after sign-in loads entitlements once, re-reads bootstrap and exposes the ids", async () => {
      const { controller, signIn, bootstrap, getEntitlements } = setup();
      signIn.mockResolvedValue(ok(boot("SIGNED_IN")));
      bootstrap.mockResolvedValue(ok(boot("SIGNED_IN", { settingsScopeIds: IDS })));
      await controller.signIn();
      expect(controller.settingsScopeIds).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(getEntitlements).toHaveBeenCalledTimes(1);
      expect(controller.settingsScopeIds).toEqual(IDS);
    });

    it("drops a refresh that resolves after sign-out", async () => {
      const { controller, signIn, signOut, bootstrap } = setup();
      signIn.mockResolvedValue(ok(boot("SIGNED_IN")));
      let release!: (v: unknown) => void;
      bootstrap.mockReturnValue(new Promise((r) => (release = r)));
      await controller.signIn();
      await vi.advanceTimersByTimeAsync(0);
      signOut.mockResolvedValue(ok(boot("SIGNED_OUT")));
      await controller.signOut();
      release(ok(boot("SIGNED_IN", { settingsScopeIds: IDS })));
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.settingsScopeIds).toBeUndefined();
      expect(controller.getState().bootstrap.authState).toBe("SIGNED_OUT");
    });

    it("loads entitlements on mount when already signed in", async () => {
      const { controller, bootstrap, getEntitlements } = setup(boot("SIGNED_IN"));
      bootstrap.mockResolvedValue(ok(boot("SIGNED_IN", { settingsScopeIds: IDS })));
      controller.resumeSignIn();
      controller.resumeSignIn();
      await vi.advanceTimersByTimeAsync(0);
      expect(getEntitlements).toHaveBeenCalledTimes(1);
      expect(controller.settingsScopeIds).toEqual(IDS);
    });
  });
});
