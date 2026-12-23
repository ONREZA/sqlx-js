import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { PrepareDiagnostic } from "../src/commands/prepare-diagnostics";
import { PgClient, parseDatabaseUrl } from "../src/pg/wire";
import { isPgError } from "../src/runtime";

const configuredUrl = process.env.SQLX_JS_TEST_DATABASE_URL?.trim();
const available = Boolean(configuredUrl) || spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

test.skipIf(!available)("error catalog reports rethrows separately and emits SQLSTATE-only matches", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-errors-"));
  const schema = `errors_${process.pid}_${Date.now()}`;
  const routine = `${schema}.example_catalog(pg_catalog.text)`;
  const output = join(root, "db-errors.ts");
  let container: StartedPostgreSqlContainer | undefined;
  let client: PgClient | undefined;
  try {
    let databaseUrl = configuredUrl;
    if (!databaseUrl) {
      container = await new PostgreSqlContainer(process.env.SQLX_JS_PG_IMAGE ?? "pgvector/pgvector:pg17").start();
      databaseUrl = container.getConnectionUri();
    }
    function prepare(...args: string[]) {
      const result = spawnSync("bun", [join(import.meta.dir, "../bin/sqlx-js.ts"), "prepare", "--root", root, ...args], {
        encoding: "utf8", env: { ...process.env, DATABASE_URL: databaseUrl },
      });
      expect(result.status, result.stderr || result.stdout).toBe(0);
      return result;
    }

    client = new PgClient(parseDatabaseUrl(databaseUrl));
    await client.connect();
    await client.simpleQuery(`
      CREATE SCHEMA ${schema};
      CREATE FUNCTION ${schema}.example_catalog(p_message text) RETURNS void
      LANGUAGE plpgsql AS $$
      BEGIN
        IF p_message IS NULL THEN
          RAISE no_data_found;
        ELSIF p_message = '' THEN
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'EMPTY_INPUT';
        ELSE
          RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = p_message;
        END IF;
      EXCEPTION WHEN no_data_found THEN
        RAISE;
      END;
      $$;
    `);
    writeFileSync(join(root, "package.json"), '{"name":"error-catalog","type":"module"}');
    writeFileSync(join(root, "a.ts"), "export {};\n");
    writeFileSync(join(root, "sqlx-js.config.ts"), `export default {
      functionCatalog: false,
      errorCatalog: { output: "db-errors.ts", schemas: ["${schema}"] },
    };\n`);

    const live = JSON.parse(prepare("--json").stdout);
    expect(live.databaseErrors).toBe(1);
    expect(live.errorCatalog).toMatchObject({
      coverage: { routinesWithRaises: 1, raiseExceptions: 3, extractedOccurrences: 1, skipped: 2 },
      rethrows: [{ routine, statement: 4 }],
    });
    expect(live.diagnostics).toContainEqual(expect.objectContaining({
      code: "error-catalog-unsupported-form", phase: "introspect", functionSignature: routine,
      statement: 1, subtype: "named-condition", condition: "no_data_found", sqlState: "P0002",
    }));
    expect(live.diagnostics).toContainEqual(expect.objectContaining({
      code: "error-catalog-dynamic-message", phase: "introspect", functionSignature: routine, statement: 3,
    }));
    const first = readFileSync(output, "utf8");
    for (const mode of ["--check", "--offline", "--verify"]) {
      if (mode === "--offline") rmSync(output);
      const result = JSON.parse(prepare(mode, "--json").stdout);
      expect(result.errorCatalog).toEqual(live.errorCatalog);
      const phase = mode === "--verify" ? "introspect" : "cache";
      expect(result.diagnostics).toEqual(live.diagnostics.map((d: PrepareDiagnostic) => ({ ...d, phase })));
      expect(readFileSync(output, "utf8")).toBe(first);
    }

    const compact = prepare();
    expect(compact.stderr).toContain("errorCatalog skipped 2 of 3 exception-level RAISE statements");
    expect(compact.stderr).toContain("named-condition: 1");
    expect(compact.stderr).toContain("dynamic-message: 1");
    expect(compact.stderr).toContain("rethrows: 1");
    expect(compact.stderr).not.toContain(routine);
    expect(compact.stdout).toContain("1 warning (introspect: 1)");
    for (const args of [["--warnings"], ["--check", "--verbose"]]) {
      const details = prepare(...args).stderr;
      expect(details).toContain(routine);
      expect(details).toContain("RAISE #1 skipped: named condition no_data_found (SQLSTATE P0002)");
      expect(details).toContain("RAISE #3");
      expect(details).toContain("RAISE #4 rethrows the current exception");
    }

    const cachePath = join(root, ".sqlx-js/errors/errors.json");
    const { errors, coverage } = JSON.parse(readFileSync(cachePath, "utf8"));
    writeFileSync(cachePath, JSON.stringify({
      version: 2, errors, coverage,
      skips: [
        { routine, statement: 1, reason: "unsupported-form" },
        { routine, statement: 3, reason: "dynamic-message" },
      ],
    }));
    const legacy = JSON.parse(prepare("--offline", "--json").stdout);
    expect(legacy.errorCatalog.rethrows).toBeUndefined();
    const unknown = legacy.diagnostics.find((d: PrepareDiagnostic) => d.code === "error-catalog-unsupported-form");
    expect(unknown).toBeDefined();
    expect(unknown.subtype).toBeUndefined();
    expect(readFileSync(output, "utf8")).not.toContain("DbSqlStates");
    prepare("--check");

    await client.simpleQuery(`
      CREATE FUNCTION ${schema}.code_only(custom boolean) RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        BEGIN
          IF custom THEN RAISE SQLSTATE 'P7504'; END IF;
        EXCEPTION WHEN OTHERS THEN
          RAISE;
        END;
        RAISE EXCEPTION USING ERRCODE := $code$KQ001$code$;
      END;
      $$;
    `);
    const version = await client.simpleQuery("SHOW server_version_num");
    const legacyStrings = Number(new TextDecoder().decode(version.rows[0]![0]!)) < 190000;
    await client.simpleQuery(String.raw`
      CREATE FUNCTION ${schema}.variable_named_raise() RETURNS void LANGUAGE plpgsql AS $$
      DECLARE x boolean; raise boolean := true;
      BEGIN
        x := CASE WHEN true THEN raise ELSE false END;
        IF x THEN RAISE no_data_found; END IF;
      END;
      $$;
      CREATE FUNCTION ${schema}.standard_strings() RETURNS void
      LANGUAGE plpgsql SET standard_conforming_strings = on AS $$
      BEGIN
        PERFORM '\';
        PERFORM 'test; RAISE unique_violation;';
        PERFORM E'prefix' -- continued escape literal
          '\'; RAISE unique_violation;';
        RAISE "no_data_found";
      END;
      $$;
      CREATE FUNCTION ${schema}.escaped_strings() RETURNS void
      LANGUAGE plpgsql SET standard_conforming_strings = ${legacyStrings ? "off" : "on"} AS $$
      BEGIN
        PERFORM ${legacyStrings ? "" : "E"}'\'; RAISE unique_violation;';
        RAISE USING ERRCODE := 'no_data_found';
      END;
      $$;
    `);
    const overloads = ["oidvector", "oid[]", "int2vector", "int2[]"];
    for (const type of overloads) {
      await client.simpleQuery(`
        CREATE FUNCTION ${schema}.overloaded(${type}) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN RAISE no_data_found; END;
        $$;
      `);
    }
    const expanded = JSON.parse(prepare("--json").stdout);
    for (const type of overloads) {
      expect(expanded.diagnostics).toContainEqual(expect.objectContaining({
        functionSignature: `${schema}.overloaded(pg_catalog.${type})`, statement: 1, subtype: "named-condition",
      }));
    }
    for (const name of ["standard_strings", "escaped_strings", "variable_named_raise"]) {
      expect(expanded.diagnostics).toContainEqual(expect.objectContaining({
        functionSignature: `${schema}.${name}()`, statement: 1, subtype: "named-condition", sqlState: "P0002",
      }));
    }
    expect(expanded.errorCatalog.rethrows).toContainEqual({ routine: `${schema}.code_only(pg_catalog.bool)`, statement: 2 });
    for (const [statement, sqlState] of [[1, "P7504"], [3, "KQ001"]]) {
      expect(expanded.diagnostics).toContainEqual(expect.objectContaining({
        code: "error-catalog-unsupported-form", subtype: "code-only", sqlState, statement,
      }));
    }
    prepare("--check");
    const { DbErrors, DbSqlStates } = await import(pathToFileURL(output).href);
    expect(DbErrors).toEqual({ EMPTY_INPUT: { code: "22023", message: "EMPTY_INPUT" } });
    expect(DbSqlStates).toEqual({ no_data_found: "P0002", P7504: "P7504", KQ001: "KQ001" });
    for (const [call, expected] of [
      ["example_catalog(NULL)", DbSqlStates.no_data_found],
      ["variable_named_raise()", DbSqlStates.no_data_found],
      ["code_only(true)", DbSqlStates.P7504],
      ["code_only(false)", DbSqlStates.KQ001],
    ]) {
      const error = await client.simpleQuery(`SELECT ${schema}.${call}`).catch((e: unknown) => e);
      expect(isPgError(error, expected)).toBe(true);
      expect(isPgError(error, DbErrors.EMPTY_INPUT)).toBe(false);
    }
  } finally {
    try {
      await client?.simpleQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await client?.end();
      await container?.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }
});
