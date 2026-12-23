import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  errorCatalogCacheExists,
  errorCatalogOutputPath,
  extractErrorCatalog,
  introspectErrorCatalog,
  readErrorCatalogCache,
  removeErrorCatalogCache,
  renderErrorCatalog,
  writeErrorCatalogCache,
  writeErrorCatalogModule,
  type RoutineErrorSource,
  type ErrorCatalogSkip,
} from "../src/error-catalog";
import type { PgClient } from "../src/pg/wire";
import { assertDistinctPrepareGeneratedOutputs } from "../src/prepare-artifacts";
import { assertFocusedPrepareCatalogs } from "../src/commands/prepare-focus";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function routine(source: string, name = "charge"): RoutineErrorSource {
  return {
    signature: `billing.${name}(payment_id uuid)`,
    source,
  };
}

test("extracts stable PL/pgSQL exception identities from supported RAISE forms", () => {
  const catalog = extractErrorCatalog([
    routine(`
      BEGIN
        RAISE EXCEPTION USING
          ERRCODE = '22023',
          MESSAGE = 'PAYMENT_ATTEMPT_CANCEL_RETRYABILITY_REQUIRED';
        RAISE SQLSTATE '23503' USING MESSAGE = 'PAYMENT_ACCOUNT_NOT_FOUND';
        RAISE EXCEPTION SQLSTATE '22000' USING MESSAGE = 'PAYMENT_DATA_EXCEPTION';
        RAISE USING MESSAGE = 'PAYMENT_PROVIDER_FAILED';
        RAISE EXCEPTION 'PAYMENT_ATTEMPT_BUSY' USING ERRCODE = '55P03';
        RAISE EXCEPTION 'PAYMENT_DEFAULT_CODE';
      END
    `),
    routine("BEGIN NULL; END", "without_errors"),
  ]);

  expect(catalog.coverage).toEqual({
    routinesWithRaises: 1,
    raiseExceptions: 6,
    extractedOccurrences: 6,
    skipped: 0,
  });
  expect(catalog.errors).toEqual([
    {
      code: "23503",
      message: "PAYMENT_ACCOUNT_NOT_FOUND",
      routines: ["billing.charge(payment_id uuid)"],
    },
    {
      code: "55P03",
      message: "PAYMENT_ATTEMPT_BUSY",
      routines: ["billing.charge(payment_id uuid)"],
    },
    {
      code: "22023",
      message: "PAYMENT_ATTEMPT_CANCEL_RETRYABILITY_REQUIRED",
      routines: ["billing.charge(payment_id uuid)"],
    },
    {
      code: "22000",
      message: "PAYMENT_DATA_EXCEPTION",
      routines: ["billing.charge(payment_id uuid)"],
    },
    {
      code: "P0001",
      message: "PAYMENT_DEFAULT_CODE",
      routines: ["billing.charge(payment_id uuid)"],
    },
    {
      code: "P0001",
      message: "PAYMENT_PROVIDER_FAILED",
      routines: ["billing.charge(payment_id uuid)"],
    },
  ]);
});

