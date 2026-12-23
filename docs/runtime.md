# Runtime and clients

Transactions, managed and raw clients, dynamic escape hatches, migrations, lifecycle APIs, errors, and runtime options.

The preferred application boundary is the user-owned `db.ts` created by
`sqlx-js init`. It imports the generated registry and runtime descriptors, so
parameterized prepared queries use the default one-write path without runtime
filesystem discovery.

## Per-query options

`sql.with({ timeoutMs, signal })` keeps request-scoped execution controls out
of SQL parameters while preserving the generated query type:

```ts
const requestSql = db.sql.with({
  timeoutMs: 2_000,
  signal: request.signal,
});
const rows = await requestSql(
  `SELECT id FROM jobs WHERE owner_id = $1`,
  ownerId,
);
```

The bound executor also exposes `.one`, `.optional`, `.execute`, and `.file`.
It may be retained in a local `const` for one request. Chained `.with(...)`
calls merge options and later values override earlier ones, so a query-specific
timeout does not discard an already-bound request signal. Options are captured
when the executor is created. Explicit execution options from `defineQuery`
use the same merge rule. A bound `timeoutMs` overrides the client's
`operationTimeoutMs` for that query; omitting it preserves the client default.

The bound executor can be used inside a transaction as `tx.with(...)`;
interruption then expires the whole transaction rather than allowing later
statements to run on an uncertain connection state. The managed runtime is
required because a structural third-party executor cannot honor these
lifecycle guarantees.

## `sql.transaction(fn)`

Wrap a function body in a database transaction. The callback receives a scoped `tx` that has the same typed `()` and `.file()` surface, but routes through the transaction's dedicated connection. The scanner recognises the callback parameter name and validates inner queries against the client's generated registry.

```ts
import { db } from "./db.js";

const { userId, postId } = await db.sql.transaction(async (tx) => {
  const u = await tx(
    `INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id AS "id!"`,
    "Alice", "alice@example.com",
  );
  const p = await tx(
    `INSERT INTO posts (user_id, title) VALUES ($1, $2) RETURNING id AS "id!"`,
    u[0].id, "Hello",
  );
  return { userId: u[0].id, postId: p[0].id };
});
```

If the callback throws, the transaction is rolled back. The return value of the callback becomes the return value of `transaction`.

Use `db.sql.transaction(...)` for multi-statement work. A standalone
`BEGIN` or `START TRANSACTION` on a managed client leaves the connection
inside a transaction. The pool rejects the call and closes that connection
so another request cannot inherit it.

### Typed savepoints

Transaction executors expose recursively typed savepoints:

```ts
await db.sql.transaction(async (tx) => {
  await tx.savepoint(async (sp) => {
    await sp.execute(
      `INSERT INTO audit_log (message) VALUES ($1)`,
      "created",
    );
  });
});
```

A successful callback releases the savepoint. If the callback throws, or a
PostgreSQL statement fails even when the callback catches that error, the
runtime issues `ROLLBACK TO SAVEPOINT` and then releases it. This restores the
transaction to a usable state without hiding the callback error.

Await every `savepoint(...)` call, and issue work through the executor passed to
the currently active callback (`sp`, or its nested child). Parent and completed
scoped executors reject new work so queries cannot escape their savepoint or
transaction ownership boundary.

