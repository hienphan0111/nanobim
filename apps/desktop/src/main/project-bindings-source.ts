import { randomUUID } from "node:crypto";
import { BRIDGE_VERSION } from "@mach-bim/bridge-core";
import type { BridgeCommand, BridgeHandler } from "@mach-bim/bridge-core";

export const BINDINGS_CACHE_TTL_MS = 30_000;
export const BINDINGS_CACHE_MAX_ENTRIES = 64;
export const BINDINGS_MAX_PAGES = 10;
export const BINDINGS_PAGE_LIMIT = 100;

export interface ProjectBinding {
  bindingId: string;
  identityKind: string;
  documentKey: string;
}

export type ProjectBindingsResult =
  | { kind: "OK"; bindings: ProjectBinding[] }
  | { kind: "FAILED"; code: string };

export interface ProjectBindingsSourceDeps {
  list: BridgeHandler;
  userId: () => string | undefined;
  clock: { now(): number };
  log(line: string): void;
}

export interface ProjectBindingsSource {
  get(projectId: string): Promise<ProjectBindingsResult>;
  invalidate(projectId: string): void;
  clear(): void;
}

const failed = (code: string): ProjectBindingsResult => ({ kind: "FAILED", code });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Lists a project's model bindings through the backend forwarder and caches them briefly. */
export function createProjectBindingsSource(deps: ProjectBindingsSourceDeps): ProjectBindingsSource {
  const { list, clock } = deps;
  const cache = new Map<string, { expiresAt: number; bindings: ProjectBinding[] }>();
  const inFlight = new Map<string, Promise<ProjectBindingsResult>>();
  const projectGen = new Map<string, number>();
  let clearGen = 0;

  const keyOf = (userId: string, projectId: string): string => JSON.stringify([userId, projectId]);

  const listAll = async (projectId: string): Promise<ProjectBindingsResult> => {
    const bindings: ProjectBinding[] = [];
    const ids = new Set<string>();
    const keys = new Set<string>();
    let cursor: string | undefined;
    for (let page = 1; page <= BINDINGS_MAX_PAGES; page++) {
      const command: BridgeCommand = {
        bridgeVersion: BRIDGE_VERSION,
        requestId: randomUUID(),
        rendererSessionId: randomUUID(),
        method: "shared.listModels",
        timeoutMs: 30_000,
        payload: {
          path: { projectId },
          query: { limit: BINDINGS_PAGE_LIMIT, ...(cursor !== undefined ? { cursor } : {}) },
        },
      };
      let outcome;
      try {
        outcome = await list(command);
      } catch {
        return failed("INTERNAL");
      }
      if (!outcome.ok) return failed(outcome.error.code);
      const result = outcome.result;
      if (!isRecord(result) || !Array.isArray(result["items"])) return failed("INVALID_LIST");
      for (const item of result["items"] as unknown[]) {
        if (!isRecord(item)) return failed("INVALID_LIST");
        const { id, identityKind, documentKey } = item;
        if (typeof id !== "string" || typeof identityKind !== "string" || typeof documentKey !== "string") {
          return failed("INVALID_LIST");
        }
        const docKey = JSON.stringify([identityKind, documentKey]);
        if (ids.has(id) || keys.has(docKey)) return failed("INVALID_LIST");
        ids.add(id);
        keys.add(docKey);
        bindings.push({ bindingId: id, identityKind, documentKey });
      }
      const next = result["nextCursor"];
      if (next === null || next === undefined) return { kind: "OK", bindings };
      if (typeof next !== "string") return failed("INVALID_LIST");
      if (page === BINDINGS_MAX_PAGES) return failed("PAGE_CAP");
      cursor = next;
    }
    return failed("PAGE_CAP");
  };

  const run = async (projectId: string, key: string): Promise<ProjectBindingsResult> => {
    const genAtStart = projectGen.get(projectId) ?? 0;
    const clearAtStart = clearGen;
    const result = await listAll(projectId);
    if (
      result.kind === "OK" &&
      genAtStart === (projectGen.get(projectId) ?? 0) &&
      clearAtStart === clearGen
    ) {
      cache.delete(key);
      cache.set(key, { expiresAt: clock.now() + BINDINGS_CACHE_TTL_MS, bindings: result.bindings });
      while (cache.size > BINDINGS_CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next();
        if (oldest.done) break;
        cache.delete(oldest.value);
      }
    }
    return result;
  };

  return {
    async get(projectId) {
      const userId = deps.userId();
      if (userId === undefined || userId === "") {
        deps.log("local.bindings list NOT_SIGNED_IN");
        return failed("NOT_SIGNED_IN");
      }
      const key = keyOf(userId, projectId);
      const hit = cache.get(key);
      if (hit !== undefined) {
        if (clock.now() < hit.expiresAt) {
          deps.log("local.bindings list OK");
          return { kind: "OK", bindings: hit.bindings.map((b) => ({ ...b })) };
        }
        cache.delete(key);
      }
      let pending = inFlight.get(key);
      if (pending === undefined) {
        const mine: Promise<ProjectBindingsResult> = run(projectId, key).finally(() => {
          if (inFlight.get(key) === mine) inFlight.delete(key);
        });
        pending = mine;
        inFlight.set(key, mine);
      }
      const result = await pending;
      deps.log(`local.bindings list ${result.kind === "OK" ? "OK" : result.code}`);
      return result.kind === "OK"
        ? { kind: "OK", bindings: result.bindings.map((b) => ({ ...b })) }
        : result;
    },
    invalidate(projectId) {
      projectGen.set(projectId, (projectGen.get(projectId) ?? 0) + 1);
      for (const key of [...cache.keys()]) {
        if ((JSON.parse(key) as string[])[1] === projectId) cache.delete(key);
      }
      for (const key of [...inFlight.keys()]) {
        if ((JSON.parse(key) as string[])[1] === projectId) inFlight.delete(key);
      }
    },
    clear() {
      clearGen++;
      cache.clear();
      inFlight.clear();
    },
  };
}
