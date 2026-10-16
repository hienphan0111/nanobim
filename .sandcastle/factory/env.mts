import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Load `.sandcastle/.env` into `process.env` for host-side tooling (doctor, gh
 * lookups). Sandcastle resolves the same file for the sandbox on its own; this
 * only makes the values visible to the orchestrator. Existing env vars win.
 */
export function loadDotEnv(repoDir = process.cwd()): Record<string, string> {
  const file = join(repoDir, ".sandcastle", ".env");
  const loaded: Record<string, string> = {};
  if (!existsSync(file)) return loaded;

  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted) value = value.slice(1, -1);
    if (!key || !value) continue;
    loaded[key] = value;
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return loaded;
}

export const envOr = (key: string, fallback: string): string =>
  process.env[key]?.trim() || fallback;

export const envInt = (key: string, fallback: number): number => {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

export const envBool = (key: string, fallback: boolean): boolean => {
  const raw = process.env[key]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
};

/** List values are separated by `;;` so individual entries may contain spaces. */
export const envList = (key: string, fallback: string[]): string[] => {
  const raw = process.env[key];
  // Set but empty means an explicitly empty list, e.g. `FACTORY_COPY_TO_WORKTREE=`.
  if (raw === undefined) return fallback;
  return raw
    .split(";;")
    .map((s) => s.trim())
    .filter(Boolean);
};

export function oneOf<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  throw new Error(
    `${key}=${raw} is not valid. Allowed values: ${allowed.join(", ")}`,
  );
}
