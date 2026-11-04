import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { openDocumentsMessages as messages } from "./open-documents-messages.js";

export type OpenDocumentsApi = {
  local: Pick<BridgeApi["local"], "listOpenDocuments">;
  shared: Pick<BridgeApi["shared"], "listModels" | "bindModel">;
};

type BindPayload = NonNullable<Parameters<BridgeApi["shared"]["bindModel"]>[0]>;

type OpenDocument = BridgeResult<"local.listOpenDocuments">["items"][number];

export interface OpenDocumentsClock<H = unknown> {
  setTimeout(fn: () => void, ms: number): H;
  clearTimeout(handle: H): void;
}

export interface OpenDocumentsVisibility {
  isVisible(): boolean;
  subscribe(cb: () => void): () => void;
}

export interface OpenDocumentsDeps {
  api: OpenDocumentsApi;
  projectId: string;
  clock: OpenDocumentsClock;
  visibility: OpenDocumentsVisibility;
  newIntentId(): string;
}

export type OpenDocumentStatus = "BOUND" | "UNBOUND" | "SESSION_ONLY";

/** What the component sees; the documentKey is deliberately absent. */
export interface OpenDocumentRow {
  rowId: string;
  displayName: string;
  revitMajor: number;
  epoch: number;
  active: boolean;
  status: OpenDocumentStatus;
  bindError?: string;
  binding: boolean;
}

export interface OpenDocumentsView {
  loading: boolean;
  /** Section-level load error message, or null. */
  error: string | null;
  rows: readonly OpenDocumentRow[];
}

export const OPEN_DOCUMENTS_POLL_INTERVAL_MS = 15_000;
export const BINDINGS_PAGE_SIZE = 100;
export const BINDINGS_MAX_PAGES = 10;

const SUPERSEDED = Symbol("superseded");
type BindingsResult = ReadonlySet<string> | null | typeof SUPERSEDED;

const identityOf = (kind: string, key: string): string => `${kind}\u0000${key}`;

function listErrorMessage(statusCode: number, code: string): string {
  if (statusCode === 409 && code === "DEVICE_NOT_ENROLLED") return messages.deviceNotEnrolled;
  if (statusCode === 503 && code === "AGENT_UNAVAILABLE") return messages.agentUnavailable;
  if (statusCode === 400) return messages.invalid;
  return messages.loadFailed;
}

type BindOutcome = { kind: "success" } | { kind: "error"; message: string };

function bindOutcome(statusCode: number, code: string): BindOutcome {
  // MODEL_ALREADY_BOUND means already bound to this project: the goal is met.
  if (statusCode === 409 && code === "MODEL_ALREADY_BOUND") return { kind: "success" };
  if (statusCode === 409 && code === "MODEL_BOUND_ELSEWHERE") return { kind: "error", message: messages.bindElsewhere };
  if (statusCode === 403) return { kind: "error", message: messages.bindForbidden };
  if (statusCode === 422 && code === "DEVICE_SESSION_INVALID") {
    return { kind: "error", message: messages.bindDeviceSessionInvalid };
  }
  return { kind: "error", message: messages.bindFailed };
}

/** Documents open in Revit joined with the project's model bindings, polled while visible. */
export class OpenDocumentsController {
  private readonly listeners = new Set<() => void>();
  private readonly unsubscribeVisibility: () => void;
  private view: OpenDocumentsView = { loading: false, error: null, rows: [] };
  private docs: readonly OpenDocument[] = [];
  private deviceId: string | null = null;
  private bound: ReadonlySet<string> = new Set();
  private readonly bindErrors = new Map<string, string>();
  private readonly intents = new Map<string, { intentId: string; payload: BindPayload }>();
  private readonly inFlight = new Set<string>();
  private pollSeq = 0;
  private bindingsSeq = 0;
  private latestBindings: Promise<BindingsResult> | null = null;
  private timer: unknown = null;
  private started = false;
  private disposed = false;

