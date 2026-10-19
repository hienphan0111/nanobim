import type { MockBridgeOptions, MockErrorMethod } from "./mock-bridge.js";

const MOCK_ERROR_METHODS: readonly MockErrorMethod[] = [
  "listProjects",
  "listIssues",
  "getNotifications",
  "getIssue",
  "readAudit",
  "listFamilies",
  "listDocuments",
  "listDevices",
  "assets.export",
];

/** Read at request time so removing the flag also lets an existing page recover. */
export function readMockErrorOptions(): Pick<MockBridgeOptions, "errorStatus" | "errorMethod"> {
  const params = new URLSearchParams(window.location.search);
  const status = Number(params.get("mockError"));
  const method = params.get("mockErrorMethod");
  const errorMethod = MOCK_ERROR_METHODS.find((m) => m === method);
  return {
    ...(status === 403 || status === 409 || status === 422 || status === 500 ? { errorStatus: status } : {}),
    ...(errorMethod !== undefined ? { errorMethod } : {}),
  };
}
