export type AuditFilters = { q?: string; status?: string; discipline?: string };

export type AuditState = {
  projectId: string;
  cursor: string | null;
  limit: number;
  filters: AuditFilters;
};

export type ReadAuditPayload = {
  path: { projectId: string };
  query: { cursor?: string; limit: number; q?: string; status?: string; discipline?: string };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function initialAuditState(projectId: string): AuditState {
  return { projectId, cursor: null, limit: 50, filters: {} };
}

/** Changing any filter restarts from the first page. */
export function setAuditFilters(state: AuditState, filters: AuditFilters): AuditState {
  return { ...state, filters: { ...filters }, cursor: null };
}

export function setAuditLimit(state: AuditState, limit: number): AuditState {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return state;
  return { ...state, limit, cursor: null };
}

export function setAuditCursor(state: AuditState, nextCursor: string | null): AuditState {
  return { ...state, cursor: nextCursor };
}

export function toReadAuditPayload(state: AuditState): ReadAuditPayload {
  if (!UUID.test(state.projectId)) throw new Error("projectId must be a uuid");
  if (!Number.isInteger(state.limit) || state.limit < 1 || state.limit > 100) {
    throw new Error("limit must be an integer between 1 and 100");
  }
  if (state.filters.q && Array.from(state.filters.q).length > 200) {
    throw new Error("q must be at most 200 characters");
  }
  const query: ReadAuditPayload["query"] = { limit: state.limit };
  if (state.cursor !== null) query.cursor = state.cursor;
  if (state.filters.q) query.q = state.filters.q;
  if (state.filters.status) query.status = state.filters.status;
  if (state.filters.discipline) query.discipline = state.filters.discipline;
  return { path: { projectId: state.projectId }, query };
}
