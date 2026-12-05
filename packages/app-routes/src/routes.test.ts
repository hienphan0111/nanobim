import { describe, expect, expectTypeOf, it } from "vitest";
import {
  buildRoute,
  DESIGN_TOPICS,
  DISCIPLINES,
  parseRoute,
  ROUTE_IDS,
  type Route,
} from "./routes.js";

// Independent baseline values from PRD 01 and baseline-ui.html's designCatalog.
const simpleIds = [
  "project", "overview", "model-check", "design-review", "issues", "cad-bim",
  "qto", "knowledge", "families", "history", "project-management",
  "project-settings", "app-settings",
] as const;
const designRoutes = [
  { id: "design", discipline: "electrical", topic: "lighting" },
  { id: "design", discipline: "electrical", topic: "power" },
  { id: "design", discipline: "electrical", topic: "voltage-drop" },
  { id: "design", discipline: "hvac", topic: "cooling" },
  { id: "design", discipline: "hvac", topic: "ventilation" },
  { id: "design", discipline: "hvac", topic: "duct" },
  { id: "design", discipline: "plumbing", topic: "water" },
  { id: "design", discipline: "plumbing", topic: "drainage" },
  { id: "design", discipline: "plumbing", topic: "pumps" },
  { id: "design", discipline: "fire", topic: "sprinkler" },
  { id: "design", discipline: "fire", topic: "hydrants" },
  { id: "design", discipline: "fire", topic: "reserve" },
] as const satisfies readonly Route[];
const allRoutes: Route[] = [
  ...simpleIds.map((id) => ({ id })),
  ...designRoutes,
  { id: "tools-skills" },
  { id: "tools-skills", sub: "tools" },
  { id: "tools-skills", sub: "skills" },
];

describe("route table", () => {
  it("has 15 routes, 4 disciplines and 12 topics", () => {
    expect(ROUTE_IDS).toHaveLength(15);
    expect(DISCIPLINES).toHaveLength(4);
    expect(DISCIPLINES.flatMap((d) => DESIGN_TOPICS[d])).toHaveLength(12);
  });

  it("matches the baseline route ids and discipline/topic pairs", () => {
    expect([...ROUTE_IDS].sort()).toEqual([...simpleIds, "design", "tools-skills"].sort());
    expect(DISCIPLINES).toEqual(["electrical", "hvac", "plumbing", "fire"]);
    for (const discipline of DISCIPLINES) {
      expect(DESIGN_TOPICS[discipline]).toEqual(
        designRoutes.filter((r) => r.discipline === discipline).map((r) => r.topic),
      );
    }
  });

  it("excludes mismatched discipline/topic pairs from the Route type", () => {
    expectTypeOf<{ id: "design"; discipline: "electrical"; topic: "duct" }>()
      .not.toMatchTypeOf<Route>();
  });

  it("rejects every topic belonging to another discipline", () => {
    for (const discipline of DISCIPLINES) {
      for (const route of designRoutes) {
        if (route.discipline !== discipline) {
          expect(parseRoute(`design/${discipline}/${route.topic}`)).toBeNull();
        }
      }
    }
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
    "design%2felectrical%2flighting",
    "design/electrical/../lighting",
    "design/electrical/lighting/extra",
    "issues?x=1",
    "issues#fragment",
    "issues\\extra",
    "issues\n",
    "issues\0",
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

describe("issue deep link route", () => {
  const issueId = "00000000-0000-4000-8000-000000000101";
  it("round-trips issues/<uuid>", () => {
    expect(parseRoute(`issues/${issueId}`)).toEqual({ id: "issues", issueId });
    expect(buildRoute({ id: "issues", issueId })).toBe(`issues/${issueId}`);
    expect(buildRoute({ id: "issues" })).toBe("issues");
  });

  it.each(["issues/abc", `issues/${issueId}/x`, "issues/0000000A-0000-4000-8000-00000000010B", "issues/"])("rejects %s", (path) => {
    expect(parseRoute(path)).toBeNull();
  });
});
