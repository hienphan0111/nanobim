import { createHash } from "node:crypto";

/** Fixed application namespace for Idempotency-Key derivation (UUID). */
export const APP_IDEMPOTENCY_NAMESPACE = "6f1c1d0e-4b53-4c1e-9a52-3d8a7b6e2f10";

export type IntentRecord = {
  idempotencyKey: string;
  method: string;
  payloadHash: string;
};

export type ClaimResult = { claimed: true } | { claimed: false; existing: IntentRecord };

export interface IntentStore {
  get(scopeKey: string): Promise<IntentRecord | undefined>;
  /** Atomically inserts `record` if `scopeKey` is absent, otherwise returns the existing record. */
  claim(scopeKey: string, record: IntentRecord): Promise<ClaimResult>;
}

export class InMemoryIntentStore implements IntentStore {
  private readonly records = new Map<string, IntentRecord>();

  async get(scopeKey: string): Promise<IntentRecord | undefined> {
    return this.records.get(scopeKey);
  }

  async claim(scopeKey: string, record: IntentRecord): Promise<ClaimResult> {
    const existing = this.records.get(scopeKey);
    if (existing) return { claimed: false, existing };
    this.records.set(scopeKey, record);
    return { claimed: true };
  }
}

/** RFC 4122 UUID v5 (SHA-1, namespace + name). */
export function deriveIdempotencyKey(namespace: string, actorId: string, intentId: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  if (ns.length !== 16) throw new Error("namespace must be a UUID");
  const digest = createHash("sha1")
    .update(ns)
    .update(Buffer.from(JSON.stringify([actorId, intentId]), "utf8"))
    .digest();
  const bytes = digest.subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Serialises without ever assigning into an object, so own keys such as "__proto__" are kept.
// Honours toJSON like JSON.stringify, so the hash follows what is sent (a Date hashes as its ISO string).
function canonicalJson(value: unknown): string {
  if (value !== null && typeof value === "object" && "toJSON" in value && typeof value.toJSON === "function") {
    const json: unknown = value.toJSON();
    return canonicalJson(json);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      const item = obj[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function hashPayload(payload: unknown): string {
  return createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex");
}

export type ResolveIntentInput = {
  actorId: string;
  intentId: string;
  method: string;
  payload: unknown;
  namespace?: string;
};

export type ResolveIntentResult =
  | { ok: true; idempotencyKey: string }
  | { ok: false; statusCode: 409; code: "IDEMPOTENCY_CONFLICT" };

export async function resolveIntent(
  store: IntentStore,
  input: ResolveIntentInput,
): Promise<ResolveIntentResult> {
  const { actorId, intentId, method, payload } = input;
  const record: IntentRecord = {
    idempotencyKey: deriveIdempotencyKey(input.namespace ?? APP_IDEMPOTENCY_NAMESPACE, actorId, intentId),
    method,
    payloadHash: hashPayload(payload),
  };
  const result = await store.claim(JSON.stringify([actorId, intentId]), record);
  if (result.claimed) return { ok: true, idempotencyKey: record.idempotencyKey };
  const { existing } = result;
  if (existing.method !== record.method || existing.payloadHash !== record.payloadHash) {
    return { ok: false, statusCode: 409, code: "IDEMPOTENCY_CONFLICT" };
  }
  return { ok: true, idempotencyKey: existing.idempotencyKey };
}
