import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defineDatabaseProfiles,
  loadConfig,
  loadRootEnv,
  prepareConfigHash,
} from "../src/config";
import type { CacheEntry } from "../src/cache";
import { inspectDoctor } from "../src/commands/doctor";
import { renderRuntimeDescriptors } from "../src/runtime-descriptor-artifact";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  delete process.env.SQLX_JS_TEST_FROM_FILE;
  delete process.env.SQLX_JS_TEST_PRESET;
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "sqlx-js-config-"));
  roots.push(value);
  return value;
}

function descriptorEntry(query: string, oid = 23): CacheEntry {
  return {
    query,
    validation: "planned",
    paramOids: [oid],
    paramTypeIdentities: [oid],
    paramTsTypes: [oid === 23 ? "number" : "unknown"],
    paramNullable: [false],
    nullableParamOverrides: [],
    resultElementNonNullOverrides: [],
    columns: [],
    hasResultSet: false,
    usesTimestampWithoutTimeZone: false,
    inference: {
      columns: [],
      params: [{ targets: [], reason: "test fixture" }],
    },
  };
}

test("loadRootEnv loads .env without overriding the process environment", () => {
  const dir = root();
  writeFileSync(join(dir, ".env"), "SQLX_JS_TEST_FROM_FILE=loaded\nSQLX_JS_TEST_PRESET=file\n");
  process.env.SQLX_JS_TEST_PRESET = "process";

  expect(loadRootEnv(dir)).toBe(join(dir, ".env"));
  expect(process.env.SQLX_JS_TEST_FROM_FILE).toBe("loaded");
  expect(process.env.SQLX_JS_TEST_PRESET).toBe("process");
});

test("loadConfig imports an erasable TypeScript config", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.ts"), `
    import { defineConfig } from "${join(import.meta.dir, "../src/index.ts")}";
    export default defineConfig({ scan: { include: ["src/**/*.ts"] } });
  `);

  expect(await loadConfig(dir)).toEqual({ scan: { include: ["src/**/*.ts"] } });
});

test("database profiles share exact names and roles between config and runtime", async () => {
  const profiles = defineDatabaseProfiles({
    api: {
      role: "app_api",
      transactionSettings: ["app.tenant_id", "app.user_id"],
    },
    worker: { role: "app_worker" },
  });
  expect(profiles).toEqual({
    api: {
      name: "api",
      role: "app_api",
      transactionSettings: ["app.tenant_id", "app.user_id"],
    },
    worker: { name: "worker", role: "app_worker" },
  });
  expect(Object.isFrozen(profiles)).toBe(true);
  expect(Object.values(profiles).every(Object.isFrozen)).toBe(true);
  expect(Object.isFrozen(profiles.api.transactionSettings)).toBe(true);

  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    profiles: {
      api: {
        name: "api",
        role: "app_api",
        transactionSettings: ["app.tenant_id", "app.user_id"],
      },
      worker: { name: "worker", role: "app_worker" },
    },
  };\n`);
  expect((await loadConfig(dir)).profiles).toEqual(profiles);
});

test("loadConfig rejects malformed database profile contracts", async () => {
  const wrongName = root();
  writeFileSync(join(wrongName, "sqlx-js.config.mjs"), `export default {
    profiles: { api: { name: "worker", role: "app_api" } },
  };\n`);
  await expect(loadConfig(wrongName)).rejects.toThrow(/profiles\.api\.name must be "api"/);

  const emptyRole = root();
  writeFileSync(join(emptyRole, "sqlx-js.config.mjs"), `export default {
    profiles: { api: { name: "api", role: " " } },
  };\n`);
  await expect(loadConfig(emptyRole)).rejects.toThrow(/profiles\.api\.role must be a non-empty PostgreSQL role/);

  const invalidSettings = root();
  writeFileSync(join(invalidSettings, "sqlx-js.config.mjs"), `export default {
    profiles: {
      api: {
        name: "api",
        role: "app_api",
        transactionSettings: ["tenant_id", "app.tenant_id", "app.tenant_id"],
      },
    },
  };\n`);
  await expect(loadConfig(invalidSettings)).rejects.toThrow(
    /profiles\.api\.transactionSettings must contain unique PostgreSQL custom setting names/,
  );
});

