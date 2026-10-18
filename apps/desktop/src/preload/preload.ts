import { contextBridge, ipcRenderer } from "electron";
import { createBridgeApi, createEventApi } from "@mach-bim/desktop-preload";
import type { EventTransport } from "@mach-bim/desktop-preload";

const SESSION_ARG = "--renderer-session-id=";

export function readSessionId(argv: readonly string[]): string {
  const arg = argv.find((a) => a.startsWith(SESSION_ARG));
  const id = arg?.slice(SESSION_ARG.length);
  if (!id) throw new Error("missing --renderer-session-id");
  return id;
}

const rendererSessionId = readSessionId(process.argv);
const listeners = new Map<(frame: unknown) => void, Parameters<typeof ipcRenderer.on>[1]>();

const transport: EventTransport = {
  invoke: (channel, envelope) => ipcRenderer.invoke(channel, envelope),
  on(channel, listener) {
    const wrapped = (_event: unknown, frame: unknown): void => listener(frame);
    listeners.set(listener, wrapped);
    ipcRenderer.on(channel, wrapped);
  },
  off(channel, listener) {
    const wrapped = listeners.get(listener);
    if (!wrapped) return;
    listeners.delete(listener);
    ipcRenderer.removeListener(channel, wrapped);
  },
};

const bridge = createBridgeApi(transport, { rendererSessionId });
const events = createEventApi(transport, { rendererSessionId }, bridge);

contextBridge.exposeInMainWorld("machBim", Object.freeze({ ...bridge, events }));
