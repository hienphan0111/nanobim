import { validate } from "@mach-bim/contracts/browser";

// The server owns the transition rules; this only checks the request shape
// against issue-transition.json so the UI can show field errors early.
export interface TransitionInput {
  note?: string;
  evidenceRevisionIds?: string[];
  repairRevisionId?: string;
  newAssigneeId?: string;
}

export interface TransitionRequest {
  issueId: string;
  body: Record<string, unknown>;
}

export interface TransitionFieldError {
  path: string;
  code: string;
}

export type BuildTransitionResult =
  | { ok: true; request: TransitionRequest }
  | { ok: false; errors: TransitionFieldError[] };

export const MAX_NOTE_LENGTH = 10_000;
export const MAX_EVIDENCE_IDS = 10;

export type TransitionNoteMode = "none" | "optional" | "required";

/** Which inputs a transition form shows. Display hints only; the server decides. */
export interface TransitionFormSpec {
  readonly note: TransitionNoteMode;
  /** Minimum number of evidence ids (0 = the picker is optional). */
  readonly evidenceMin: number;
  /** VERIFY_CLOSE: a repair revision id may replace the evidence. */
  readonly repairAllowed: boolean;
  readonly assigneePicker: "none" | "required";
}

const NOTE_REQUIRED: TransitionFormSpec = { note: "required", evidenceMin: 0, repairAllowed: false, assigneePicker: "none" };
const SPECS: Readonly<Record<string, TransitionFormSpec>> = {
  TRIAGE: { note: "optional", evidenceMin: 0, repairAllowed: false, assigneePicker: "none" },
  START: { note: "optional", evidenceMin: 0, repairAllowed: false, assigneePicker: "none" },
  SUBMIT: { ...NOTE_REQUIRED, evidenceMin: 1 },
  VERIFY_CLOSE: { ...NOTE_REQUIRED, evidenceMin: 1, repairAllowed: true },
  REOPEN: NOTE_REQUIRED,
  REASSIGN: { ...NOTE_REQUIRED, assigneePicker: "required" },
};

export function transitionFormSpec(action: string): TransitionFormSpec {
  return SPECS[action] ?? SPECS.TRIAGE!;
}

export interface TransitionContext {
  /** Current assignee, so REASSIGN to the same person is caught early. */
  readonly currentAssigneeId?: string | null;
}

export function buildTransitionRequest(
  issueId: string,
  target: string,
  input: TransitionInput,
  context: TransitionContext = {},
): BuildTransitionResult {
  const spec = SPECS[target];
  // Known actions default the omitted optional inputs; unknown ones stay raw so the schema reports them.
  const body: Record<string, unknown> = {
    ...(spec ? { evidenceRevisionIds: [] } : {}),
    ...(spec && spec.note !== "required" ? { note: "" } : {}),
    ...input,
    action: target,
  };
  const errors: TransitionFieldError[] = [];
  const result = validate("issue-transition", body);
  if (!result.ok) errors.push(...result.errors.map(({ path, code }) => ({ path, code })));
  const has = (path: string) => errors.some((e) => e.path === path);
  const add = (path: string, code: string) => {
    if (!has(path)) errors.push({ path, code });
  };

  const note = typeof body.note === "string" ? body.note : "";
  const evidence = Array.isArray(body.evidenceRevisionIds) ? (body.evidenceRevisionIds as string[]) : [];
  if (spec) {
    if (spec.note === "required" && note.trim() === "") add("/note", "required");
    const hasRepair = spec.repairAllowed && typeof input.repairRevisionId === "string" && input.repairRevisionId !== "";
    if (evidence.length < spec.evidenceMin && !hasRepair) add("/evidenceRevisionIds", "required");
    if (spec.assigneePicker === "required") {
      if (!input.newAssigneeId) add("/newAssigneeId", "required");
      else if (input.newAssigneeId === context.currentAssigneeId) add("/newAssigneeId", "unchanged");
    }
  }
  if (note.length > MAX_NOTE_LENGTH) add("/note", "maxLength");
  if (evidence.length > MAX_EVIDENCE_IDS) add("/evidenceRevisionIds", "maxItems");
  else if (new Set(evidence).size !== evidence.length) add("/evidenceRevisionIds", "uniqueItems");

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, request: { issueId, body } };
}

export type TransitionFormField = "action" | "note" | "evidence" | "repair" | "assignee" | "form";

/**
 * Maps a server 422 pointer (`/evidenceRevisionIds/3`, or `/body/note`) to a
 * form field key; unknown pointers get the generic `form` key.
 */
export function mapServerPointer(pointer: string): TransitionFormField {
  const first = pointer.replace(/^\/body(?=\/|$)/, "").split("/")[1];
  switch (first) {
    case "action":
      return "action";
    case "note":
      return "note";
    case "evidenceRevisionIds":
      return "evidence";
    case "repairRevisionId":
      return "repair";
    case "newAssigneeId":
      return "assignee";
    default:
      return "form";
  }
}
