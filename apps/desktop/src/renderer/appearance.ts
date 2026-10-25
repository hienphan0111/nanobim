import { resolveTheme, type UserPreferences } from "@mach-bim/settings-core";

export function applyAppearance(
  prefs: Pick<UserPreferences, "density" | "theme">,
  root: HTMLElement = document.documentElement,
): void {
  root.dataset.density = prefs.density === "COMPACT" ? "compact" : "comfortable";
  const theme = resolveTheme(prefs.theme);
  if (theme === "light" || theme === "dark") root.dataset.theme = theme;
  else delete root.dataset.theme;
}
