import { createMockBridge } from "./mock-bridge.js";
import type { MockErrorStatus } from "./mock-bridge.js";

// Development only: ?mockError=403|422|500 fails the next list call, ?mockSignedOut=1 starts signed out.
const params = new URLSearchParams(window.location.search);
const status = Number(params.get("mockError"));
const errorStatus: MockErrorStatus | undefined = status === 403 || status === 422 || status === 500 ? status : undefined;

window.machBim = createMockBridge({
  ...(errorStatus !== undefined ? { errorStatus } : {}),
  signedOut: params.get("mockSignedOut") === "1",
});

// Installed before the real entry runs, so the renderer sees the mock as the preload bridge.
await import("../src/renderer/main.js");
