import { expect, test } from "bun:test";
import { RUNTIME_DESCRIPTOR_VERSION_FENCE } from "../src/artifact-versions";
import { createSqlClient } from "../src/postgres-runtime";
import { queryId } from "../src/query-id";
import { QueryAbortedError, QueryTimeoutError, type OnQueryEvent } from "../src/runtime";
import { DEFAULT_TEMPORAL_POLICY } from "../src/temporal";

const url = process.env.SQLX_JS_TEST_DATABASE_URL?.trim();
const integration = url ? test : test.skip;
const echo = `SELECT $id::bigint AS id, $payload::jsonb AS payload, $at::timestamptz AS at,
  $items::int4[] AS items, $bytes::bytea AS bytes, $id::bigint AS repeated`;
const maskedZone = "SELECT set_config('TimeZone', $1::text, false), set_config('TimeZone', 'UTC', true)";
const scalar = "SELECT $1::int AS value";

function connect(events: OnQueryEvent[], cancel?: AbortController) {
  return createSqlClient(url, {
    driver: "bun",
    max: 1,
    applicationName: "sqlx-js-bun-test",
    types: cancel ? {
      int4: { to: 23, from: 23, parse: Number, serialize: (value) => { cancel.abort(); return String(value); } },
    } : undefined,
    statementTimeoutMs: 5000,
    temporalApi: Temporal,
    onQuery: event => { events.push(event); },
    queryDescriptors: {
      ...RUNTIME_DESCRIPTOR_VERSION_FENCE,
      temporal: DEFAULT_TEMPORAL_POLICY,
      configHash: "bun-test",
      types: {},
      profiles: {},
      queries: {
        [queryId(echo)]: { params: [20, 3802, 1184, 1007, 17] },
        [queryId(maskedZone)]: { params: [25] },
        [queryId(scalar)]: { params: [23] },
      },
    },
  });
}

integration("Bun.SQL preserves PostgreSQL text codecs, startup settings and command metadata", async () => {
  const events: OnQueryEvent[] = [];
  const db = connect(events);
  const { sql } = db;
  try {
    expect(await sql.one(`SELECT current_setting('application_name') AS app,
      current_setting('TimeZone') AS zone, current_setting('statement_timeout') AS timeout`))
      .toEqual({ app: "sqlx-js-bun-test", zone: "UTC", timeout: "5s" });
    expect(events.at(-1)?.driver).toBe("bun");
    const id = 9_007_199_254_740_993n;
    const at = Temporal.Instant.from("2026-01-02T03:04:05.123456Z");
    const bytes = new Uint8Array([0, 92, 255]);
    const items = [-12, null, 3];
    const row = await sql.one(echo, { id, payload: sql.json({ id }), at, items: sql.array(items), bytes });
    expect(events.at(-1)).toMatchObject({ driver: "bun", executionPath: "descriptor" });
    expect(row).toMatchObject({ id, repeated: id, items, bytes, payload: { value: { id } } });
    expect(row.at.epochNanoseconds).toBe(at.epochNanoseconds);
    await sql.execute("CREATE TEMP TABLE bun_sql_count (id int)");
    expect(await sql.execute("INSERT INTO pg_temp.bun_sql_count VALUES (1), (2)"))
      .toEqual({ command: "INSERT", rowCount: 2 });
    await expect(sql("SELECT 1; SELECT 2")).rejects.toMatchObject({ code: "42601" });
    await expect(sql("SELECT 1/0")).rejects.toMatchObject({ code: "22012" });
  } finally {
    await db.close();
  }
});

integration("one pool slot switches between Bun.SQL, adaptive queries and wire transactions", async () => {
  const events: OnQueryEvent[] = [];
  const db = connect(events);
  try {
    expect(await db.sql.one(scalar, 1)).toEqual({ value: 1 });
    expect(events.at(-1)?.driver).toBe("bun");
    expect(await db.sql.one("SELECT $1::text AS value", "ok")).toEqual({ value: "ok" });
    expect(events.at(-1)).toMatchObject({ driver: "wire", executionPath: "adaptive" });
    await db.sql.transaction(async tx => {
      await expect(tx.savepoint(sp => sp("SELECT 1/0"))).rejects.toMatchObject({ code: "22012" });
      expect(await tx.one(scalar, 2)).toEqual({ value: 2 });
      expect(events.at(-1)).toMatchObject({ driver: "wire", executionPath: "descriptor" });
    });
    expect(await db.sql.one(scalar, 3)).toEqual({ value: 3 });
    expect(events.at(-1)?.driver).toBe("bun");
  } finally {
    await db.close();
  }
});

integration("Bun.SQL cancels in-flight queries and recovers after a deadline", async () => {
  const events: OnQueryEvent[] = [];
  const db = connect(events);
  try {
    await db.ready();
    const sleep = "SELECT pg_sleep(3)";
    await expect(db.sql.with({ signal: AbortSignal.timeout(100) })(sleep)).rejects.toBeInstanceOf(QueryAbortedError);
    expect(await db.sql.one(scalar, 1)).toEqual({ value: 1 });
    const generation = db.snapshot().generation;
    await expect(db.sql.with({ timeoutMs: 100 })(sleep)).rejects.toBeInstanceOf(QueryTimeoutError);
    expect(await db.sql.one(scalar, 2)).toEqual({ value: 2 });
    expect(events.at(-1)?.driver).toBe("bun");
    expect(db.snapshot().generation).toBe(generation + 1);
  } finally {
    await db.close();
  }
});

