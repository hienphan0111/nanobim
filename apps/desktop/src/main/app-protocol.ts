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

const IMAGE_PATH = /^\/__viewpoint-image\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export type AppRoute =
  | { kind: "image"; bytes: Uint8Array; headers: Record<string, string> }
  | { kind: "file"; file: string }
  | { kind: "not-found" };

export const VIEWPOINT_IMAGE_HEADERS: Record<string, string> = {
  "Content-Type": "image/png",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

/** Routes an app:// request: viewpoint image handles are answered from memory, everything else from `root`. */
export function routeAppRequest(
  root: string,
  rawUrl: string,
  images: { get(id: string): Uint8Array | undefined; mediaTypeOf?(id: string): string | undefined },
): AppRoute {
  let url: URL | undefined;
  try {
    url = new URL(rawUrl);
  } catch {
    url = undefined;
  }
  if (url && url.protocol === `${APP_SCHEME}:` && url.hostname === APP_HOST) {
    const match = IMAGE_PATH.exec(url.pathname);
    if (match) {
      const bytes = images.get(match[1]!.toLowerCase());
      if (!bytes) return { kind: "not-found" };
      const mediaType = images.mediaTypeOf?.(match[1]!.toLowerCase());
      const headers = { ...VIEWPOINT_IMAGE_HEADERS, ...(mediaType === "image/jpeg" ? { "Content-Type": "image/jpeg" } : {}) };
      return { kind: "image", bytes, headers };
    }
    if (url.pathname.startsWith("/__viewpoint-image")) return { kind: "not-found" };
  }
  const file = resolveAppFile(root, rawUrl);
  return file ? { kind: "file", file } : { kind: "not-found" };
}
