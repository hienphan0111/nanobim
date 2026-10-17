import { describe, expect, it } from "vitest";
import {
  buildRoute,
  DESIGN_TOPICS,
  DISCIPLINES,
  parseRoute,
  ROUTE_IDS,
  type Route,
} from "./routes.js";

const allRoutes: Route[] = [];
for (const id of ROUTE_IDS) {
  if (id === "design") {
    for (const d of DISCIPLINES) {
      for (const topic of DESIGN_TOPICS[d]) allRoutes.push({ id, discipline: d, topic });
    }
  } else if (id === "tools-skills") {
    allRoutes.push({ id }, { id, sub: "tools" }, { id, sub: "skills" });
  } else {
    allRoutes.push({ id });
  }
}

describe("route table", () => {
  it("has 15 routes, 4 disciplines and 12 topics", () => {
    expect(ROUTE_IDS).toHaveLength(15);
    expect(DISCIPLINES).toHaveLength(4);
    expect(DISCIPLINES.flatMap((d) => DESIGN_TOPICS[d])).toHaveLength(12);
  });

  it("round-trips every route", () => {
    for (const r of allRoutes) expect(parseRoute(buildRoute(r))).toEqual(r);
    for (const r of allRoutes) expect(buildRoute(parseRoute(buildRoute(r))!)).toBe(buildRoute(r));
  });

  it("accepts tools-skills/tools and tools-skills/skills only", () => {
    expect(parseRoute("tools-skills/tools")).toEqual({ id: "tools-skills", sub: "tools" });
    expect(parseRoute("tools-skills/skills")).toEqual({ id: "tools-skills", sub: "skills" });
    expect(parseRoute("tools-skills/other")).toBeNull();
    expect(parseRoute("tools-skills/tools/x")).toBeNull();
  });

  it("falls back to the first topic for bare design", () => {
    expect(parseRoute("design")).toEqual({ id: "design", discipline: "electrical", topic: "lighting" });
  });

  it.each([
    "design/unknown/x",
    "design/electrical/duct",
    "design/electrical",
    "../issues",
    "issues%2F..",
    "javascript:alert(1)",
    "https://x.com/issues",
    "issues/extra",
    "/issues",
    "issues/",
    "",
    "nope",
    "Issues",
  ])("rejects %s", (p) => {
    expect(parseRoute(p)).toBeNull();
  });

  it("never throws on non-strings", () => {
    expect(parseRoute(undefined)).toBeNull();
    expect(parseRoute(42)).toBeNull();
  });
});
