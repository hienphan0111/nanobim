import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CredentialVault } from "@mach-bim/desktop-auth";

/** Structural subset of Electron `safeStorage`; injected so this module never imports `electron`. */
export interface VaultCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SafeStorageVaultOptions {
  dir: string;
  crypto: VaultCrypto;
}

export const MAX_KEY_LENGTH = 256;
export const MAX_VALUE_BYTES = 16 * 1024;

const fileFor = (dir: string, key: string): string =>
  path.join(dir, `${createHash("sha256").update(key, "utf8").digest("hex")}.bin`);

function assertKey(key: string): void {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH) {
    throw new Error("Credential vault key must be 1-256 characters");
  }
}

export function createSafeStorageVault({ dir, crypto }: SafeStorageVaultOptions): CredentialVault {
  const tails = new Map<string, Promise<unknown>>();

  // Serialise operations per key; the last queued call wins.
  const serialise = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => undefined);
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };

  return {
    async get(key) {
      assertKey(key);
      return serialise(key, async () => {
        if (!crypto.isEncryptionAvailable()) return undefined;
        const file = fileFor(dir, key);
        let bytes: Buffer;
        try {
          bytes = await readFile(file);
        } catch {
          return undefined;
        }
        try {
          return crypto.decryptString(bytes);
        } catch {
          await rm(file, { force: true });
          return undefined;
        }
      });
    },

    async set(key, value) {
      assertKey(key);
      if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
        throw new Error("Credential vault value must be a string of at most 16 KiB");
      }
      return serialise(key, async () => {
        if (!crypto.isEncryptionAvailable()) {
          throw new Error("Credential encryption is unavailable; refusing to store plaintext");
        }
        let encrypted: Buffer;
        try {
          encrypted = crypto.encryptString(value);
        } catch {
          // The injected crypto's error could echo its input; never let it escape.
          throw new Error("Failed to encrypt credential");
        }
        const file = fileFor(dir, key);
        const tmp = `${file}.${randomUUID()}.tmp`;
        try {
          await mkdir(dir, { recursive: true });
          await writeFile(tmp, encrypted);
          await rename(tmp, file);
        } catch {
          await rm(tmp, { force: true });
          throw new Error("Failed to write credential file");
        }
      });
    },

    async delete(key) {
      assertKey(key);
      return serialise(key, async () => {
        await rm(fileFor(dir, key), { force: true });
      });
    },
  };
}