test("ignores comments, strings, non-exception levels, and dynamic or human messages", () => {
  const catalog = extractErrorCatalog([
    routine(`
      BEGIN
        -- RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'COMMENTED_ERROR';
        value := 'RAISE EXCEPTION USING MESSAGE = ''STRING_ERROR''';
        escaped := E'prefix\\' RAISE EXCEPTION USING MESSAGE = \\'ESCAPED_STRING_ERROR\\'';
        nested := $payload$ RAISE EXCEPTION USING MESSAGE = 'DOLLAR_QUOTED_ERROR' $payload$;
        unicode_tag := $тег$ RAISE EXCEPTION USING MESSAGE = 'UNICODE_DOLLAR_QUOTED_ERROR' $тег$;
        high_tag := $💥$ RAISE EXCEPTION USING MESSAGE = 'HIGH_DOLLAR_QUOTED_ERROR' $💥$;
        /* outer /* RAISE EXCEPTION USING MESSAGE = 'BLOCK_COMMENT_ERROR'; */ comment */
        RAISEЖ USING ERRCODE = '22023', MESSAGE = 'UNICODE_IDENTIFIER_ERROR';
        SELECT RAISE, USING, ERRCODE = '22023', MESSAGE = 'SQL_IDENTIFIER_ERROR';
        RAISE WARNING USING MESSAGE = 'WARNING_ONLY';
        RAISE EXCEPTION USING ERRCODE = code_variable, MESSAGE = 'DYNAMIC_CODE';
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = message_variable;
        RAISE EXCEPTION 'Human-facing value: %', value USING ERRCODE = '22023';
        RAISE EXCEPTION 'STATIC_BUT_HAS_ARGUMENTS', value USING ERRCODE = '22023';
        RAISE EXCEPTION condition_name USING MESSAGE = 'NAMED_CONDITION';
        RAISE;
      END
    `),
  ]);

  expect(catalog.errors).toEqual([]);
  expect(catalog.skips).toEqual([
    { routine: "billing.charge(payment_id uuid)", statement: 1, reason: "dynamic-sqlstate" },
    { routine: "billing.charge(payment_id uuid)", statement: 2, reason: "dynamic-message" },
    { routine: "billing.charge(payment_id uuid)", statement: 3, reason: "dynamic-message" },
    { routine: "billing.charge(payment_id uuid)", statement: 4, reason: "dynamic-message" },
    { routine: "billing.charge(payment_id uuid)", statement: 5, reason: "unsupported-form" },
  ]);
  expect(catalog.coverage).toEqual({
    routinesWithRaises: 1,
    raiseExceptions: 5,
    extractedOccurrences: 0,
    skipped: 5,
  });
});

test("rejects escaped E literals and contradictory or duplicate RAISE options", () => {
  const catalog = extractErrorCatalog([
    routine(String.raw`
      BEGIN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = E'PAYMENT\137INVALID';
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'FIRST_MESSAGE', MESSAGE = 'SECOND_MESSAGE';
        RAISE EXCEPTION 'FORMAT_MESSAGE' USING ERRCODE = '22023', MESSAGE = 'OPTION_MESSAGE';
        RAISE SQLSTATE '22023' USING ERRCODE = '23514', MESSAGE = 'CONFLICTING_CODE';
        RAISE EXCEPTION USING ERRCODE = E'22023', MESSAGE = E'PAYMENT_SAFE_E_LITERAL';
        RAISE EXCEPTION USING MESSAGE = 'UNBALANCED_OPTIONS', DETAIL = (value;
      END
    `),
  ]);

  expect(catalog.errors).toEqual([{
    code: "22023",
    message: "PAYMENT_SAFE_E_LITERAL",
    routines: ["billing.charge(payment_id uuid)"],
  }]);
  expect(catalog.coverage).toEqual({
    routinesWithRaises: 1,
    raiseExceptions: 6,
    extractedOccurrences: 1,
    skipped: 5,
  });
  expect(catalog.skips.map((skip) => skip.reason)).toEqual([
    "dynamic-message",
    "unsupported-form",
    "unsupported-form",
    "unsupported-form",
    "unsupported-form",
  ]);
});

test("quotes configured schema names without depending on standard_conforming_strings", async () => {
  let query = "";
  const client = {
    simpleQueryAll: async (sql: string) => {
      query = sql;
      return { rows: [] };
    },
  } as unknown as PgClient;

  await introspectErrorCatalog(client, ["billing\\archive'2026"]);

  expect(query).toContain("E'billing\\\\archive''2026'");
});

test("deduplicates identical errors and preserves routine provenance", () => {
  const catalog = extractErrorCatalog([
    routine("BEGIN RAISE EXCEPTION USING MESSAGE = 'PAYMENT_NOT_FOUND', ERRCODE = 'P0002'; END", "first"),
    routine("BEGIN RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'PAYMENT_NOT_FOUND'; END", "second"),
  ]);

  expect(catalog.errors).toEqual([{
    code: "P0002",
    message: "PAYMENT_NOT_FOUND",
    routines: ["billing.first(payment_id uuid)", "billing.second(payment_id uuid)"],
  }]);
  expect(catalog.coverage.extractedOccurrences).toBe(2);
});

