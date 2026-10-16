export const MAX_URL_LENGTH = 2048;

const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "mailto:"]);

export interface ExternalLinkOptions {
  /** When set, `https:` links must target one of these hosts (case-insensitive, exact match). */
  allowedHosts?: string[];
  userGesture: boolean;
}

export type ExternalLinkResult =
  | { ok: true; url: string }
  | { ok: false; code: "LINK_NOT_ALLOWED"; reason: string };

function deny(reason: string): ExternalLinkResult {
  return { ok: false, code: "LINK_NOT_ALLOWED", reason };
}

export function checkExternalLink(url: string, options: ExternalLinkOptions): ExternalLinkResult {
  if (!options.userGesture) return deny("external links require a user gesture");
  if (typeof url !== "string") return deny("url must be a string");
  if (url.length > MAX_URL_LENGTH) return deny(`url exceeds ${MAX_URL_LENGTH} characters`);

  const trimmed = url.trim();
  if (/^[\\/]{2}/.test(trimmed)) return deny("UNC paths are not allowed");

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return deny("url is not a valid absolute URL");
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return deny(`scheme ${parsed.protocol} is not allowed`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return deny("urls with credentials are not allowed");
  }

  if (parsed.protocol === "https:") {
    if (options.allowedHosts !== undefined) {
      const allowed = options.allowedHosts.map((h) => h.toLowerCase());
      if (!allowed.includes(parsed.hostname.toLowerCase())) {
        return deny(`host ${parsed.hostname} is not in the allowlist`);
      }
    }
  }

  // Normalization percent-encodes non-ASCII characters, so the returned URL can outgrow the input.
  if (parsed.href.length > MAX_URL_LENGTH) return deny(`url exceeds ${MAX_URL_LENGTH} characters`);

  return { ok: true, url: parsed.href };
}
