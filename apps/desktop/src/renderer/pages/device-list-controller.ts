import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";

type RawDevice = BridgeResult<"shared.listDevices">["items"][number];
export type DeviceStatus = RawDevice["status"];
export type DeviceListApi = Pick<BridgeApi["shared"], "listDevices" | "revokeDevice">;
type ListPayload = NonNullable<Parameters<BridgeApi["shared"]["listDevices"]>[0]>;

/** Only the rendered columns; `id` is the deviceId so hostnames may repeat. */
export interface DeviceItem {
  id: string;
  hostname: string;
  osBuild: string;
  status: DeviceStatus;
  lastSeen: string;
  agentBuildHash: string;
}

export const DEVICE_PAGE_SIZE = 50;
export const DEVICE_STATUSES: readonly DeviceStatus[] = ["ACTIVE", "EXPIRED", "REVOKED"];

export interface DeviceListState {
  status: DeviceStatus | null;
  list: KeysetListState<DeviceItem>;
  revoke: RevokeState;
}

export type RevokeMessage = "success" | "forbidden" | "notFound" | "failed";

export interface RevokeState {
  /** Row awaiting the user's confirmation. */
  confirming: string | null;
  /** Row whose revoke request is in flight. */
  pending: string | null;
  message: RevokeMessage | null;
}

const FORBIDDEN_CODES: ReadonlySet<string> = new Set(["FORBIDDEN", "ACCESS_DENIED", "403"]);
const NOT_FOUND_CODES: ReadonlySet<string> = new Set(["NOT_FOUND", "404"]);

/** Device list for the caller; no userId is sent or read (the server scopes by token and decides who may revoke). */
export class DeviceListController {
  private status: DeviceStatus | null = null;
  private readonly list: KeysetListController<DeviceItem, ListPayload>;
  private readonly listeners = new Set<() => void>();
  private state: DeviceListState;
  private revoke: RevokeState = { confirming: null, pending: null, message: null };
  /** One intentId per confirmed action (per deviceId); kept until success or cancel so retries reuse it. */
  private readonly intents = new Map<string, string>();
  private disposed = false;

  constructor(
    private readonly api: DeviceListApi,
    private readonly newIntentId: () => string = () => globalThis.crypto.randomUUID(),
  ) {
    this.list = new KeysetListController<DeviceItem, ListPayload>(
      async (payload): Promise<KeysetFrame<DeviceItem>> => {
        const frame = await api.listDevices(payload);
        if ("error" in frame) return frame;
        return {
          result: {
            items: frame.result.items.map((d) => ({
              id: d.deviceId,
              hostname: d.hostname,
              osBuild: d.osBuild,
              status: d.status,
              lastSeen: d.lastSeen,
              agentBuildHash: d.agentBuildHash,
            })),
            nextCursor: frame.result.nextCursor,
          },
        };
      },
      (cursor) => {
        const query: ListPayload["query"] = { limit: DEVICE_PAGE_SIZE };
        if (this.status !== null) query.status = this.status;
        if (cursor !== null) query.cursor = cursor;
        return { query };
      },
    );
    this.state = this.snapshot();
    this.list.subscribe(() => this.publish());
  }

  getState = (): DeviceListState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  load(): Promise<void> {
    return this.list.reload();
  }

  setStatus(status: DeviceStatus | null): Promise<void> {
    this.status = status;
    return this.list.reload();
  }

  loadMore(): Promise<void> {
    return this.list.loadMore();
  }

  requestRevoke(deviceId: string): void {
    if (this.disposed || this.revoke.pending !== null) return;
    this.setRevoke({ confirming: deviceId, pending: null, message: null });
  }

  cancelRevoke(): void {
    if (this.disposed || this.revoke.pending !== null) return;
    if (this.revoke.confirming !== null) this.intents.delete(this.revoke.confirming);
    this.setRevoke({ confirming: null, pending: null, message: null });
  }

  async confirmRevoke(): Promise<void> {
    const deviceId = this.revoke.confirming;
    if (this.disposed || deviceId === null || this.revoke.pending !== null) return;
    let intentId = this.intents.get(deviceId);
    if (intentId === undefined) {
      intentId = this.newIntentId();
      this.intents.set(deviceId, intentId);
    }
    this.setRevoke({ confirming: deviceId, pending: deviceId, message: null });
    let message: RevokeMessage = "success";
    try {
      const frame = await this.api.revokeDevice({ path: { deviceId } }, { intentId });
      if ("error" in frame) {
        const code = frame.error.code;
        if (frame.statusCode === 403 || FORBIDDEN_CODES.has(code)) message = "forbidden";
        else if (frame.statusCode === 404 || NOT_FOUND_CODES.has(code)) message = "notFound";
        else message = "failed";
      }
    } catch {
      message = "failed";
    }
    if (this.disposed) return;
    if (message === "failed") {
      // Keep confirming and the intentId so a retry of this action is idempotent.
      this.setRevoke({ confirming: deviceId, pending: null, message });
      return;
    }
    this.intents.delete(deviceId);
    this.setRevoke({ confirming: null, pending: null, message });
    if (message === "success") await this.list.reload();
  }

  dispose(): void {
    this.disposed = true;
    this.intents.clear();
    this.list.dispose();
    this.listeners.clear();
  }

  private snapshot(): DeviceListState {
    return { status: this.status, list: this.list.getState(), revoke: this.revoke };
  }

  private setRevoke(revoke: RevokeState): void {
    this.revoke = revoke;
    this.publish();
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}
