import { validate } from "@mach-bim/contracts/browser";
import type { FieldError } from "@mach-bim/contracts/browser";
import type { BridgeCommandPayload } from "@mach-bim/contracts/src/generated/bridge-registry.js";

type Renderer<P> = P extends { header: infer H } ? Omit<P, "header"> & { header: Omit<H, "Idempotency-Key"> } : P;

export type GetJobPayload = BridgeCommandPayload<"shared.getJob">;
/** Renderer shape: main fills Idempotency-Key from the envelope intentId. */
export type CancelJobPayload = Renderer<BridgeCommandPayload<"shared.cancelJob">>;

/** The UI resolves error codes through its message catalog. */
export type PayloadFieldError = Pick<FieldError, "path" | "code">;
export type PayloadResult<P> = { ok: true; payload: P } | { ok: false; errors: PayloadFieldError[] };

export interface GetJobInput {
  projectId: string;
  jobId: string;
}
export interface CancelJobInput extends GetJobInput {
  reason: string;
  /** Opaque etag echoed from the job's last success frame; never derived from job fields. */
  ifMatch: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function idErrors(input: GetJobInput): PayloadFieldError[] {
  const errors: PayloadFieldError[] = [];
  for (const key of ["projectId", "jobId"] as const) {
    if (typeof input[key] !== "string" || !UUID.test(input[key])) {
      errors.push({ path: `/path/${key}`, code: "format" });
    }
  }
  return errors;
}

export function buildGetJobPayload(input: GetJobInput): PayloadResult<GetJobPayload> {
  const errors = idErrors(input);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, payload: { path: { projectId: input.projectId, jobId: input.jobId } } };
}

export function buildCancelJobPayload(input: CancelJobInput): PayloadResult<CancelJobPayload> {
  const errors = idErrors(input);
  if (typeof input.reason !== "string" || input.reason.trim() === "") {
    errors.push({ path: "/body/reason", code: "required" });
  } else {
    const body = validate("job-cancel", { reason: input.reason });
    if (!body.ok) errors.push(...body.errors.map(({ path, code }) => ({ path: `/body${path}`, code })));
  }
  if (typeof input.ifMatch !== "string" || input.ifMatch.trim() === "") {
    errors.push({ path: "/header/If-Match", code: "required" });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: {
      path: { projectId: input.projectId, jobId: input.jobId },
      header: { "If-Match": input.ifMatch },
      body: { reason: input.reason },
    },
  };
}