test("reports every conflicting symbolic message with SQLSTATE and routine provenance", () => {
  expect(() => extractErrorCatalog([
    routine("BEGIN RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'PAYMENT_INVALID'; END", "first"),
    routine("BEGIN RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PAYMENT_INVALID'; END", "second"),
    routine("BEGIN RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'PAYMENT_BUSY'; END", "third"),
    routine("BEGIN RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'PAYMENT_BUSY'; END", "fourth"),
  ])).toThrow(/PAYMENT_BUSY[\s\S]*40001[\s\S]*billing\.third[\s\S]*55P03[\s\S]*billing\.fourth[\s\S]*PAYMENT_INVALID[\s\S]*22023[\s\S]*billing\.first[\s\S]*23514[\s\S]*billing\.second/);
});

test("renders a stable runtime error catalog", () => {
  expect(renderErrorCatalog({
    version: 2,
    coverage: { routinesWithRaises: 1, raiseExceptions: 1, extractedOccurrences: 1, skipped: 0 },
    skips: [],
    errors: [{
      code: "22023",
      message: "PAYMENT_INVALID",
      routines: ["billing.charge(payment_id uuid)"],
    }],
  })).toBe(`// AUTO-GENERATED by sqlx-js. Do not edit.
// Run \`sqlx-js prepare\` to regenerate.

export const DbErrors = {
  PAYMENT_INVALID: { code: "22023", message: "PAYMENT_INVALID" },
} as const;

export type DbErrorName = keyof typeof DbErrors;

export type DbError = (typeof DbErrors)[DbErrorName];
`);
});

test("round-trips the versioned cache and generated module", () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-errors-"));
  dirs.push(root);
  const cacheDir = join(root, ".sqlx-js");
  const output = errorCatalogOutputPath(root, {
    errorCatalog: { output: "src/db-errors.ts", schemas: ["billing"] },
  })!;
  const catalog = {
    version: 3 as const,
    rethrows: [],
    coverage: { routinesWithRaises: 1, raiseExceptions: 1, extractedOccurrences: 1, skipped: 0 },
    skips: [],
    errors: [{
      code: "22023",
      message: "PAYMENT_INVALID",
      routines: ["billing.charge(payment_id uuid)"],
    }],
  };

  writeErrorCatalogCache(cacheDir, catalog);
  writeErrorCatalogModule(output, renderErrorCatalog(catalog));

  expect(errorCatalogCacheExists(cacheDir)).toBe(true);
  expect(readErrorCatalogCache(cacheDir)).toEqual(catalog);
  expect(readFileSync(output, "utf8")).toContain("PAYMENT_INVALID");
  removeErrorCatalogCache(cacheDir);
  expect(errorCatalogCacheExists(cacheDir)).toBe(false);
});

test("generated error output cannot collide with another generated artifact", () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-error-output-"));
  dirs.push(root);
  expect(() => assertDistinctPrepareGeneratedOutputs({
    root,
    config: {
      enumCatalog: { output: "src/generated.ts", schemas: ["public"] },
      errorCatalog: { output: "src/generated.ts", schemas: ["public"] },
    },
    dtsPath: join(root, "sqlx-js-env.d.ts"),
  })).toThrow(/must be distinct/);
});

test("focused prepare requires the configured error catalog cache", () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-error-focused-"));
  dirs.push(root);
  const cacheDir = join(root, ".sqlx-js");
  const config = {
    functionCatalog: false as const,
    errorCatalog: { output: "src/db-errors.ts", schemas: ["billing"] },
  };

  expect(() => assertFocusedPrepareCatalogs(config, cacheDir)).toThrow(/error catalog cache is missing/);
  writeErrorCatalogCache(cacheDir, {
    version: 3,
    rethrows: [],
    errors: [],
    coverage: { routinesWithRaises: 0, raiseExceptions: 0, extractedOccurrences: 0, skipped: 0 },
    skips: [],
  });
  expect(() => assertFocusedPrepareCatalogs(config, cacheDir)).not.toThrow();
});

test("rejects a stale error catalog cache with regeneration guidance", () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-error-cache-"));
  dirs.push(root);
  const cacheDir = join(root, ".sqlx-js");
  mkdirSync(join(cacheDir, "errors"), { recursive: true });
  writeFileSync(join(cacheDir, "errors/errors.json"), JSON.stringify({
    version: 1,
    errors: [],
    coverage: { routinesWithRaises: 0, raiseExceptions: 0, extractedOccurrences: 0, skipped: 0 },
    skips: [],
  }));

  expect(() => readErrorCatalogCache(cacheDir)).toThrow(/stale.*Run `sqlx-js prepare`/);
});

