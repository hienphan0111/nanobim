import { createHash } from "node:crypto";

const SID_PATTERN = /^S-1-[0-9-]+$/;

export function buildPipeName(userSid: string): string {
  if (!SID_PATTERN.test(userSid)) {
    throw new Error("userSid must be a Windows SID (S-1-...)");
  }
  const sidHash = createHash("sha256").update(userSid).digest("hex").slice(0, 32);
  return `\\\\.\\pipe\\mach-bim-agent-${sidHash}`;
}
