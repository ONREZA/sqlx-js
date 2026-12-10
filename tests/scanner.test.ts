import { test, expect, afterAll } from "bun:test";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { ScanError, scanProject } from "../src/scan/scanner";

const tmp = join(import.meta.dir, ".tmp-scan");

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function setup(files: Record<string, string>) {
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const full = join(tmp, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

test("finds sql() calls when sql is imported from sqlx-js", async () => {
  setup({
    "a.ts": `
      import { sql } from "@onreza/sqlx-js";
      await sql("SELECT 1", 1);
      await sql("SELECT 2");
    `,
  });
  const sites = await scanProject(tmp);
  expect(sites.length).toBe(2);
  expect(sites.map((s) => s.query).sort()).toEqual(["SELECT 1", "SELECT 2"]);
  expect(sites.find((s) => s.query === "SELECT 1")!.paramCount).toBe(1);
});

test("accepts one object argument for named parameters", async () => {
  setup({ "a.ts": `import { sql } from "@onreza/sqlx-js"; sql("SELECT $id", { id: 1 });` });
  expect((await scanProject(tmp))[0]).toMatchObject({ query: "SELECT $id", paramCount: 1 });
});

test("counts positional parameters in reusable query definitions", async () => {
  setup({
    "a.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const byId = defineQuery.one("users.by-id", "SELECT id FROM users WHERE id = $1");
    `,
  });
  expect((await scanProject(tmp))[0]).toMatchObject({
    queryName: "users.by-id",
    paramCount: 1,
    origin: "definition",
  });
});

test("rejects named parameters without one object argument", async () => {
  setup({ "a.ts": `import { sql } from "@onreza/sqlx-js"; sql("SELECT $id", 1, 2);` });
  await expect(scanProject(tmp)).rejects.toThrow(/exactly one parameter object/);
});

test("rejects the JavaScript prototype setter as a named parameter", async () => {
  setup({ "a.ts": `import { sql } from "@onreza/sqlx-js"; sql("SELECT $__proto__", { ["__proto__"]: 1 });` });
  await expect(scanProject(tmp)).rejects.toThrow(/a\.ts:1:\d+.*named parameter "__proto__" is reserved/);
});

test("respects alias import", async () => {
  setup({
    "a.ts": `
      import { sql as q } from "@onreza/sqlx-js";
      await q("SELECT x");
    `,
  });
  const sites = await scanProject(tmp);
  expect(sites.length).toBe(1);
  expect(sites[0]!.query).toBe("SELECT x");
});

test("scan.modules recognizes an application database module", async () => {
  setup({
    "a.ts": `
      import { sql } from "@app/database";
      await sql("SELECT app_query");
    `,
  });
  const sites = await scanProject(tmp, { modules: ["@onreza/sqlx-js", "@app/database"] });
  expect(sites.map((site) => site.query)).toEqual(["SELECT app_query"]);
});

test("ignores sql() not imported from sqlx-js", async () => {
  setup({
    "a.ts": `
      import { sql } from "other-lib";
      await sql("SELECT 1");
    `,
  });
  expect((await scanProject(tmp)).length).toBe(0);
});

test("rejects dynamic-string first arg", async () => {
  setup({
    "a.ts": `
      import { sql } from "@onreza/sqlx-js";
      const q = "SELECT 1";
      await sql(q);
    `,
  });
  await expect(scanProject(tmp)).rejects.toThrow(/string literal/);
});

test("captures line and column of each sql() call site", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "await sql(\"SELECT 1\");\n" +
      "  await sql(\"SELECT 2\");\n",
  });
  const sites = (await scanProject(tmp)).slice().sort((a, b) => a.line - b.line);
  expect(sites).toHaveLength(2);
  expect(sites[0]!.line).toBe(2);
  expect(sites[0]!.column).toBe(11);
  expect(sites[1]!.line).toBe(3);
  expect(sites[1]!.column).toBe(13);
});

test("dynamic-first-arg error includes file:line:column", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "const q = \"SELECT 1\";\n" +
      "await sql(q);\n",
  });
  await expect(scanProject(tmp)).rejects.toThrow(/a\.ts:3:11/);
});

test("sql.file() resolves paths relative to the project root", async () => {
  setup({
    "src/a.ts": `
      import { sql } from "@onreza/sqlx-js";
      await sql.file("queries/get_user.sql", 1);
    `,
    "queries/get_user.sql": "SELECT id, name FROM users WHERE id = $1\n",
  });
  const sites = await scanProject(tmp);
  expect(sites).toHaveLength(1);
  const s = sites[0]!;
  expect(s.kind).toBe("file");
  expect(s.query).toContain("SELECT id, name FROM users");
  expect(s.sqlFilePath).toBe("queries/get_user.sql");
  expect(s.paramCount).toBe(1);
});

test("sql.file() accepts one object for named parameters", async () => {
  setup({
    "src/a.ts": 'import { sql } from "@onreza/sqlx-js"; sql.file("queries/user.sql", { id: 1 });',
    "queries/user.sql": "SELECT id FROM users WHERE id = $id\n",
  });
  expect((await scanProject(tmp))[0]).toMatchObject({
    kind: "file",
    query: "SELECT id FROM users WHERE id = $id\n",
    paramCount: 1,
  });
});

test("sql.file() missing path throws with file:line:column", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "await sql.file(\"./does-not-exist.sql\");\n",
  });
  await expect(scanProject(tmp)).rejects.toThrow(/a\.ts:2:16.*does-not-exist\.sql/s);
});

test("sql.file() requires string literal path", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "const p = \"x.sql\";\n" +
      "await sql.file(p);\n",
  });
  await expect(scanProject(tmp)).rejects.toThrow(/string literal path/);
});

test("aliased sql.file() works", async () => {
  setup({
    "a.ts": `
      import { sql as q } from "@onreza/sqlx-js";
      await q.file("./query.sql");
    `,
    "query.sql": "SELECT 1",
  });
  const sites = await scanProject(tmp);
  expect(sites).toHaveLength(1);
  expect(sites[0]!.kind).toBe("file");
});

test("sql.one, sql.optional, and sql.execute are scanned as inline queries", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "await sql.one(\"SELECT id FROM users WHERE id = $1\", 1);\n" +
      "await sql.optional(\"SELECT name FROM users WHERE email = $1\", \"x\");\n" +
      "await sql.execute(\"UPDATE users SET active = false WHERE id = $1\", 1);\n",
  });
  const sites = (await scanProject(tmp)).slice().sort((a, b) => a.line - b.line);
  expect(sites).toHaveLength(3);
  expect(sites[0]!.kind).toBe("inline");
  expect(sites[0]!.query).toBe("SELECT id FROM users WHERE id = $1");
  expect(sites[1]!.kind).toBe("inline");
  expect(sites[1]!.query).toBe("SELECT name FROM users WHERE email = $1");
  expect(sites[2]!.kind).toBe("inline");
  expect(sites[2]!.query).toBe("UPDATE users SET active = false WHERE id = $1");
});

test("sql.with options preserve inline, file, and transaction query classification", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "const signal = new AbortController().signal;\n" +
      "const requestSql = sql.with({ signal }).with({ timeoutMs: 100 });\n" +
      "await requestSql(\"SELECT 1\");\n" +
      "await sql.with({ timeoutMs: 100 }).one(\"SELECT id FROM users WHERE id = $1\", 1);\n" +
      "await requestSql.file.optional(\"./q/by_id.sql\", 1);\n" +
      "await sql.transaction(async (tx) => {\n" +
      "  await tx.with({ timeoutMs: 100 }).execute(\"DELETE FROM jobs WHERE id = $1\", 1);\n" +
      "});\n",
    "q/by_id.sql": "SELECT id FROM users WHERE id = $1\n",
  });
  expect((await scanProject(tmp)).map((site) => ({
    query: site.query,
    kind: site.kind,
    cardinality: site.cardinality,
  }))).toEqual([
    { query: "SELECT 1", kind: "inline", cardinality: "many" },
    { query: "SELECT id FROM users WHERE id = $1", kind: "inline", cardinality: "one" },
    { query: "SELECT id FROM users WHERE id = $1\n", kind: "file", cardinality: "optional" },
    { query: "DELETE FROM jobs WHERE id = $1", kind: "inline", cardinality: "execute" },
  ]);
});

test("sql.with option bindings must remain immutable", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "let requestSql = sql.with({ timeoutMs: 100 });\n" +
      "await requestSql(\"SELECT 1\");\n",
  });
  await expect(scanProject(tmp)).rejects.toThrow(/sql\.with\(\) bindings must use const/);
});

test("defineQuery definitions are scanned with names and cardinality", async () => {
  setup({
    "queries.ts": `
      import { defineQuery as query } from "@onreza/sqlx-js";
      export const allUsers = query("SELECT id FROM users");
      export const findUser = query.optional("users.findById", "SELECT id FROM users WHERE id = $id");
      export const updateUser = query.execute("UPDATE users SET active = false WHERE id = $id");
    `,
  });
  const sites = (await scanProject(tmp)).slice().sort((a, b) => a.line - b.line);
  expect(sites).toHaveLength(3);
  expect(sites[0]).toMatchObject({ cardinality: "many", query: "SELECT id FROM users" });
  expect(sites[1]).toMatchObject({
    cardinality: "optional",
    queryName: "users.findById",
    query: "SELECT id FROM users WHERE id = $id",
    paramCount: 1,
  });
  expect(sites[2]).toMatchObject({ cardinality: "execute" });
});

test("defineQuery source options preserve parameter, validation, and result assertions", async () => {
  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const call = defineQuery.one(
        "billing.retire",
        "SELECT retire($retireAt::timestamptz, $operationId::text)",
        {
          nullableParams: ["retireAt", "operationId"],
          expectedValidation: "parse-only",
          resultAssertions: { capabilities: { elements: "non-null" } },
        },
      );
      export const positional = defineQuery("SELECT $1::text", { nullableParams: [1] });
    `,
  });
  const sites = (await scanProject(tmp)).slice().sort((a, b) => a.line - b.line);
  expect(sites[0]).toMatchObject({
    queryName: "billing.retire",
    nullableParams: [1, 2],
    expectedValidation: "parse-only",
    resultAssertions: { capabilities: { elements: "non-null" } },
  });
  expect(sites[1]).toMatchObject({ nullableParams: [1] });
});

test("defineQuery scans an auditable timestamp without time zone exception", async () => {
  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const store = defineQuery.execute(
        "schedule.storeWallClock",
        "INSERT INTO schedule (starts_at) VALUES ($1::timestamp)",
        { temporal: { timestampWithoutTimeZone: { allow: true, reason: "Local civil time is the domain value" } } },
      );
      export const strict = defineQuery("SELECT $1::timestamp", {
        temporal: { timestampWithoutTimeZone: "reject" },
      });
    `,
  });
  const sites = (await scanProject(tmp)).slice().sort((a, b) => a.line - b.line);
  expect(sites[0]).toMatchObject({
    queryName: "schedule.storeWallClock",
    timestampWithoutTimeZone: "allow",
    temporalReason: "Local civil time is the domain value",
  });
  expect(sites[1]).toMatchObject({ timestampWithoutTimeZone: "reject" });
});

test("defineQuery timestamp allow requires a name and literal reason", async () => {
  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const invalid = defineQuery(
        "SELECT $1::timestamp",
        { temporal: { timestampWithoutTimeZone: { allow: true, reason: "wall clock" } } },
      );
    `,
  });
  await expect(scanProject(tmp)).rejects.toThrow("temporal allow requires a named query");
});