test("loadConfig rejects malformed JavaScript config with an actionable path", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    columnTypes: { "users.settings": 42 },
    scan: { include: "src/**/*.ts" },
  };
  `);

  await expect(loadConfig(dir)).rejects.toThrow(/sqlx-js\.config\.mjs columnTypes\.users\.settings must be a non-empty string/);
});

test("loadConfig rejects removed and unsupported top-level options", async () => {
  const removed = root();
  writeFileSync(join(removed, "sqlx-js.config.mjs"), `export default {
    jsonbTypes: { "users.settings": "UserSettings" },
  };\n`);
  await expect(loadConfig(removed)).rejects.toThrow(
    /jsonbTypes was removed; move its entries to columnTypes/,
  );

  const unsupported = root();
  writeFileSync(join(unsupported, "sqlx-js.config.mjs"), `export default {
    columnType: { "users.settings": "UserSettings" },
  };\n`);
  await expect(loadConfig(unsupported)).rejects.toThrow(
    /has unsupported top-level option "columnType"/,
  );
});

test("loadConfig rejects empty declarations and qualified custom type keys", async () => {
  const empty = root();
  writeFileSync(join(empty, "sqlx-js.config.mjs"), `export default {
    customTypes: { geometry: " " },
  };\n`);
  await expect(loadConfig(empty)).rejects.toThrow(/customTypes\.geometry must be a non-empty string/);

  const qualified = root();
  writeFileSync(join(qualified, "sqlx-js.config.mjs"), `export default {
    customTypes: { "postgis.geometry": "GeoJSON.Geometry" },
  };\n`);
  await expect(loadConfig(qualified)).rejects.toThrow(/customTypes keys must be bare PostgreSQL type names/);
});

test("loadConfig requires a default export", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), "export const scan = {};\n");
  await expect(loadConfig(dir)).rejects.toThrow(/must default-export a config object/);
});

test("loadConfig validates exact duplicate audit acknowledgements", async () => {
  const invalidContainer = root();
  writeFileSync(join(invalidContainer, "sqlx-js.config.mjs"), "export default { queryAudit: [] };\n");
  await expect(loadConfig(invalidContainer)).rejects.toThrow(/queryAudit must be an object/);

  const invalidExactDuplicates = root();
  writeFileSync(
    join(invalidExactDuplicates, "sqlx-js.config.mjs"),
    "export default { queryAudit: { exactDuplicates: [] } };\n",
  );
  await expect(loadConfig(invalidExactDuplicates)).rejects.toThrow(/exactDuplicates must be an object/);

  const invalidIgnore = root();
  writeFileSync(
    join(invalidIgnore, "sqlx-js.config.mjs"),
    "export default { queryAudit: { exactDuplicates: { ignore: {} } } };\n",
  );
  await expect(loadConfig(invalidIgnore)).rejects.toThrow(/exactDuplicates\.ignore must be an array/);

  const invalidEntry = root();
  writeFileSync(join(invalidEntry, "sqlx-js.config.mjs"), `export default {
    queryAudit: {
      exactDuplicates: {
        ignore: [{ queryId: "ABC", occurrences: 1, reason: " " }],
      },
    },
  };\n`);
  await expect(loadConfig(invalidEntry)).rejects.toThrow(/queryId must be a 16-character lowercase query ID/);

  const invalidCount = root();
  writeFileSync(join(invalidCount, "sqlx-js.config.mjs"), `export default {
    queryAudit: {
      exactDuplicates: {
        ignore: [{ queryId: "0123456789abcdef", occurrences: 1, reason: "Reviewed" }],
      },
    },
  };\n`);
  await expect(loadConfig(invalidCount)).rejects.toThrow(/occurrences must be an integer of at least 2/);

  const invalidReason = root();
  writeFileSync(join(invalidReason, "sqlx-js.config.mjs"), `export default {
    queryAudit: {
      exactDuplicates: {
        ignore: [{ queryId: "0123456789abcdef", occurrences: 2, reason: " " }],
      },
    },
  };\n`);
  await expect(loadConfig(invalidReason)).rejects.toThrow(/reason must be a non-empty string/);

  const duplicate = root();
  writeFileSync(join(duplicate, "sqlx-js.config.mjs"), `export default {
    queryAudit: {
      exactDuplicates: {
        ignore: [
          { queryId: "0123456789abcdef", occurrences: 2, reason: "First review" },
          { queryId: "0123456789abcdef", occurrences: 3, reason: "Second review" },
        ],
      },
    },
  };\n`);
  await expect(loadConfig(duplicate)).rejects.toThrow(/contains duplicate query ID 0123456789abcdef/);
});

test("prepare config hash is independent of object key order", () => {
  expect(prepareConfigHash({
    customTypes: { vector: "number[]", geometry: "GeoJSON.Geometry" },
    columnTypes: { "users.settings": "Settings" },
  })).toBe(prepareConfigHash({
    columnTypes: { "users.settings": "Settings" },
    customTypes: { geometry: "GeoJSON.Geometry", vector: "number[]" },
  }));
});

test("prepare config hash includes column and function catalog contracts", () => {
  const base = prepareConfigHash({});
  expect(prepareConfigHash({ functionCatalog: { includeExtensionOwned: false } })).toBe(base);
  expect(prepareConfigHash({ functionCatalog: { output: "src/db-functions.ts" } })).toBe(base);
  expect(prepareConfigHash({
    queryAudit: {
      exactDuplicates: {
        ignore: [{ queryId: "0123456789abcdef", occurrences: 2, reason: "Reviewed duplicate" }],
      },
    },
  })).toBe(base);
  expect(prepareConfigHash({ columnTypes: { "users.status": "Status" } })).not.toBe(base);
  expect(prepareConfigHash({ arrayElementNullability: { "users.tags": "non-null" } })).not.toBe(base);
  expect(prepareConfigHash({ functionCatalog: false })).not.toBe(base);
  expect(prepareConfigHash({ functionCatalog: { includeExtensionOwned: true } })).not.toBe(base);
  expect(prepareConfigHash({ enumCatalog: { output: "src/db-enums.ts", schemas: ["public"] } })).not.toBe(base);
  expect(prepareConfigHash({ errorCatalog: { output: "src/db-errors.ts", schemas: ["public"] } })).not.toBe(base);
  expect(prepareConfigHash({
    profiles: { api: { name: "api", role: "app_api" } },
  })).not.toBe(base);
  expect(prepareConfigHash({
    temporal: { timestampWithoutTimeZone: "allow" },
  })).not.toBe(base);
  expect(prepareConfigHash({
    profiles: {
      api: {
        name: "api",
        role: "app_api",
        transactionSettings: ["app.tenant_id"],
      },
    },
  })).not.toBe(prepareConfigHash({
    profiles: { api: { name: "api", role: "app_api" } },
  }));
});

test("enum catalog config requires a project output and explicit schemas", async () => {
  const valid = root();
  writeFileSync(join(valid, "sqlx-js.config.mjs"), `export default {
    enumCatalog: {
      output: "src/db-enums.ts",
      schemas: ["public", "app"],
      include: ["public.status"],
      aliases: { "public.status": "AccountStatus" },
      registry: true,
    },
  };\n`);
  expect(await loadConfig(valid)).toEqual({
    enumCatalog: {
      output: "src/db-enums.ts",
      schemas: ["public", "app"],
      include: ["public.status"],
      aliases: { "public.status": "AccountStatus" },
      registry: true,
    },
  });

  const outside = root();
  writeFileSync(join(outside, "sqlx-js.config.mjs"), `export default {
    enumCatalog: { output: "../db-enums.ts", schemas: ["public"] },
  };\n`);
  await expect(loadConfig(outside)).rejects.toThrow(/root-relative \.ts, \.mts, or \.cts path inside the project/);

  const outputDirectory = root();
  mkdirSync(join(outputDirectory, "db-enums.ts"));
  writeFileSync(join(outputDirectory, "sqlx-js.config.mjs"), `export default {
    enumCatalog: { output: "db-enums.ts", schemas: ["public"] },
  };\n`);
  await expect(loadConfig(outputDirectory)).rejects.toThrow(/output must resolve to a file/);

  const invalidParent = root();
  writeFileSync(join(invalidParent, "generated"), "not a directory\n");
  writeFileSync(join(invalidParent, "sqlx-js.config.mjs"), `export default {
    enumCatalog: { output: "generated/db-enums.ts", schemas: ["public"] },
  };\n`);
  await expect(loadConfig(invalidParent)).rejects.toThrow(/output parent must resolve to a directory/);

  const noSchemas = root();
  writeFileSync(join(noSchemas, "sqlx-js.config.mjs"), `export default {
    enumCatalog: { output: "src/db-enums.ts", schemas: [] },
  };\n`);
  await expect(loadConfig(noSchemas)).rejects.toThrow(/must contain at least one non-empty schema name/);

  const invalidAlias = root();
  writeFileSync(join(invalidAlias, "sqlx-js.config.mjs"), `export default {
    enumCatalog: {
      output: "src/db-enums.ts",
      schemas: ["public"],
      aliases: { "public.status": "default" },
    },
  };\n`);
  await expect(loadConfig(invalidAlias)).rejects.toThrow(/must be a valid TypeScript export name/);

  const unqualifiedNames = root();
  writeFileSync(join(unqualifiedNames, "sqlx-js.config.mjs"), `export default {
    enumCatalog: {
      output: "src/db-enums.ts",
      schemas: ["public"],
      include: ["status"],
    },
  };\n`);
  await expect(loadConfig(unqualifiedNames)).rejects.toThrow(/include must contain.*schema-qualified enum name/);

  const unqualifiedAlias = root();
  writeFileSync(join(unqualifiedAlias, "sqlx-js.config.mjs"), `export default {
    enumCatalog: {
      output: "src/db-enums.ts",
      schemas: ["public"],
      aliases: { status: "Status" },
    },
  };\n`);
  await expect(loadConfig(unqualifiedAlias)).rejects.toThrow(/aliases keys must be schema-qualified enum names/);

  const conflictingSelection = root();
  writeFileSync(join(conflictingSelection, "sqlx-js.config.mjs"), `export default {
    enumCatalog: {
      output: "src/db-enums.ts",
      schemas: ["public"],
      include: ["public.status"],
      exclude: ["public.internal_status"],
    },
  };\n`);
  await expect(loadConfig(conflictingSelection)).rejects.toThrow(/include and enumCatalog\.exclude cannot be used together/);
});

test("enum catalog cache hash follows schemas rather than output-only options", () => {
  expect(prepareConfigHash({
    enumCatalog: {
      output: "src/db-enums.ts",
      schemas: ["app", "public"],
      include: ["public.status"],
      aliases: { "public.status": "AccountStatus" },
      registry: true,
    },
  })).toBe(prepareConfigHash({
    enumCatalog: {
      output: "generated/enums.ts",
      schemas: ["public", "app"],
      exclude: ["app.internal_status"],
      aliases: { "public.status": "Status" },
      registry: false,
    },
  }));
});

test("error catalog config requires a project output and explicit schemas", async () => {
  const valid = root();
  writeFileSync(join(valid, "sqlx-js.config.mjs"), `export default {
    errorCatalog: { output: "src/db-errors.ts", schemas: ["public", "billing"] },
  };\n`);
  expect(await loadConfig(valid)).toEqual({
    errorCatalog: { output: "src/db-errors.ts", schemas: ["public", "billing"] },
  });

  const noSchemas = root();
  writeFileSync(join(noSchemas, "sqlx-js.config.mjs"), `export default {
    errorCatalog: { output: "src/db-errors.ts", schemas: [] },
  };\n`);
  await expect(loadConfig(noSchemas)).rejects.toThrow(/errorCatalog\.schemas must contain/);

  const unsupported = root();
  writeFileSync(join(unsupported, "sqlx-js.config.mjs"), `export default {
    errorCatalog: { output: "src/db-errors.ts", schemas: ["public"], include: ["PAYMENT_INVALID"] },
  };\n`);
  await expect(loadConfig(unsupported)).rejects.toThrow(/only supports output and schemas/);
});

test("error catalog cache hash follows schemas rather than its output", () => {
  expect(prepareConfigHash({
    errorCatalog: { output: "src/db-errors.ts", schemas: ["billing", "public"] },
  })).toBe(prepareConfigHash({
    errorCatalog: { output: "generated/errors.ts", schemas: ["public", "billing"] },
  }));
});

test("loadConfig validates array element nullability assertions", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    arrayElementNullability: { "users.tags": "sometimes" },
  };\n`);
  await expect(loadConfig(dir)).rejects.toThrow(/arrayElementNullability\.users\.tags must be non-null/);
});