test("rejects duplicate identities and impossible cache coverage", () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-error-cache-invalid-"));
  dirs.push(root);
  const cacheDir = join(root, ".sqlx-js");
  mkdirSync(join(cacheDir, "errors"), { recursive: true });
  const path = join(cacheDir, "errors/errors.json");
  const entry = {
    code: "22023",
    message: "PAYMENT_INVALID",
    routines: ["billing.charge()"],
  };

  writeFileSync(path, JSON.stringify({
    version: 2,
    errors: [entry, entry],
    coverage: { routinesWithRaises: 1, raiseExceptions: 2, extractedOccurrences: 2, skipped: 0 },
    skips: [],
  }));
  expect(() => readErrorCatalogCache(cacheDir)).toThrow(/duplicate message/);

  writeFileSync(path, JSON.stringify({
    version: 2,
    errors: [entry],
    coverage: { routinesWithRaises: 1, raiseExceptions: 0, extractedOccurrences: 0, skipped: 0 },
    skips: [],
  }));
  expect(() => readErrorCatalogCache(cacheDir)).toThrow(/malformed/);
});

test("does not read an error catalog through a cache-file symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-error-cache-symlink-"));
  dirs.push(root);
  const cacheDir = join(root, ".sqlx-js");
  const outside = join(root, "outside.json");
  mkdirSync(join(cacheDir, "errors"), { recursive: true });
  writeFileSync(outside, JSON.stringify({
    version: 2,
    errors: [],
    coverage: { routinesWithRaises: 0, raiseExceptions: 0, extractedOccurrences: 0, skipped: 0 },
    skips: [],
  }));
  symlinkSync(outside, join(cacheDir, "errors/errors.json"));

  expect(() => readErrorCatalogCache(cacheDir)).toThrow(/must not be a symbolic link/);
});

test("does not read an error catalog through a managed-directory symlink", () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-error-cache-dir-symlink-"));
  dirs.push(root);
  const cacheDir = join(root, ".sqlx-js");
  const outside = join(root, "outside");
  mkdirSync(cacheDir);
  mkdirSync(outside);
  writeFileSync(join(outside, "errors.json"), JSON.stringify({
    version: 2,
    errors: [],
    coverage: { routinesWithRaises: 0, raiseExceptions: 0, extractedOccurrences: 0, skipped: 0 },
    skips: [],
  }));
  symlinkSync(outside, join(cacheDir, "errors"), "dir");

  expect(() => readErrorCatalogCache(cacheDir)).toThrow(/must not be a symbolic link/);
});

test("source ordinals include rethrows, while coverage counts only new exceptions", () => {
  const catalog = extractErrorCatalog([
    routine("BEGIN NULL; EXCEPTION WHEN OTHERS THEN RAISE; END", "rethrow_only"),
    routine(`BEGIN
      RAISE NOTICE 'not an error';
      BEGIN NULL; EXCEPTION WHEN OTHERS THEN RAISE /* original */; END;
      RAISE EXCEPTION 'SOME_KEY';
      RAISE EXCEPTION NO_DATA_FOUND;
      RAISE no_data_found;
      RAISE SQLSTATE '22023';
      RAISE EXCEPTION USING ERRCODE = '22023';
    END`),
  ]);

  const signature = "billing.charge(payment_id uuid)";
  expect(catalog.rethrows).toEqual([
    { routine: signature, statement: 1 },
    { routine: "billing.rethrow_only(payment_id uuid)", statement: 1 },
  ]);
  expect(catalog.coverage).toEqual({ routinesWithRaises: 1, raiseExceptions: 5, extractedOccurrences: 1, skipped: 4 });
  expect(catalog.skips).toEqual([
    ...[3, 4].map((statement): ErrorCatalogSkip => ({
      routine: signature, statement, reason: "unsupported-form", subtype: "named-condition",
      condition: "no_data_found", sqlState: "P0002",
    })),
    ...[5, 6].map((statement): ErrorCatalogSkip => ({
      routine: signature, statement, reason: "unsupported-form", subtype: "code-only", sqlState: "22023",
    })),
  ]);
  const generated = renderErrorCatalog(catalog);
  expect(generated).toContain('export const DbSqlStates = {\n  "22023": "22023",\n  "no_data_found": "P0002",\n} as const;');
  expect(generated).toContain('SOME_KEY: { code: "P0001", message: "SOME_KEY" }');
  const dir = mkdtempSync(join(tmpdir(), "sqlx-js-error-details-"));
  dirs.push(dir);
  writeErrorCatalogCache(dir, catalog);
  expect(readErrorCatalogCache(dir)).toEqual(catalog);
});