integration("Bun.SQL rolls back a write if the server infers different parameter types", async () => {
  const name = `sqlx_js_bun_${process.pid}_${Date.now()}`;
  const update = `UPDATE ${name} SET id = 2 WHERE id = $1`;
  const valid = `UPDATE ${name} SET id = 3 WHERE id = $1::integer`;
  const db = createSqlClient(url, {
    driver: "bun",
    max: 1,
    queryDescriptors: {
      ...RUNTIME_DESCRIPTOR_VERSION_FENCE,
      temporal: DEFAULT_TEMPORAL_POLICY,
      configHash: "bun-test",
      types: {},
      profiles: {},
      queries: { [queryId(update)]: { params: [25] }, [queryId(valid)]: { params: [23] } },
    },
  });
  const control = createSqlClient(url);
  try {
    await control.sql.execute(`CREATE TABLE ${name} AS SELECT 1::integer AS id`);
    try {
      await expect(db.sql.execute(update, "1")).rejects.toThrow("prepare --verify");
      expect(await control.sql.one(`SELECT id FROM ${name}`)).toEqual({ id: 1 });
      expect(await db.sql.execute(valid, 1)).toEqual({ command: "UPDATE", rowCount: 1 });
      expect(await control.sql.one(`SELECT id FROM ${name}`)).toEqual({ id: 3 });
    } finally {
      await control.sql.execute(`DROP TABLE ${name}`);
    }
  } finally {
    await Promise.all([db.close(), control.close()]);
  }
});

integration("Bun.SQL discards sessions with a changed temporal policy", async () => {
  const db = connect([]);
  try {
    await expect(db.sql("SELECT set_config('TimeZone', 'Asia/Tokyo', false)")).rejects.toThrow("UTC");
    await expect(db.sql(maskedZone, "Asia/Tokyo")).rejects.toThrow("UTC");
    await expect(db.sql("START TRANSACTION READ ONLY")).rejects.toThrow("sql.transaction");
    await expect(db.sql("BEGIN")).rejects.toThrow("sql.transaction");
    await expect(db.sql("SET DateStyle = 'German'")).rejects.toThrow("ISO");
    expect(await db.sql.one("SELECT current_setting('TimeZone') AS zone")).toEqual({ zone: "UTC" });
  } finally {
    await db.close();
  }
});

integration("mixed waiters reuse both transports within one connection limit", async () => {
  const events: OnQueryEvent[] = [];
  const db = createSqlClient(url, { driver: "bun", max: 2, onQuery: event => { events.push(event); } });
  try {
    await db.ready();
    await Promise.all(Array.from({ length: 32 }, (_, i) =>
      i % 2 ? db.sql.one(scalar, i) : db.sql.one("SELECT 1 AS value")
    ));
    expect(events.filter(event => event.connectionCreated).length).toBeLessThanOrEqual(2);
    expect(events.filter(event => event.driver === "bun")).toHaveLength(16);
    expect(events.filter(event => event.driver === "wire")).toHaveLength(16);
  } finally {
    await db.close();
  }
});

for (const driver of ["wire", "bun"] as const) {
  integration(`${driver} preserves zero-column rows`, async () => {
    const db = createSqlClient(url, { driver });
    try {
      expect(await db.sql.one("SELECT FROM generate_series(1,1)")).toEqual({});
      expect(await db.sql("SELECT FROM generate_series(1,$1::integer)", 2)).toEqual([{}, {}]);
    } finally {
      await db.close();
    }
  });
}

test("Bun.SQL rejects unsupported connection settings before opening a pool", () => {
  const url = "postgres://localhost/example";
  for (const options of [{ startupOptions: "-c DateStyle=ISO,DMY" }, { keepAliveMs: 1 }, { onNotice() {} }]) {
    expect(() => createSqlClient(url, { driver: "bun", ...options })).toThrow('require driver "wire"');
  }
  expect(() => createSqlClient(url + "?sslrootcert=system", { driver: "bun" })).toThrow('require driver "wire"');
});

integration("an abort inside parameter serialization leaves the next operation usable", async () => {
  const cancel = new AbortController();
  const events: OnQueryEvent[] = [];
  const db = connect(events, cancel);
  try {
    await expect(db.sql.with({ signal: cancel.signal })(scalar, 7)).rejects.toBeInstanceOf(QueryAbortedError);
    expect(await db.sql.one("SELECT 1 AS value")).toEqual({ value: 1 });
  } finally {
    await db.close();
  }
});

integration("Bun.SQL honors the profile role and requires a transaction for context", async () => {
  const role = "pg_read_all_data";
  const profile = { name: "reader", role };
  const db = createSqlClient(url, { driver: "bun", profile, max: 1 });
  const contextual = createSqlClient(url, {
    driver: "bun",
    profile: { ...profile, transactionSettings: ["app.tenant"] },
  });
  try {
    expect(await db.sql.one("SELECT current_user AS role")).toEqual({ role });
    await expect(contextual.unsafe("SELECT 1")).rejects.toThrow("requires transaction settings");
    const result = await contextual.sql.transaction({ settings: { "app.tenant": "abc" } }, tx =>
      tx.one("SELECT current_user AS role, current_setting('app.tenant') AS tenant")
    );
    expect(result).toEqual({ role, tenant: "abc" });
  } finally {
    await Promise.all([db.close(), contextual.close()]);
  }
});
