import { createMockBridge } from "./mock-bridge.js";
import type { MockErrorMethod, MockErrorStatus } from "./mock-bridge.js";

// Development only: ?mockError=403|422|500 fails every list call (optionally ?mockErrorMethod=listProjects|listIssues|getNotifications), ?mockSignedOut=1 starts signed out.
const params = new URLSearchParams(window.location.search);
const status = Number(params.get("mockError"));
const errorStatus: MockErrorStatus | undefined = status === 403 || status === 422 || status === 500 ? status : undefined;

const method = params.get("mockErrorMethod");
const errorMethod: MockErrorMethod | undefined =
  method === "listProjects" || method === "listIssues" || method === "getNotifications" ? method : undefined;

window.machBim = createMockBridge({
  ...(errorStatus !== undefined ? { errorStatus } : {}),
  ...(errorMethod !== undefined ? { errorMethod } : {}),
  signedOut: params.get("mockSignedOut") === "1",
});

// Installed before the real entry runs, so the renderer sees the mock as the preload bridge.
await import("../src/renderer/main.js");
