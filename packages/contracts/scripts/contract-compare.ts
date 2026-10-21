import type { ContractSurface, SchemaSurface } from "./contract-surface.js";

const BASELINE_STATUS = "SCHEMA_BASELINE";

/** Returns human-readable descriptions of every breaking change from baseline to current. */
export function findBreakingChanges(baseline: ContractSurface, current: ContractSurface): string[] {
  const out: string[] = [];
  const requestSide = new Set(current.requestSchemaFiles);
  const wasRequestSide = new Set(baseline.requestSchemaFiles);
  const wasResponseSide = new Set(baseline.responseSchemaFiles);

  for (const [id, was] of Object.entries(baseline.operations)) {
    const now = current.operations[id];
    if (now === undefined) {
      out.push(`operation ${id}: removed`);
      continue;
    }
    if (now.method !== was.method || now.path !== was.path) {
      out.push(`operation ${id}: ${was.method} ${was.path} changed to ${now.method} ${now.path}`);
    }
    for (const status of was.statusCodes) {
      if (!now.statusCodes.includes(status)) out.push(`operation ${id}: status code ${status} removed`);
    }
    for (const param of now.requiredParameters) {
      if (!was.requiredParameters.includes(param)) out.push(`operation ${id}: new required parameter ${param}`);
    }
    if (now.requestSchema !== was.requestSchema) {
      out.push(`operation ${id}: request schema ${String(was.requestSchema)} changed to ${String(now.requestSchema)}`);
    }
    for (const [status, ref] of Object.entries(was.responseSchemas)) {
      if (status in now.responseSchemas && now.responseSchemas[status] !== ref) {
        out.push(`operation ${id}: response ${status} schema ${String(ref)} changed to ${String(now.responseSchemas[status])}`);
      }
    }
  }

  for (const [file, was] of Object.entries(baseline.schemas)) {
    const now = current.schemas[file];
    if (now === undefined) {
      out.push(`schema ${file}: removed`);
      continue;
    }
    const isRequest = requestSide.has(file);
    const requestOnly = wasRequestSide.has(file) && !wasResponseSide.has(file);
    for (const [pointer, shape] of Object.entries(was.objects)) {
      const where = `schema ${file}#${pointer}`;
      const cur = now.objects[pointer];
      if (cur === undefined) {
        out.push(`${where}: object removed`);
        continue;
      }
      if (shape.additionalProperties === false && cur.additionalProperties !== false) {
        out.push(`${where}: additionalProperties relaxed from false`);
      }
      if (!requestOnly) {
        for (const name of shape.properties) {
          if (!cur.properties.includes(name)) out.push(`${where}: property ${name} removed`);
        }
      }
    }
    for (const [pointer, ref] of Object.entries(was.refs)) {
      const cur = now.refs[pointer];
      if (cur !== ref) {
        out.push(`schema ${file}#${pointer}: $ref ${ref} changed to ${cur === undefined ? "(removed)" : cur}`);
      }
    }
    if (isRequest) {
      for (const [pointer, cur] of Object.entries(now.objects)) {
        const before = was.objects[pointer];
        if (before === undefined && isNewBranch(was, pointer)) continue;
        for (const name of cur.required) {
          if (!(before?.required ?? []).includes(name)) {
            out.push(`schema ${file}#${pointer}: new required field ${name}`);
          }
        }
      }
    }
    for (const [pointer, values] of Object.entries(was.enums)) {
      const where = `schema ${file}#${pointer}`;
      const cur = now.enums[pointer];
      if (cur === undefined) {
        out.push(`${where}: enum removed`);
        continue;
      }
      const has = (list: unknown[], v: unknown) => list.some((x) => JSON.stringify(x) === JSON.stringify(v));
      for (const v of values) {
        if (!has(cur, v)) out.push(`${where}: enum value ${JSON.stringify(v)} removed`);
      }
      if (isRequest) {
        for (const v of cur) {
          if (!has(values, v)) out.push(`${where}: enum value ${JSON.stringify(v)} added to request-side schema`);
        }
      }
    }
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

/**
 * True when `pointer` sits under a property or definition that the baseline does not have, so a
 * `required` there only constrains payloads that opt in to the new branch.
 */
function isNewBranch(was: SchemaSurface, pointer: string): boolean {
  const segments = pointer.split("/").slice(1);
  for (let i = 0; i + 1 < segments.length; i++) {
    const parent = i === 0 ? "/" : `/${segments.slice(0, i).join("/")}`;
    const name = (segments[i + 1] ?? "").replaceAll("~1", "/").replaceAll("~0", "~");
    if (segments[i] === "properties" && was.objects[parent]?.properties.includes(name) === false) return true;
    const prefix = `/${segments.slice(0, i + 2).join("/")}`;
    if (segments[i] === "$defs" || segments[i] === "definitions") {
      const known = [...Object.keys(was.objects), ...Object.keys(was.refs), ...Object.keys(was.enums)];
      if (!known.some((p) => p === prefix || p.startsWith(`${prefix}/`))) return true;
    }
  }
  return false;
}