test("loadConfig validates generated SQL file module settings", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    sqlFiles: { output: "../outside.ts" },
  };\n`);
  await expect(loadConfig(dir)).rejects.toThrow(/sqlFiles\.output must be a root-relative/);
});

test("loadConfig validates function catalog settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlx-js-config-functions-"));
  roots.push(dir);
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    functionCatalog: { includeExtensionOwned: "yes" },
  };\n`);
  await expect(loadConfig(dir)).rejects.toThrow(/includeExtensionOwned must be a boolean/);

  const valid = root();
  writeFileSync(join(valid, "sqlx-js.config.mjs"), `export default {
    functionCatalog: { includeExtensionOwned: false, output: "src/db-functions.ts" },
  };\n`);
  expect(await loadConfig(valid)).toEqual({
    functionCatalog: { includeExtensionOwned: false, output: "src/db-functions.ts" },
  });

  const outside = root();
  writeFileSync(join(outside, "sqlx-js.config.mjs"), `export default {
    functionCatalog: { output: "../db-functions.ts" },
  };\n`);
  await expect(loadConfig(outside)).rejects.toThrow(/functionCatalog\.output must be a root-relative/);

  const unsupported = root();
  writeFileSync(join(unsupported, "sqlx-js.config.mjs"), `export default {
    functionCatalog: { include: ["public.example"] },
  };\n`);
  await expect(loadConfig(unsupported)).rejects.toThrow(/only supports includeExtensionOwned and output/);
});

