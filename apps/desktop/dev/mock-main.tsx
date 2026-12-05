import { MOCK_USERS } from "./fixtures.js";
import { createMockBridge } from "./mock-bridge.js";
import { readMockConflict, readMockErrorOptions, readMockUser } from "./mock-url.js";

// Development only: ?mockError=403|422|500 fails every list call (optionally ?mockErrorMethod=listProjects|listIssues|getNotifications|getIssue|readAudit|listFamilies|listDocuments|listDevices), ?mockSignedOut=1 starts signed out.
// ?mockUser=A|B|C|V picks who is signed in (the switcher below sets it); ?mockConflict=1 makes the next updateIssue answer 409 once.
const params = new URLSearchParams(window.location.search);
window.machBim = createMockBridge({
  readErrorOptions: readMockErrorOptions,
  readUser: readMockUser,
  readConflict: readMockConflict,
  blobImageUrls: true,
  signedOut: params.get("mockSignedOut") === "1",
});

/** The user switcher exists only on this mock page; the real app never renders it. */
function mountUserSwitcher(): void {
  const current = (MOCK_USERS.find((u) => u.key === readMockUser()) ?? MOCK_USERS[0]!).key;
  const label = document.createElement("label");
  label.style.cssText = "position:fixed;bottom:8px;left:8px;z-index:2147483647;background:#fff;color:#000;border:1px solid #888;padding:4px 8px;font:12px sans-serif";
  label.append("Mock user ");
  const select = document.createElement("select");
  for (const user of MOCK_USERS) {
    const option = document.createElement("option");
    option.value = user.key;
    option.textContent = `${user.key} – ${user.displayName}`;
    option.selected = user.key === current;
    select.append(option);
  }
  select.addEventListener("change", () => {
    const next = new URLSearchParams(window.location.search);
    next.set("mockUser", select.value);
    window.location.search = next.toString();
  });
  label.append(select);
  document.body.append(label);
}
mountUserSwitcher();

// Installed before the real entry runs, so the renderer sees the mock as the preload bridge.
await import("../src/renderer/main.js");