Timeouts, aborts, and connection loss remain terminal for the outer
transaction. They skip savepoint recovery because a dispatched statement may
have an unknown outcome. Nested savepoints use the same rule and stay on the
transaction's single owned connection. These semantics follow PostgreSQL's
[`SAVEPOINT`](https://www.postgresql.org/docs/current/sql-savepoint.html) and
[`ROLLBACK TO SAVEPOINT`](https://www.postgresql.org/docs/current/sql-rollback-to.html)
behavior.

## `unsafe(query, ...params)`

Same runtime as `sql` but without type-checking. For dynamic SQL where compile-time validation isn't possible.

## `sql.id(...parts)` / `id(...parts)`

Quote a dynamic identifier only if it exists in the generated schema snapshot. This is for the narrow cases where a table, column, function, type, index, or constraint name must be chosen dynamically.

```ts
import { db } from "./db.js";

const orderBy = db.sql.id("users", "created_at");
await db.unsafe(`SELECT id, email FROM ${db.sql.id("users")} ORDER BY ${orderBy} DESC`);
```

The default snapshot path is `.sqlx-js/schema/schema.json`. Override it at runtime with `SQLX_JS_SCHEMA_PATH`. `sql.id(...)` accepts one to three identifier segments. Pass schema-qualified identifiers as separate segments: `sql.id("public", "users")`, not `sql.id("public.users")`.

## `migrate(options)`

Apply pending migrations from application startup with a PostgreSQL advisory lock. Safe to call from multiple replicas.

```ts
import { migrate } from "@onreza/sqlx-js";

await migrate({ dir: "./migrations" });
```

Options:

```ts
type MigrateOptions = {
  dir?: string;
  databaseUrl?: string;
  log?: (msg: string) => void;
  lockKey?: number | bigint;     // overrides DEFAULT_MIGRATE_LOCK_KEY
  lockTimeoutMs?: number;        // pg_try_advisory_lock + polling; default: block
};
```

When `lockTimeoutMs` is set, acquisition uses `pg_try_advisory_lock` in a polling loop and throws if not obtained within the timeout — useful for CI / multi-replica startup to avoid an indefinitely-blocked pod.

## Pinned advisory-lock sessions

`tryAcquirePostgresAdvisoryLock(...)` owns a dedicated one-connection client
and returns `null` when another session already holds the requested lock. The
returned capability exposes only lock health and release; it does not expose a
generic SQL escape hatch. Pool width, idle retirement, and maximum connection
lifetime belong to the capability, and its control-query codecs are fixed;
overrides for those settings are rejected at runtime.
The application owns a stable, collision-free allocation of keys within its
database and chosen PostgreSQL keyspace.
The short-lived lock used by `migrate(...)` remains internal to the migration
workflow; this capability is for application-owned coordination outside it.

```ts
import { tryAcquirePostgresAdvisoryLock } from "@onreza/sqlx-js";
import { Temporal } from "temporal-polyfill";

const lock = await tryAcquirePostgresAdvisoryLock(
  process.env.DATABASE_URL,
  { namespace: 1_728_194_883, resource: 3 },
  {
    temporalApi: Temporal,
    applicationName: "worker-slot-3",
    operationTimeoutMs: 5_000,
  },
);

if (lock) {
  try {
    while (hasWork()) {
      await lock.assertHeld();
      await processOneBoundedIdempotentBatch();
    }
  } finally {
    await lock.release();
  }
}
```

Keys select one of PostgreSQL's two independent advisory-lock keyspaces:

- `{ namespace, resource }`: two signed `int4` numbers, each from
  `-2147483648` through `2147483647`.
- A native JavaScript `bigint`: one signed `int8` value, from
  `-9223372036854775808n` through `9223372036854775807n`. Numbers and strings
  are not accepted as substitutes, and out-of-range values fail before connecting.

```ts
const legacyCompatibleLock = await tryAcquirePostgresAdvisoryLock(
  process.env.DATABASE_URL,
  300003n,
  { temporalApi: Temporal, operationTimeoutMs: 5_000 },
);
try {
  await legacyCompatibleLock?.assertHeld();
} finally {
  await legacyCompatibleLock?.release();
}
```

The bigint overload conflicts with existing `pg_advisory_lock(bigint)` callers,
including keys returned by PostgreSQL `hashtextextended(text, seed)`. Pass the
original bigint directly; converting it through JavaScript `number` can lose
precision. Preserve the original key and keyspace during a rolling deployment:
`300003n` and `{ namespace: 0, resource: 300003 }` do **not** conflict, even though
they encode the same 64 bits.

`PostgresAdvisoryLockKey` is the union of `bigint` and
`PostgresAdvisoryLockInt4Key`. Acquisition overloads preserve the specific key
form on `PostgresAdvisoryLockSession<Key>.key`; code storing either form can use
the default union and narrow with `typeof lock.key === "bigint"`. Pair keys are
copied and frozen at acquisition.

After the acquisition query opens the reserved connection, the driver forbids
reconnect for that capability. `assertHeld()` checks the same backend and its
exact granted exclusive lock in `pg_catalog.pg_locks`, including the database
and keyspace. A closed connection, unexpected backend identity, or missing lock
is reported as `PostgresAdvisoryLockLostError`;
it never moves the lock to a new connection. The check is point-in-time: the
session can be lost immediately after it succeeds. Keep each unit of work
bounded, check the lock between units,
and make external side effects idempotent or protect them with a durable fencing
token. An advisory lock alone is not an exactly-once boundary.
It is a coordination primitive, not an authorization boundary.

`operationTimeoutMs` optionally bounds acquisition, health checks, and release.
Expiry destroys the reserved connection rather than replaying an operation with
an unknown outcome. Acquisition rejects; an established capability reports
`PostgresAdvisoryLockLostError`. Omitting the option preserves the raw driver's
unbounded operation behavior.

`release()` immediately invalidates the capability, including in-flight health
checks, and closes the owned client after unlocking. It is idempotent. A later
`assertHeld()` reports that the capability was explicitly released rather than
misclassifying normal cleanup as lock loss. If the first release attempt cannot
confirm the original backend and exact unlock, it still closes the connection
but rejects with `PostgresAdvisoryLockLostError`; repeated calls share that same
result. Applications remain responsible for heartbeat cadence, standby retry,
and stop-work policy. Do not issue session-level `pg_advisory_lock` calls
through a shared pooled query executor: the connection can return to the pool
while the lock is still held. When the whole critical section fits in one
database transaction, prefer `pg_advisory_xact_lock`, which PostgreSQL releases
with the transaction.

## Managed and raw clients

`createSqlClient(...)` owns generations of the integrated connection pool. It
applies operation deadlines, replaces poisoned generations, initializes
runtime codecs, exposes lifecycle state, and performs bounded shutdown. It
deliberately does not expose its raw pool because a retained raw reference
would bypass generation replacement.

TLS configuration belongs to the pool factory and is reapplied to every slot
in every generation. `require`, `verify-ca`, and `verify-full` never dispatch
PostgreSQL startup, authentication, codec discovery, or application SQL until
TLS succeeds; they never downgrade after a negotiation or certificate failure.
A failed or timed-out operation is not replayed during slot replacement or
managed generation recycling.

All pool generations use the same connection resolver as the CLI. Typed
password options override URL and environment credentials; an async password
provider is called for each new connection. When no password is supplied, the
resolver checks `PGPASSFILE`, URL `passfile`, or the platform default password
file. The selected default path is snapshotted when the connection is
resolved. `hostaddr` controls the TCP endpoint and cancellation socket while the
URL host remains the `verify-full` certificate and password-file identity.
The URL and supported environment fallbacks are resolved once when the managed
client is created, so a replacement generation cannot silently move to a new
target after later process-environment mutation. Only an explicit dynamic
password provider is re-evaluated for each new connection.
See [Unified connection resolution](./connection-resolution.md) for the exact
precedence and supported `PG*` settings.
Password-file and TLS credential reads are asynchronous and covered by the
same connection deadline as TCP, TLS, and authentication. `sslrootcert=system`
selects `verify-full` and delegates CA roots to the active runtime.

`createClient(...)` is the explicit raw wire-client escape hatch. It preserves
sqlx-js's built-in bigint and PostgreSQL array codecs, reconnects subsequent
operations after a broken connection, and exposes the integrated pool directly.
It has no managed deadline, generation recovery, lifecycle observers, or
name-based `typeCodecs` guarantees. The caller owns its queries and `end()`
lifecycle.

Upgrading from `0.19.x` requires application changes. See the detailed
[0.20.0 upgrade guide](./upgrades/0.20.0.md) for driver-option migration,
runtime behavior, rollout, and verification.

For dependency injection, read replicas, tests, or several independent pools in one process, create independent managed clients:

```ts
import { createSqlClient } from "@onreza/sqlx-js";
import { Temporal } from "temporal-polyfill";
import type { SqlxJsGeneratedRegistry as GeneratedRegistry } from "./sqlx-js-env.js";
import queryDescriptors from "./.sqlx-js/runtime-descriptors.json" with { type: "json" };

type SqlxJsRegistry = GeneratedRegistry<typeof Temporal>;

const primary = createSqlClient<SqlxJsRegistry>(
  process.env.DATABASE_URL,
  { queryDescriptors, temporalApi: Temporal },
);
const replica = createSqlClient<SqlxJsRegistry>(
  process.env.REPLICA_DATABASE_URL,
  { execution: "adaptive", temporalApi: Temporal },
);

await Promise.all([
  primary.ready({ timeoutMs: 5_000 }),
  replica.ready({ timeoutMs: 5_000 }),
]);

await primary.sql(`INSERT INTO audit_log (message) VALUES ($1)`, "created");
const rows = await replica.sql(`SELECT id, message FROM audit_log ORDER BY id DESC`);

await Promise.all([
  primary.close({ graceMs: 5_000, forceAfterMs: 10_000 }),
  replica.close({ graceMs: 5_000, forceAfterMs: 10_000 }),
]);
```

Each generated `sqlx-js-env.d.ts` exports its own generic `SqlxJsGeneratedRegistry`. Bind it to the selected Temporal namespace and export one application alias such as `SqlxJsRegistry`; passing that alias to `createSqlClient<...>()` keeps a scoped client on that project's query and provider contract even when a monorepo TypeScript program includes declarations for several databases. There is no ambient registry or global managed client; the application owns each client and its Temporal provider explicitly.

When a workspace package exports database source to other TypeScript programs, bind and export the client with that package's provider-specific registry alias at the database boundary.

The scanner recognizes clients assigned directly from an imported `createSqlClient(...)` (including aliased and namespace imports), so `client.sql(...)`, its cardinality helpers, file queries, and transactions participate in `prepare`.

## Experimental Bun SQL driver

Bun 1.5 and newer can run managed queries through [Bun.SQL](https://bun.com/docs/runtime/sql).
The default driver is `"wire"` on both Node.js and Bun. Enable Bun.SQL on
an individual client with the same generated registry, descriptors and Temporal provider.

```ts
const db = createSqlClient<SqlxJsRegistry>(process.env.DATABASE_URL, {
  driver: "bun",
  queryDescriptors,
  temporalApi: Temporal,
  onQuery: ({ driver, durationMs }) => console.log(driver, durationMs),
});
```

| Operation | Driver with `driver: "bun"` |
| --- | --- |
| Root SELECT marked `nativeRead` by prepare, with or without parameters | Bun.SQL |
| Codec catalog reads during pool startup and `db.ping()` | Bun.SQL |
| Writes, locks, other statements and queries missing a descriptor | Wire |
| Transactions, savepoints and transaction-local profile settings | Wire |
| Raw clients, advisory locks, migrations and CLI | Wire |

`driver: "bun"` requires `queryDescriptors`. During live prepare, sqlx-js uses
the parsed PostgreSQL statement to select simple reads. Examples include
`SELECT id FROM items WHERE id = $1` and `SELECT 1`. The classifier excludes
CTEs, locking clauses, SELECT INTO and unrecognized expressions, including
nested function calls outside a short list of qualified PostgreSQL built-ins.
Inspect `onQuery.driver` for the actual route. Runtime dispatch uses the
generated descriptor and performs no SQL parsing or rewriting for routing.

Each native connection starts with `default_transaction_read_only=on`.
Startup checks the role, UTC, ISO date format and read-only mode. Subsequent
reads use a single exchange with `prepare: false`. Bun reports parameter OIDs
after execution. A mismatch fails the read and discards the connection.
Both drivers decode raw text with the same codecs and live column OIDs.
Writes stay on wire so PostgreSQL receives known parameter types before execution.

Use trusted generated descriptors and a schema whose reads preserve session
state. Static analysis cannot see side effects inside views, policies, casts
or overloaded operators. PostgreSQL read-only mode still allows session
changes, and Bun.SQL does not expose PostgreSQL ParameterStatus messages.
Keep the default driver if those objects can change session settings or
perform external effects. Never add `nativeRead` by hand.

Both drivers share the same `max` limit within each pool generation.
During recovery, a replacement can open connections while the previous
generation drains. The pool reuses compatible connections for short bursts
and limits how often newer requests can pass the oldest waiter.
With `max: 1`, switching drivers replaces the connection. Use a transaction for work that needs the
same backend. A failed operation is never retried through the other driver.
Measure your workload with [the Bun benchmark](./benchmarks.md#compared-clients)
before enabling this option.

Requesting Bun.SQL outside Bun 1.5+ fails at client creation. Use the wire
driver for `hostaddr`, `startupOptions` (including `PGOPTIONS`), `sslrootcert`,
`sslcert`, `sslkey`, `keepAliveMs` or `onNotice`.

## Prepared runtime descriptors

`prepare` derives `.sqlx-js/runtime-descriptors.json` from the canonical
per-query cache. It covers parameterized queries and eligible parameterless
reads. Import the JSON explicitly and pass it to each managed client that
should use the one-write parameter path.

```ts
import { createSqlClient } from "@onreza/sqlx-js";
import { Temporal } from "temporal-polyfill";
import type { SqlxJsGeneratedRegistry as GeneratedRegistry } from "./sqlx-js-env.js";
import queryDescriptors from "./.sqlx-js/runtime-descriptors.json" with { type: "json" };

type SqlxJsRegistry = GeneratedRegistry<typeof Temporal>;

const db = createSqlClient<SqlxJsRegistry>(
  process.env.DATABASE_URL,
  { queryDescriptors, temporalApi: Temporal },
);
await db.ready({ timeoutMs: 5_000 });
```

There is no runtime filesystem lookup. The JSON is a generated, committed
artifact and works with the supported Node.js and Bun runtimes. For a
profiled client, pass the same JSON together with the exact generated profile;
the runtime selects that profile's query map and verifies its PostgreSQL role.

For a matching query, built-in type OIDs are used directly. Database-local
types are stored as schema-qualified names and resolved once per pool
generation before application SQL is dispatched. Calling `ready()` during
startup makes a missing database-local type fail before the instance accepts
traffic. The descriptor carries parameter types and read eligibility. The driver always
executes the SQL from the current application call. The default wire driver sends
`Parse`, `Bind`, `Describe Portal`, `Execute`, and `Sync` in one write while
retaining PostgreSQL's live `RowDescription`.

Generated registries require either `queryDescriptors` or an explicit
`execution: "adaptive"` opt-out. Executing a query absent from the selected map
still uses the adaptive describe path. `doctor` validates unique parameterized
query contracts against the generated artifact independently of whether static
scanning can follow a client through a factory or DI container. A contract is
one query under one connection profile. `doctor` separately reports direct
execution sites that remain adaptive or cannot be classified. A supplied
artifact with an incompatible revision, malformed matching contract, wrong
profile role, or missing database-local type fails closed. On wire, PostgreSQL validates
the SQL and declared parameter types during `Parse`; if they no longer fit the
live schema, the following `Execute` is not processed. The descriptor path does
not add named statements, automatic replay, runtime result validation, or
pipelining.

Descriptors are not a complete schema-parity check. PostgreSQL may accept a
cast-compatible parameter change, and live `RowDescription` keeps decoding
correct but does not compare the result to the generated TypeScript contract.
Run `prepare --verify` against the exact schema that will receive the
application deployment, then roll out backward-compatible DDL before the
dependent application version.

Database-local OIDs are immutable for one pool generation. Dropping and
recreating a type underneath a running generation does not silently refresh
that generation or replay a failed query; a new application or replacement
generation resolves the type's current OID during `ready()`. Treat such DDL as
a coordinated rollout boundary.

## `clearSqlFileCache()`

Drops the in-memory cache used by `sql.file(...)`. Files are immutable after their first read by default, avoiding a synchronous `stat` call for every query. Call this after a development-time file change or set `reloadSqlFiles: true` on the client to restore mtime-based reloading.

## Typed errors

```ts
import {
  NoRowsError,
  QueryAbortedError,
  QueryTimeoutError,
  ResultDecodeError,
  TooManyRowsError,
  TransactionTimeoutError,
  SQLSTATE,
  isPgError,
} from "@onreza/sqlx-js";
import { db } from "./db.js";
// Generated when errorCatalog is configured.
import { DbErrors, DbSqlStates } from "./database/db-errors.js";

const { sql } = db;

try {
  const u = await sql.one(`SELECT id FROM users WHERE id = $1`, 99);
} catch (e) {
  if (e instanceof NoRowsError) console.error(e.queryName ?? e.queryId);
  if (e instanceof TooManyRowsError) console.error(e.queryName ?? e.queryId, e.actual);
  if (e instanceof QueryTimeoutError) console.error(e.phase, e.outcome, e.generation);
  if (e instanceof QueryAbortedError) console.error(e.outcome, e.reason);
  if (e instanceof ResultDecodeError) console.error(e.queryName ?? e.queryId, e.column, e.typeOid, e.hint);
  if (e instanceof TransactionTimeoutError) console.error(e.timeoutMs, e.outcome);
  if (isPgError(e, SQLSTATE.uniqueViolation)) console.error("duplicate:", e.constraint);
  if (isPgError(e, DbErrors.PAYMENT_INVALID)) console.error("invalid payment");
  if (isPgError(e, DbSqlStates.no_data_found)) console.error("P0002", e.message);
  throw e;
}
```

`sql.one` throws `NoRowsError` on 0 rows and `TooManyRowsError` (with `.actual`) on >1. Both cardinality errors expose the stable optional `.queryId` and `.queryName`; direct manual construction without query metadata leaves them undefined. `QueryTimeoutError` and `QueryAbortedError` expose `.phase`, `.outcome`, `.queryId`, and `.generation`. `ResultDecodeError` identifies a client-side result-codec failure with `.queryId`, optional `.queryName`, zero-based `.columnIndex`, `.column`, `.typeOid`, optional `.hint`, and the original `.cause`. The driver does not attach the raw result value; a codec-supplied cause remains unchanged. Raw clients derive the stable ID from the dispatched SQL, while managed named queries replace it with the source query ID and name. For scanned queries, resolve that ID to current root-relative source sites with `sqlx-js queries explain <query-id>`; runtime errors do not add build-time source paths to their fields. Rejected PostgreSQL temporal infinity values include an `isfinite(...)` normalization hint. The driver drains the PostgreSQL response before rejecting, so a decode failure alone does not recycle an otherwise healthy connection. The failure is post-dispatch: an autocommit mutation may already be durable, so retry only behind application-owned idempotency. Collateral operations rejected during generation recovery receive `GenerationRecycledError`. `ClientClosingError` carries the same fields when shutdown interrupts an accepted operation; an admission rejected after shutdown begins has no operation fields. An expired transaction throws `TransactionTimeoutError` with `.timeoutMs`, `.generation`, and `.outcome` (`rolled_back` if BEGIN was never sent or PostgreSQL confirmed rollback, otherwise `unknown`). Any database error raised by the default runtime is normalized into a `PgError`; `isPgError(error, code?)` narrows by SQLSTATE, while `isPgError(error, { code, message })` matches a generated domain error identity. A server-side `statement_timeout` remains PostgreSQL error `57014`, not a managed `QueryTimeoutError`.

## Transactions with options

`sql.transaction(fn)` and `sql.transaction(opts, fn)`:

```ts
import { db } from "./db.js";

const { sql } = db;

await sql.transaction({
  isolation: "serializable",
  readOnly: true,
  timeoutMs: 120_000,
  signal: request.signal,
}, async (tx) => {
  return await tx(`SELECT id FROM accounts WHERE owner = $1`, ownerId);
});
```

Base options are `{ isolation?: "read uncommitted" | "read committed" | "repeatable read" | "serializable"; readOnly?: boolean; deferrable?: boolean; timeoutMs?: number; signal?: AbortSignal }`. Profiled clients add the required `settings` object when their profile declares `transactionSettings`. Transaction characteristics are applied via `SET TRANSACTION` immediately after `BEGIN`, followed by transaction-local settings before the callback.

The deadline includes codec bootstrap, connection acquisition, `BEGIN`,
context setup, the callback, outstanding queries and savepoints, and
`COMMIT` or `ROLLBACK`. Expiration disables the scoped executor and cancels
active statements. The driver has one `cancelGraceMs` window to confirm cleanup.

- If `BEGIN` was never sent, a transaction timeout reports `rolled_back`.
  Cancelling a queued request leaves the current connection owner running.
- After `BEGIN`, the same outcome requires a confirmed rollback. An
  unconfirmed `BEGIN`, `COMMIT` or `ROLLBACK` produces `unknown` and
  retires the pool generation. A commit already sent can still take effect.
- If the callback throws and rollback also fails, `ConnectionLostError.cause`
  is an `AggregateError` containing the callback error followed by the cleanup error.

Arbitrary non-database work already running inside the callback cannot be forcibly stopped by JavaScript, so external side effects should observe their own signal or be idempotent.

The transaction-scoped executor is valid only while its callback is active. Capturing `tx` and using it after commit or rollback fails locally without dispatching SQL.

[Documentation index](./README.md)
