# Intake brief: main-driven device enrollment and credential hand-off to the agent (DEC2-20)

This brief scopes one intake. Issue bodies may cite it (it is committed on the feature branch) and must also cite the PRD and contracts named below.

## Goal
After the first sign-in on a machine, desktop main enrolls the device with the backend (`enrollDevice`, f52), keeps the device credential in the vault, rotates it, and hands it to the connected agent (f56/f57) over the pipe. A user can revoke a device from the device list.

This intake **replaces** #126 (renderer-driven enroll handlers, the wrong shape per its PRD cross-check comment) and #172 (revoke button). Both are closed as superseded once the new issues exist.

What exists:
- **Backend:** `enrollDevice`, `rotateDeviceCredential` (bearer = the current device credential), `revokeDevice`, `listDevices`.
- **`packages/desktop-auth/src/device-credential.ts`:** `ensureDeviceId`, `validateDeviceCredential`, `storeDeviceCredential`/`loadDeviceCredential`, `rotationDecision` (24 h online policy).
- **`apps/desktop/src/main/credential-vault.ts`:** a safeStorage vault.
- **Main:** `AgentSupervisor` and `agent-link` (`READY` after a verified hello). The verified agent build hash is the supervisor's `expectedAgentBuildHash`.
- **Renderer:** the device list page (`shared.listDevices`).

PRD:
- `22_Electron_desktop_va_IPC.md` § "Device enrollment và credential của agent (DEC2-20)", items 1–5:
  - main enrolls with the user token;
  - the vault keeps the credential, and it reaches the agent only after peer verification;
  - TTL 30 days, rotated after 24 h online or on request;
  - logout keeps the enrollment but the agent pauses sync;
  - revoke deletes the vault entry and the agent stops.
- `02_PRD_vai_tro_va_quyen.md`: `org.admin` may revoke others' devices.

Contracts:
- `device-enroll-request.json`, `device-credential.json`, `device-enrollment-result.json`, `device.json`;
- `agent-channel-request.json`/`agent-channel-reply.json` and `agent-channel-hello-ack.json`.

## Decisions (taken for this intake; confirm or edit before running)
1. **Main enrolls on its own; the renderer never does.** `shared.enrollDevice` and `shared.rotateDeviceCredential` stay **not renderer-callable**: they are not in the renderer's enabled methods.
   - **When:** on every transition into (`SIGNED_IN` ∧ `agentState READY`), plus once an hour while both hold.
   - **What main does then**, given the stored device id and credential metadata (decision 2):
     - no credential, or metadata that is missing or expired → **enroll**;
     - otherwise `rotationDecision(...)`: `ROTATE` → **rotate**; `CREDENTIAL_EXPIRED` → **enroll**; `NONE` → only hand the stored credential to the agent (decision 4).
     - For `agentOnlineSince`, use the time the agent became `READY`. For `lastRotatedAt`, use the stored metadata.
   - **Enroll body:**
     - `deviceId`: `ensureDeviceId(vault, { firstLoginCompleted: true })`;
     - `hostname`: `os.hostname()`, truncated to 255;
     - `osBuild`: `os.release()`, truncated to 128;
     - `agentBuildHash`: the verified agent build hash;
     - `adapterLanes`: `[]`, because no Revit add-in exists yet.
   - **Headers:** user access token, and a fresh `Idempotency-Key` uuid per attempt.
   - **Rotate:** `POST /devices/{deviceId}/credential-rotations` with `Authorization: Bearer <stored device credential>`, **not** the user token. The main backend client gets a narrow way to send this one request with a different bearer; it is not a general override.
   - **On success:**
     1. validate the body against `device-credential.json` and `validateDeviceCredential(meta, deviceId)`;
     2. store the token with `storeDeviceCredential`;
     3. hand it to the agent.
2. **Vault entries.** These stay where they are:
   - `mach-bim/device-id` (existing);
   - `mach-bim/device-credential`, the token only (existing).

   A new entry, `mach-bim/device-credential-meta`, holds **non-secret** JSON: `{ deviceId, expiresAt, lastRotatedAt }`. An unparseable entry counts as missing.
