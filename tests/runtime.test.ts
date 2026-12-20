import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import {
  _internal,
  array,
  clearSqlFileCache,
  createSqlRuntime,
  encodePgArrayLiteral,
  id,
  json,
  NoRowsError,
  parseJsonResult,
  type OnQueryEvent,
  type RuntimeClient,
  TooManyRowsError,
  TransactionTimeoutError,
} from "../src/runtime";
import { PgError } from "../src/pg/wire";
import { bindQueries, defineQuery } from "../src/query";
import { Temporal } from "temporal-polyfill";
import { SQLSTATE, isPgError } from "../src/runtime";

describe("renameRows", () => {
  test("returns same array when no rows", () => {
    const out = _internal.renameRows([]);
    expect(out).toEqual([]);
  });

  test("returns same array when no override keys", () => {
    const rows = [{ id: 1, name: "a" }];
    const out = _internal.renameRows(rows);
    expect(out).toBe(rows);
    expect(rows[0]).toEqual({ id: 1, name: "a" });
  });

  test("does not mutate source rows", () => {
    const rows = [{ "id!": 1, name: "a" }, { "id!": 2, name: "b" }];
    const out = _internal.renameRows(rows);
    expect(rows[0]).toEqual({ "id!": 1, name: "a" });
    expect(rows[1]).toEqual({ "id!": 2, name: "b" });
    expect(out[0]).toEqual({ id: 1, name: "a" });
    expect(out[1]).toEqual({ id: 2, name: "b" });
  });

  test("supports both `!` and `?` suffixes", () => {
    const rows = [{ "id!": 1, "bio?": null, name: "a" }];
    const out = _internal.renameRows(rows) as { id: number; bio: null; name: string }[];
    expect(out[0]!.id).toBe(1);
    expect(out[0]!.bio).toBeNull();
    expect(out[0]!.name).toBe("a");
  });
});

describe("encodeParam", () => {
  test("non-array passes through", () => {
    expect(_internal.encodeParam(42)).toBe(42);
    expect(_internal.encodeParam("hello")).toBe("hello");
    expect(_internal.encodeParam(null)).toBe(null);
  });

  test("plain arrays pass through without type guessing", () => {
    const arr: unknown[] = [];
    expect(_internal.encodeParam(arr)).toBe(arr);
    const values = [1, 2, 3];
    expect(_internal.encodeParam(values)).toBe(values);
  });

  test("explicit array and JSON parameters serialize independently", () => {
    expect(_internal.encodeParam(array([1, 2, 3]))).toBe("{1,2,3}");
    expect(_internal.encodeParam(json([1, 2, 3]))).toBe("[1,2,3]");
    expect(_internal.encodeParam(json(null))).toBe("null");
    expect(_internal.encodeParam(array([json({ kind: "object" }), null])))
      .toBe('{"{\\"kind\\":\\"object\\"}",NULL}');
    expect(() => _internal.encodeParam(array([new Date("2026-01-02T03:04:05.000Z")])))
      .toThrow("JavaScript Date is not supported");
    expect(_internal.encodeParam(array([new Uint8Array([0xde, 0xad])])))
      .toBe('{"\\\\xdead"}');
  });

  test("array containing comma/quote/brace is escaped", () => {
    const out = encodePgArrayLiteral(["a,b", 'c"d', "e{f"]);
    expect(out).toBe('{"a,b","c\\"d","e{f"}');
  });

  test("null elements become NULL", () => {
    expect(encodePgArrayLiteral([1, null, 2])).toBe("{1,NULL,2}");
  });

  test("Extended JSON validates and encodes before dispatch", () => {
    expect(() => _internal.encodeParam(new Date())).toThrow("JavaScript Date is not supported");
    expect(() => _internal.encodeParam(json({ id: Number.MAX_SAFE_INTEGER + 1 })))
      .toThrow("Extended JSON integer numbers must be within JavaScript's safe integer range");
    expect(() => _internal.encodeParam(json({ ratio: Number.POSITIVE_INFINITY })))
      .toThrow("Extended JSON numbers must be finite");
    expect(() => _internal.encodeParam(json([undefined] as never)))
      .toThrow("Extended JSON arrays cannot contain holes, accessors, or undefined elements");
    const document = json({ safe: true });
    expect(() => json(document as never))
      .toThrow("pass the document directly as a PostgreSQL JSON parameter");
    expect(() => json({ nested: document } as never))
      .toThrow("use document.value at the application boundary");
    expect(_internal.encodeParam(json({ at: Temporal.Instant.from("2026-01-01T00:00:00Z") })))
      .toContain('"type":"temporal.Instant"');
    expect(_internal.encodeParam(json({ ttl: Temporal.Duration.from("PT1H") })))
      .toContain('"type":"temporal.Duration"');
    expect(String((parseJsonResult('{"id":9007199254740993}').value as { id: unknown }).id))
      .toBe("9007199254740993");
    expect(String((parseJsonResult('{"ratio":1e400}').value as { ratio: unknown }).ratio))
      .toBe(`1${"0".repeat(400)}`);
    expect(() => json({ optional: undefined, value: 1 } as never)).toThrow("undefined values");
    expect(_internal.encodeParam(json(runInNewContext("({ value: 1 })") as never))).toBe('{"value":1}');
    expect(() => _internal.encodeParam(json(new Map() as never)))
      .toThrow("Extended JSON objects must be plain records");
    expect(() => _internal.encodeParam(json(new Uint8Array([1]) as never)))
      .toThrow("binary views are not supported in Extended JSON");
    expect(() => _internal.encodeParam(json({ [Symbol("hidden")]: 1 } as never)))
      .toThrow("Extended JSON objects cannot contain symbol-keyed properties");
    expect(() => _internal.encodeParam(json({ toJSON: () => ({ safe: true }) } as never)))
      .toThrow("custom toJSON methods are not supported in Extended JSON");
    const arrayWithToJson = [1];
    Object.setPrototypeOf(arrayWithToJson, {
      __proto__: Array.prototype,
      toJSON: () => [2],
    });
    expect(() => _internal.encodeParam(json(arrayWithToJson as never)))
      .toThrow("custom toJSON methods are not supported in Extended JSON");
    expect(() => _internal.encodeParam(json(Object.defineProperty({}, "value", {
      enumerable: true,
      get: () => 1,
    }) as never))).toThrow("Extended JSON objects cannot contain accessor properties");
  });
});

