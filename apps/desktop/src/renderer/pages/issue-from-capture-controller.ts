import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { validateIssueCreate } from "@mach-bim/issue-core";
import type { CaptureViewpoint } from "./capture-controller";
import { buildIssueCreateBody, type IssueCreateValues } from "./issue-create-controller";
import type { IssueFromCaptureStep } from "./issue-from-capture-messages";

export type IssueFromCaptureApi = {
  assets: Pick<BridgeApi["assets"], "uploadViewpointImage">;
  shared: Pick<BridgeApi["shared"], "finalizeUpload" | "createViewpoint" | "createIssue">;
};

export interface IssueFromCaptureInput {
  projectId: string;
  capture: CaptureViewpoint;
  values: IssueCreateValues;
}

export type IssueFromCaptureState =
  | { kind: "idle" }
  | { kind: "running"; step: IssueFromCaptureStep }
  | { kind: "failed"; step: IssueFromCaptureStep; errorKind: string; canRetry: boolean }
  | { kind: "done"; issue: BridgeResult<"shared.createIssue"> };

interface Run {
  input: IssueFromCaptureInput;
  intents: Partial<Record<IssueFromCaptureStep, string>>;
  upload?: BridgeResult<"assets.uploadViewpointImage">;
  sourceRevisionId?: string;
  viewpointId?: string;
  failedStep: IssueFromCaptureStep;
}

type Frame<T> = { result: T } | { statusCode: number; error: { code: string } };

/** Uploads a capture, saves its viewpoint and creates the issue: four resumable remote calls. */
export class IssueFromCaptureController {
  private state: IssueFromCaptureState = { kind: "idle" };
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private run: Run | null = null;
  private fieldErrors: Readonly<Record<string, string>> = {};

  constructor(
    private readonly api: IssueFromCaptureApi,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
  ) {}

  getState = (): IssueFromCaptureState => this.state;

  getFieldErrors = (): Readonly<Record<string, string>> => this.fieldErrors;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Call on a model, project or capture change: drops the run and ignores late replies. */
  reset(): void {
    this.generation++;
    this.run = null;
    this.fieldErrors = {};
    this.setState({ kind: "idle" });
  }

  async submit(input: IssueFromCaptureInput): Promise<void> {
    if (this.state.kind === "running" || this.state.kind === "done") return;
    const run = this.run;
    if (run !== null && this.state.kind === "failed") {
      if (!this.state.canRetry) return;
      // Steps 1-3 do not depend on the form, so edited values only rebuild step 4; its intent is
      // renewed only if step 4 was already sent with the old values.
      if (JSON.stringify(run.input.values) !== JSON.stringify(input.values)) {
        if (!this.validate(input)) return;
        run.input = { ...run.input, values: input.values };
        if (run.intents[4] !== undefined) run.intents[4] = this.newIntentId();
      }
      await this.execute(run, run.failedStep);
      return;
    }
    if (!this.validate(input)) return;
    this.run = { input, intents: {}, failedStep: 1 };
    await this.execute(this.run, 1);
  }

  /** Resumes from the failed step with the same intent ids and bodies. */
  async retry(): Promise<void> {
    if (this.state.kind !== "failed" || !this.state.canRetry || this.run === null) return;
    await this.execute(this.run, this.run.failedStep);
  }

  private validate(input: IssueFromCaptureInput): boolean {
    // Preflight the form fields only: the MODEL source (binding id) comes from the capture, not the form.
    const checked = validateIssueCreate(buildIssueCreateBody(input.values, { kind: "GENERAL" as const }));
    const errors: Record<string, string> = {};
    if (!checked.ok) for (const e of checked.errors) errors[e.path] ??= e.code;
    this.fieldErrors = errors;
    // Notify so a form re-renders the field errors (or clears them); the run state is unchanged.
    for (const l of this.listeners) l();
    return checked.ok;
  }

  private issueBody(input: IssueFromCaptureInput, viewpointId: string) {
    const bindingId = input.capture.target?.context.bindingId ?? "";
    return buildIssueCreateBody(input.values, { kind: "MODEL" as const, bindingId }, { viewpointId });
  }

  private intent(run: Run, step: IssueFromCaptureStep): string {
    return (run.intents[step] ??= this.newIntentId());
  }

  private async execute(run: Run, from: IssueFromCaptureStep): Promise<void> {
    const generation = this.generation;
    const { projectId, capture } = run.input;
    const alive = () => generation === this.generation;
    const call = async <T>(step: IssueFromCaptureStep, fn: () => Promise<Frame<T>>): Promise<T | undefined> => {
      this.setState({ kind: "running", step });
      let code: string;
      try {
        const frame = await fn();
        if (!alive()) return undefined;
        if (!("error" in frame)) return frame.result;
        code = frame.error.code;
      } catch (e) {
        if (!alive()) return undefined;
        code = typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : "REQUEST_FAILED";
      }
      run.failedStep = step;
      const canRetry = !(step === 1 && code === "NOT_FOUND") && !(step === 3 && code === "VIEWPOINT_IMAGE_INVALID");
      this.setState({ kind: "failed", step, errorKind: code, canRetry });
      return undefined;
    };

    if (from <= 1) {
      const intentId = this.intent(run, 1);
      const r = await call(1, () =>
        this.api.assets.uploadViewpointImage({ projectId, viewpointId: capture.id }, { intentId }),
      );
      if (r === undefined) return;
      run.upload = r;
    }
    if (from <= 2 && run.upload !== undefined) {
      const { uploadId, sha256, sizeBytes } = run.upload;
      const intentId = this.intent(run, 2);
      const r = await call(2, () =>
        this.api.shared.finalizeUpload({ path: { projectId, uploadId }, body: { sha256, sizeBytes } }, { intentId }),
      );
      if (r === undefined) return;
      run.sourceRevisionId = r.sourceRevisionId;
    }
    if (from <= 3 && run.sourceRevisionId !== undefined) {
      const { target } = capture;
      if (target === undefined) return this.failMissingTarget(run);
      const body = {
        imageRevisionId: run.sourceRevisionId,
        imageSha256: capture.imageSha256,
        capturedAt: capture.capturedAt,
        sourceKind: "REVIT_CAPTURE" as const,
        target,
      };
      const intentId = this.intent(run, 3);
      const r = await call(3, () => this.api.shared.createViewpoint({ path: { projectId }, body }, { intentId }));
      if (r === undefined) return;
      run.viewpointId = r.id;
    }
    if (run.viewpointId !== undefined) {
      const body = this.issueBody(run.input, run.viewpointId);
      const intentId = this.intent(run, 4);
      const r = await call(4, () => this.api.shared.createIssue({ path: { projectId }, body }, { intentId }));
      if (r === undefined) return;
      this.setState({ kind: "done", issue: r });
    }
  }

  private failMissingTarget(run: Run): void {
    run.failedStep = 3;
    this.setState({ kind: "failed", step: 3, errorKind: "VIEWPOINT_BINDING_INVALID", canRetry: false });
  }

  private setState(state: IssueFromCaptureState): void {
    this.state = state;
    for (const l of this.listeners) l();
  }
}
