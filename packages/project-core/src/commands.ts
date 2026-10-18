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

export interface CreateProjectBody {
  code: string;
  name: string;
  ownerId: string;
  mode: ProjectMode;
  phase?: string;
  timezone: string;
  startDate?: string;
  endDate?: string;
}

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
  const dt = new Date(Date.UTC(y, mo - 1, d));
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
  const body: Record<string, unknown> = {
    code: input.code,
    name: input.name,
    ownerId: input.ownerId,
    mode: input.mode,
    timezone: input.timezone,
  };
  if (nonEmpty(input.phase)) body["phase"] = input.phase;
  if (nonEmpty(input.startDate)) body["startDate"] = input.startDate;
  if (nonEmpty(input.endDate)) body["endDate"] = input.endDate;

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
  // Every field was validated against project-create.json above.
  return { ok: true, payload: { body: body as unknown as CreateProjectBody } };
}

function commonErrors(input: { projectId: string; ifMatch: string }): ProjectFieldError[] {
  const errors: ProjectFieldError[] = [];
  if (!nonEmpty(input.projectId)) errors.push({ path: "/projectId", code: "required" });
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
