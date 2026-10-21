import type { ContractSurface, OperationSurface } from "./contract-surface.js";

const BASELINE_STATUS = "SCHEMA_BASELINE";

type Json = unknown;
type Dict = Record<string, Json>;
type Side = "request" | "response";

/** Maps whose members are optional opt-in branches; a new member is never breaking by itself. */
const OPT_IN_MAPS = new Set(["properties", "patternProperties", "dependentSchemas"]);
/** Maps where, on the response side, a removed member is breaking. */
const RESPONSE_MAPS = new Set(["properties", "patternProperties", "content", "headers"]);
/** Keys whose values are literals, not schemas. */
const LITERAL_KEYS = new Set(["enum", "const", "type", "required", "$ref", "$cycle"]);

function isDict(value: Json): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapePointer(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function same(a: Json, b: Json): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function asList(value: Json): Json[] {
  return Array.isArray(value) ? (value as Json[]) : value === undefined ? [] : [value];
}

/** Reports every `required` found in a subtree that did not exist in the baseline. */
function newRequireds(key: string, value: Json, where: string, out: string[]): void {
  if (key === "required") {
    if (Array.isArray(value)) value.forEach((name) => out.push(`${where}: new required field ${String(name)}`));
    else if (value === true) out.push(`${where}: now required`);
    return;
  }
  if (LITERAL_KEYS.has(key)) return;
  if (Array.isArray(value)) value.forEach((child, i) => newRequireds(String(i), child, `${where}/${i}`, out));
  else if (isDict(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (OPT_IN_MAPS.has(k)) continue;
      newRequireds(k, v, k === "required" ? where : `${where}/${escapePointer(k)}`, out);
    }
  }
}

function compareNode(before: Json, after: Json, where: string, side: Side, parentKey: string, out: string[]): void {
  if (Array.isArray(before) && Array.isArray(after)) {
    after.forEach((child, i) => {
      if (i < before.length) compareNode(before[i], child, `${where}/${i}`, side, parentKey, out);
      else if (side === "request") newRequireds(String(i), child, `${where}/${i}`, out);
    });
    return;
  }
  if (!isDict(before) || !isDict(after)) return;

  if (typeof before["$ref"] === "string" && before["$ref"] !== after["$ref"]) {
    out.push(`${where}: $ref ${before["$ref"]} changed to ${String(after["$ref"] ?? "(removed)")}`);
    return;
  }
  if (before["additionalProperties"] === false && after["additionalProperties"] !== false) {
    out.push(`${where}: additionalProperties relaxed from false`);
  }
  if ("type" in before) {
    const was = asList(before["type"]);
    const now = asList(after["type"]);
    if (side === "request" ? was.some((t) => !now.includes(t)) : !same([...was].sort(), [...now].sort())) {
      out.push(`${where}: type ${JSON.stringify(before["type"])} changed to ${JSON.stringify(after["type"])}`);
    }
  }
  if (Array.isArray(before["enum"])) {
    const was = before["enum"] as Json[];
    const now = asList(after["enum"]);
    if (after["enum"] === undefined) out.push(`${where}: enum removed`);
    for (const v of was) {
      if (after["enum"] !== undefined && !now.some((x) => same(x, v))) {
        out.push(`${where}: enum value ${JSON.stringify(v)} removed`);
      }
    }
    if (side === "request") {
      for (const v of now) {
        if (!was.some((x) => same(x, v))) out.push(`${where}: enum value ${JSON.stringify(v)} added to request-side schema`);
      }
    }
  }
  const wasRequired = before["required"];
  const nowRequired = after["required"];
  if (Array.isArray(wasRequired) || Array.isArray(nowRequired)) {
    const was = asList(wasRequired);
    const now = asList(nowRequired);
    // Requests break when a field becomes mandatory; responses break when a guaranteed field may vanish.
    if (side === "request") {
      for (const name of now) if (!was.includes(name)) out.push(`${where}: new required field ${String(name)}`);
    } else {
      for (const name of was) if (!now.includes(name)) out.push(`${where}: field ${String(name)} no longer required`);
    }
  } else if (side === "request" && nowRequired === true && wasRequired !== true) {
    out.push(`${where}: now required`);
  } else if (side === "response" && wasRequired === true && nowRequired !== true) {
    out.push(`${where}: no longer required`);
  }

  for (const [key, value] of Object.entries(after)) {
    if (LITERAL_KEYS.has(key)) continue;
    const child = `${where}/${escapePointer(key)}`;
    if (!(key in before)) {
      if (side === "request" && !OPT_IN_MAPS.has(parentKey)) newRequireds(key, value, child, out);
      continue;
    }
    if (OPT_IN_MAPS.has(key) || key === "content" || key === "headers") {
      compareMap(before[key], value, child, side, key, out);
    } else compareNode(before[key], value, child, side, key, out);
  }
}

function compareMap(before: Json, after: Json, where: string, side: Side, key: string, out: string[]): void {
  if (!isDict(before) || !isDict(after)) return;
  for (const name of Object.keys(before)) {
    const child = `${where}/${escapePointer(name)}`;
    if (!(name in after)) {
      if (side === "response" && RESPONSE_MAPS.has(key)) out.push(`${child}: removed`);
    } else compareNode(before[name], after[name], child, side, key, out);
  }
}

function compareOperation(id: string, was: OperationSurface, now: OperationSurface, out: string[]): void {
  const at = `operation ${id}`;
  if (now.method !== was.method || now.path !== was.path) {
    out.push(`${at}: ${was.method} ${was.path} changed to ${now.method} ${now.path}`);
  }
  for (const [key, param] of Object.entries(now.request.parameters)) {
    const where = `${at} request parameter ${key}`;
    const old = was.request.parameters[key];
    if (old === undefined) {
      if (isDict(param) && param["required"] === true) out.push(`${at}: new required parameter ${key}`);
    } else compareNode(old, param, where, "request", "", out);
  }
  const body = now.request.body;
  if (was.request.body === null || was.request.body === undefined) {
    if (isDict(body) && body["required"] === true) out.push(`${at}: new required request body`);
  } else if (body !== null) compareNode(was.request.body, body, `${at} request body`, "request", "", out);

  for (const [status, response] of Object.entries(was.responses)) {
    if (!(status in now.responses)) out.push(`${at}: status code ${status} removed`);
    else compareNode(response, now.responses[status], `${at} response ${status}`, "response", "", out);
  }
}

/** Returns human-readable descriptions of every breaking change from baseline to current. */
export function findBreakingChanges(baseline: ContractSurface, current: ContractSurface): string[] {
  const out: string[] = [];

  for (const [id, was] of Object.entries(baseline.operations)) {
    const now = current.operations[id];
    if (now === undefined) out.push(`operation ${id}: removed`);
    else compareOperation(id, was, now, out);
  }

  for (const [method, operationId] of Object.entries(baseline.bridge)) {
    if (!(method in current.bridge)) out.push(`bridge method ${method}: removed`);
    else if (current.bridge[method] !== operationId) {
      out.push(`bridge method ${method}: operationId ${String(operationId)} changed to ${String(current.bridge[method])}`);
    }
  }

  for (const [id, status] of Object.entries(baseline.catalog)) {
    const now = current.catalog[id];
    if (status === BASELINE_STATUS && now !== BASELINE_STATUS) {
      out.push(`catalog ${id}: contractStatus downgraded from ${BASELINE_STATUS} to ${String(now ?? "(removed)")}`);
    }
  }

  return out;
}
