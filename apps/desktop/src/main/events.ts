import type { IpcMainInvokeEvent } from "electron";
import { APP_ORIGIN, BRIDGE_LIMITS, BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { RendererSessionRegistry } from "@mach-bim/bridge-core";
import { senderInfoOf } from "./bridge-handler.js";

/** Where subscription events come from. P0 has no producers. */
export interface SubscriptionSource {
  cancel(rendererSessionId: string, subscriptionId: string): void;
}

export const noopSubscriptionSource: SubscriptionSource = { cancel: () => undefined };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `ipcMain.handle` listener for EVENT_CANCEL_CHANNEL; a trust boundary: any failed check drops silently. */
export function createEventCancelHandler(registry: RendererSessionRegistry, source: SubscriptionSource) {
  return async (event: IpcMainInvokeEvent, request: unknown): Promise<null> => {
    const sender = senderInfoOf(event);
    const ctx = sender && registry.contextFor(sender);
    if (!sender || !ctx) return null;
    if (!sender.isMainFrame || sender.frameId !== ctx.boundFrameId) return null;
    if (sender.origin !== APP_ORIGIN) return null;
    if (typeof request !== "object" || request === null || Array.isArray(request)) return null;
    let raw: string | undefined;
    try {
      raw = JSON.stringify(request);
    } catch {
      return null;
    }
    if (raw === undefined || Buffer.byteLength(raw, "utf8") > BRIDGE_LIMITS.maxFrameBytes) return null;
    const { bridgeVersion, rendererSessionId, subscriptionId } = request as Record<string, unknown>;
    if (bridgeVersion !== BRIDGE_VERSION) return null;
    if (rendererSessionId !== ctx.expectedSessionId) return null;
    if (typeof subscriptionId !== "string" || !UUID_RE.test(subscriptionId)) return null;
    source.cancel(rendererSessionId, subscriptionId);
    return null;
  };
}
