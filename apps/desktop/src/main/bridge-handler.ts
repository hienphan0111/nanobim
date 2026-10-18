import type { IpcMainInvokeEvent } from "electron";
import type { Dispatcher, RendererSessionRegistry, ResultFrame, SenderInfo } from "@mach-bim/bridge-core";

function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "";
  }
}

/** Sender facts from the IPC event; null when the call has no frame (e.g. already destroyed). */
/** `frameId` is the frame tree node id: it is stable for the main frame across navigations. */
export function senderInfoOf(event: IpcMainInvokeEvent): SenderInfo | null {
  const frame = event.senderFrame;
  if (!frame) return null;
  return {
    webContentsId: event.sender.id,
    frameId: frame.frameTreeNodeId,
    isMainFrame: frame === event.sender.mainFrame,
    origin: originOf(frame.url),
  };
}

/** `ipcMain.handle` listener for BRIDGE_CHANNEL. Resolves null when the frame is dropped. */
export function createBridgeHandler(registry: RendererSessionRegistry, dispatcher: Dispatcher) {
  return async (event: IpcMainInvokeEvent, envelope: unknown): Promise<ResultFrame | null> => {
    const sender = senderInfoOf(event);
    if (!sender) return null;
    const ctx = registry.contextFor(sender);
    if (!ctx) return null;
    let raw: string | undefined;
    try {
      raw = JSON.stringify(envelope);
    } catch {
      return null;
    }
    if (raw === undefined) return null;
    return dispatcher.dispatch(raw, ctx);
  };
}

