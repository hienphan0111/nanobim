import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { CONTRACTS_DIR } from "@mach-bim/contracts";
import { describe, expect, it } from "vitest";
import {
  clearFilter,
  initialTableState,
  nextPage,
  setFilter,
  setPageSize,
  setSort,
  toListQtoRowsQuery,
  type SortField,
  type TableQueryState,
} from "./query-state.js";

const bridge = JSON.parse(readFileSync(join(CONTRACTS_DIR, "desktop-bridge.bundled.json"), "utf8")) as {
  entries: { method: string; payloadSchema: object }[];
};
const entry = bridge.entries.find((e) => e.method === "shared.listQtoRows");
if (!entry) throw new Error("shared.listQtoRows missing from the bridge");
const ajv = new Ajv2020({ strict: false });
addFormats(ajv);
const validateQuery = ajv.compile(entry.payloadSchema);
const path = { projectId: "00000000-0000-4000-8000-000000000001", runId: "00000000-0000-4000-8000-000000000002" };
const valid = (state: TableQueryState): boolean => validateQuery({ path, query: toListQtoRowsQuery(state) });

const deepFreeze = <T extends object>(o: T): T => {
  for (const v of Object.values(o)) if (typeof v === "object" && v !== null) deepFreeze(v);
  return Object.freeze(o);
};

describe("setPageSize", () => {
  it("clamps to 1..100", () => {
    const s = initialTableState();
    expect(setPageSize(s, 500).limit).toBe(100);
    expect(setPageSize(s, 0).limit).toBe(1);
    expect(setPageSize(s, -3).limit).toBe(1);
    expect(setPageSize(s, 25.9).limit).toBe(25);
    expect(setPageSize(s, Number.NaN).limit).toBe(1);
  });

  it("resets the cursor", () => {
    expect(setPageSize(nextPage(initialTableState(), "c1"), 10).cursor).toBeNull();
  });
});

describe("cursor handling", () => {
  const onPage2 = nextPage(initialTableState(), "cursor-2");

  it("nextPage uses the response's nextCursor", () => {
    expect(onPage2.cursor).toBe("cursor-2");
    expect(toListQtoRowsQuery(onPage2).cursor).toBe("cursor-2");
  });

  it("nextPage with null nextCursor stays put", () => {
    expect(nextPage(onPage2, null)).toBe(onPage2);
  });

  it("sort and filter changes produce cursor null", () => {
    expect(setSort(onPage2, "category", "DESC").cursor).toBeNull();
    expect(setFilter(onPage2, "unit", "m2").cursor).toBeNull();
    expect(clearFilter(setFilter(onPage2, "unit", "m2"), "unit").cursor).toBeNull();
    expect(toListQtoRowsQuery(setSort(onPage2, "unit")).cursor).toBeUndefined();
  });
});

describe("filters", () => {
  it("sets and clears", () => {
    const s = setFilter(setFilter(initialTableState(), "unit", "m3"), "category", "Walls");
    expect(s.filters).toEqual({ unit: "m3", category: "Walls" });
    expect(clearFilter(s, "unit").filters).toEqual({ category: "Walls" });
  });

  it("an empty category clears the filter so the query stays valid", () => {
    const s = setFilter(setFilter(initialTableState(), "category", "Walls"), "category", "");
    expect(s.filters).toEqual({});
    expect(valid(s)).toBe(true);
  });
});

describe("setSort", () => {
  it("rejects a non-allowlisted field", () => {
    expect(() => setSort(initialTableState(), "elementName" as SortField)).toThrow(RangeError);
  });
});

describe("immutability", () => {
  it("reducers never mutate a frozen input", () => {
    const s = deepFreeze(nextPage(setFilter(initialTableState(), "unit", "m"), "c"));
    expect(() => {
      setSort(s, "category");
      setFilter(s, "completeness", "PARTIAL");
      clearFilter(s, "unit");
      nextPage(s, "c2");
      setPageSize(s, 10);
    }).not.toThrow();
    expect(s).toEqual({ cursor: "c", limit: 50, sort: null, filters: { unit: "m" } });
  });
});

describe("toListQtoRowsQuery validates against the listQtoRows schema", () => {
  it("accepts several states", () => {
    const states = [
      initialTableState(),
      setPageSize(initialTableState(), 500),
      setSort(initialTableState(), "roundedQuantity", "DESC"),
      nextPage(setFilter(setSort(initialTableState(), "category"), "category", "Walls"), "opaque"),
      setFilter(setFilter(initialTableState(10), "unit", "ea"), "completeness", "UNRESOLVED"),
    ];
    for (const s of states) expect(valid(s)).toBe(true);
  });

  it("the schema rejects a non-allowlisted sort field", () => {
    expect(validateQuery({ path, query: { limit: 10, sort: "elementName" } })).toBe(false);
  });
});