test("defineQuery.for assigns reusable queries to explicit profiles", async () => {
  setup({
    "a.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const shared = defineQuery.for("api", "worker").one(
        "users.find",
        "SELECT id FROM users WHERE id = $id"
      );
    `,
  });
  expect((await scanProject(tmp, {}, ["api", "worker"]))[0]).toMatchObject({
    queryName: "users.find",
    cardinality: "one",
    profiles: ["api", "worker"],
  });
});

test("profiled projects require defineQuery.for and configured profile names", async () => {
  setup({
    "a.ts": `import { defineQuery } from "@onreza/sqlx-js"; defineQuery("SELECT 1");`,
  });
  await expect(scanProject(tmp, {}, ["api"])).rejects.toThrow(/query has no connection profile/);

  setup({
    "a.ts": `import { defineQuery } from "@onreza/sqlx-js"; defineQuery.for("missing").many("SELECT 1");`,
  });
  await expect(scanProject(tmp, {}, ["api"])).rejects.toThrow(/unknown profile "missing"/);
});

test("mapped query definitions keep their SQL inventory metadata", async () => {
  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const insert = defineQuery.execute(
        "events.insertBatch",
        "INSERT INTO events (payload) VALUES ($payload::jsonb)",
      ).mapParams((payload: { id: string }, { json }) => ({ payload: json(payload) }));
    `,
  });
  expect(await scanProject(tmp)).toEqual([
    expect.objectContaining({
      cardinality: "execute",
      queryName: "events.insertBatch",
      query: "INSERT INTO events (payload) VALUES ($payload::jsonb)",
      paramCount: 1,
    }),
  ]);
});

