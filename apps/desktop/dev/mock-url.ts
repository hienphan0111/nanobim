import type { MockBridgeOptions } from "./mock-bridge.js";

/** Read at request time so removing the flag also lets an existing page recover. */
export function readMockErrorOptions(): Pick<MockBridgeOptions, "errorStatus" | "errorMethod"> {
  const params = new URLSearchParams(window.location.search);
  const status = Number(params.get("mockError"));
  const method = params.get("mockErrorMethod");
  return {
    ...(status === 403 || status === 422 || status === 500 ? { errorStatus: status } : {}),
    ...(method === "listProjects" || method === "listIssues" || method === "getNotifications"
      ? { errorMethod: method }
      : {}),
  };
}
