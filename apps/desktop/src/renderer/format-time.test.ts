import { describe, expect, it } from "vitest";
import { formatInZone } from "./format-time.js";
import { formatOccurredAt } from "./pages/history.js";
import { formatCreatedAt } from "./pages/issue-list.js";

describe("formatInZone", () => {
  it("formats in the given zone", () => {
    expect(formatInZone("2026-10-25T00:00:00Z", "Asia/Tokyo")).toBe("2026-10-25 09:00:00");
    expect(formatInZone("2026-10-25T00:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-10-25 07:00:00");
  });
  it("returns an invalid date unchanged and falls back from a bad zone", () => {
    expect(formatInZone("nope", "Asia/Tokyo")).toBe("nope");
    expect(formatInZone("2026-10-25T00:00:00Z", "Mars/Base")).toBe("2026-10-25 07:00:00");
  });
  it("project-scoped formatters keep the project zone regardless of the display preference", () => {
    // A display preference of Asia/Tokyo is never an input to these functions.
    expect(formatOccurredAt("2026-10-25T00:00:00Z", "Asia/Ho_Chi_Minh")).toBe("2026-10-25 07:00:00");
    expect(formatCreatedAt("2026-10-25T20:00:00Z", "Asia/Ho_Chi_Minh")).toBe("26/10/2026");
    expect(formatCreatedAt("2026-10-25T20:00:00Z", "Asia/Tokyo")).toBe("26/10/2026");
  });
});
