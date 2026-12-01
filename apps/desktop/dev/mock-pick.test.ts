// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./mock-bridge.js";
import { pngFile } from "./mock-issue-test-helpers.js";

afterEach(() => vi.restoreAllMocks());

describe("assets.pick for issue evidence in the mock page", () => {
  const projectId = "00000000-0000-4000-8000-000000000001";

  it("opens a hidden png/jpeg file input, keeps the chosen file, and removes the input", async () => {
    let accept = "";
    let hidden = false;
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      accept = this.accept;
      hidden = this.hidden;
      Object.defineProperty(this, "files", { value: [pngFile(1, "chon.png")] });
      this.dispatchEvent(new Event("change"));
    });
    const bridge = createMockBridge({ latencyMs: 0 });
    const frame = await bridge.assets.pick({ projectId, purpose: "ISSUE_EVIDENCE" });
    expect(frame).toMatchObject({ ok: true, result: { cancelled: false, file: { name: "chon.png", mimeType: "image/png" } } });
    expect(accept).toBe("image/png,image/jpeg");
    expect(hidden).toBe(true);
    expect(document.querySelector("input[type=file]")).toBeNull();
  });

  it("answers cancelled when the dialog is closed", async () => {
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      this.dispatchEvent(new Event("cancel"));
    });
    const frame = await createMockBridge({ latencyMs: 0 }).assets.pick({ projectId, purpose: "ISSUE_EVIDENCE" });
    expect(frame).toMatchObject({ ok: true, result: { cancelled: true, file: null } });
  });
});
