import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { load } from "js-yaml";

type Json = unknown;
type Dict = Record<string, Json>;

export interface OperationSurface {
  method: string;
  path: string;
  request: {
    /** Fully dereferenced parameters keyed by "name:in". */
    parameters: Record<string, Json>;
    /** Fully dereferenced request body, or null. */
    body: Json;
  };
  /** Fully dereferenced response per status code. */
  responses: Record<string, Json>;
}

export interface ContractSurface {
  operations: Record<string, OperationSurface>;
  bridge: Record<string, string | null>;
  catalog: Record<string, string>;
}

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
/** Maps whose keys are user-chosen names rather than schema keywords. */
const NAME_MAPS = new Set(["properties", "patternProperties", "content", "headers", "dependentSchemas"]);
/** Keywords that carry no compatibility information. */
const IGNORED_KEYS = new Set(["description", "summary", "title", "example", "examples", "default", "$defs", "definitions"]);

function isDict(value: Json): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Loads contract documents and resolves `$ref`s while building dereferenced trees. */
class Dereferencer {
  private readonly docs = new Map<string, Json>();

  constructor(private readonly root: string) {}

  private doc(file: string): Json {
    let doc = this.docs.get(file);
    if (doc === undefined) {
      const text = readFileSync(file, "utf8");
      doc = file.endsWith(".json") ? JSON.parse(text) : load(text);
      this.docs.set(file, doc);
    }
    return doc;
  }

  private lookup(file: string, pointer: string, ref: string): Json {
    let node = this.doc(file);
    for (const raw of pointer.split("/").slice(1)) {
      const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
      const next: Json = Array.isArray(node) ? node[Number(key)] : isDict(node) ? node[key] : undefined;
      if (next === undefined) throw new Error(`unresolvable $ref ${ref} in ${relative(this.root, file)}`);
      node = next;
    }
    return node;
  }

  deref(node: Json, file: string, stack: string[]): Json {
    if (Array.isArray(node)) return node.map((child) => this.deref(child, file, stack));
    if (!isDict(node)) return node;
    const out: Dict = {};
    const ref = node["$ref"];
    if (typeof ref === "string") {
      const [refFile = "", pointer = ""] = ref.split("#");
      const target = refFile === "" ? file : resolve(dirname(file), refFile);
      const key = `${relative(this.root, target)}#${pointer}`;
      out["$ref"] = ref;
      if (stack.includes(key)) {
        out["$cycle"] = true;
        return out;
      }
      const resolved = this.deref(this.lookup(target, pointer, ref), target, [...stack, key]);
      if (isDict(resolved)) {
        // Keep every hop of a chained reference so re-pointing an inner target is still a change.
        const inner = resolved["$ref"];
        Object.assign(out, resolved, { $ref: typeof inner === "string" ? `${ref} -> ${inner}` : ref });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" || IGNORED_KEYS.has(key)) continue;
      if (key === "enum" || key === "const" || key === "required") out[key] = value;
      else if (NAME_MAPS.has(key) && isDict(value)) {
        out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, this.deref(child, file, stack)]));
      } else out[key] = this.deref(value, file, stack);
    }
    return out;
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

function extractOperations(openapi: Dict, file: string, deref: Dereferencer): Record<string, OperationSurface> {
  const operations: Record<string, OperationSurface> = {};
  const paths = isDict(openapi["paths"]) ? openapi["paths"] : {};
  const list = (value: Json): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
  for (const [path, item] of Object.entries(paths)) {
    if (!isDict(item)) continue;
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!isDict(op) || typeof op["operationId"] !== "string") continue;
      const parameters: Record<string, Json> = {};
      for (const raw of [...list(item["parameters"]), ...list(op["parameters"])]) {
        const param = deref.deref(raw, file, []);
        if (isDict(param)) parameters[`${String(param["name"])}:${String(param["in"])}`] = param;
      }
      const responses: Record<string, Json> = {};
      const rawResponses = isDict(op["responses"]) ? op["responses"] : {};
      for (const [status, response] of Object.entries(rawResponses)) responses[status] = deref.deref(response, file, []);
      operations[op["operationId"]] = {
        method: method.toUpperCase(),
        path,
        request: {
          parameters,
          body: op["requestBody"] === undefined ? null : deref.deref(op["requestBody"], file, []),
        },
        responses,
      };
    }
  }
  return operations;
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
  const openapiFile = join(contractsDir, "openapi.yaml");
  const openapi = load(readFileSync(openapiFile, "utf8")) as Dict;
  const operations = extractOperations(openapi, openapiFile, new Dereferencer(contractsDir));

  const bridgeJson = JSON.parse(readFileSync(join(contractsDir, "desktop-bridge.json"), "utf8")) as Dict;
  const bridge: Record<string, string | null> = {};
  for (const entry of Array.isArray(bridgeJson["entries"]) ? (bridgeJson["entries"] as Json[]) : []) {
    if (isDict(entry)) {
      bridge[String(entry["method"])] = typeof entry["operationId"] === "string" ? entry["operationId"] : null;
    }
  }

  const csv = parseCsv(readFileSync(join(contractsDir, "operation-catalog.csv"), "utf8").replace(/^\uFEFF/, ""));
  const header = csv[0] ?? [];
  const idCol = header.indexOf("operationId");
  const statusCol = header.indexOf("contractStatus");
  const catalog: Record<string, string> = {};
  for (const row of csv.slice(1)) catalog[row[idCol] ?? ""] = row[statusCol] ?? "";

  return sortKeys({ operations, bridge, catalog }) as ContractSurface;
}