test("Date values are rejected from query results", () => {
  expect(() => _internal.renameRows([{ createdAt: new Date() }])).toThrow(
    "JavaScript Date is not supported as a PostgreSQL result",
  );
});

test("Date rejection covers foreign realms and recursively stored values", () => {
  const foreignDate = runInNewContext("new Date('2026-01-02T03:04:05Z')") as Date;
  const foreignMap = runInNewContext("new Map([['createdAt', new Date()]])") as Map<unknown, unknown>;
  const foreignSet = runInNewContext("new Set([new Date()])") as Set<unknown>;
  const hidden = Symbol("hidden");
  const spoofedTemporal = {
    [Symbol.toStringTag]: "Temporal.Instant",
    nested: foreignDate,
  };

  expect(foreignDate instanceof Date).toBeFalse();
  expect(() => _internal.encodeParam(foreignDate)).toThrow("JavaScript Date is not supported");
  expect(() => _internal.encodeParam(Object.setPrototypeOf(new Date(), null))).toThrow("JavaScript Date is not supported");
  expect(() => _internal.renameRows([{ [Symbol.toStringTag]: "Date" }])).not.toThrow();
  expect(() => _internal.encodeParam({ nested: foreignSet })).toThrow("JavaScript Date is not supported");
  expect(() => _internal.encodeParam({ nested: foreignMap })).toThrow("JavaScript Date is not supported");
  expect(() => _internal.encodeParam(spoofedTemporal)).toThrow("JavaScript Date is not supported");
  expect(() => _internal.renameRows([{ [hidden]: foreignDate }])).toThrow(
    "JavaScript Date is not supported as a PostgreSQL result",
  );
});

test("Date rejection covers collection proxies with bound iterators", () => {
  for (const target of [new Set([new Date()]), new Map([["at", new Date()]])]) {
    const proxy = new Proxy(target, {
      get(collection, key) {
        if (key === Symbol.iterator) return collection[Symbol.iterator].bind(collection);
        return Reflect.get(collection, key);
      },
    });
    expect(() => _internal.renameRows([{ value: proxy }])).toThrow("JavaScript Date is not supported");
  }
});

test("defineQuery validates timestamp exceptions at runtime", () => {
  expect(() => defineQuery("SELECT 1", {
    temporal: {} as never,
  })).toThrow("temporal must contain timestampWithoutTimeZone");
  expect(() => defineQuery("SELECT 1", {
    temporal: { timestampWithoutTimeZone: undefined } as never,
  })).toThrow("temporal must contain timestampWithoutTimeZone");
  expect(() => defineQuery("SELECT $1::timestamp", {
    temporal: { timestampWithoutTimeZone: { allow: true, reason: "wall clock" } },
  })).toThrow("allow requires a named query");
  expect(() => defineQuery("schedule.store", "SELECT $1::timestamp", {
    temporal: { timestampWithoutTimeZone: { allow: true, reason: "wall clock" } },
  })).not.toThrow();
  expect(() => defineQuery("schedule.store", "SELECT $1::timestamp", {
    temporal: {
      timestampWithoutTimeZone: { allow: true, reason: "wall clock", inherited: true } as never,
    },
  })).toThrow('allow has unknown option "inherited"');
});

