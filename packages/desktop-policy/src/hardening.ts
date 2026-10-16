export type BuildMode = "production" | "development";

export const SECURE_WEB_PREFERENCES = Object.freeze({
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  devTools: false,
});

export interface CspOptions {
  readonly mode: BuildMode;
  /** Dev server origin (e.g. http://localhost:5173). Honoured only in development mode. */
  readonly devServerOrigin?: string;
}

function parseDevOrigin(raw: string): { http: string; ws: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("devServerOrigin is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("devServerOrigin must be http or https");
  }
  if (url.origin !== raw.replace(/\/$/, "")) {
    throw new Error("devServerOrigin must be a bare origin");
  }
  const wsProtocol = url.protocol === "https:" ? "wss:" : "ws:";
  return { http: url.origin, ws: `${wsProtocol}//${url.host}` };
}

export function buildCsp(options: CspOptions): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'"],
    "style-src": ["'self'"],
    "img-src": ["'self'", "data:"],
    "font-src": ["'self'"],
    "connect-src": ["'self'"],
    "worker-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'none'"],
    "form-action": ["'none'"],
    "frame-ancestors": ["'none'"],
  };
  if (options.mode === "development") {
    directives["style-src"]!.push("'unsafe-inline'");
    if (options.devServerOrigin !== undefined) {
      const dev = parseDevOrigin(options.devServerOrigin);
      directives["script-src"]!.push(dev.http);
      directives["style-src"]!.push(dev.http);
      directives["connect-src"]!.push(dev.http, dev.ws);
    }
  }
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.join(" ")}`)
    .join("; ");
}

export const REQUIRED_FUSES: Readonly<Record<string, boolean>> = Object.freeze({
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  OnlyLoadAppFromAsar: true,
  EnableEmbeddedAsarIntegrityValidation: true,
  EnableCookieEncryption: true,
});

export interface HardeningViolation {
  readonly key: string;
  readonly expected: boolean;
  /** `undefined` when the setting is missing or not a boolean. */
  readonly actual: boolean | undefined;
}

function diff(required: Readonly<Record<string, boolean>>, actual: Readonly<Record<string, unknown>>) {
  const violations: HardeningViolation[] = [];
  for (const [key, expected] of Object.entries(required)) {
    const value = Object.hasOwn(actual, key) ? actual[key] : undefined;
    if (value !== expected) {
      violations.push({ key, expected, actual: typeof value === "boolean" ? value : undefined });
    }
  }
  return violations;
}

export function verifyFuses(actual: Readonly<Record<string, boolean>>): HardeningViolation[] {
  return diff(REQUIRED_FUSES, actual);
}

export function verifyWebPreferences(
  prefs: Readonly<Record<string, unknown>>,
  mode: BuildMode,
): HardeningViolation[] {
  const { devTools, ...always } = SECURE_WEB_PREFERENCES;
  const required: Record<string, boolean> = mode === "production" ? { ...always, devTools } : always;
  return diff(required, prefs);
}
