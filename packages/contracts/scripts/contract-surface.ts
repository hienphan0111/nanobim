import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "js-yaml";

export interface ObjectShape {
  required: string[];
  properties: string[];
  /** false, true, "schema" (a schema object) or null when absent. */
  additionalProperties: boolean | "schema" | null;
}

export interface OperationSurface {
  method: string;
  path: string;
  statusCodes: string[];
  /** "name:in" for every required parameter. */
  requiredParameters: string[];
  requestSchema: string | null;
  responseSchemas: Record<string, string | null>;
}

export interface SchemaSurface {
  /** Every `$ref` target as written, by JSON pointer. */
  refs: Record<string, string>;
  objects: Record<string, ObjectShape>;
  enums: Record<string, unknown[]>;
}

export interface ContractSurface {
  operations: Record<string, OperationSurface>;
  schemas: Record<string, SchemaSurface>;
  /** Schema files reachable from a request body (transitively via $ref). */
  requestSchemaFiles: string[];
  /** Schema files reachable from a response body (transitively via $ref). */
  responseSchemaFiles: string[];
  bridge: Record<string, string | null>;
  catalog: Record<string, string>;
}

type Json = unknown;
type Dict = Record<string, Json>;

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions"];
const LITERAL_KEYS = new Set(["enum", "const", "default", "examples", "example", "required"]);

function isDict(value: Json): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function fileOfRef(ref: string): string {
  const file = ref.split("#")[0] ?? "";
  return file.split("/").pop() ?? file;
}

function refOf(schema: Json): string | null {
  return isDict(schema) && typeof schema["$ref"] === "string" ? schema["$ref"] : null;
}

function escapePointer(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function walkSchema(node: Json, pointer: string, out: SchemaSurface): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => walkSchema(child, `${pointer}/${i}`, out));
    return;
  }
  if (!isDict(node)) return;
  const ref = refOf(node);
  if (ref !== null) out.refs[pointer || "/"] = ref;
  const props = node["properties"];
  const required = node["required"];
  const additional = node["additionalProperties"];
  if (node["type"] === "object" || isDict(props) || Array.isArray(required) || additional !== undefined) {
    out.objects[pointer || "/"] = {
      required: Array.isArray(required) ? sortedUnique(required.map(String)) : [],
      properties: isDict(props) ? Object.keys(props).sort() : [],
      additionalProperties:
        typeof additional === "boolean" ? additional : isDict(additional) ? "schema" : null,
    };
  }
  if (Array.isArray(node["enum"])) out.enums[pointer || "/"] = [...(node["enum"] as unknown[])];
  for (const [key, value] of Object.entries(node)) {
    if (LITERAL_KEYS.has(key)) continue;
    if (SCHEMA_MAPS.includes(key) && isDict(value)) {
      for (const [name, child] of Object.entries(value)) {
        walkSchema(child, `${pointer}/${key}/${escapePointer(name)}`, out);
      }
    } else {
      walkSchema(value, `${pointer}/${escapePointer(key)}`, out);
    }
  }
}

function collectRefFiles(node: Json, into: Set<string>): void {
  if (Array.isArray(node)) node.forEach((child) => collectRefFiles(child, into));
  else if (isDict(node)) {
    const ref = refOf(node);
    if (ref !== null && !ref.startsWith("#")) into.add(fileOfRef(ref));
    Object.values(node).forEach((child) => collectRefFiles(child, into));
  }
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  row.push(field);
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}

function jsonContentRef(content: Json): string | null {
  if (!isDict(content)) return null;
  const media = content["application/json"];
  return isDict(media) ? refOf(media["schema"]) : null;
}

function extractOperations(openapi: Dict): Record<string, OperationSurface> {
  const operations: Record<string, OperationSurface> = {};
  const paths = isDict(openapi["paths"]) ? openapi["paths"] : {};
  for (const [path, item] of Object.entries(paths)) {
    if (!isDict(item)) continue;
    const shared = Array.isArray(item["parameters"]) ? (item["parameters"] as Json[]) : [];
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isDict(op) || typeof op["operationId"] !== "string") continue;
      const own = Array.isArray(op["parameters"]) ? (op["parameters"] as Json[]) : [];
      const requiredParameters = [...shared, ...own]
        .filter(isDict)
        .filter((p) => p["required"] === true)
        .map((p) => `${String(p["name"])}:${String(p["in"])}`);
      const responses = isDict(op["responses"]) ? op["responses"] : {};
      const responseSchemas: Record<string, string | null> = {};
      for (const status of Object.keys(responses).sort()) {
        const response = responses[status];
        const ref = isDict(response) ? jsonContentRef(response["content"]) : null;
        responseSchemas[status] = ref;
      }
      const body = isDict(op["requestBody"]) ? jsonContentRef(op["requestBody"]["content"]) : null;
      operations[op["operationId"]] = {
        method: method.toUpperCase(),
        path,
        statusCodes: Object.keys(responses).sort(),
        requiredParameters: sortedUnique(requiredParameters),
        requestSchema: body,
        responseSchemas,
      };
    }
  }
  return sortKeys(operations) as Record<string, OperationSurface>;
}

/** Deeply sorts object keys so serialisation is deterministic. */
export function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isDict(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys(value[key])]),
    );
  }
  return value;
}

export function extractSurface(contractsDir: string): ContractSurface {
  const openapi = load(readFileSync(join(contractsDir, "openapi.yaml"), "utf8")) as Dict;
  const operations = extractOperations(openapi);

  const schemas: Record<string, SchemaSurface> = {};
  const refGraph = new Map<string, Set<string>>();
  const schemasDir = join(contractsDir, "schemas");
  for (const file of readdirSync(schemasDir).filter((f) => f.endsWith(".json")).sort()) {
    const schema = JSON.parse(readFileSync(join(schemasDir, file), "utf8")) as Json;
    const surface: SchemaSurface = { refs: {}, objects: {}, enums: {} };
    walkSchema(schema, "", surface);
    schemas[file] = surface;
    const refs = new Set<string>();
    collectRefFiles(schema, refs);
    refGraph.set(file, refs);
  }

  const reach = (roots: (string | null)[]): string[] => {
    const seen = new Set<string>();
    const queue = roots.filter((ref): ref is string => ref !== null).map(fileOfRef);
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      queue.push(...(refGraph.get(file) ?? []));
    }
    return [...seen].sort();
  };
  const requestSchemaFiles = reach(Object.values(operations).map((op) => op.requestSchema));
  const responseSchemaFiles = reach(Object.values(operations).flatMap((op) => Object.values(op.responseSchemas)));

  const bridgeJson = JSON.parse(readFileSync(join(contractsDir, "desktop-bridge.json"), "utf8")) as Dict;
  const bridge: Record<string, string | null> = {};
  for (const entry of Array.isArray(bridgeJson["entries"]) ? (bridgeJson["entries"] as Json[]) : []) {
    if (isDict(entry)) {
      bridge[String(entry["method"])] = typeof entry["operationId"] === "string" ? entry["operationId"] : null;
    }
  }

  const csv = parseCsv(readFileSync(join(contractsDir, "operation-catalog.csv"), "utf8").replace(/^﻿/, ""));
  const header = csv[0] ?? [];
  const idCol = header.indexOf("operationId");
  const statusCol = header.indexOf("contractStatus");
  const catalog: Record<string, string> = {};
  for (const row of csv.slice(1)) catalog[row[idCol] ?? ""] = row[statusCol] ?? "";

  return sortKeys({
    operations,
    schemas,
    requestSchemaFiles,
    responseSchemaFiles,
    bridge,
    catalog,
  }) as ContractSurface;
}