test("namespace defineQuery and configured query modules are scanned", async () => {
  setup({
    "queries.ts": `
      import * as db from "@app/database";
      export const user = db.defineQuery.one("users.one", "SELECT id FROM users WHERE id = $id");
    `,
  });
  expect((await scanProject(tmp, { modules: ["@app/database"] }))[0]).toMatchObject({
    cardinality: "one",
    queryName: "users.one",
  });
});

test("defineQuery rejects dynamic SQL", async () => {
  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      const text = "SELECT 1";
      export const query = defineQuery(text);
    `,
  });
  await expect(scanProject(tmp)).rejects.toThrow(/requires string literals/);
});

const definitionFactories = [
  ["query", "many", false],
  ["query.one", "one", false],
  ["query.optional", "optional", false],
  ["query.execute", "execute", false],
  ["db.defineQuery", "many", false],
  ["db.defineQuery.one", "one", false],
  ["db.defineQuery.optional", "optional", false],
  ["db.defineQuery.execute", "execute", false],
  ["query.for(\"api\").many", "many", true],
  ["query.for(\"api\").one", "one", true],
  ["query.for(\"api\").optional", "optional", true],
  ["query.for(\"api\").execute", "execute", true],
  ["db.defineQuery.for(\"api\").many", "many", true],
  ["db.defineQuery.for(\"api\").one", "one", true],
  ["db.defineQuery.for(\"api\").optional", "optional", true],
  ["db.defineQuery.for(\"api\").execute", "execute", true],
] as const;

for (const [factory, cardinality, profiled] of definitionFactories) {
  const imports = 'import { defineQuery as query } from "@onreza/sqlx-js";\n'
    + 'import * as db from "@onreza/sqlx-js";\n';
  const profiles = profiled ? ["api"] : [];

  test.each([
    '`SELECT ${fragment}`',
    '(`SELECT ${fragment}`)',
    '`SELECT ${fragment}` as string',
    '`SELECT ${fragment}` satisfies string',
    '`SELECT ${fragment}`!',
    '<string>`SELECT ${fragment}`',
  ].flatMap((sql) => ["", ", {}"].map((options) => [sql, options] as const)))(
    `${factory} rejects interpolated named SQL %j with options %j at the SQL argument`,
    async (sql, options) => {
      setup({
        "queries.ts": imports
          + 'const fragment = "1";\n'
          + `const q = ${factory}(\n`
          + '  "repro.q",\n'
          + '  ' + sql + options + '\n'
          + ');\n',
      });
      let error: unknown;
      try {
        await scanProject(tmp, {}, profiles);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ScanError);
      expect(error).toMatchObject({ file: "queries.ts", line: 6, column: 3 });
      expect((error as ScanError).message).toContain("SQL must be a string literal; template interpolation is not supported");
    },
  );

  test(`${factory} preserves literal SQL and options overloads`, async () => {
    setup({
      "queries.ts": imports
        + `${factory}(\`SELECT $1::text\`);\n`
        + `${factory}("repro.q", \`SELECT $1::text\`);\n`
        + `${factory}(\`SELECT $1::text\`, { nullableParams: [1] });\n`
        + `${factory}("repro.q", \`SELECT $1::text\`, { nullableParams: [1] });\n`,
    });
    const sites = await scanProject(tmp, {}, profiles);
    expect(sites).toHaveLength(4);
    expect(sites.map(({ query, queryName, nullableParams, cardinality: mode, profiles }) => ({
      query, queryName, nullableParams, cardinality: mode, profiles,
    }))).toEqual([undefined, "repro.q", undefined, "repro.q"].map((queryName, index) => ({
      query: "SELECT $1::text",
      queryName,
      nullableParams: index < 2 ? undefined : [1],
      cardinality,
      profiles: profiled ? ["api"] : undefined,
    })));
  });
}

