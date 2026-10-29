import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";
import type { BasisVersionItem } from "./basis-versions-controller.js";
import { projectSettingsMessages as msg } from "./project-settings-messages.js";

type ReferenceDto = BridgeResult<"shared.listReferences">["items"][number];
export type BasisProposeApi = { shared: Pick<BridgeApi["shared"], "listReferences" | "createBasisVersion"> };
/** The slice of the #360 list controller a proposal needs. */
export interface BasisListSink {
  prepend(item: BasisVersionItem): void;
}

export const REFERENCE_PAGE_SIZE = 100;
export const MAX_SOURCES = 100;
export const ASSUMPTIONS_LIMIT = 4000;

/** What the form shows for one approved reference. */
export interface BasisSource {
  id: string;
  sourceRevisionId: string;
  code: string;
  name: string;
  revision: number;
}

export interface BasisProposeState {
  sources: KeysetListState<BasisSource>;
  /** Selected sources in selection order; `inactive` once the server said they are no longer in force. */
  selected: readonly (BasisSource & { inactive: boolean })[];
  effectiveDate: string;
  assumptions: string;
  /** Message per JSON-pointer path ("/effectiveDate", "/assumptions"), from the client and the server. */
  fieldErrors: Readonly<Record<string, string>>;
  /** The selection is at the cap: remaining checkboxes are disabled. */
  atCap: boolean;
  saving: boolean;
  canSubmit: boolean;
  message: string | null;
  retryable: boolean;
}

const SOURCE_PATH = /^\/sourceRevisionIds\/(\d+)$/;

export function isRealDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

type ListPayload = { path: { projectId: string }; query: { status: string; limit: number; cursor?: string } };

/**
 * Propose-basis form logic for one project. Create a new controller when the project changes;
 * `dispose()` makes every late response a no-op.
 */
export class BasisProposeController {
  private readonly list: KeysetListController<BasisSource, ListPayload>;
  private readonly listeners = new Set<() => void>();
  private readonly newIntentId: () => string;
  private readonly canSubmitNow: () => boolean;
  /** Selection order; the sources are kept so a reload cannot lose a selected label. */
  private selection: BasisSource[] = [];
  private inactive = new Set<string>();
  private effectiveDate = "";
  private assumptions = "";
  private serverErrors: Record<string, string> = {};
  private saving = false;
  private message: string | null = null;
  private retryable = false;
  private intent: { id: string; key: string } | null = null;
  private disposed = false;
  private state: BasisProposeState;

  constructor(
    private readonly api: BasisProposeApi,
    private readonly projectId: string,
    private readonly basis: BasisListSink,
    options: { newIntentId?: () => string; canSubmit?: () => boolean } = {},
  ) {
    this.newIntentId = options.newIntentId ?? (() => globalThis.crypto.randomUUID());
    this.canSubmitNow = options.canSubmit ?? (() => true);
    this.list = new KeysetListController<BasisSource, ListPayload>(
      async (payload): Promise<KeysetFrame<BasisSource>> => {
        const frame = await this.api.shared.listReferences(payload);
        if ("error" in frame) return frame;
        return {
          result: {
            items: frame.result.items
              .filter((r: ReferenceDto) => r.projectId === this.projectId)
              .map((r) => ({ id: r.id, sourceRevisionId: r.sourceRevisionId, code: r.code, name: r.title, revision: r.revision })),
            nextCursor: frame.result.nextCursor,
          },
        };
      },
      (cursor) => {
        const query: ListPayload["query"] = { status: "APPROVED_ACTIVE", limit: REFERENCE_PAGE_SIZE };
        if (cursor !== null) query.cursor = cursor;
        return { path: { projectId: this.projectId }, query };
      },
    );
    this.list.subscribe(() => this.publish());
    this.state = this.snapshot();
  }

