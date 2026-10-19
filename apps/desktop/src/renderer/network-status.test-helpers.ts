import type { NetworkEventType, NetworkSource } from "./network-status.js";

/** Controllable `NetworkSource`; `count()` is the number of attached listeners. */
export function fakeSource(online = true) {
  const handlers: Record<NetworkEventType, Set<() => void>> = { online: new Set(), offline: new Set() };
  const source: NetworkSource & { online: boolean } = {
    online,
    isOnline() {
      return this.online;
    },
    addListener(type, fn) {
      handlers[type].add(fn);
      return () => handlers[type].delete(fn);
    },
  };
  const fire = (type: NetworkEventType): void => {
    source.online = type === "online";
    for (const fn of [...handlers[type]]) fn();
  };
  return { source, fire, count: () => handlers.online.size + handlers.offline.size };
}