test("unknown, extended and incomplete forms stay visible without guessed SQLSTATEs", () => {
  const catalog = extractErrorCatalog([routine(`BEGIN
    RAISE unknown_condition;
    RAISE no_data_found USING MESSAGE = 'KEY';
    RAISE SQLSTATE '00000';
    RAISE SQLSTATE 'P1234' USING DETAIL = 'more';
    RAISE USING ERRCODE = 'P1234', DETAIL = 'more';
    RAISE EXCEPTION;
    RAISE`)]);
  expect(catalog.rethrows).toEqual([]);
  expect(catalog.skips).toEqual(Array.from({ length: 7 }, (_, index) => ({
    routine: "billing.charge(payment_id uuid)", statement: index + 1, reason: "unsupported-form",
  })));
  expect(renderErrorCatalog(catalog)).toContain("export const DbSqlStates = {\n} as const;");
});

test("legacy caches retain their original module and unclassified skips", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlx-js-error-legacy-"));
  dirs.push(dir);
  mkdirSync(join(dir, "errors"));
  const file = {
    version: 2, errors: [],
    coverage: { routinesWithRaises: 1, raiseExceptions: 1, extractedOccurrences: 0, skipped: 1 },
    skips: [{ routine: "billing.charge()", statement: 1, reason: "unsupported-form" as const }],
  };
  writeFileSync(join(dir, "errors/errors.json"), JSON.stringify(file));
  const legacy = readErrorCatalogCache(dir);
  expect(legacy.rethrows).toBeUndefined();
  expect(legacy.skips).toEqual(file.skips);
  expect(renderErrorCatalog(legacy)).not.toContain("DbSqlStates");
  writeErrorCatalogCache(dir, legacy);
  expect(JSON.parse(readFileSync(join(dir, "errors/errors.json"), "utf8"))).toEqual(file);
});

test("rejects malformed or contradictory cached SQLSTATE details before generation", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlx-js-error-invalid-details-"));
  dirs.push(dir);
  mkdirSync(join(dir, "errors"));
  const catalog = extractErrorCatalog([routine("BEGIN RAISE no_data_found; END")]);
  const skip = catalog.skips[0]!;
  for (const patch of [
    { rethrows: undefined },
    { rethrows: [{ routine: skip.routine, statement: 0 }] },
    { skips: [{ ...skip, reason: "dynamic-message" }] },
    { skips: [{ ...skip, sqlState: "22023" }] },
    { skips: [{ ...skip, subtype: "other" }] },
    { skips: [{ ...skip, subtype: "code-only", condition: undefined, sqlState: "00000" }] },
  ]) {
    writeFileSync(join(dir, "errors/errors.json"), JSON.stringify({ ...catalog, ...patch }));
    expect(() => readErrorCatalogCache(dir)).toThrow(/malformed/);
  }
});

test("standard strings and escape strings preserve statement boundaries", () => {
  const catalog = extractErrorCatalog([
    routine(String.raw`BEGIN PERFORM '\'; PERFORM 'test; RAISE no_data_found;'; RAISE lock_not_available; END`),
    routine(String.raw`BEGIN PERFORM E'\'; RAISE no_data_found;'; RAISE; END`, "escaped"),
    {
      ...routine(String.raw`BEGIN PERFORM '\'; RAISE no_data_found;'; RAISE; END`, "legacy"),
      standardStrings: false,
    },
  ]);
  expect(catalog.skips).toEqual([{
    routine: "billing.charge(payment_id uuid)", statement: 1, reason: "unsupported-form",
    subtype: "named-condition", condition: "lock_not_available", sqlState: "55P03",
  }]);
  expect(catalog.rethrows).toHaveLength(2);
});