test.each(["options", "getOptions()"])("defineQuery preserves diagnostics for ambiguous dynamic options %j", async (options) => {
  setup({
    "queries.ts": 'import { defineQuery } from "@onreza/sqlx-js";\n'
      + 'const options = {};\n'
      + `defineQuery("SELECT 1", ${options});\n`,
  });
  await expect(scanProject(tmp)).rejects.toThrow("queries.ts:3:25 — defineQuery() options must be an object literal");
});

test.each(["fragment", '`query.${fragment}`'])("defineQuery locates the invalid name %j instead of valid SQL", async (name) => {
  setup({
    "queries.ts": 'import { defineQuery } from "@onreza/sqlx-js";\n'
      + 'const fragment = "query";\n'
      + `defineQuery(${name}, "SELECT 1");\n`,
  });
  await expect(scanProject(tmp)).rejects.toThrow("queries.ts:3:13 — defineQuery() name must be a string literal");
});

test.each([
  ['`worker.${fragment}`', "requires one or more profile name string literals"],
  ['""', "profile names must not be empty"],
  ['"   "', "profile names must not be empty"],
  ['"api"', "profile names must be unique"],
  ['"missing"', 'references unknown profile "missing"'],
])("defineQuery.for locates the invalid profile %j", async (profile, message) => {
  setup({
    "queries.ts": 'import { defineQuery } from "@onreza/sqlx-js";\n'
      + 'const fragment = "worker";\n'
      + 'defineQuery.for("api",\n'
      + `  ${profile},\n`
      + ').one("SELECT 1");\n',
  });
  await expect(scanProject(tmp, {}, ["api"])).rejects.toThrow(`queries.ts:4:3 — defineQuery.for() ${message}`);
});

