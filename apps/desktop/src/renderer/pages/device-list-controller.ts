import type { BridgeApi } from "@mach-bim/desktop-preload";
import type { BridgeResult } from "@mach-bim/contracts/src/generated/bridge-registry.js";
import { KeysetListController, type KeysetFrame, type KeysetListState } from "../keyset-list.js";

type RawDevice = BridgeResult<"shared.listDevices">["items"][number];
export type DeviceStatus = RawDevice["status"];
export type DeviceListApi = Pick<BridgeApi["shared"], "listDevices">;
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
}

/** Read-only device list for the caller; no userId is ever sent (the server scopes by token). */
export class DeviceListController {
  private status: DeviceStatus | null = null;
  private readonly list: KeysetListController<DeviceItem, ListPayload>;
  private readonly listeners = new Set<() => void>();
  private state: DeviceListState;

  constructor(api: DeviceListApi) {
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

  dispose(): void {
    this.list.dispose();
    this.listeners.clear();
  }

  private snapshot(): DeviceListState {
    return { status: this.status, list: this.list.getState() };
  }

  private publish(): void {
    this.state = this.snapshot();
    for (const l of this.listeners) l();
  }
}