  constructor(private readonly deps: OpenDocumentsDeps) {
    this.unsubscribeVisibility = deps.visibility.subscribe(() => this.onVisibility());
  }

  getState = (): OpenDocumentsView => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    if (!this.deps.visibility.isVisible()) return;
    this.schedule();
    void this.poll();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.unsubscribeVisibility();
    this.listeners.clear();
  }

  async bind(rowId: string): Promise<void> {
    if (this.disposed || this.deviceId === null) return;
    const index = this.docs.findIndex((_, i) => rowIdOf(i) === rowId);
    const doc = this.docs[index];
    if (doc === undefined) return;
    const id = identityOf(doc.identityKind, doc.documentKey);
    if (this.statusOf(doc) !== "UNBOUND" || this.inFlight.has(id)) return;
    let intent = this.intents.get(id);
    if (intent === undefined) {
      // Main hashes the entire payload: retries must keep its metadata as well as the intentId.
      intent = {
        intentId: this.deps.newIntentId(),
        payload: {
          path: { projectId: this.deps.projectId },
          body: {
            documentKey: doc.documentKey,
            identityKind: doc.identityKind,
            deviceSessionId: this.deviceId,
            displayName: doc.displayName,
          },
        },
      };
      this.intents.set(id, intent);
    }
    this.inFlight.add(id);
    this.bindErrors.delete(id);
    this.publish();
    let outcome: BindOutcome;
    try {
      const frame = await this.deps.api.shared.bindModel(intent.payload, { intentId: intent.intentId });
      outcome = "error" in frame ? bindOutcome(frame.statusCode, frame.error.code) : { kind: "success" };
    } catch {
      outcome = { kind: "error", message: messages.bindFailed };
    }
    if (this.disposed) return;
    if (outcome.kind === "error") {
      this.inFlight.delete(id);
      // The intentId is kept so a retry is idempotent.
      if (this.docs.some((d) => identityOf(d.identityKind, d.documentKey) === id)) {
        this.bindErrors.set(id, outcome.message);
      }
      this.publish();
      return;
    }
    this.intents.delete(id);
    // Stay in flight until the bindings refresh lands, so the row never flashes UNBOUND and a click
    // in that gap cannot send a second bind with a fresh intentId.
    try {
      await this.refreshBindings();
    } finally {
      this.inFlight.delete(id);
    }
    if (!this.disposed) this.publish();
  }

  private onVisibility(): void {
    if (this.disposed || !this.started) return;
    if (!this.deps.visibility.isVisible()) {
      this.clearTimer();
      return;
    }
    this.clearTimer();
    this.schedule();
    void this.poll();
  }

  private schedule(): void {
    if (this.timer !== null || this.disposed || !this.deps.visibility.isVisible()) return;
    this.timer = this.deps.clock.setTimeout(() => {
      this.timer = null;
      if (this.disposed || !this.deps.visibility.isVisible()) return;
      this.schedule();
      void this.poll();
    }, OPEN_DOCUMENTS_POLL_INTERVAL_MS);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.deps.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private async poll(): Promise<void> {
    const seq = ++this.pollSeq;
    if (this.docs.length === 0 && this.view.error === null) this.setLoading(true);
    let error: string | null = null;
    let result: BridgeResult<"local.listOpenDocuments"> | null = null;
    try {
      const frame = await this.deps.api.local.listOpenDocuments({});
      if ("error" in frame) error = listErrorMessage(frame.statusCode, frame.error.code);
      else result = frame.result;
    } catch {
      error = messages.loadFailed;
    }
    if (this.stale(seq)) return;
    if (result === null) {
      this.docs = [];
      this.deviceId = null;
      // A failed read does not establish that a document disappeared; keep retry intents.
      this.view = { loading: false, error, rows: [] };
      this.notify();
      return;
    }
    const bindings = await this.fetchBindings();
    if (this.stale(seq)) return;
    if (bindings === null) {
      this.docs = [];
      this.deviceId = null;
      // A failed read does not establish that a document disappeared; keep retry intents.
      this.view = { loading: false, error: messages.loadFailed, rows: [] };
      this.notify();
      return;
    }
    this.docs = result.items;
    this.deviceId = result.deviceId;
    this.bound = bindings;
    this.pruneKeys();
    this.view = { ...this.buildView(), loading: false, error: null };
    this.notify();
  }

  private async refreshBindings(): Promise<void> {
    const bindings = await this.fetchBindings();
    if (this.disposed) return;
    if (bindings === null) this.view = { ...this.view, error: messages.loadFailed };
    else this.bound = bindings;
    this.publish();
  }

  private async fetchBindings(): Promise<ReadonlySet<string> | null> {
    let pending = this.scanBindings(++this.bindingsSeq);
    this.latestBindings = pending;
    for (;;) {
      const bindings = await pending;
      if (this.disposed) return null;
      // A poll or another successful bind may have replaced our scan. Wait for that result
      // so callers cannot clear the pending action or a load error using an older snapshot.
      if (pending !== this.latestBindings) {
        pending = this.latestBindings;
        continue;
      }
      return bindings === SUPERSEDED ? null : bindings;
    }
  }

  /** Pages through the project's bindings; null on failure or disposal, SUPERSEDED if a newer fetch started. */
  private async scanBindings(seq: number): Promise<BindingsResult> {
    const set = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < BINDINGS_MAX_PAGES; page++) {
      try {
        const query: { limit: number; cursor?: string } = { limit: BINDINGS_PAGE_SIZE };
        if (cursor !== null) query.cursor = cursor;
        const frame = await this.deps.api.shared.listModels({ path: { projectId: this.deps.projectId }, query });
        if (this.disposed) return null;
        if (seq !== this.bindingsSeq) return SUPERSEDED;
        if ("error" in frame) return null;
        for (const m of frame.result.items) {
          if (m.projectId === this.deps.projectId) set.add(identityOf(m.identityKind, m.documentKey));
        }
        cursor = frame.result.nextCursor;
      } catch {
        if (this.disposed) return null;
        if (seq !== this.bindingsSeq) return SUPERSEDED;
        return null;
      }
      if (cursor === null) break;
    }
    return set;
  }

  private stale(seq: number): boolean {
    return this.disposed || seq !== this.pollSeq;
  }

  private statusOf(doc: OpenDocument): OpenDocumentStatus {
    if (doc.identityKind === "SESSION_ONLY") return "SESSION_ONLY";
    return this.bound.has(identityOf(doc.identityKind, doc.documentKey)) ? "BOUND" : "UNBOUND";
  }

  /** Drops intents and errors of rows that are gone. */
  private pruneKeys(): void {
    const live = new Set(this.docs.map((d) => identityOf(d.identityKind, d.documentKey)));
    for (const map of [this.intents, this.bindErrors]) {
      for (const k of [...map.keys()]) if (!live.has(k)) map.delete(k);
    }
  }

  private buildView(): Pick<OpenDocumentsView, "rows"> {
    const rows = this.docs.map((doc, i): OpenDocumentRow => {
      const id = identityOf(doc.identityKind, doc.documentKey);
      const row: OpenDocumentRow = {
        rowId: rowIdOf(i),
        displayName: doc.displayName,
        revitMajor: doc.revitMajor,
        epoch: doc.epoch,
        active: doc.active,
        status: this.statusOf(doc),
        binding: this.inFlight.has(id),
      };
      const bindError = this.bindErrors.get(id);
      if (bindError !== undefined) row.bindError = bindError;
      return row;
    });
    return { rows };
  }

  private setLoading(loading: boolean): void {
    this.view = { ...this.view, loading };
    this.notify();
  }

  private publish(): void {
    this.view = { ...this.view, ...this.buildView() };
    this.notify();
  }

  private notify(): void {
    if (this.disposed) return;
    for (const l of this.listeners) l();
  }
}

function rowIdOf(index: number): string {
  return `row-${index}`;
}
