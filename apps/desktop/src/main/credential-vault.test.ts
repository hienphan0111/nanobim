import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSafeStorageVault, type VaultCrypto } from "./credential-vault.js";

const SECRET = "s3cret-refresh-token";

function fakeCrypto(available = true): VaultCrypto {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s) => Buffer.from(Buffer.from(s, "utf8").map((b) => b ^ 0x5a)),
    decryptString: (b) => {
      if (b.length === 0 || b[0] === 0xff) throw new Error("bad blob");
      return Buffer.from(b.map((x) => x ^ 0x5a)).toString("utf8");
    },
  };
}

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "vault-"));
  dir = path.join(root, "vault");
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe("createSafeStorageVault", () => {
  it("round-trips and stores ciphertext", async () => {
    const vault = createSafeStorageVault({ dir, crypto: fakeCrypto() });
    await vault.set("k", SECRET);
    expect(await vault.get("k")).toBe(SECRET);
    const [name] = await readdir(dir);
    const bytes = await readFile(path.join(dir, name as string));
    expect(bytes.equals(Buffer.from(SECRET, "utf8"))).toBe(false);
  });

  it("deletes, and tolerates a missing key", async () => {
    const vault = createSafeStorageVault({ dir, crypto: fakeCrypto() });
    await vault.set("k", SECRET);
    await vault.delete("k");
    expect(await vault.get("k")).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
    await expect(vault.delete("missing")).resolves.toBeUndefined();
  });

  it.each(["../../evil", "a\\b", "..\\..\\x"])("keeps %s inside dir", async (key) => {
    const vault = createSafeStorageVault({ dir, crypto: fakeCrypto() });
    await vault.set(key, SECRET);
    expect(await readdir(root)).toEqual(["vault"]);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[0-9a-f]{64}\.bin$/);
    expect(await vault.get(key)).toBe(SECRET);
  });

  it("rejects set and writes nothing when encryption is unavailable", async () => {
    const vault = createSafeStorageVault({ dir, crypto: fakeCrypto(false) });
    await expect(vault.set("k", SECRET)).rejects.toThrow();
    await expect(readdir(dir)).rejects.toThrow();
    expect(await vault.get("k")).toBeUndefined();
  });

  it("returns undefined and removes a corrupt file", async () => {
    const vault = createSafeStorageVault({ dir, crypto: fakeCrypto() });
    await vault.set("k", SECRET);
    const [name] = await readdir(dir);
    await writeFile(path.join(dir, name as string), Buffer.from([0xff, 1, 2]));
    expect(await vault.get("k")).toBeUndefined();
    expect(await readdir(dir)).toEqual([]);
  });

  it("serialises concurrent sets without leftovers", async () => {
    const vault = createSafeStorageVault({ dir, crypto: fakeCrypto() });
    await Promise.all([vault.set("k", "one"), vault.set("k", "two")]);
    expect(await vault.get("k")).toBe("two");
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  it("validates key and value before any I/O, without leaking the value", async () => {
    const vault = createSafeStorageVault({ dir, crypto: fakeCrypto() });
    await expect(vault.set("", SECRET)).rejects.toThrow();
    await expect(vault.set("x".repeat(257), SECRET)).rejects.toThrow();
    const big = `${SECRET}${"a".repeat(16 * 1024)}`;
    const err = await vault.set("k", big).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(SECRET);
    await vault.set("k", "a".repeat(16 * 1024));
    await expect(readdir(dir)).resolves.toHaveLength(1);
    const fresh = path.join(root, "other");
    const v2 = createSafeStorageVault({ dir: fresh, crypto: fakeCrypto() });
    await expect(v2.set("", "v")).rejects.toThrow();
    await expect(readdir(fresh)).rejects.toThrow();
  });

  it("never puts the secret in errors from failed crypto", async () => {
    const crypto: VaultCrypto = {
      ...fakeCrypto(),
      encryptString: (s) => {
        throw new Error(`cannot encrypt ${s}`);
      },
    };
    const vault = createSafeStorageVault({ dir, crypto });
    const err = await vault.set("k", SECRET).catch((e: unknown) => e as Error);
    expect(String((err as Error).message)).not.toContain(SECRET);
  });
});
