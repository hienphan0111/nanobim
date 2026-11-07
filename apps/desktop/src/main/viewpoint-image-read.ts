import { createHash } from "node:crypto";
import type { LocalAgentChannel } from "./agent-link.js";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

interface ImageChunk {
  viewpointId: string;
  sha256: string;
  byteLength: number;
  offset: number;
  dataBase64: string;
  nextOffset: number | null;
}

export type ImageRead = { ok: true; bytes: Buffer; sha256: string } | { ok: false; outcome: "INVALID" } | { ok: false; outcome: "ERROR"; code: string } | { ok: false; outcome: "UNSUPPORTED" | "UNAVAILABLE" | "VIOLATION" };

/** Reads every chunk of the viewpoint image and verifies contiguity, constant metadata, size and SHA-256. */
export async function readImage(channel: LocalAgentChannel, projectId: string, viewpointId: string, stopped: () => boolean): Promise<ImageRead> {
  const parts: Buffer[] = [];
  let offset = 0;
  let total = 0;
  let meta: { sha256: string; byteLength: number } | undefined;
  for (;;) {
    if (stopped()) return { ok: false, outcome: "UNAVAILABLE" };
    const outcome = await channel.request("agent.readViewpointImage", { projectId, viewpointId, offset });
    // A chunk that arrives after the caller stopped is dropped.
    if (stopped()) return { ok: false, outcome: "UNAVAILABLE" };
    if (outcome.kind === "UNSUPPORTED") return { ok: false, outcome: "UNSUPPORTED" };
    if (outcome.kind === "UNAVAILABLE") return { ok: false, outcome: "UNAVAILABLE" };
    if (outcome.kind === "PROTOCOL_VIOLATION") return { ok: false, outcome: "VIOLATION" };
    if (outcome.kind === "AGENT_ERROR") return { ok: false, outcome: "ERROR", code: outcome.code };
    const chunk = outcome.result as ImageChunk;
    if (chunk.viewpointId !== viewpointId || chunk.offset !== offset) return { ok: false, outcome: "INVALID" };
    if (meta && (chunk.sha256 !== meta.sha256 || chunk.byteLength !== meta.byteLength)) return { ok: false, outcome: "INVALID" };
    meta = { sha256: chunk.sha256, byteLength: chunk.byteLength };
    if (meta.byteLength > MAX_IMAGE_BYTES) return { ok: false, outcome: "INVALID" };
    const data = Buffer.from(chunk.dataBase64, "base64");
    total += data.length;
    if (total > meta.byteLength) return { ok: false, outcome: "INVALID" };
    parts.push(data);
    if (chunk.nextOffset === null) break;
    // The next chunk has to start exactly where this one ended, and data must remain.
    if (chunk.nextOffset !== total || data.length === 0) return { ok: false, outcome: "INVALID" };
    offset = chunk.nextOffset;
  }
  if (!meta || total !== meta.byteLength) return { ok: false, outcome: "INVALID" };
  const bytes = Buffer.concat(parts);
  if (createHash("sha256").update(bytes).digest("hex") !== meta.sha256) return { ok: false, outcome: "INVALID" };
  return { ok: true, bytes, sha256: meta.sha256 };
}