test("defineQuery rejects an empty observability name", async () => {
  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const query = defineQuery("", "SELECT 1");
    `,
  });
  await expect(scanProject(tmp)).rejects.toThrow(/name must not be empty/);
});

test("defineQuery result assertions must be static", async () => {
  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      const resultAssertions = { capabilities: { elements: "non-null" } } as const;
      export const query = defineQuery("SELECT capabilities", { resultAssertions: resultAssertions });
    `,
  });
  await expect(scanProject(tmp)).rejects.toThrow(/resultAssertions must be an object literal/);

  setup({
    "queries.ts": `
      import { defineQuery } from "@onreza/sqlx-js";
      export const query = defineQuery("SELECT values", {
        resultAssertions: { values: { elements: "nullable" } },
      });
    `,
  });
  await expect(scanProject(tmp)).rejects.toThrow(/must be \{ elements: "non-null" \}/);
});

test("sql.file one, optional, and execute are scanned as file queries", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "await sql.file.one(\"./q/by_id.sql\", 1);\n" +
      "await sql.file.optional(\"./q/by_email.sql\", \"x\");\n" +
      "await sql.file.execute(\"./q/update.sql\", 1);\n",
    "q/by_id.sql": "SELECT id FROM users WHERE id = $1\n",
    "q/by_email.sql": "SELECT id FROM users WHERE email = $1\n",
    "q/update.sql": "UPDATE users SET active = false WHERE id = $1\n",
  });
  const sites = (await scanProject(tmp)).slice().sort((a, b) => a.line - b.line);
  expect(sites).toHaveLength(3);
  expect(sites[0]!.kind).toBe("file");
  expect(sites[0]!.sqlFilePath).toBe("./q/by_id.sql");
  expect(sites[1]!.kind).toBe("file");
  expect(sites[1]!.sqlFilePath).toBe("./q/by_email.sql");
  expect(sites[2]!.kind).toBe("file");
  expect(sites[2]!.sqlFilePath).toBe("./q/update.sql");
});