test("runtime rewrites and binds named parameters", async () => {
  let received: { query: string; params: unknown[] } | undefined;
  const client: RuntimeClient = {
    query: async (query, params) => {
      received = { query, params };
      return [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);
  await runtime.sql("SELECT $email, $id, $email", { id: 7, email: "a@b" });
  expect(received).toEqual({ query: "SELECT $1, $2, $1", params: ["a@b", 7] });
});

test("runtime rejects unknown named parameters before client dispatch", async () => {
  let queries = 0;
  const client: RuntimeClient = {
    query: async () => {
      queries++;
      return [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);

  await expect(runtime.sql("SELECT $id", { id: 7, extra: true })).rejects.toThrow(
    "unknown named parameter(s): extra",
  );
  expect(queries).toBe(0);
});

test("runtime delegates parameter transformation once per query", async () => {
  let transformations = 0;
  let received: unknown[] | undefined;
  const client: RuntimeClient = {
    transformParams: (params) => {
      transformations++;
      return params.map((param) => `encoded:${String(param)}`);
    },
    query: async (_query, params) => {
      received = params;
      return [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);
  await runtime.sql("SELECT $1, $2", 7, "value");
  expect(transformations).toBe(1);
  expect(received).toEqual(["encoded:7", "encoded:value"]);
});

test("runtime rejects Date before and after custom parameter transformation", async () => {
  let transformations = 0;
  let queries = 0;
  const client: RuntimeClient = {
    transformParams: (params) => {
      transformations++;
      return params[0] === "create-date" ? [new Date()] : params;
    },
    query: async () => {
      queries++;
      return [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);

  await expect(runtime.sql("SELECT $1", new Date())).rejects.toThrow("JavaScript Date is not supported");
  expect(transformations).toBe(0);
  await expect(runtime.sql("SELECT $1", "create-date")).rejects.toThrow("JavaScript Date is not supported");
  expect(transformations).toBe(1);
  expect(queries).toBe(0);
});

test("execute validates discarded result rows", async () => {
  const client: RuntimeClient = {
    query: async () => [{ createdAt: new Date() }],
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);

  await expect(runtime.sql.execute("INSERT INTO events DEFAULT VALUES RETURNING created_at"))
    .rejects.toThrow("JavaScript Date is not supported as a PostgreSQL result");
});

test("named parameters preserve the source query and object for observers", async () => {
  let event: OnQueryEvent | undefined;
  const client: RuntimeClient = {
    query: async () => [],
    transaction: async (fn) => fn(client),
    close: async () => {},
    onQuery: (value) => { event = value; },
  };
  const runtime = createSqlRuntime(() => client);
  const params = { id: 7 };
  await runtime.sql("SELECT $id", params);
  expect(event).toMatchObject({ queryId: expect.any(String), query: "SELECT $id", params: [params] });
});

test("query definitions execute through root and transaction executors with stable metadata", async () => {
  const events: OnQueryEvent[] = [];
  const client: RuntimeClient = {
    query: async () => [{ id: 7 }],
    transaction: async (fn) => fn(client),
    close: async () => {},
    onQuery: (event) => events.push(event),
  };
  const runtime = createSqlRuntime(() => client);
  const findUser = defineQuery.optional("users.findById", "SELECT id FROM users WHERE id = $id");
  expect(await findUser.run(runtime.sql as never, { id: 7 })).toEqual({ id: 7 });
  expect(await findUser.bind(runtime.sql as never)({ id: 7 })).toEqual({ id: 7 });
  await runtime.sql.transaction(async (tx) => {
    expect(await findUser.run(tx as never, { id: 7 })).toEqual({ id: 7 });
  });
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({ queryId: findUser.queryId, queryName: "users.findById" });
  expect(events[1]).toMatchObject({ queryId: findUser.queryId, queryName: "users.findById" });
  expect(events[2]).toMatchObject({ queryId: findUser.queryId, queryName: "users.findById" });
});

test("cardinality errors carry stable query metadata", async () => {
  let rows: unknown[] = [];
  const client: RuntimeClient = {
    query: async () => rows,
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);
  const one = defineQuery.one("users.require", "SELECT id FROM users");
  const optional = defineQuery.optional("users.optional", "SELECT id FROM users");

  const noRows = await one.run(runtime.sql as never).catch((error) => error);
  expect(noRows).toBeInstanceOf(NoRowsError);
  expect(noRows).toMatchObject({ queryId: one.queryId, queryName: "users.require" });

  rows = [{ id: 1 }, { id: 2 }];
  const tooMany = await optional.run(runtime.sql as never).catch((error) => error);
  expect(tooMany).toBeInstanceOf(TooManyRowsError);
  expect(tooMany).toMatchObject({
    actual: 2,
    queryId: optional.queryId,
    queryName: "users.optional",
  });
});

test("query definitions accept static result assertions", () => {
  expect(defineQuery.one("SELECT capabilities", {
    resultAssertions: { capabilities: { elements: "non-null" } },
  })).toMatchObject({ query: "SELECT capabilities", mode: "one" });
  expect(() => defineQuery.one("SELECT capabilities", {
    resultAssertions: { capabilities: { elements: "nullable" } } as never,
  })).toThrow(/must be \{ elements: "non-null" \}/);
});

test("query definitions pass execution options outside SQL parameters", async () => {
  const controller = new AbortController();
  const requests: import("../src/runtime").RuntimeQueryRequest[] = [];
  const client: RuntimeClient = {
    query: async () => [],
    execute: async (request) => {
      requests.push(request);
      return [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);
  const named = defineQuery("users.find", "SELECT id FROM users WHERE id = $id");
  const positional = defineQuery("users.byEmail", "SELECT id FROM users WHERE email = $1");

  await named.run(runtime.sql as never, { id: 7 }, { signal: controller.signal, timeoutMs: 100 });
  await named.bind(runtime.sql as never)({ id: 7 }, { timeoutMs: 125 });
  await positional.runWith({ signal: controller.signal }, runtime.sql as never, "a@b");

  expect(requests[0]).toMatchObject({
    params: [7],
    options: { signal: controller.signal, timeoutMs: 100 },
  });
  expect(requests[1]).toMatchObject({
    params: [7],
    options: { timeoutMs: 125 },
  });
  expect(requests[2]).toMatchObject({
    params: ["a@b"],
    options: { signal: controller.signal },
  });
});

test("bindQueries binds named, positional, zero-parameter, and mapped definitions", async () => {
  const requests: import("../src/runtime").RuntimeQueryRequest[] = [];
  const client: RuntimeClient = {
    query: async () => [],
    execute: async (request) => {
      requests.push(request);
      return request.query.includes("one") ? [{ value: 1 }] : [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);
  const queries = bindQueries(runtime.sql as never, {
    named: defineQuery("group.named", "SELECT $id"),
    positional: defineQuery.one("group.positional", "SELECT one, $1"),
    zero: defineQuery("group.zero", "SELECT zero"),
    mapped: defineQuery.execute("group.mapped", "SELECT $value").mapParams(
      (input: { value: number }) => ({ value: input.value }),
    ),
  });

  await queries.named({ id: 7 }, { timeoutMs: 100 });
  await queries.positional("ready");
  await queries.zero();
  await queries.mapped({ value: 9 }, { timeoutMs: 200 });

  expect(requests.map((request) => ({
    query: request.query,
    params: request.params,
    options: request.options,
    queryName: request.metadata.queryName,
  }))).toEqual([
    { query: "SELECT $1", params: [7], options: { timeoutMs: 100 }, queryName: "group.named" },
    { query: "SELECT one, $1", params: ["ready"], options: undefined, queryName: "group.positional" },
    { query: "SELECT zero", params: [], options: undefined, queryName: "group.zero" },
    { query: "SELECT $1", params: [9], options: { timeoutMs: 200 }, queryName: "group.mapped" },
  ]);
});

test("sql.with binds execution options across root and transaction queries", async () => {
  const controller = new AbortController();
  const requests: import("../src/runtime").RuntimeQueryRequest[] = [];
  const client: RuntimeClient = {
    query: async () => [],
    execute: async (request) => {
      requests.push(request);
      return request.query.startsWith("SELECT") ? [{ id: 7 }] : [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);

  await runtime.sql.with({ signal: controller.signal })("SELECT $1", 7);
  await runtime.sql.with({ timeoutMs: 100 }).one("SELECT $1", 7);
  const mutableOptions = { timeoutMs: 125 };
  const boundedSql = runtime.sql.with(mutableOptions);
  mutableOptions.timeoutMs = 999;
  await boundedSql("SELECT $1", 7);
  await runtime.sql
    .with({ signal: controller.signal })
    .with({ timeoutMs: 150 })("SELECT $1", 7);
  await defineQuery("SELECT $id").run(
    runtime.sql.with({ signal: controller.signal }) as never,
    { id: 7 },
    { timeoutMs: 175 },
  );
  await runtime.sql.transaction(async (tx) => {
    await tx.with({ signal: controller.signal, timeoutMs: 200 }).execute("DELETE FROM jobs");
  });

  expect(requests.map((request) => request.options)).toEqual([
    { signal: controller.signal },
    { timeoutMs: 100 },
    { timeoutMs: 125 },
    { signal: controller.signal, timeoutMs: 150 },
    { signal: controller.signal, timeoutMs: 175 },
    { signal: controller.signal, timeoutMs: 200 },
  ]);
});

test("query definitions fail closed when an executor cannot honor execution options", async () => {
  let calls = 0;
  const executor = Object.assign(async () => {
    calls++;
    return [];
  }, {
    one: async () => null,
    optional: async () => null,
    execute: async () => ({ rowCount: 0, command: "" }),
    json,
    array,
  });

  await expect(defineQuery("SELECT 1").runWith({}, executor as never)).rejects.toThrow(
    "execution options require a managed sqlx-js executor",
  );
  await expect(defineQuery("SELECT $id").bind(executor as never)({ id: 7 }, {})).rejects.toThrow(
    "execution options require a managed sqlx-js executor",
  );
  expect(calls).toBe(0);
});

test("query execution options fail closed through a runtime client without managed execution", async () => {
  const client: RuntimeClient = {
    query: async () => [],
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);

  await expect(defineQuery("SELECT 1").runWith({}, runtime.sql as never)).rejects.toThrow(
    "execution options require a managed sqlx-js executor",
  );
  await expect(runtime.sql.with({ timeoutMs: 100 })("SELECT 1")).rejects.toThrow(
    "sqlx-js: query execution options require a managed sqlx-js executor",
  );
});

test("mapped query definitions encode application input through root and transaction executors", async () => {
  const received: { query: string; params: unknown[] }[] = [];
  const events: OnQueryEvent[] = [];
  const client: RuntimeClient = {
    query: async (query, params) => {
      received.push({ query, params });
      return [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
    onQuery: (event) => events.push(event),
  };
  const runtime = createSqlRuntime(() => client);
  const insertBatch = defineQuery.execute(
    "events.insertBatch",
    "SELECT $events::jsonb, $ids::int[]",
  ).mapParams((input: { events: readonly { id: number }[]; ids: readonly number[] }, helpers) => ({
    events: helpers.json(input.events),
    ids: helpers.array(input.ids),
  }));
  const input = { events: [{ id: 7 }], ids: [3, 5] };
  await insertBatch.run(runtime.sql as never, input as never);
  await insertBatch.bind(runtime.sql as never)(input as never);
  await runtime.sql.transaction(async (tx) => {
    await insertBatch.run(tx as never, input as never);
  });
  expect(received).toEqual([
    { query: "SELECT $1::jsonb, $2::int[]", params: ['[{"id":7}]', "{3,5}"] },
    { query: "SELECT $1::jsonb, $2::int[]", params: ['[{"id":7}]', "{3,5}"] },
    { query: "SELECT $1::jsonb, $2::int[]", params: ['[{"id":7}]', "{3,5}"] },
  ]);
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({ queryId: insertBatch.queryId, queryName: "events.insertBatch" });
  expect(events[1]).toMatchObject({ queryId: insertBatch.queryId, queryName: "events.insertBatch" });
  expect(events[0]!.params).toEqual([{
    events: expect.objectContaining({ value: input.events }),
    ids: expect.objectContaining({ value: input.ids }),
  }]);
});

test("mapped positional query definitions spread the wire tuple", async () => {
  let received: { query: string; params: unknown[] } | undefined;
  const client: RuntimeClient = {
    query: async (query, params) => {
      received = { query, params };
      return [];
    },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);
  const update = defineQuery.execute("values.update", "SELECT $1::int, $2::text").mapParams(
    (input: { count: number; label: string }) => [input.count, input.label] as const,
  );
  await update.run(runtime.sql as never, { count: 7, label: "ready" } as never);
  expect(received).toEqual({ query: "SELECT $1::int, $2::text", params: [7, "ready"] });
});

test("transaction timeout is forwarded after transaction characteristics", async () => {
  const queries: string[] = [];
  let transactionOptions: { timeoutMs?: number } | undefined;
  const txClient: RuntimeClient = {
    query: async (query) => {
      queries.push(query);
      return Object.assign([], { count: 1, command: "UPDATE" });
    },
    transaction: async () => { throw new Error("nested transaction"); },
    close: async () => {},
  };
  const client: RuntimeClient = {
    ...txClient,
    transaction: async (fn, options) => {
      transactionOptions = options;
      return fn(txClient);
    },
  };
  const runtime = createSqlRuntime(() => client);

  await runtime.sql.transaction({ isolation: "serializable", timeoutMs: 120_000 }, async (tx) => {
    await tx.execute("UPDATE jobs SET active = false");
  });

  expect(queries).toEqual([
    "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
    "UPDATE jobs SET active = false",
  ]);
  expect(transactionOptions).toEqual({ timeoutMs: 120_000 });
});

test("transaction applies declared settings before the callback", async () => {
  const queries: Array<{ query: string; params: unknown[] }> = [];
  const txClient: RuntimeClient = {
    query: async (query, params) => {
      queries.push({ query, params });
      return [];
    },
    transaction: async () => { throw new Error("nested transaction"); },
    close: async () => {},
  };
  const client: RuntimeClient = {
    ...txClient,
    transactionSettings: ["app.tenant_id", "app.user_id"],
    transaction: async (fn) => fn(txClient),
  };
  const runtime = createSqlRuntime(() => client);

  await runtime.sql.transaction({
    isolation: "serializable",
    settings: {
      "app.tenant_id": "tenant-1",
      "app.user_id": "user-1",
    },
  }, async (tx) => {
    await tx("SELECT visible_rows");
  });

  expect(queries).toEqual([
    {
      query: "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
      params: [],
    },
    {
      query: expect.stringContaining("set_config"),
      params: [JSON.stringify({
        "app.tenant_id": "tenant-1",
        "app.user_id": "user-1",
      })],
    },
    {
      query: "SELECT visible_rows",
      params: [],
    },
  ]);
});

test("transaction requires exactly the profile settings before opening", async () => {
  let transactions = 0;
  const client: RuntimeClient = {
    transactionSettings: ["app.tenant_id", "app.user_id"],
    query: async () => [],
    transaction: async (fn) => {
      transactions++;
      return fn(client);
    },
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);

  await expect(runtime.sql.transaction(async () => {}))
    .rejects.toThrow(/requires transaction settings: app\.tenant_id, app\.user_id/);
  await expect(runtime.sql.transaction({
    settings: {
      "app.tenant_id": "tenant-1",
      "app.extra": "unexpected",
    },
  }, async () => {})).rejects.toThrow(
    /transaction settings must match the profile; missing app\.user_id; unexpected app\.extra/,
  );
  await expect(runtime.sql("SELECT outside_transaction"))
    .rejects.toThrow(/requires transaction settings/);
  expect(transactions).toBe(0);
});

test("invalid transaction options fail before opening a transaction", async () => {
  let transactions = 0;
  const client: RuntimeClient = {
    query: async () => [],
    transaction: async (fn) => {
      transactions++;
      return fn(client);
    },
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);

  await expect(runtime.sql.transaction({ timeoutMs: 0 }, async () => {}))
    .rejects.toThrow(/integer from 1 to 2147483647/);
  await expect(runtime.sql.transaction({
    isolation: "serializable; SELECT pg_sleep(1)" as never,
  }, async () => {})).rejects.toThrow(/unsupported isolation level/);
  await expect(runtime.sql.transaction({
    readOnly: "yes" as never,
  }, async () => {})).rejects.toThrow(/readOnly must be a boolean/);
  await expect(runtime.sql.transaction({
    deferrable: 1 as never,
  }, async () => {})).rejects.toThrow(/deferrable must be a boolean/);
  expect(transactions).toBe(0);
});

test("named parameters preserve explicit JSON and array encoding", async () => {
  let received: unknown[] | undefined;
  const client: RuntimeClient = {
    query: async (_query, params) => { received = params; return []; },
    transaction: async (fn) => fn(client),
    close: async () => {},
  };
  const runtime = createSqlRuntime(() => client);
  await runtime.sql("SELECT $payload, $values", {
    payload: json({ ok: true }),
    values: array([1, 2]),
  });
  expect(received).toEqual(['{"ok":true}', "{1,2}"]);
});

describe("isPrimitiveArrayElement", () => {
  test("primitives + null/undefined are primitive", () => {
    expect(_internal.isPrimitiveArrayElement(1)).toBe(true);
    expect(_internal.isPrimitiveArrayElement("a")).toBe(true);
    expect(_internal.isPrimitiveArrayElement(1n)).toBe(true);
    expect(_internal.isPrimitiveArrayElement(true)).toBe(true);
    expect(_internal.isPrimitiveArrayElement(null)).toBe(true);
    expect(_internal.isPrimitiveArrayElement(undefined)).toBe(true);
  });

  test("objects and arrays are not primitive", () => {
    expect(_internal.isPrimitiveArrayElement({})).toBe(false);
    expect(_internal.isPrimitiveArrayElement([])).toBe(false);
    expect(_internal.isPrimitiveArrayElement(new Date())).toBe(false);
    expect(_internal.isPrimitiveArrayElement(Temporal.Instant.from("2026-01-01T00:00:00Z"))).toBe(true);
    expect(_internal.isPrimitiveArrayElement(new Uint8Array())).toBe(true);
  });
});

describe("typed errors", () => {
  test("NoRowsError is an Error", () => {
    const e = new NoRowsError();
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("NoRowsError");
  });

  test("TooManyRowsError carries actual count", () => {
    const e = new TooManyRowsError(5, "1");
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe("TooManyRowsError");
    expect(e.actual).toBe(5);
    expect(e.message).toContain("5");
  });

  test("TransactionTimeoutError carries the configured deadline", () => {
    const error = new TransactionTimeoutError(120_000);
    expect(error.name).toBe("TransactionTimeoutError");
    expect(error.message).toBe("transaction exceeded 120000ms");
    expect(error.timeoutMs).toBe(120_000);
  });

  test("isPgError narrows normalized errors by SQLSTATE", () => {
    const error = new PgError({ C: SQLSTATE.uniqueViolation, M: "duplicate" });
    expect(isPgError(error)).toBe(true);
    expect(isPgError(error, SQLSTATE.uniqueViolation)).toBe(true);
    expect(isPgError(error, SQLSTATE.foreignKeyViolation)).toBe(false);
    expect(isPgError(new Error("duplicate"), SQLSTATE.uniqueViolation)).toBe(false);
  });

  test("isPgError matches a generated database error identity", () => {
    const identity = { code: "22023", message: "PAYMENT_INVALID" } as const;
    const error: unknown = new PgError({ C: "22023", M: "PAYMENT_INVALID" });
    expect(isPgError(error, identity)).toBe(true);
    if (isPgError(error, identity)) {
      const code: "22023" = error.code;
      const message: "PAYMENT_INVALID" = error.message;
      expect([code, message]).toEqual(["22023", "PAYMENT_INVALID"]);
    }
    expect(isPgError(new PgError({ C: "22023", M: "PAYMENT_MISSING" }), identity)).toBe(false);
    expect(isPgError(new PgError({ C: "23514", M: "PAYMENT_INVALID" }), identity)).toBe(false);
    expect(isPgError(error, null as never)).toBe(false);
    expect(isPgError(error, {} as never)).toBe(false);
  });
});

describe("toPgError", () => {
  test("Bun SQLSTATE comes from errno and transport failures remain distinct", () => {
    const transport = { name: "PostgresError", code: "ERR_POSTGRES_TLS_NOT_AVAILABLE" };
    expect(_internal.toPgError(transport)).toBeNull();
    expect(_internal.toPgError({ ...transport, code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" })?.code)
      .toBe("23505");
  });

  test("maps a postgres.js-style driver error to PgError", () => {
    const driver = Object.assign(new Error("duplicate key value"), {
      name: "PostgresError",
      code: "23505",
      detail: "Key (email)=(a@b) already exists.",
      hint: "use a different email",
      position: "42",
      severity: "ERROR",
      table_name: "users",
      column_name: "email",
      constraint_name: "users_email_key",
      schema_name: "public",
    });
    const pg = _internal.toPgError(driver)!;
    expect(pg).toBeInstanceOf(PgError);
    expect(pg.code).toBe("23505");
    expect(pg.position).toBe(42);
    expect(pg.detail).toContain("already exists");
    expect(pg.hint).toBe("use a different email");
    expect(pg.severity).toBe("ERROR");
    expect(pg.table).toBe("users");
    expect(pg.column).toBe("email");
    expect(pg.constraint).toBe("users_email_key");
    expect(pg.schema).toBe("public");
    expect(pg.cause).toBe(driver);
  });

  test("recognizes a node-postgres-style error (SQLSTATE + severity, no PostgresError name)", () => {
    const pg = _internal.toPgError({ code: "42P01", severity: "ERROR", message: "relation does not exist" });
    expect(pg).toBeInstanceOf(PgError);
    expect(pg!.code).toBe("42P01");
    expect(pg!.severity).toBe("ERROR");
  });

  test("does not treat transport/system errors as database errors", () => {
    // 5-char uppercase codes that are NOT SQLSTATE and carry no severity.
    expect(_internal.toPgError(Object.assign(new Error("broken pipe"), { code: "EPIPE" }))).toBeNull();
    expect(_internal.toPgError(Object.assign(new Error("cross-device"), { code: "EXDEV" }))).toBeNull();
    expect(_internal.toPgError({ code: "CONNECTION_ENDED" })).toBeNull();
    // SQLSTATE shape but no severity → not enough to claim it's a database error.
    expect(_internal.toPgError({ code: "42P01" })).toBeNull();
  });

  test("returns the same instance when already a PgError", () => {
    const existing = new PgError({ C: "23505", M: "dup" });
    expect(_internal.toPgError(existing)).toBe(existing);
  });

  test("returns null for non-pg errors", () => {
    expect(_internal.toPgError(new Error("ECONNRESET"))).toBeNull();
    expect(_internal.toPgError({ code: "ECONNRESET" })).toBeNull();
    expect(_internal.toPgError("nope")).toBeNull();
    expect(_internal.toPgError(null)).toBeNull();
  });
});

describe("onQuery hook", () => {
  function harness(client: Partial<RuntimeClient>) {
    const events: OnQueryEvent[] = [];
    const base: RuntimeClient = {
      query: async () => [],
      transaction: async (fn) => fn(base),
      close: async () => {},
      onQuery: (e) => events.push(e),
      ...client,
    };
    return { events, api: createSqlRuntime(() => base) };
  }

  test("fires once per query with timing and row count", async () => {
    const { events, api } = harness({ query: async () => [{ id: 1 }, { id: 2 }] });
    const rows = await api.sql("SELECT id FROM users");
    expect(rows.length).toBe(2);
    expect(events.length).toBe(1);
    expect(events[0]!.query).toBe("SELECT id FROM users");
    expect(events[0]!.rowCount).toBe(2);
    expect(events[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(events[0]!.error).toBeUndefined();
  });

  test("observer failures do not replace successful query results", async () => {
    const observerError = new Error("observer failed");
    const hookErrors: unknown[] = [];
    let calls = 0;
    const base: RuntimeClient = {
      query: async () => [{ id: 1 }],
      transaction: async (fn) => fn(base),
      close: async () => {},
      onQuery: () => {
        calls++;
        throw observerError;
      },
      onQueryHookError: (error) => hookErrors.push(error),
    };
    const api = createSqlRuntime(() => base);
    expect(await api.sql("SELECT 1")).toEqual([{ id: 1 }]);
    expect(calls).toBe(1);
    expect(hookErrors).toEqual([observerError]);
  });

  test("async observer rejections are isolated and reported", async () => {
    const observerError = new Error("async observer failed");
    const hookErrors: unknown[] = [];
    const base: RuntimeClient = {
      query: async () => [{ id: 1 }],
      transaction: async (fn) => fn(base),
      close: async () => {},
      onQuery: async () => {
        throw observerError;
      },
      onQueryHookError: async (error) => {
        hookErrors.push(error);
      },
    };
    const api = createSqlRuntime(() => base);
    expect(await api.sql("SELECT 1")).toEqual([{ id: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hookErrors).toEqual([observerError]);
  });

  test("uses driver affected-row count and exposes sql.execute metadata", async () => {
    const result = Object.assign([], { count: 3, command: "UPDATE" });
    const { events, api } = harness({ query: async () => result });
    expect(await api.sql.execute("UPDATE users SET active = false")).toEqual({
      rowCount: 3,
      command: "UPDATE",
    });
    expect(events[0]!.rowCount).toBe(3);
  });

  test("fires with normalized PgError on failure and rethrows it", async () => {
    const driver = Object.assign(new Error("dup"), { name: "PostgresError", code: "23505" });
    const { events, api } = harness({ query: async () => { throw driver; } });
    await expect(api.sql("INSERT INTO users DEFAULT VALUES")).rejects.toBeInstanceOf(PgError);
    expect(events.length).toBe(1);
    expect(events[0]!.error).toBeInstanceOf(PgError);
    expect((events[0]!.error as PgError).code).toBe("23505");
    expect(events[0]!.rowCount).toBeUndefined();
  });

  test("normalizes errors even without an onQuery hook", async () => {
    const api = createSqlRuntime((): RuntimeClient => ({
      query: async () => { throw Object.assign(new Error("x"), { code: "42P01", severity: "ERROR" }); },
      transaction: async (fn) => fn({} as RuntimeClient),
      close: async () => {},
    }));
    await expect(api.sql("SELECT 1")).rejects.toBeInstanceOf(PgError);
  });

  test("rethrows transport errors unchanged (not wrapped in PgError)", async () => {
    const transport = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const api = createSqlRuntime((): RuntimeClient => ({
      query: async () => { throw transport; },
      transaction: async (fn) => fn({} as RuntimeClient),
      close: async () => {},
    }));
    await expect(api.sql("SELECT 1")).rejects.toBe(transport);
  });
});

describe("loadSqlFile cache", () => {
  test("embedded SQL cannot bypass fileRoot path validation", () => {
    expect(() => _internal.loadSqlFile("../secret.sql", "/tmp/app", false, {
      "../secret.sql": "SELECT 'secret'",
    })).toThrow(/path escapes fileRoot/);
  });

  test("keeps the hot path immutable until explicitly cleared", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlx-js-runtime-"));
    const path = join(dir, "q.sql");
    writeFileSync(path, "SELECT 1");
    clearSqlFileCache();
    const a = _internal.loadSqlFile("q.sql", dir);
    expect(a).toBe("SELECT 1");

    await new Promise((resolve) => setTimeout(resolve, 10));
    writeFileSync(path, "SELECT 2");
    const b = _internal.loadSqlFile("q.sql", dir);
    expect(b).toBe("SELECT 1");

    clearSqlFileCache();
    expect(_internal.loadSqlFile("q.sql", dir)).toBe("SELECT 2");
  });

  test("reload mode re-reads a changed SQL file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlx-js-runtime-"));
    const path = join(dir, "q.sql");
    writeFileSync(path, "SELECT 1");
    clearSqlFileCache();
    expect(_internal.loadSqlFile("q.sql", dir, true)).toBe("SELECT 1");
    await new Promise((resolve) => setTimeout(resolve, 10));
    writeFileSync(path, "SELECT 2");
    expect(_internal.loadSqlFile("q.sql", dir, true)).toBe("SELECT 2");
  });

  test("missing file throws with path context", () => {
    expect(() => _internal.loadSqlFile("sqlx-js-does-not-exist.sql", "/tmp"))
      .toThrow(/sqlx-js\.sql\.file: cannot read sqlx-js-does-not-exist\.sql/);
  });
});

describe("id", () => {
  test("quotes only identifiers present in the schema snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlx-js-id-"));
    const path = join(dir, "schema.json");
    writeFileSync(path, JSON.stringify({
      version: 2,
      schemas: ["app", "public"],
      relations: [
        {
          schema: "public",
          name: "users",
          kind: "table",
          columns: [
            { name: "id", ordinal: 1, type: "bigint", typeOid: 20, nullable: false, writable: false, identity: "always" },
            { name: "email", ordinal: 2, type: "text", typeOid: 25, nullable: false, writable: true },
          ],
          constraints: [],
          indexes: [],
        },
        {
          schema: "app",
          name: "posts",
          kind: "table",
          columns: [
            { name: "id", ordinal: 1, type: "bigint", typeOid: 20, nullable: false, writable: false, identity: "always" },
          ],
          constraints: [{ name: "posts_pkey", kind: "primary_key", columns: ["id"], definition: "PRIMARY KEY (id)" }],
          indexes: [{ name: "posts_user_id_idx", unique: false, primary: false, method: "btree", columns: ["id"], definition: "" }],
        },
      ],
      types: [],
      functions: [],
    }));
    const prev = process.env.SQLX_JS_SCHEMA_PATH;
    process.env.SQLX_JS_SCHEMA_PATH = path;
    _internal.clearIdentifierCache();
    try {
      expect(id("users")).toBe('"users"');
      expect(id("public", "users")).toBe('"public"."users"');
      expect(id("users", "email")).toBe('"users"."email"');
      expect(id("public", "users", "email")).toBe('"public"."users"."email"');
      expect(id("app", "posts_user_id_idx")).toBe('"app"."posts_user_id_idx"');
      expect(id("app", "posts", "posts_pkey")).toBe('"app"."posts"."posts_pkey"');
      expect(() => id("users; DROP TABLE users")).toThrow(/not present/);
      expect(() => id("public", "users", "missing")).toThrow(/not present/);
    } finally {
      if (prev === undefined) delete process.env.SQLX_JS_SCHEMA_PATH;
      else process.env.SQLX_JS_SCHEMA_PATH = prev;
      _internal.clearIdentifierCache();
    }
  });
});
