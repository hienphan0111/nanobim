import { checkExternalLink } from "./external-links.js";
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
 * caller can open it in the OS browser. The call is treated as user-initiated,
 * since Electron only invokes the handler for user-triggered opens.
 */
export function decideWindowOpen(url: string, allowedHosts?: string[]): WindowOpenDecision {
  const result = checkExternalLink(url, { userGesture: true, ...(allowedHosts && { allowedHosts }) });
  return result.ok ? { action: "deny", openExternal: result.url } : { action: "deny" };
}
