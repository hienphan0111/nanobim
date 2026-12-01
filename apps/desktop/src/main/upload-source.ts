import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import type { UploadSource } from "./upload-handler.js";

const CHUNK_BYTES = 64 * 1024;

// Positional reads: a stream made by handle.createReadStream() closes the handle when it is
// destroyed, and an upload reads the same handle twice (hash pass, then the PUT).
async function* chunks(handle: FileHandle): AsyncGenerator<Buffer> {
  for (let position = 0; ; ) {
    const { bytesRead, buffer } = await handle.read(Buffer.allocUnsafe(CHUNK_BYTES), 0, CHUNK_BYTES, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/** Opens `file` once. Every read() starts at byte 0 and the handle stays open until close(). */
export async function openUploadSource(file: string): Promise<UploadSource> {
  const handle = await open(file, "r");
  return { fstat: () => handle.stat(), read: () => Readable.from(chunks(handle)), close: () => handle.close() };
}
