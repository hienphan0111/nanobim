import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openUploadSource } from "./upload-source.js";

let dir: string | undefined;
afterEach(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

const drain = async (stream: AsyncIterable<Uint8Array> & { destroy(): void }): Promise<Buffer> => {
  const parts: Uint8Array[] = [];
  try {
    for await (const chunk of stream) parts.push(chunk);
  } finally {
    stream.destroy();
  }
  return Buffer.concat(parts);
};

describe("openUploadSource", () => {
  it("reads the whole file from byte 0 on every pass, as the hash pass and the PUT need", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "upload-source-"));
    const file = path.join(dir, "evidence.png");
    const content = randomBytes(200_000);
    await writeFile(file, content);

    const source = await openUploadSource(file);
    try {
      expect((await source.fstat()).size).toBe(content.length);
      expect((await drain(source.read())).equals(content)).toBe(true);
      // A destroyed first pass must not close the handle under the second one.
      expect((await drain(source.read())).equals(content)).toBe(true);
      expect((await source.fstat()).size).toBe(content.length);
    } finally {
      await source.close();
    }
  });

  it("keeps the handle open when a pass is abandoned half way", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "upload-source-"));
    const file = path.join(dir, "evidence.png");
    const content = randomBytes(200_000);
    await writeFile(file, content);

    const source = await openUploadSource(file);
    try {
      const first = source.read();
      for await (const _chunk of first) break;
      first.destroy();
      expect((await drain(source.read())).equals(content)).toBe(true);
    } finally {
      await source.close();
    }
  });
});
