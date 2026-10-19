import { createMockBridge } from "./mock-bridge.js";
import { readMockErrorOptions } from "./mock-url.js";

// Development only: ?mockError=403|422|500 fails every list call (optionally ?mockErrorMethod=listProjects|listIssues|getNotifications|getIssue|readAudit|listFamilies|listDocuments|listDevices), ?mockSignedOut=1 starts signed out.
const params = new URLSearchParams(window.location.search);
window.machBim = createMockBridge({
  readErrorOptions: readMockErrorOptions,
  signedOut: params.get("mockSignedOut") === "1",
});

// Installed before the real entry runs, so the renderer sees the mock as the preload bridge.
await import("../src/renderer/main.js");
