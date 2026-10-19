// AI provider settings (DEC2-08) for the TENANT scope. Browser-safe: no Node built-ins.
//
// The six `provider.*` keys below are the client's PROPOSAL of the key names; the backend
// must accept the same names. They are not secrets. The API key never appears in `values`:
// it is held by the backend provider gateway and only an opaque `credentialRef` is passed through.
import { validate } from "@mach-bim/contracts/browser";

export const PROVIDER_SETTING_KEYS = [
  "provider.kind",
  "provider.baseUrl",
  "provider.model.default",
  "provider.egress.projectDocuments",
  "provider.budget.monthlyTokens",
  "provider.budget.monthlyCostUsd",
] as const;

export const PROVIDER_KINDS = ["anthropic", "openai", "openai_compatible"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export type ProviderSettings = {
  /** undefined means "not configured". */
  kind: ProviderKind | undefined;
  baseUrl?: string;
  defaultModel: string;
  egressProjectDocuments: boolean;
  monthlyTokens?: number;
  monthlyCostUsd?: number;
  credentialRef?: string;
  effectiveHash: string;
  revision: number;
};

export type ProviderSettingsInput = {
  kind?: string;
  baseUrl?: string;
  defaultModel?: string;
  egressProjectDocuments?: boolean;
  monthlyTokens?: number;
  monthlyCostUsd?: number;
  credentialRef?: string;
};

/** Stable codes; user-visible text comes from the message catalog by code. Values are never echoed. */
export type ProviderErrorCode =
  | "required"
  | "invalidEnum"
  | "invalidUrl"
  | "notAllowed"
  | "outOfRange"
  | "notBoolean"
  | "invalidCredentialRef";

export type ProviderFieldError = { path: string; code: ProviderErrorCode };

export type TenantSettingsUpdateBody = {
  scope: "TENANT";
  values: { key: string; value: string | number | boolean | null }[];
  credentialRefs: string[];
};

export type SaveProviderSettingsResult =
  | {
      ok: true;
      payload: { path: { scopeId: string }; header: { "If-Match": string }; body: TenantSettingsUpdateBody };
    }
  | { ok: false; errors: ProviderFieldError[] };

export type ProviderConnectionTestBody = {
  configHash: string;
  profileId: string;
  kind: "PROVIDER";
  syntheticOnly: "REQUIRED";
};

const MAX_URL = 2048;
const MAX_MODEL = 128;
const CREDENTIAL_REF = /^[A-Za-z0-9._:/-]{1,256}$/;

function isProviderKind(v: unknown): v is ProviderKind {
  return typeof v === "string" && (PROVIDER_KINDS as readonly string[]).includes(v);
}

function isValidBaseUrl(v: string): boolean {
  if (v.length > MAX_URL) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return u.protocol === "https:" && u.username === "" && u.password === "" && u.search === "" && u.hash === ""
    && !v.includes("?") && !v.includes("#") && u.hostname !== "";
}

function looksLikeKeyMaterial(v: string): boolean {
  return /^sk-/i.test(v);
}

export function readProviderSettings(settings: unknown): ProviderSettings {
  const checked = validate("settings", settings);
  if (!checked.ok) throw new Error("Invalid settings.json payload");
  const s = settings as {
    revision: number;
    effectiveHash: string;
    values: { key: string; value: string | number | boolean | null }[];
    credentialRefs: string[];
  };
  const get = (key: string) => s.values.find((v) => v.key === key)?.value;

  const kind = get("provider.kind");
  const baseUrl = get("provider.baseUrl");
  const model = get("provider.model.default");
  const egress = get("provider.egress.projectDocuments");
  const tokens = get("provider.budget.monthlyTokens");
  const cost = get("provider.budget.monthlyCostUsd");

  const out: ProviderSettings = {
    kind: isProviderKind(kind) ? kind : undefined,
    defaultModel: typeof model === "string" ? model : "",
    egressProjectDocuments: egress === true,
    effectiveHash: s.effectiveHash,
    revision: s.revision,
  };
  if (typeof baseUrl === "string") out.baseUrl = baseUrl;
  if (typeof tokens === "number") out.monthlyTokens = tokens;
  if (typeof cost === "number") out.monthlyCostUsd = cost;
  if (s.credentialRefs.length > 0) out.credentialRef = s.credentialRefs[0];
  return out;
}

export function buildSaveProviderSettingsPayload(args: {
  scopeId: string;
  ifMatch: string;
  input: ProviderSettingsInput;
}): SaveProviderSettingsResult {
  const { scopeId, ifMatch, input } = args;
  const errors: ProviderFieldError[] = [];
  const err = (path: string, code: ProviderErrorCode) => errors.push({ path, code });

  if (typeof ifMatch !== "string" || ifMatch.trim() === "") err("/ifMatch", "required");

  const kind = input.kind;
  if (kind === undefined || kind === "") err("/kind", "required");
  else if (!isProviderKind(kind)) err("/kind", "invalidEnum");

  const baseUrl = typeof input.baseUrl === "string" ? input.baseUrl.trim() : input.baseUrl;
  const hasBaseUrl = baseUrl !== undefined && baseUrl !== "";
  if (kind === "openai_compatible") {
    if (!hasBaseUrl) err("/baseUrl", "required");
    else if (typeof baseUrl !== "string" || !isValidBaseUrl(baseUrl)) err("/baseUrl", "invalidUrl");
  } else if (isProviderKind(kind) && hasBaseUrl) err("/baseUrl", "notAllowed");

  const model = typeof input.defaultModel === "string" ? input.defaultModel.trim() : "";
  if (model === "") err("/defaultModel", "required");
  else if (model.length > MAX_MODEL) err("/defaultModel", "outOfRange");

  const egress = input.egressProjectDocuments ?? false;
  if (typeof egress !== "boolean") err("/egressProjectDocuments", "notBoolean");

  const tokens = input.monthlyTokens;
  if (tokens !== undefined && !(Number.isInteger(tokens) && tokens >= 0)) err("/monthlyTokens", "outOfRange");

  const cost = input.monthlyCostUsd;
  // Decimal round-trip avoids multiplication noise without admitting fractional cents.
  if (cost !== undefined && !(Number.isFinite(cost) && cost >= 0 && Number(cost.toFixed(2)) === cost)) {
    err("/monthlyCostUsd", "outOfRange");
  }

  const ref = input.credentialRef;
  if (ref !== undefined && ref !== "") {
    if (typeof ref !== "string" || looksLikeKeyMaterial(ref) || !CREDENTIAL_REF.test(ref)) {
      err("/credentialRef", "invalidCredentialRef");
    }
  }

  if (errors.length > 0 || !isProviderKind(kind)) return { ok: false, errors };

  const values: TenantSettingsUpdateBody["values"] = [{ key: "provider.kind", value: kind }];
  if (kind === "openai_compatible" && typeof baseUrl === "string") {
    values.push({ key: "provider.baseUrl", value: baseUrl });
  }
  values.push(
    { key: "provider.model.default", value: model },
    { key: "provider.egress.projectDocuments", value: egress },
  );
  if (tokens !== undefined) values.push({ key: "provider.budget.monthlyTokens", value: tokens });
  if (cost !== undefined) values.push({ key: "provider.budget.monthlyCostUsd", value: cost });

  const body: TenantSettingsUpdateBody = {
    scope: "TENANT",
    values,
    credentialRefs: ref !== undefined && ref !== "" ? [ref] : [],
  };
  const checked = validate("settings-update", body);
  if (!checked.ok) return { ok: false, errors: [{ path: "/", code: "invalidEnum" }] };
  return { ok: true, payload: { path: { scopeId }, header: { "If-Match": ifMatch }, body } };
}

export function buildProviderConnectionTestPayload(args: {
  scopeId: string;
  configHash: string;
}): { path: { scopeId: string }; body: ProviderConnectionTestBody } {
  const body: ProviderConnectionTestBody = {
    configHash: args.configHash,
    profileId: args.scopeId,
    kind: "PROVIDER",
    syntheticOnly: "REQUIRED",
  };
  if (!validate("connection-test-request", body).ok) {
    throw new Error("Invalid connection-test-request.json payload");
  }
  return {
    path: { scopeId: args.scopeId },
    body,
  };
}