test("loadConfig validates schema materializer commands", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    schema: { provider: "pgschema", materializer: { command: "", args: ["schema.ts"] } },
  };\n`);
  await expect(loadConfig(dir)).rejects.toThrow(/schema\.materializer\.command must be a non-empty string/);

  const wrongProvider = root();
  writeFileSync(join(wrongProvider, "sqlx-js.config.mjs"), `export default {
    schema: { provider: "builtin", materializer: { command: "bun" } },
  };\n`);
  await expect(loadConfig(wrongProvider)).rejects.toThrow(/schema\.materializer requires schema\.provider = "pgschema"/);
});

test("loadConfig rejects empty pgschema file and command paths", async () => {
  const emptyCommand = root();
  writeFileSync(join(emptyCommand, "sqlx-js.config.mjs"), `export default {
    schema: { provider: "pgschema", command: " " },
  };\n`);
  await expect(loadConfig(emptyCommand)).rejects.toThrow(/schema\.command must be a non-empty string/);

  const emptyFile = root();
  writeFileSync(join(emptyFile, "sqlx-js.config.mjs"), `export default {
    schema: { provider: "pgschema", file: "" },
  };\n`);
  await expect(loadConfig(emptyFile)).rejects.toThrow(/schema\.file must be a non-empty string/);
});

test("doctor reports the installed Bun version and the Bun support policy", async () => {
  const dir = root();
  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "runtime")).toMatchObject({
    status: "ok",
    message: `Bun ${Bun.version} detected. sqlx-js supports the latest stable Bun release.`,
  });
});

test("doctor follows tsconfig project references when checking generated declarations", async () => {
  const dir = root();
  mkdirSync(join(dir, "packages/app"), { recursive: true });
  writeFileSync(join(dir, "sqlx-js-env.d.ts"), "export {};\n");
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    files: [],
    references: [{ path: "./packages/app" }],
  }));
  writeFileSync(join(dir, "packages/app/tsconfig.json"), JSON.stringify({
    include: ["../../sqlx-js-env.d.ts"],
  }));

  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "tsconfig")).toMatchObject({ status: "ok" });
});

test("doctor reports parameterized descriptor coverage by runtime call site", async () => {
  const dir = root();
  mkdirSync(join(dir, ".sqlx-js"), { recursive: true });
  writeFileSync(
    join(dir, ".sqlx-js/runtime-descriptors.json"),
    renderRuntimeDescriptors([
      descriptorEntry("SELECT $1::int4"),
      descriptorEntry("SELECT $1::text", 25),
      descriptorEntry("SELECT $1::bigint", 20),
    ], prepareConfigHash({})),
  );
  writeFileSync(join(dir, "queries.ts"), `
    import { createSqlClient, defineQuery } from "@onreza/sqlx-js";
    const prepared = createSqlClient(undefined, { queryDescriptors });
    const adaptive = createSqlClient(undefined, { execution: "adaptive" });
    const reusable = defineQuery("SELECT $1::bigint");
    const duplicateReusable = defineQuery("SELECT $1::bigint");
    prepared.sql("SELECT $1::int4", 1);
    adaptive.sql("SELECT $1::text", "x");
  `);
  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "descriptorCoverage")).toMatchObject({
    status: "warning",
    message: expect.stringContaining(
      "discovered 4 parameterized source sites (2 definition sites, 2 execution sites)",
    ),
    details: {
      parameterized: 4,
      queryContracts: 3,
      descriptor: 3,
      descriptorConfigured: 1,
      missing: 0,
      adaptive: 1,
      unknown: 0,
      definitions: 2,
      executionSites: 2,
      countSemantics: {
        parameterized: "parameterized source sites before query/profile deduplication",
        queryContracts: "unique SQL fingerprint and connection-profile contracts",
        descriptor: "unique query/profile contracts present in the runtime descriptor",
        descriptorConfigured: "direct execution source sites statically configured for descriptors",
        missing: "unique query/profile contracts absent from the runtime descriptor",
        definitions: "reusable parameterized definition source sites",
        executionSites: "direct parameterized execution source sites",
        adaptive: "direct execution source sites explicitly configured for adaptive execution",
        unknown: "direct execution source sites whose execution mode cannot be classified statically",
      },
    },
  });
});

test("doctor validates descriptor artifacts independently of factory and DI wiring", async () => {
  const dir = root();
  mkdirSync(join(dir, ".sqlx-js"), { recursive: true });
  writeFileSync(
    join(dir, ".sqlx-js/runtime-descriptors.json"),
    renderRuntimeDescriptors([
      descriptorEntry("SELECT $1::int4"),
      descriptorEntry("SELECT $1::text", 25),
    ], prepareConfigHash({})),
  );
  writeFileSync(join(dir, "queries.ts"), `
    import { defineQuery } from "@onreza/sqlx-js";
    export const byId = defineQuery.one("SELECT $1::int4");
    export const byName = defineQuery.one("SELECT $1::text");
  `);

  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "descriptorCoverage")).toMatchObject({
    status: "ok",
    message: expect.stringContaining("no direct execution sites were statically observable"),
    details: {
      parameterized: 2,
      queryContracts: 2,
      descriptor: 2,
      descriptorConfigured: 0,
      missing: 0,
      definitions: 2,
      executionSites: 0,
      adaptive: 0,
      unknown: 0,
      locations: [],
    },
  });
});

test("doctor counts one reusable query once per profile contract", async () => {
  const dir = root();
  const profiles = {
    api: { name: "api", role: "app_api" },
    worker: { name: "worker", role: "app_worker" },
  } as const;
  writeFileSync(
    join(dir, "sqlx-js.config.mjs"),
    `export default ${JSON.stringify({ profiles })};\n`,
  );
  mkdirSync(join(dir, ".sqlx-js"), { recursive: true });
  writeFileSync(
    join(dir, ".sqlx-js/runtime-descriptors.json"),
    renderRuntimeDescriptors([
      { ...descriptorEntry("SELECT $1::int4"), profile: "api" },
      { ...descriptorEntry("SELECT $1::int4"), profile: "worker" },
    ], prepareConfigHash({ profiles }), profiles),
  );
  writeFileSync(join(dir, "queries.ts"), `
    import { defineQuery } from "@onreza/sqlx-js";
    export const shared = defineQuery.for("api", "worker").one("SELECT $1::int4");
  `);

  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "descriptorCoverage")).toMatchObject({
    status: "ok",
    message: expect.stringContaining(
      "1 parameterized source site (1 definition site, 0 execution sites)",
    ),
    details: {
      parameterized: 1,
      queryContracts: 2,
      descriptor: 2,
      definitions: 1,
      executionSites: 0,
    },
  });
});

test("doctor does not infer DDL ownership when schema.provider is absent", async () => {
  const absentRoot = root();
  let checks = await inspectDoctor({
    root: absentRoot,
    databaseUrl: "",
    cacheDir: join(absentRoot, ".sqlx-js"),
    dtsPath: join(absentRoot, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "pgschema")).toMatchObject({
    status: "ok",
    message: "schema.provider is not configured; DDL ownership is external or unspecified, while dev and verify default to built-in migrations",
    details: {
      configuredProvider: null,
      ddlOwnership: "external-or-unspecified",
      effectiveDevVerifyProvider: "builtin",
    },
  });

  const builtinRoot = root();
  writeFileSync(
    join(builtinRoot, "sqlx-js.config.mjs"),
    'export default { schema: { provider: "builtin" } };\n',
  );
  checks = await inspectDoctor({
    root: builtinRoot,
    databaseUrl: "",
    cacheDir: join(builtinRoot, ".sqlx-js"),
    dtsPath: join(builtinRoot, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "pgschema")).toMatchObject({
    status: "ok",
    message: "schema.provider is explicitly builtin; sqlx-js owns the configured migration workflow",
    details: {
      configuredProvider: "builtin",
      ddlOwnership: "sqlx-js-builtin-migration-workflow",
      effectiveDevVerifyProvider: "builtin",
    },
  });

  const pgschemaRoot = root();
  const materializer = join(pgschemaRoot, "materialize.sh");
  writeFileSync(materializer, "#!/bin/sh\nexit 0\n");
  chmodSync(materializer, 0o755);
  writeFileSync(
    join(pgschemaRoot, "sqlx-js.config.mjs"),
    `export default { schema: {
      provider: "pgschema",
      command: ${JSON.stringify(process.execPath)},
      materializer: { command: "./materialize.sh" },
    } };\n`,
  );
  checks = await inspectDoctor({
    root: pgschemaRoot,
    databaseUrl: "",
    cacheDir: join(pgschemaRoot, ".sqlx-js"),
    dtsPath: join(pgschemaRoot, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "pgschema")).toMatchObject({
    status: "ok",
    details: {
      configuredProvider: "pgschema",
      ddlOwnership: "sqlx-js-pgschema-workflow",
      effectiveDevVerifyProvider: "custom-materializer",
    },
  });
  expect(checks.find((check) => check.name === "schemaMaterializer")).toMatchObject({
    status: "ok",
    details: {
      command: "./materialize.sh",
      workflow: "dev-verify-shadow-materialization",
    },
  });

  const missingMaterializerRoot = root();
  writeFileSync(
    join(missingMaterializerRoot, "sqlx-js.config.mjs"),
    `export default { schema: {
      provider: "pgschema",
      command: ${JSON.stringify(process.execPath)},
      materializer: { command: "./missing-materializer" },
    } };\n`,
  );
  checks = await inspectDoctor({
    root: missingMaterializerRoot,
    databaseUrl: "",
    cacheDir: join(missingMaterializerRoot, ".sqlx-js"),
    dtsPath: join(missingMaterializerRoot, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "pgschema")?.status).toBe("ok");
  expect(checks.find((check) => check.name === "schemaMaterializer")).toMatchObject({
    status: "error",
    message: expect.stringContaining("not found or not executable"),
  });
});

test("doctor reports a descriptor-configured query missing from the artifact", async () => {
  const dir = root();
  mkdirSync(join(dir, ".sqlx-js"), { recursive: true });
  writeFileSync(
    join(dir, ".sqlx-js/runtime-descriptors.json"),
    renderRuntimeDescriptors([], prepareConfigHash({})),
  );
  writeFileSync(join(dir, "db.ts"), `
    import { createSqlClient } from "@onreza/sqlx-js";
    import descriptors from "./.sqlx-js/runtime-descriptors.json" with { type: "json" };
    export const db = createSqlClient(undefined, { queryDescriptors: descriptors });
  `);
  writeFileSync(join(dir, "queries.ts"), `
    import { db } from "./db.js";
    db.sql("SELECT $1::int4", 1);
  `);

  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "descriptorCoverage")).toMatchObject({
    status: "error",
    details: {
      parameterized: 1,
      descriptor: 0,
      descriptorConfigured: 1,
      missing: 1,
      missingLocations: ["queries.ts:3:12"],
    },
  });
});

test("doctor checks the configured enum catalog output", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    enumCatalog: { output: "db-enums.ts", schemas: ["public"] },
  };\n`);

  let checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "enumCatalog")).toMatchObject({
    status: "error",
    message: expect.stringContaining("generated enum catalog not found"),
  });
  expect(checks.find((check) => check.name === "gitAttributes")).toMatchObject({
    status: "warning",
    details: {
      missing: [
        ".sqlx-js/** linguist-generated",
        "/sqlx-js-env.d.ts linguist-generated",
        "/db-enums.ts linguist-generated",
      ],
    },
  });

  writeFileSync(join(dir, "db-enums.ts"), "export {};\n");
  checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "enumCatalog")).toMatchObject({ status: "ok" });
});