3. **Error handling (enroll and rotate):**

   | Outcome | Main does |
   |---|---|
   | `409 DEVICE_ID_CONFLICT` | Delete the device id, create a new one, retry **once** |
   | `409 DEVICE_REVOKED` | Delete the device id, credential and meta; clear the agent; **no automatic re-enroll**. The next explicit sign-in creates a new device id and enrolls, so an admin revoke is never silently undone in the same session |
   | rotate `409 DEVICE_EXPIRED`, or rotate `401` | Delete the credential and enroll with the user token. A revoked device then gets `DEVICE_REVOKED` and follows the row above |
   | network, 5xx or 429 | Keep the current state and retry at the next hourly check or `READY` transition. No tight loop |
   | anything else | Log the code only and keep the current state |
4. **Hand-off to the agent (new agent methods; contract lock first).**
   - **New schemas:**
     - `agent-device-credential-set.json`: the payload `{ deviceId, token, expiresAt }`. `token` is `writeOnly`, 1–4096 characters.
     - an empty-object payload schema for `agent.clearDeviceCredential`.

     Both methods return `{}`. Update the examples, `counts.json`, the `manifest.json` hashes, `validate_package.py`, the generated TS types and the validators, following the f56 issue #309 pattern. Add golden frame fixtures for one set request and its reply. The fixture token is a placeholder.
   - **Agent (C#):**
     - registers `agent.setDeviceCredential` and `agent.clearDeviceCredential`, and adds both to its supported capabilities, so they appear in the hello-ack when requested;
     - keeps the credential **in memory only**, with the newest set replacing the older one;
     - never writes it to disk, logs, replies or exceptions;
     - a sentinel test asserts the token never appears in the agent's stderr logs.
   - **Main:**
     - requests both capabilities in hello;
     - sends `set` after every enroll or rotate and on every new `READY` (an agent restart), when a valid stored credential exists;
     - sends `clear` on sign-out. The enrollment and vault are kept, which is the PRD "pause sync" behaviour;
     - if the ack lacks the capability, it skips the hand-off and logs a fixed line.
5. **Revoke.**
   - **Forwarding:** main forwards `shared.revokeDevice`, renderer-callable and signed-in only, like other user-token mutations.
   - **This machine's own device:** when the revoke succeeds and the device is this one (`path.deviceId === getDeviceId(vault)`), main deletes the device id, credential and meta, and clears the agent.
   - **Device list page:** gets a "Thu hồi" action per row, shown for the caller's own devices and, for `org.admin`, others' devices as the list shows them. It has a confirmation step, typed errors (403, 404, offline gating like other mutations) and Vietnamese messages. After success the list reloads.
6. **Secrets.**
   - The device token never reaches the renderer, logs, error frames, the intent store or `desktop.bootstrap`.
   - The persisted intent record of `shared.revokeDevice` holds no secret, so it needs no special hashing.
   - Rotate and enroll are main-internal, with no intent store: main uses a fresh Idempotency-Key per attempt.
   - A sentinel test across enroll, rotate, hand-off and revoke asserts the token never appears in any main log line, any bridge result or any thrown error message.

## Out of scope
- Any agent use of the credential: sync, snapshots, `model.read` calls.
- The Revit add-in and adapter lanes.
- Push events for device state.
- Live verification on a Windows host.

## Rules
- One stack per issue:
  - **contracts:** `docs/prd/contracts` plus `packages/agent-channel` generated types;
  - **agent:** `agent/`;
  - **main:** `apps/desktop/src/main`, plus `packages/desktop-auth` only for small, tested helpers;
  - **renderer:** `apps/desktop/src/renderer`.
- **Main tests** use injected ports: a fake backend fetch, a fake vault, a fake agent link, a clock and os info. **Agent tests** run on Linux (xunit).
- **Suggested order:**
  1. Contract lock: agent credential methods and fixtures.
  2. Agent: credential methods (in-memory store).
  3. Main: enrollment manager (enroll, rotate, errors, vault meta).
  4. Main: hand-off and clear, wired to agent `READY` and sign-in/out.
  5. Main: `shared.revokeDevice` forwarding and this-device cleanup.
  6. Renderer: revoke action on the device list.
