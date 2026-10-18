import path from "node:path";
import { APP_ORIGIN } from "@mach-bim/desktop-policy";

export const APP_SCHEME = "app";
const APP_HOST = new URL(APP_ORIGIN).host;

/** Maps an app:// URL to a file inside `root`; null for other hosts, traversal or malformed URLs. */
export function resolveAppFile(root: string, rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.hostname !== APP_HOST) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return null;
  const base = path.resolve(root);
  const file = path.resolve(base, `.${pathname === "/" ? "/index.html" : pathname}`);
  return file.startsWith(base + path.sep) ? file : null;
}
