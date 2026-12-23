import { expect, test } from "bun:test";
import {
  executionIntentDiagnostics,
  errorCatalogDiagnostics,
  formatPrepareDiagnostic,
  formatPrepareDiagnosticCounts,
  planningDiagnostics,
  planningValidationTag,
  reportQueryDiagnostics,
  temporalPolicyDiagnostics,
} from "../src/commands/prepare-diagnostics";
import type { CacheEntry } from "../src/cache";
import type { QueryCallSite } from "../src/scan/scanner";

const entry: CacheEntry = {
  query: "UPDATE users SET active = true",
  validation: "planned",
  hasInline: true,
  paramOids: [],
  paramTypeIdentities: [],
  paramTsTypes: [],
  paramNullable: [],
  nullableParamOverrides: [],
  resultElementNonNullOverrides: [],
  columns: [],
  hasResultSet: false,
  usesTimestampWithoutTimeZone: false,
  inference: { columns: [], params: [] },
};

test("timestamp without time zone policy is evaluated per source site", () => {
  const temporalEntry = { ...entry, usesTimestampWithoutTimeZone: true };
  const allowed: QueryCallSite = {
    file: "wall-clock.ts",
    line: 3,
    column: 7,
    query: temporalEntry.query,
    paramCount: 0,
    kind: "inline",
    origin: "definition",
    cardinality: "execute",
    queryName: "schedule.storeWallClock",
    timestampWithoutTimeZone: "allow",
    temporalReason: "The value is a local store opening time",
  };
  const strict = { ...allowed, file: "strict.ts", timestampWithoutTimeZone: undefined };

  expect(temporalPolicyDiagnostics(temporalEntry, [allowed], undefined)).toEqual([]);
  expect(temporalPolicyDiagnostics(temporalEntry, [allowed, strict], undefined)).toEqual([
    expect.objectContaining({
      severity: "error",
      phase: "temporal",
      file: "strict.ts",
      code: "SQLXJS_TIMESTAMP_WITHOUT_TIME_ZONE",
    }),
  ]);
  expect(temporalPolicyDiagnostics(
    temporalEntry,
    [{ ...strict, timestampWithoutTimeZone: "reject" }],
    { timestampWithoutTimeZone: "allow" },
  )).toHaveLength(1);
});

test("query diagnostics report the exact reused call site", () => {
  const sites: QueryCallSite[] = [
    {
      file: "first.ts",
      line: 3,
      column: 7,
      query: entry.query,
      paramCount: 0,
      kind: "inline",
      origin: "execution",
      cardinality: "execute",
    },
    {
      file: "second.ts",
      line: 11,
      column: 9,
      query: entry.query,
      paramCount: 0,
      kind: "inline",
      origin: "execution",
      cardinality: "one",
    },
  ];
  const diagnostics = executionIntentDiagnostics(entry, sites, false);
  const messages: string[] = [];

  expect(reportQueryDiagnostics(diagnostics, sites, (message) => messages.push(message))).toBe(true);
  expect(messages).toEqual([
    `  intent failed: second.ts:11:9 [query:${diagnostics[0]!.queryId}] — sql.one() requires a statement with a result set`
      + ". Hint: Use sql.execute() for statements without RETURNING",
  ]);
});

test("summary diagnostics expose query drill-down and aggregate phases", () => {
  const diagnostics = [
    {
      severity: "warning",
      phase: "inference",
      message: "result column resolved to unknown",
      file: "queries.ts",
      line: 4,
      column: 3,
      queryId: "0123456789abcdef",
      queryName: "find-users",
      profile: "api",
    },
    {
      severity: "warning",
      phase: "intent",
      message: "sql.execute() is discarding rows",
    },
    {
      severity: "error",
      phase: "cache",
      message: "generated declaration is stale",
    },
  ] as const;

  expect(formatPrepareDiagnostic(diagnostics[0])).toBe(
    "inference warning: queries.ts:4:3 [find-users] [profile:api] [query:0123456789abcdef] — "
      + "result column resolved to unknown",
  );
  expect(formatPrepareDiagnostic({
    severity: "error",
    phase: "describe",
    message: "relation does not exist",
    file: "queries.ts",
    line: 8,
    column: 5,
    query: "SELECT *\nFROM missing_relation",
    queryId: "fedcba9876543210",
    code: "42P01",
    position: 15,
  })).toBe(
    "describe failed: queries.ts:8:5 [query:fedcba9876543210] — relation does not exist (pos 15, code 42P01)\n"
      + "  query: SELECT * FROM missing_relation",
  );
  expect(formatPrepareDiagnosticCounts(diagnostics)).toBe(
    "2 warnings (inference: 1, intent: 1), 1 error (cache: 1)",
  );
});

