// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PageOutlet, type PageProps } from "./registry.js";
import { NAV_GROUPS, ROUTE_META } from "../ui/route-meta.js";
import { desktopMessages } from "../messages.js";

const render = (route: string) => {
  const el = document.createElement("div");
  el.innerHTML = renderToStaticMarkup(<PageOutlet route={route} {...({} as PageProps)} />);
  return el;
};

describe("PageOutlet placeholder", () => {
  it.each(["qto", "overview"] as const)("renders heading and EmptyState for %s", (route) => {
    const el = render(route);
    const group = NAV_GROUPS.find((g) => g.routes.includes(route));
    expect(el.querySelectorAll("h1")).toHaveLength(1);
    expect(el.querySelector(".app-heading h1")?.textContent).toBe(ROUTE_META[route].label);
    expect(el.querySelector(".app-heading .eyebrow")?.textContent).toBe(group?.label);
    expect(el.querySelector(".empty-state strong")?.textContent).toBe(desktopMessages.pageUnavailable);
  });
});