test("transaction tx.one / tx.optional / tx.file.one are scanned inside the callback", async () => {
  setup({
    "a.ts":
      "import { sql } from \"@onreza/sqlx-js\";\n" +
      "await sql.transaction({ timeoutMs: 1000 }, async (tx) => {\n" +
      "  await tx(\"SELECT 1 AS one\");\n" +
      "  await tx.one(\"SELECT id FROM users WHERE id = $1\", 1);\n" +
      "  await tx.optional(\"SELECT id FROM users WHERE email = $1\", \"x\");\n" +
      "  await tx.file.one(\"./q/by_id.sql\", 1);\n" +
      "  await tx.savepoint(async (sp) => sp.execute(\"DELETE FROM jobs WHERE id = $1\", 1));\n" +
      "});\n",
    "q/by_id.sql": "SELECT id FROM users WHERE id = $1\n",
  });
  const sites = (await scanProject(tmp)).slice().sort((a, b) => a.line - b.line);
  expect(sites).toHaveLength(5);
  expect(sites[0]!.query).toBe("SELECT 1 AS one");
  expect(sites[1]!.query).toBe("SELECT id FROM users WHERE id = $1");
  expect(sites[2]!.query).toBe("SELECT id FROM users WHERE email = $1");
  expect(sites[3]!.kind).toBe("file");
  expect(sites[3]!.sqlFilePath).toBe("./q/by_id.sql");
  expect(sites[4]).toMatchObject({
    query: "DELETE FROM jobs WHERE id = $1",
    cardinality: "execute",
    execution: "adaptive",
  });
});

test("scanner classifies generated client descriptor coverage", async () => {
  setup({
    "a.ts": `
      import { createSqlClient } from "@onreza/sqlx-js";
      import descriptors from "./descriptors.json";
      const prepared = createSqlClient(undefined, { queryDescriptors: descriptors });
      const adaptive = createSqlClient(undefined, { execution: "adaptive" });
      const preparedSql = prepared.sql.with({ timeoutMs: 100 });
      await preparedSql("SELECT $1::int4", 1);
      await adaptive.sql("SELECT $1::text", "x");
    `,
  });
  expect((await scanProject(tmp)).map((site) => site.execution)).toEqual([
    "descriptor",
    "adaptive",
  ]);
});

test("scanner follows a generated client imported from the project database module", async () => {
  setup({
    "tsconfig.json": JSON.stringify({ include: ["src/**/*.ts"] }),
    "db.ts": `
      import { createSqlClient } from "@onreza/sqlx-js";
      import descriptors from "./.sqlx-js/runtime-descriptors.json" with { type: "json" };
      export const db = createSqlClient(undefined, { queryDescriptors: descriptors });
    `,
    "src/a.ts": `
      import { db as database } from "../db.js";
      await database.sql.one("SELECT $1::int4", 1);
      await database.sql.transaction(async (tx) => {
        await tx.savepoint(async (sp) => sp.execute("DELETE FROM jobs WHERE id = $1", 1));
      });
    `,
  });

  expect((await scanProject(tmp)).map((site) => ({
    query: site.query,
    cardinality: site.cardinality,
    execution: site.execution,
  }))).toEqual([
    {
      query: "SELECT $1::int4",
      cardinality: "one",
      execution: "descriptor",
    },
    {
      query: "DELETE FROM jobs WHERE id = $1",
      cardinality: "execute",
      execution: "descriptor",
    },
  ]);
});