test("quoted identifiers and ERRCODE names match PostgreSQL case rules", () => {
  const catalog = extractErrorCatalog([routine(`BEGIN
    RAISE "no_data_found";
    RAISE "NO_DATA_FOUND";
    RAISE USING ERRCODE = 'no_data_found';
    RAISE USING ERRCODE = 'NO_DATA_FOUND';
  END`)]);
  expect(catalog.skips.map((skip) => skip.subtype)).toEqual(["named-condition", undefined, "named-condition", undefined]);
});

test("continued escape strings retain their escape mode across newlines and line comments", () => {
  const catalog = extractErrorCatalog([routine(String.raw`BEGIN
    PERFORM E'prefix'
      '\'; RAISE no_data_found;';
    PERFORM E'prefix' -- comment
      'middle'
      '\'; RAISE no_data_found;';
    RAISE unique_violation;
  END`)]);
  expect(catalog.skips).toEqual([{
    routine: "billing.charge(payment_id uuid)", statement: 1, reason: "unsupported-form",
    subtype: "named-condition", condition: "unique_violation", sqlState: "23505",
  }]);
});

test("literal RAISE options support both assignment operators and dollar quotes", () => {
  const catalog = extractErrorCatalog([routine(`BEGIN
    RAISE USING ERRCODE := 'P5678';
    RAISE USING ERRCODE := 'no_data_found';
    RAISE SQLSTATE $code$P5678$code$;
    RAISE EXCEPTION USING ERRCODE := $$22023$$, MESSAGE := $tag$BAD_KEY$tag$;
    RAISE 'ERROR: %', value USING ERRCODE := 'unique_violation';
    RAISE USING ERRCODE := 'P5678', ERRCODE = 'P5679';
    RAISE USING MESSAGE = '';
  END`)]);
  expect(catalog.errors).toEqual([{ code: "22023", message: "BAD_KEY", routines: ["billing.charge(payment_id uuid)"] }]);
  expect(catalog.skips.map((skip) => skip.subtype ?? skip.reason)).toEqual([
    "code-only", "named-condition", "code-only", "dynamic-message", "unsupported-form", "non-symbolic-message",
  ]);
  expect(renderErrorCatalog(catalog)).toContain('"P5678": "P5678"');
  expect(renderErrorCatalog(catalog)).toContain('"no_data_found": "P0002"');
});

test("a CR ends a line comment before the next dollar-quoted literal", () => {
  const catalog = extractErrorCatalog([routine("BEGIN -- comment\rPERFORM $x$\n; RAISE no_data_found; $x$; RAISE 'REAL'; END")]);
  expect(catalog.skips).toEqual([]);
  expect(catalog.errors.map((error) => error.message)).toEqual(["REAL"]);
});

test("declarations and references to a variable called raise preserve exception numbering", () => {
  const catalog = extractErrorCatalog([routine(`DECLARE x boolean; raise boolean := true;
    BEGIN
      raise := true;
      PERFORM CASE WHEN true THEN raise ELSE false END;
      <<nested>>
      DECLARE y integer; raise text;
      BEGIN raise := 'test'; END;
      IF (CASE WHEN true THEN raise ELSE false END) THEN RAISE no_data_found; END IF;
    END`)]);
  expect(catalog.skips).toHaveLength(1);
  expect(catalog.skips[0]).toMatchObject({ statement: 1, subtype: "named-condition", sqlState: "P0002" });
});

test("cache locations cannot be both a skipped exception and a rethrow", () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlx-js-error-duplicate-location-"));
  dirs.push(dir);
  const catalog = extractErrorCatalog([routine("BEGIN RAISE no_data_found; END")]);
  const { routine: signature, statement } = catalog.skips[0]!;
  mkdirSync(join(dir, "errors"));
  writeFileSync(join(dir, "errors/errors.json"), JSON.stringify({
    ...catalog, rethrows: [{ routine: signature, statement }],
  }));
  expect(() => readErrorCatalogCache(dir)).toThrow(/duplicate RAISE #1/);
});
