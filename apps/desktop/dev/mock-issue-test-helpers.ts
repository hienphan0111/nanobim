import { MOCK_USERS } from "./fixtures.js";
import type { MockUserKey } from "./fixtures.js";
import { createMockBridge } from "./mock-bridge.js";
import type { MockBridgeOptions } from "./mock-bridge.js";

export type Bridge = ReturnType<typeof createMockBridge>;
type TransitionBody = Parameters<Bridge["shared"]["transitionIssue"]>[0]["body"];

/** A tiny but real PNG: signature, then bytes that differ per seed so every upload has its own hash. */
export const pngFile = (seed = 0, name = "e.png"): File =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed])], name, { type: "image/png" });

export const userId = (key: MockUserKey): string => MOCK_USERS.find((u) => u.key === key)!.id;

/** A bridge whose signed-in user the test switches with `as`; `picks` feeds assets.pick for evidence. */
export function makeSession(extra: Partial<MockBridgeOptions> = {}) {
  let user: MockUserKey = "A";
  let conflict = false;
  let seed = 0;
  const picks: (File | null)[] = [];
  const bridge = createMockBridge({
    latencyMs: 0,
    readUser: () => user,
    readConflict: () => conflict,
    pickImageFile: () => Promise.resolve(picks.length > 0 ? picks.shift()! : pngFile((seed += 1))),
    ...extra,
  });
  return {
    bridge,
    as: (key: MockUserKey) => {
      user = key;
    },
    setConflict: (value: boolean) => {
      conflict = value;
    },
    queuePick: (file: File | null) => picks.push(file),
  };
}

export type Session = ReturnType<typeof makeSession>;

/** assets.pick -> assets.upload -> shared.finalizeUpload: the sourceRevisionId of one new evidence image. */
export async function uploadEvidence(bridge: Bridge, projectId: string): Promise<string> {
  const picked = await bridge.assets.pick({ projectId, purpose: "ISSUE_EVIDENCE" });
  if (!picked.ok || picked.result.file === null) throw new Error("pick failed");
  const uploaded = await bridge.assets.upload({ projectId, handleId: picked.result.file.handleId, purpose: "ISSUE_EVIDENCE" });
  if (!uploaded.ok) throw new Error("upload failed");
  const { uploadId, sha256, sizeBytes } = uploaded.result;
  const done = await bridge.shared.finalizeUpload({ path: { projectId, uploadId }, body: { sha256, sizeBytes } }, { intentId: `fin-${uploadId}` });
  if (!done.ok) throw new Error("finalize failed");
  return done.result.sourceRevisionId;
}

let intentSeq = 0;
/** One transition with the current ETag. */
export async function step(bridge: Bridge, projectId: string, issueId: string, body: Partial<TransitionBody> & Pick<TransitionBody, "action">) {
  const got = await bridge.shared.getIssue({ path: { projectId, issueId } });
  if (!got.ok || got.etag === undefined) throw new Error("getIssue failed");
  intentSeq += 1;
  return bridge.shared.transitionIssue(
    { path: { projectId, issueId }, header: { "If-Match": got.etag }, body: { note: "ghi chú", evidenceRevisionIds: [], ...body } },
    { intentId: `step-${intentSeq}` },
  );
}

/** Walks an OPEN issue assigned to B to CLOSED: A triages, B starts and submits, A closes. */
export async function closeAssignedToB(session: Session, projectId: string, issueId: string): Promise<void> {
  const { bridge } = session;
  const expectOk = (frame: { ok: boolean }, what: string) => {
    if (!frame.ok) throw new Error(`${what} failed: ${JSON.stringify(frame)}`);
  };
  session.as("A");
  expectOk(await step(bridge, projectId, issueId, { action: "TRIAGE" }), "triage");
  session.as("B");
  expectOk(await step(bridge, projectId, issueId, { action: "START" }), "start");
  expectOk(await step(bridge, projectId, issueId, { action: "SUBMIT", evidenceRevisionIds: [await uploadEvidence(bridge, projectId)] }), "submit");
  session.as("A");
  expectOk(await step(bridge, projectId, issueId, { action: "VERIFY_CLOSE", evidenceRevisionIds: [await uploadEvidence(bridge, projectId)] }), "close");
}
