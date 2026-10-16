import { checkExternalLink, type ExternalLinkOptions } from "./external-links.js";
import { isAppUrl } from "./origin.js";

export type NavigationDecision = "allow" | "deny";

export interface WindowOpenDecision {
  action: "deny";
  openExternal?: string;
}

export function decideNavigation(url: string): NavigationDecision {
  return isAppUrl(url) ? "allow" : "deny";
}

/**
 * `window.open` is always denied; an allowed external link is handed back so the
 * caller can open it in the OS browser. The caller must report whether the open was
 * user-initiated: Electron also invokes the window-open handler for script-driven opens.
 */
export function decideWindowOpen(url: string, options: ExternalLinkOptions): WindowOpenDecision {
  const result = checkExternalLink(url, options);
  return result.ok ? { action: "deny", openExternal: result.url } : { action: "deny" };
}