test("scanner preserves profiles from an imported project database client", async () => {
  setup({
    "tsconfig.json": JSON.stringify({ include: ["src/**/*.ts"] }),
    "db.ts": `
      import { createSqlClient } from "@onreza/sqlx-js";
      import descriptors from "./.sqlx-js/runtime-descriptors.json" with { type: "json" };
      const profiles = {
        api: {
          name: "api",
          role: "app_api",
          transactionSettings: ["app.tenant_id"],
        },
      } as const;
      export const db = createSqlClient(undefined, {
        profile: profiles.api,
        queryDescriptors: descriptors,
      });
    `,
    "src/a.ts": `
      import { db } from "../db.js";
      await db.sql.transaction({ settings: { "app.tenant_id": "tenant-1" } }, async (tx) => {
        await tx.one("SELECT $1::int4", 1);
      });
    `,
  });

  expect((await scanProject(tmp, {}, {
    api: {
      name: "api",
      role: "app_api",
      transactionSettings: ["app.tenant_id"],
    },
  }))).toEqual([
    expect.objectContaining({
      query: "SELECT $1::int4",
      cardinality: "one",
      profiles: ["api"],
      execution: "descriptor",
    }),
  ]);
});

test("scanner rejects a mutable imported project database client", async () => {
  setup({
    "tsconfig.json": JSON.stringify({ include: ["src/**/*.ts"] }),
    "db.ts": `
      import { createSqlClient } from "@onreza/sqlx-js";
      import descriptors from "./.sqlx-js/runtime-descriptors.json" with { type: "json" };
      export let db = createSqlClient(undefined, { queryDescriptors: descriptors });
    `,
    "src/a.ts": `
      import { db } from "../db.js";
      await db.sql("SELECT $1::int4", 1);
    `,
  });

  await expect(scanProject(tmp)).rejects.toThrow(/db\.ts:4:18.*createSqlClient bindings must use const/);
});

test("scanner follows tsconfig project references in a monorepo", async () => {
  setup({
    "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "packages/a" }, { path: "packages/b" }] }),
    "packages/a/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**/*.ts"] }),
    "packages/a/src/a.ts": 'import { sql } from "@onreza/sqlx-js"; sql("SELECT a");',
    "packages/a/ignored.ts": 'import { sql } from "@onreza/sqlx-js"; sql("SELECT ignored_a");',
    "packages/b/tsconfig.json": JSON.stringify({ compilerOptions: { composite: true }, include: ["src/**/*.ts"] }),
    "packages/b/src/b.ts": 'import { sql } from "@onreza/sqlx-js"; sql("SELECT b");',
    "outside.ts": 'import { sql } from "@onreza/sqlx-js"; sql("SELECT outside");',
  });

  expect((await scanProject(tmp)).map((site) => site.query).sort()).toEqual(["SELECT a", "SELECT b"]);
});

test("scan.include and scan.exclude explicitly select project files", async () => {
  setup({
    "tsconfig.json": JSON.stringify({ include: ["src/**/*.ts"] }),
    "src/keep.ts": 'import { sql } from "@onreza/sqlx-js"; sql("SELECT keep");',
    "src/skip.ts": 'import { sql } from "@onreza/sqlx-js"; sql("SELECT skip");',
    "scripts/extra.ts": 'import { sql } from "@onreza/sqlx-js"; sql("SELECT extra");',
  });

  expect((await scanProject(tmp, {
    include: ["src/**/*.ts", "scripts/**/*.ts"],
    exclude: ["**/skip.ts"],
  })).map((site) => site.query).sort()).toEqual(["SELECT extra", "SELECT keep"]);
  expect(await scanProject(tmp, { include: [] })).toEqual([]);
});