test("error catalog diagnostics keep summary and routine details aligned", () => {
  expect(errorCatalogDiagnostics({
    version: 3,
    errors: [],
    coverage: {
      routinesWithRaises: 1,
      raiseExceptions: 2,
      extractedOccurrences: 0,
      skipped: 2,
    },
    rethrows: [],
    skips: [
      { routine: "billing.charge(pg_catalog.uuid)", statement: 1, reason: "dynamic-sqlstate" },
      { routine: "billing.charge(pg_catalog.uuid)", statement: 2, reason: "dynamic-message" },
    ],
  }, "cache")).toEqual([
    {
      severity: "warning",
      phase: "cache",
      code: "error-catalog-partial",
      message: "errorCatalog skipped 2 of 2 exception-level RAISE statements (dynamic-sqlstate: 1, dynamic-message: 1)",
    },
    {
      severity: "warning",
      phase: "cache",
      code: "error-catalog-dynamic-sqlstate",
      functionSignature: "billing.charge(pg_catalog.uuid)",
      statement: 1,
      message: "RAISE #1 skipped: SQLSTATE is dynamic or not a plain literal",
    },
    {
      severity: "warning",
      phase: "cache",
      code: "error-catalog-dynamic-message",
      functionSignature: "billing.charge(pg_catalog.uuid)",
      statement: 2,
      message: "RAISE #2 skipped: MESSAGE is dynamic or formatted",
    },
  ]);
  expect(errorCatalogDiagnostics({
    version: 3,
    errors: [],
    coverage: { routinesWithRaises: 0, raiseExceptions: 0, extractedOccurrences: 0, skipped: 0 },
    skips: [], rethrows: [],
  }, "introspect")).toEqual([]);
});

test("expected parse-only validation remains visible without a warning", () => {
  const site: QueryCallSite = {
    file: "maintenance.ts",
    line: 4,
    column: 3,
    query: "ANALYZE users",
    paramCount: 0,
    kind: "inline",
    origin: "definition",
    cardinality: "execute",
    expectedValidation: "parse-only",
  };
  expect(planningDiagnostics("parse-only", [site])).toEqual([]);
  expect(planningValidationTag("parse-only", [site])).toBe(" [parse-only acknowledged]");

  expect(planningDiagnostics("planned", [site])).toEqual([
    expect.objectContaining({
      severity: "warning",
      phase: "plan",
      message: 'statement is now planned; remove the stale expectedValidation: "parse-only" source contract',
    }),
  ]);

  const unacknowledged = { ...site, file: "runner.ts", expectedValidation: undefined };
  expect(planningDiagnostics("parse-only", [site, unacknowledged])).toEqual([
    expect.objectContaining({ file: "runner.ts", phase: "plan" }),
  ]);
  expect(planningDiagnostics("parse-only", [site, unacknowledged], true)).toEqual([
    expect.objectContaining({ file: "runner.ts", phase: "plan", severity: "error" }),
  ]);
  expect(planningValidationTag("parse-only", [site, unacknowledged])).toBe(" [parse-only]");
});

test("partial coverage groups details in the CLI and puts unknown forms first", () => {
  const diagnostics = errorCatalogDiagnostics({
    version: 3,
    errors: [],
    coverage: { routinesWithRaises: 1, raiseExceptions: 3, extractedOccurrences: 0, skipped: 3 },
    rethrows: [{ routine: "app.f()", statement: 2 }],
    skips: [
      { routine: "app.a()", statement: 1, reason: "unsupported-form", subtype: "code-only", sqlState: "KQ001" },
      { routine: "app.a()", statement: 2, reason: "unsupported-form", subtype: "code-only", sqlState: "KQ001" },
      { routine: "app.a()", statement: 3, reason: "unsupported-form" },
    ],
  }, "introspect");
  expect(diagnostics).toHaveLength(4);
  expect(diagnostics[0]?.message).toContain("(unsupported-form: 1, code-only: 2); rethrows: 1");
  expect(diagnostics[1]?.statement).toBe(3);
  expect(diagnostics[1]?.subtype).toBeUndefined();
  expect(formatPrepareDiagnosticCounts(diagnostics)).toBe("1 warning (introspect: 1), 0 errors");
});

test("a rethrow alone never creates a partial coverage warning", () => {
  expect(errorCatalogDiagnostics({
    version: 3,
    errors: [], skips: [], rethrows: [{ routine: "app.f()", statement: 1 }],
    coverage: { routinesWithRaises: 0, raiseExceptions: 0, extractedOccurrences: 0, skipped: 0 },
  }, "cache")).toEqual([]);
});