test("doctor checks and marks the configured error catalog output", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), `export default {
    errorCatalog: { output: "db-errors.ts", schemas: ["public"] },
  };\n`);

  let checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "errorCatalog")).toMatchObject({
    status: "error",
    message: expect.stringContaining("generated error catalog not found"),
  });
  expect(checks.find((check) => check.name === "gitAttributes")).toMatchObject({
    status: "warning",
    details: {
      missing: [
        ".sqlx-js/** linguist-generated",
        "/sqlx-js-env.d.ts linguist-generated",
        "/db-errors.ts linguist-generated",
      ],
    },
  });

  writeFileSync(join(dir, "db-errors.ts"), "export const DbErrors = {} as const;\n");
  checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "errorCatalog")).toMatchObject({ status: "ok" });
});

test("doctor does not treat an unrelated .env file as DATABASE_URL configuration", async () => {
  const dir = root();
  writeFileSync(join(dir, ".env"), "OTHER=value\n");
  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "env")).toMatchObject({
    status: "error",
    message: `${join(dir, ".env")} exists but DATABASE_URL is missing`,
  });
});

test("doctor avoids cascading cache and provider errors after invalid config", async () => {
  const dir = root();
  writeFileSync(join(dir, "sqlx-js.config.mjs"), "export default { scan: [] };\n");
  const checks = await inspectDoctor({
    root: dir,
    databaseUrl: "",
    cacheDir: join(dir, ".sqlx-js"),
    dtsPath: join(dir, "sqlx-js-env.d.ts"),
  });
  expect(checks.find((check) => check.name === "config")?.status).toBe("error");
  expect(checks.find((check) => check.name === "cache")?.status).toBe("warning");
  expect(checks.find((check) => check.name === "pgschema")?.status).toBe("warning");
});