  getState = (): BasisProposeState => {
    // The page's offline gate can change without an edit.
    if (!this.disposed) {
      const canSubmit = this.computeCanSubmit();
      if (canSubmit !== this.state.canSubmit) this.state = { ...this.state, canSubmit };
    }
    return this.state;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  refreshAvailability(): void {
    if (!this.disposed) this.publish();
  }

  load(): Promise<void> {
    return this.list.reload();
  }

  loadMore(): Promise<void> {
    return this.list.loadMore();
  }

  toggleSource(source: BasisSource): void {
    if (this.disposed || this.saving) return;
    const at = this.selection.findIndex((s) => s.sourceRevisionId === source.sourceRevisionId);
    if (at >= 0) {
      this.selection = this.selection.filter((_, i) => i !== at);
      this.inactive.delete(source.sourceRevisionId);
    } else if (this.selection.length < MAX_SOURCES) {
      this.selection = [...this.selection, source];
    } else return;
    this.edited();
  }

  setEffectiveDate(value: string): void {
    if (this.disposed || this.saving) return;
    this.effectiveDate = value;
    delete this.serverErrors["/effectiveDate"];
    this.edited();
  }

  setAssumptions(value: string): void {
    if (this.disposed || this.saving) return;
    this.assumptions = value;
    delete this.serverErrors["/assumptions"];
    this.edited();
  }

  async submit(): Promise<void> {
    if (this.disposed || this.saving || !this.computeCanSubmit()) return;
    const [first, ...rest] = new Set(this.selection.map((s) => s.sourceRevisionId));
    if (first === undefined) return;
    const sourceRevisionIds: [string, ...string[]] = [first, ...rest];
    const body = {
      sourceRevisionIds,
      effectiveDate: this.effectiveDate,
      ...(this.assumptions.trim() !== "" ? { assumptions: this.assumptions } : {}),
    };
    // Same body => same intent, so a retry after a lost reply is deduped by the server.
    const key = JSON.stringify(body);
    if (this.intent === null || this.intent.key !== key) this.intent = { id: this.newIntentId(), key };
    const intentId = this.intent.id;
    const sent = this.selection;
    this.saving = true;
    this.message = null;
    this.retryable = false;
    this.serverErrors = {};
    this.publish();
    let message: string | null = null;
    let retryable = false;
    let reloadSources = false;
    let created: BasisVersionItem | null = null;
    const serverErrors: Record<string, string> = {};
    const inactive = new Set(this.inactive);
    try {
      const frame = await this.api.shared.createBasisVersion({ path: { projectId: this.projectId }, body }, { intentId });
      if ("error" in frame) {
        const { statusCode, error } = frame;
        if (statusCode === 409 && error.code === "BASIS_SOURCE_NOT_ACTIVE") {
          message = msg.basisSourceNotActive;
          reloadSources = true;
        } else if (statusCode === 409 && error.code === "PROJECT_ARCHIVED") message = msg.archived;
        else if (statusCode === 403) message = msg.basisForbidden;
        else if (statusCode === 422) {
          let general = false;
          const errors = Array.isArray(error.fieldErrors) ? error.fieldErrors : [];
          for (const item of errors) {
            const path = typeof item === "object" && item !== null ? (item as { path?: unknown }).path : undefined;
            const index = typeof path === "string" ? SOURCE_PATH.exec(path)?.[1] : undefined;
            const source = index === undefined ? undefined : sent[Number(index)];
            if (source !== undefined) inactive.add(source.sourceRevisionId);
            else if (path === "/effectiveDate") serverErrors[path] = msg.basisInvalidDate;
            else if (path === "/assumptions") serverErrors[path] = msg.basisAssumptionsTooLong;
            else general = true;
          }
          if (general || errors.length === 0) message = msg.basisValidationFailed;
        } else if (statusCode >= 500 || error.code === "OFFLINE" || error.code === "DEADLINE_EXCEEDED" || error.retryable) {
          message = msg.basisSubmitRetryable;
          retryable = true;
        } else message = msg.basisSubmitFailed;
        // A 4xx verdict ends the intent; 5xx and transport failures retry under it.
        if (!retryable) this.intent = null;
      } else if (frame.result.projectId === this.projectId) {
        created = frame.result;
        this.intent = null;
      } else {
        message = msg.basisSubmitFailed;
        this.intent = null;
      }
    } catch {
      message = msg.basisSubmitRetryable;
      retryable = true;
    }
    if (this.disposed) return;
    this.saving = false;
    if (created !== null) {
      this.selection = [];
      this.inactive = new Set();
      this.effectiveDate = "";
      this.assumptions = "";
      this.serverErrors = {};
      this.message = msg.basisProposed;
      this.retryable = false;
      this.basis.prepend(created);
      this.publish();
      return;
    }
    this.inactive = inactive;
    this.serverErrors = serverErrors;
    this.message = message;
    this.retryable = retryable;
    this.publish();
    if (reloadSources) {
      await this.list.reload();
      if (this.disposed) return;
      // Only a complete list proves a selected source is gone.
      const { items, nextCursor } = this.list.getState();
      if (nextCursor === null) {
        const present = new Set(items.map((i) => i.sourceRevisionId));
        for (const s of this.selection) if (!present.has(s.sourceRevisionId)) this.inactive.add(s.sourceRevisionId);
        this.publish();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.list.dispose();
    this.listeners.clear();
  }

  private edited(): void {
    this.message = null;
    this.retryable = false;
    this.publish();
  }

  private clientErrors(): Record<string, string> {
    const errors: Record<string, string> = {};
    if (this.effectiveDate !== "" && !isRealDate(this.effectiveDate)) errors["/effectiveDate"] = msg.basisInvalidDate;
    if (this.assumptions.length > ASSUMPTIONS_LIMIT) errors["/assumptions"] = msg.basisAssumptionsTooLong;
    return errors;
  }

  private computeCanSubmit(): boolean {
    return !this.saving && this.selection.length >= 1 && this.selection.length <= MAX_SOURCES
      && isRealDate(this.effectiveDate) && this.assumptions.length <= ASSUMPTIONS_LIMIT && this.canSubmitNow();
  }

  private snapshot(): BasisProposeState {
    return {
      sources: this.list.getState(),
      selected: this.selection.map((s) => ({ ...s, inactive: this.inactive.has(s.sourceRevisionId) })),
      effectiveDate: this.effectiveDate,
      assumptions: this.assumptions,
      fieldErrors: { ...this.serverErrors, ...this.clientErrors() },
      atCap: this.selection.length >= MAX_SOURCES,
      saving: this.saving,
      canSubmit: this.computeCanSubmit(),
      message: this.message,
      retryable: this.retryable,
    };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of [...this.listeners]) l();
  }
}
