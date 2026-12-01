import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROUTE_IDS } from "@mach-bim/app-routes";
import { App, AuthPanel, Ready } from "./App.js";
import { NAV_GROUPS } from "./ui/route-meta.js";
import type { AuthViewState, Bootstrap } from "./auth-controller.js";
import { CurrentProjectStore } from "./current-project.js";
import { authErrorMessage, bootstrapErrorMessage } from "./messages.js";

afterEach(() => vi.unstubAllGlobals());

describe("desktop messages", () => {
  it("renders the initial shell in Vietnamese with its version and hash route", () => {
    vi.stubGlobal("window", { location: { hash: "#/issues" } });
    vi.stubGlobal("__APP_VERSION__", "0.0.0");
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("Đang tải…");
    expect(html).toContain("Phiên bản ứng dụng 0.0.0");
  });

  it("renders the signed-in shell: grouped Vietnamese nav for every route, active link and breadcrumb", () => {
    vi.stubGlobal("window", { location: { hash: "#/issues" }, machBim: {} });
    const html = renderToStaticMarkup(<Ready initial={view("SIGNED_IN", []).bootstrap} route="issues" />);
    for (const id of ROUTE_IDS) expect(html).toContain(`href="#/${id}"`);
    for (const group of NAV_GROUPS) expect(html).toContain(group.label);
    expect(html).toContain('class="nav-link active" href="#/issues" aria-current="page"');
    expect(html).toContain("<b>Quản lý Issues</b>");
    expect(html).toContain("Chưa chọn dự án");
    expect(html).toContain("Đăng xuất</button>");
    expect(html).not.toContain("enabledMethods");
  });

  it("maps capability denial by code and uses a safe fallback for unknown errors", () => {
    expect(bootstrapErrorMessage("CAPABILITY_NOT_ENABLED")).toBe("Tính năng chưa được bật.");
    expect(bootstrapErrorMessage("UNKNOWN")).toBe("Không thể khởi tạo ứng dụng.");
    expect(bootstrapErrorMessage("toString")).toBe("Không thể khởi tạo ứng dụng.");
  });

  const view = (authState: Bootstrap["authState"], methods: string[], signingIn = false) => ({
    bootstrap: {
      bridgeVersion: 1 as const,
      specVersion: "2.2" as const,
      rendererSessionId: "s",
      authState,
      userId: authState === "SIGNED_IN" ? "u-1" : null,
      agentState: "OFFLINE" as const, agentBuildHash: null,
      enabledMethods: methods,
    },
    signingIn,
    error: null,
  });
  const render = (v: AuthViewState) =>
    renderToStaticMarkup(<AuthPanel view={v} onSignIn={() => {}} onSignOut={() => {}} />);

  it("shows the display name in the sidebar with the id in the title, and the id when there is no name", () => {
    const signedIn = view("SIGNED_IN", []);
    const named = renderToStaticMarkup(<AuthPanel view={signedIn} displayName="Nguyễn Văn An" onSignIn={() => {}} onSignOut={() => {}} />);
    expect(named).toContain('<small title="u-1">Nguyễn Văn An</small>');
    expect(render(signedIn)).toContain('<small title="u-1">u-1</small>');
  });

  it("shows sign-in only when signed out/expired and auth.signIn is enabled", () => {
    expect(render(view("SIGNED_OUT", ["auth.signIn"]))).toContain("Đăng nhập</button>");
    expect(render(view("EXPIRED", ["auth.signIn"]))).toContain("Đăng nhập</button>");
    expect(render(view("SIGNED_OUT", ["desktop.bootstrap"]))).not.toContain("<button");
  });

  it("shows the pending label for AUTHENTICATING and catalog errors in the markup", () => {
    const pending = render(view("AUTHENTICATING", ["auth.signIn"], true));
    expect(pending).toContain("Đang chờ xác thực trong trình duyệt…");
    expect(pending).toContain("Đang đăng nhập…</button>");
    expect(pending).toContain("disabled");
    const failed = render({
      ...view("SIGNED_OUT", ["auth.signIn"]),
      error: authErrorMessage("CAPABILITY_NOT_ENABLED"),
    });
    expect(failed).toContain('role="alert">Tính năng chưa được bật.');
    expect(failed).toContain("Đăng nhập</button>");
  });

  it("disables the button while signing in, and shows sign-out with userId when signed in", () => {
    expect(render(view("SIGNED_OUT", ["auth.signIn"], true))).toContain("disabled");
    const html = render(view("SIGNED_IN", ["auth.signIn"]));
    expect(html).toContain("Đăng xuất</button>");
    expect(html).toContain("u-1");
    expect(html).not.toContain("Đăng nhập</button>");
  });

  it("shows the placeholder outlet for an unregistered route only when signed in", () => {
    vi.stubGlobal("window", { location: { hash: "#/qto" }, machBim: {} });
    const signedIn = renderToStaticMarkup(<Ready initial={view("SIGNED_IN", []).bootstrap} route="qto" />);
    expect(signedIn).toContain("Trang này chưa khả dụng.");
    const signedOut = renderToStaticMarkup(<Ready initial={view("SIGNED_OUT", []).bootstrap} route="qto" />);
    expect(signedOut).not.toContain("Trang này chưa khả dụng.");
    expect(new CurrentProjectStore().getState()).toBeNull();
  });
});
