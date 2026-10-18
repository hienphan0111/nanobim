import { checkExternalLink } from "@mach-bim/desktop-policy";
import type { BridgeHandler } from "@mach-bim/bridge-core";

export interface OpenExternalOptions {
  openExternal: (url: string) => Promise<void>;
  /** `https:` links open only for these hosts; unset or empty denies every `https:` link. */
  allowedHosts?: readonly string[];
}

const DENIED = { ok: true, statusCode: 200, result: { opened: false } } as const;

/**
 * Policy rejections and open failures are success frames with `opened: false`;
 * the URL is never echoed. At most one open is in flight per renderer session.
 */
export function createOpenExternalHandler(options: OpenExternalOptions): BridgeHandler {
  const busySessions = new Set<string>();
  const allowedHosts = [...(options.allowedHosts ?? [])];
  return async (command) => {
    const session = command.rendererSessionId;
    if (busySessions.has(session)) return DENIED;
    const url = command.payload["url"];
    if (typeof url !== "string") return DENIED;
    const check = checkExternalLink(url, { allowedHosts, userGesture: true });
    if (!check.ok) return DENIED;
    busySessions.add(session);
    try {
      await options.openExternal(check.url);
      return { ok: true, statusCode: 200, result: { opened: true } };
    } catch {
      return DENIED;
    } finally {
      busySessions.delete(session);
    }
  };
}

/** Parses a comma-separated host list: trimmed, lower-cased, empties dropped. */
export function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
}
