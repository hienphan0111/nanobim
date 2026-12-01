// Baseline route table for the desktop app (PRD 01 "Mỗi trang phải đi tới đâu").
//
// Disciplines and design topics were extracted from `designCatalog` in
// docs/prd/reference/baseline-ui.html: each top-level key of the catalog is a
// discipline and each `{id: ...}` entry of its `topics` array is a topic, in
// source order. Result: 4 disciplines x 3 topics = 12 design topics.

export const ROUTE_IDS = [
  "project",
  "overview",
  "model-check",
  "design-review",
  "issues",
  "cad-bim",
  "design",
  "qto",
  "knowledge",
  "tools-skills",
  "families",
  "history",
  "project-management",
  "project-settings",
  "app-settings",
] as const;

export type RouteId = (typeof ROUTE_IDS)[number];

export const DESIGN_TOPICS = {
  electrical: ["lighting", "power", "voltage-drop"],
  hvac: ["cooling", "ventilation", "duct"],
  plumbing: ["water", "drainage", "pumps"],
  fire: ["sprinkler", "hydrants", "reserve"],
} as const;

export type Discipline = keyof typeof DESIGN_TOPICS;
export type DesignTopic = (typeof DESIGN_TOPICS)[Discipline][number];

export const DISCIPLINES = Object.keys(DESIGN_TOPICS) as readonly Discipline[];

export const TOOLS_SKILLS_SUBROUTES = ["tools", "skills"] as const;
export type ToolsSkillsSub = (typeof TOOLS_SKILLS_SUBROUTES)[number];

export type SimpleRouteId = Exclude<RouteId, "design" | "tools-skills" | "issues">;

type DesignRoute = {
  [D in Discipline]: { id: "design"; discipline: D; topic: (typeof DESIGN_TOPICS)[D][number] };
}[Discipline];

export type Route =
  | { id: SimpleRouteId }
  | DesignRoute
  | { id: "tools-skills"; sub?: ToolsSkillsSub }
  /** `issues` opens the list of the current project; `issues/<issueId>` also opens that issue's detail. */
  | { id: "issues"; issueId?: string };

const SEGMENT = /^[a-z0-9-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function includes<T extends string>(list: readonly T[], value: string): value is T {
  return list.some((item) => item === value);
}

function isDesignRoute(route: { id: "design"; discipline: Discipline; topic: string }): route is DesignRoute {
  return includes(DESIGN_TOPICS[route.discipline], route.topic);
}

/** Parses a route path such as `issues` or `design/hvac/duct`; returns null if invalid. */
export function parseRoute(path: unknown): Route | null {
  if (typeof path !== "string") return null;
  const parts = path.split("/");
  if (!parts.every((p) => SEGMENT.test(p))) return null;
  const [id, a, b, ...rest] = parts;
  if (rest.length > 0 || id === undefined || !includes(ROUTE_IDS, id)) return null;

  if (id === "design") {
    if (a === undefined) {
      return b === undefined ? defaultDesign() : null;
    }
    if (b === undefined || !includes(DISCIPLINES, a)) return null;
    const route = { id, discipline: a, topic: b } as const;
    return isDesignRoute(route) ? route : null;
  }
  if (id === "tools-skills") {
    if (a === undefined) return { id };
    if (b !== undefined || !includes(TOOLS_SKILLS_SUBROUTES, a)) return null;
    return { id, sub: a };
  }
  if (id === "issues") {
    if (a === undefined) return { id };
    return b === undefined && UUID.test(a) ? { id, issueId: a } : null;
  }
  if (a !== undefined) return null;
  return { id };
}

function defaultDesign(): Route {
  const discipline = "electrical";
  return { id: "design", discipline, topic: DESIGN_TOPICS[discipline][0] };
}

/** Formats a route as a path; inverse of `parseRoute`. */
export function buildRoute(route: Route): string {
  switch (route.id) {
    case "design":
      return `design/${route.discipline}/${route.topic}`;
    case "tools-skills":
      return route.sub ? `tools-skills/${route.sub}` : "tools-skills";
    case "issues":
      return route.issueId === undefined ? "issues" : `issues/${route.issueId}`;
    default:
      return route.id;
  }
}
