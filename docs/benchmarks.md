# Benchmarks

The runtime benchmark is a regression and comparison tool. It is not a promise
that one driver will have the same ranking on every machine or workload.

## Run the benchmark

Install dependencies, ensure Docker is available, and run:

```bash
bun run benchmark:postgres
```

The package script builds the current worktree, starts an isolated
`pgvector/pgvector:pg18` container, verifies every operation before measuring
it, runs the scenarios, prints human-readable samples, emits a final JSON
summary, and removes the container.

Use an existing PostgreSQL instance instead:

```bash
SQLX_JS_BENCHMARK_DATABASE_URL=postgres://user:password@host/database \
  bun run benchmark:postgres
```

The supplied database is used as-is and is not removed.

## Compared clients

Run `bun run benchmark:postgres:bun` for a comparison in the same Bun process.
The scalar and 100-integer scenarios include the managed Bun driver and direct
Bun.SQL. Direct clients use Bun's own codecs and pool. The managed variants
also perform sqlx-js parameter conversion, result decoding and lifecycle
tracking. The mixed and transaction scenarios use wire in sqlx-js, so the
benchmark omits native comparisons for them. Both direct Bun clients use the
extended protocol for the parameterless 100-row query. A separate managed
client checks the actual driver for each selected native operation before
timing starts. Measured clients have no query observer.

| Driver | Contract measured |
| --- | --- |
| `sqlx-js-managed` | Managed pool generations, runtime codec bootstrap, lifecycle, and query execution |
| `sqlx-js-managed-descriptor` | Managed wire with generated parameter metadata |
| `sqlx-js-bun` | Managed Bun.SQL with read descriptors and shared text codecs |
| `bun-sql-unprepared` | Direct Bun.SQL with `prepare: false` |
| `bun-sql-default` | Direct Bun.SQL with its default prepared statements |
| `sqlx-js-raw` | Integrated raw pool and query execution |
| `postgres.js-serial` | Postgres.js with prepared statements disabled and `max_pipeline: 1` |
| `postgres.js-pipelined` | Postgres.js with prepared statements disabled and its default `max_pipeline: 100`; used only for the pipelined scenario |

Prepared statements are disabled in the Postgres.js comparison because
sqlx-js intentionally executes unnamed extended-protocol queries and does not
maintain a named prepared-statement cache. The pipelined scenario is shown
separately because automatic pipelining is also outside the sqlx-js runtime
contract.

## Scenarios

| Scenario | Pool / concurrency | Operation |
| --- | --- | --- |
| `simple-sequential` | 1 / 1 | One scalar parameter and one scalar row |
| `simple-concurrent` | 8 / 8 | The same query across concurrent connections |
| `simple-pipelined` | 8 / 32 | More concurrent operations than connections |
| `rows-100` | 8 / 16 | Decode 100 integer rows |
| `mixed-rows-100` | 8 / 16 | Decode 100 rows containing text, JSON, bytes, arrays, and bigint |
| `transaction-two-selects` | 8 / 16 | Begin, execute two parameterized queries, and commit |

Every measured window reports operations per second and p50, p95, and p99
operation latency. The final JSON contains every sample and the median for each
scenario and driver.

## Controls

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `SQLX_JS_BENCHMARK_DATABASE_URL` | isolated container | Use an existing PostgreSQL database |
| `SQLX_JS_PG_IMAGE` | `pgvector/pgvector:pg18` | Select the container image |
| `SQLX_JS_BENCHMARK_WARMUP_MS` | `1000` | Warm-up duration per sample |
| `SQLX_JS_BENCHMARK_DURATION_MS` | `3000` | Measurement duration per sample |
| `SQLX_JS_BENCHMARK_ROUNDS` | `3` | Number of alternating-order rounds |
| `SQLX_JS_BENCHMARK_SCENARIO` | all | Run one scenario by exact name |
| `SQLX_JS_BENCHMARK_DRIVER` | all | Run one driver by exact name |
| `SQLX_JS_BENCHMARK_RUNTIME_ENTRY` | current `dist` | Load a detached built sqlx-js entry for exact A/B runs |
| `SQLX_JS_BENCHMARK_RTT_MS` | `0` | Add a local TCP proxy with the delay split across both directions |
| `SQLX_JS_BENCHMARK_DESCRIPTOR_MVP` | `0` | Compare adaptive and known-`int4` one-write paths |

Filters that select no compatible driver and scenario fail before Docker starts.
On Bun, the JSON field `preparedDrivers` lists only measured drivers with
prepared statements enabled.

For example, isolate mixed row decoding:

```bash
SQLX_JS_BENCHMARK_SCENARIO=mixed-rows-100 \
SQLX_JS_BENCHMARK_ROUNDS=5 \
SQLX_JS_BENCHMARK_DURATION_MS=10000 \
  bun run benchmark:postgres
```

The descriptor control uses the public `queryDescriptors` option for the
managed client and the direct known-OID wire method as a raw-driver control.
Both replace the adaptive parameter path only for
`SELECT $1::int4 AS value`, retain live `RowDescription`, and record the
frontend message groups in the result JSON.

## Capture CPU and allocation profiles

The profiling wrapper runs one filtered benchmark under the Node CPU and heap
sampling profilers. It writes a `.cpuprofile`, a `.heapprofile`, and the exact
non-secret run metadata under the ignored `.profiles/` directory:

```bash
SQLX_JS_BENCHMARK_SCENARIO=simple-concurrent \
SQLX_JS_BENCHMARK_DRIVER=sqlx-js-managed \
  bun run benchmark:postgres:profile
```

The default profile uses a 2-second warm-up and one 10-second measurement.
Every ordinary benchmark control still applies. Set
`SQLX_JS_BENCHMARK_PROFILE_DIR` to choose an explicit output directory. Load
the profile files in the Chrome DevTools Performance and Memory panels and
compare matching baseline and candidate runs.

Profiling is implemented entirely by the benchmark wrapper. It adds no
branches, counters, or timers to the published runtime.

## Interpreting results

Record the CPU, operating system, runtime versions, PostgreSQL image or server,
container setup, and all non-default controls with published results. Compare
commits on the same idle machine and keep the database path identical.

Short local runs are useful for detecting large regressions, not for small
percentage claims. Increase warm-up, duration, and round count for a release
comparison. Treat throughput and tail latency together; a higher operation
count does not compensate for unacceptable p99 behavior.

The harness measures a narrow client/runtime path. It does not model
application query complexity, production network latency, TLS, authentication,
lock contention, cache hit rates, data distribution, or failure recovery. Use
the runtime soak and chaos scripts for lifecycle and fault behavior:

```bash
bun run test:runtime-soak
bun run test:runtime-chaos
```

[Runtime performance tuning](./performance-tuning.md) defines the acceptance
gates for retaining benchmark-driven changes.

[Documentation index](./README.md)
