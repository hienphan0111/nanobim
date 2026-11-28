import { describe, expect, it } from "vitest";
import { ROUTE_IDS } from "@mach-bim/app-routes";
import { NAV_GROUPS } from "./route-meta.js";

describe("sidebar route groups", () => {
  it("list every route exactly once", () => {
    const listed = NAV_GROUPS.flatMap((g) => g.routes);
    expect([...listed].sort()).toEqual([...ROUTE_IDS].sort());
  });
});
