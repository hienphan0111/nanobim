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

/** `?mockUser=A|B|C|V`: who is signed in. Read at request time, so a reload with another value switches user. */
export function readMockUser(): string | null {
  return new URLSearchParams(window.location.search).get("mockUser");
}

/** `?mockConflict=1`: the next updateIssue answers 409 after changing the stored issue. */
export function readMockConflict(): boolean {
  return new URLSearchParams(window.location.search).get("mockConflict") === "1";
}
