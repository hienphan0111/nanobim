import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";
import { bootstrapErrorMessage } from "./messages.js";

afterEach(() => vi.unstubAllGlobals());

describe("desktop messages", () => {
  it("renders the initial shell in Vietnamese with its version and hash route", () => {
    vi.stubGlobal("window", { location: { hash: "#/issues" } });
    vi.stubGlobal("__APP_VERSION__", "0.0.0");
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("Đang tải…");
    expect(html).toContain("Phiên bản ứng dụng: 0.0.0");
    expect(html).toContain("Tuyến hiện tại: issues");
    expect(html).toContain('href="#/issues" aria-current="page"');
  });

  it("maps capability denial by code and uses a safe fallback for unknown errors", () => {
    expect(bootstrapErrorMessage("CAPABILITY_NOT_ENABLED")).toBe("Tính năng chưa được bật.");
    expect(bootstrapErrorMessage("UNKNOWN")).toBe("Không thể khởi tạo ứng dụng.");
    expect(bootstrapErrorMessage("toString")).toBe("Không thể khởi tạo ứng dụng.");
  });
});
