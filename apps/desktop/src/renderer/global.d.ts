import type { BridgeApi, EventApi } from "@mach-bim/desktop-preload";

declare global {
  interface Window {
    machBim: BridgeApi & { readonly events: EventApi };
  }
}
