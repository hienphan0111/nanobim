import type { BridgeCommandPayload } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validate } from "@mach-bim/contracts/browser";
import { isValidTimezone } from "@mach-bim/settings-core";

export interface ProjectFieldError {
  path: string;
  code: string;
}

export type BuildResult<P> =
  | { ok: true; payload: P }
  | { ok: false; errors: ProjectFieldError[] };

export type ProjectMode = "DESIGN" | "MODEL_FROM_DESIGN";

export interface CreateProjectInput {
  code: string;
  name: string;
  ownerId: string;
  mode: string;
  timezone: string;
  phase?: string;
  startDate?: string;
  endDate?: string;
}

export type CreateProjectBody = BridgeCommandPayload<"shared.createProject">["body"];

/** Renderer shape: the main process adds Idempotency-Key. */
export interface CreateProjectPayload {
  body: CreateProjectBody;
}

export interface CloneProjectInput {
  projectId: string;
  ifMatch: string;
  newCode: string;
  newName: string;
  copyConfig: boolean;
  copyTemplates: boolean;
}

export interface CloneProjectPayload {
  path: { projectId: string };
  header: { "If-Match": string };
  body: { newCode: string; newName: string; copyConfig: boolean; copyTemplates: boolean };
}

export interface ArchiveProjectInput {
  projectId: string;
  ifMatch: string;
  reason: string;
}

export interface ArchiveProjectPayload {
  path: { projectId: string };
  header: { "If-Match": string };
  body: { reason: string };
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date written as YYYY-MM-DD. */
export function isValidCalendarDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(0);
  // setUTCFullYear preserves years 0–99; Date.UTC maps them to 1900–1999.
  dt.setUTCFullYear(y, mo - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function schemaErrors(name: string, body: unknown): ProjectFieldError[] {
  const result = validate(name, body);
  return result.ok ? [] : result.errors.map(({ path, code }) => ({ path, code }));
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** Fast client-side check; uniqueness, owner and membership rules stay on the server. */
export function buildCreateProjectPayload(input: CreateProjectInput): BuildResult<CreateProjectPayload> {
  const body = {
    code: input.code,
    name: input.name,
    ownerId: input.ownerId,
    mode: input.mode,
    timezone: input.timezone,
    ...(nonEmpty(input.phase) ? { phase: input.phase } : {}),
    ...(nonEmpty(input.startDate) ? { startDate: input.startDate } : {}),
    ...(nonEmpty(input.endDate) ? { endDate: input.endDate } : {}),
  };

  const errors = schemaErrors("project-create", body);
  const has = (path: string): boolean => errors.some((e) => e.path === path);
  const { timezone, startDate, endDate } = body;
  if (typeof timezone === "string" && !has("/timezone") && !isValidTimezone(timezone)) {
    errors.push({ path: "/timezone", code: "timezone" });
  }
  const startOk = typeof startDate === "string" && isValidCalendarDate(startDate);
  const endOk = typeof endDate === "string" && isValidCalendarDate(endDate);
  if (typeof startDate === "string" && !startOk && !has("/startDate")) {
    errors.push({ path: "/startDate", code: "format" });
  }
  if (typeof endDate === "string" && !endOk && !has("/endDate")) {
    errors.push({ path: "/endDate", code: "format" });
  }
  if (startOk && endOk && endDate < startDate) errors.push({ path: "/endDate", code: "beforeStart" });
  if (errors.length > 0) return { ok: false, errors };
  const { mode } = body;
  if (mode !== "DESIGN" && mode !== "MODEL_FROM_DESIGN") {
    return { ok: false, errors: [{ path: "/mode", code: "enum" }] };
  }
  return { ok: true, payload: { body: { ...body, mode } } };
}

// Matches the UUID format accepted by the contracts validator.
const UUID_RE = /^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function commonErrors(input: { projectId: string; ifMatch: string }): ProjectFieldError[] {
  const errors: ProjectFieldError[] = [];
  if (!nonEmpty(input.projectId)) errors.push({ path: "/projectId", code: "required" });
  else if (!UUID_RE.test(input.projectId)) errors.push({ path: "/projectId", code: "format" });
  if (!nonEmpty(input.ifMatch)) errors.push({ path: "/ifMatch", code: "required" });
  return errors;
}

export function buildCloneProjectPayload(input: CloneProjectInput): BuildResult<CloneProjectPayload> {
  const body = {
    newCode: input.newCode,
    newName: input.newName,
    copyConfig: input.copyConfig,
    copyTemplates: input.copyTemplates,
  };
  const errors = [...commonErrors(input), ...schemaErrors("project-clone", body)];
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: { path: { projectId: input.projectId }, header: { "If-Match": input.ifMatch }, body },
  };
}

export function buildArchiveProjectPayload(input: ArchiveProjectInput): BuildResult<ArchiveProjectPayload> {
  const body = { reason: input.reason };
  const errors = [...commonErrors(input), ...schemaErrors("archive-command", body)];
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: { path: { projectId: input.projectId }, header: { "If-Match": input.ifMatch }, body },
  };
}
