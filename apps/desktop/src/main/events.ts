import type { IpcMainInvokeEvent } from "electron";
import type { RendererSessionRegistry } from "@mach-bim/bridge-core";
import { senderInfoOf } from "./bridge-handler.js";

/** Where subscription events come from. P0 has no producers. */
export interface SubscriptionSource {
  cancel(rendererSessionId: string, subscriptionId: string): void;
}

export const noopSubscriptionSource: SubscriptionSource = { cancel: () => undefined };

/** `ipcMain.handle` listener for EVENT_CANCEL_CHANNEL; only the bound main frame may cancel. */
export function createEventCancelHandler(registry: RendererSessionRegistry, source: SubscriptionSource) {
  return async (event: IpcMainInvokeEvent, request: unknown): Promise<null> => {
    const sender = senderInfoOf(event);
    const ctx = sender && registry.contextFor(sender);
    if (!sender || !ctx || !sender.isMainFrame || sender.frameId !== ctx.boundFrameId) return null;
    if (typeof request !== "object" || request === null) return null;
    const { rendererSessionId, subscriptionId } = request as Record<string, unknown>;
    if (rendererSessionId !== ctx.expectedSessionId || typeof subscriptionId !== "string") return null;
    source.cancel(rendererSessionId, subscriptionId);
    return null;
  };
}
