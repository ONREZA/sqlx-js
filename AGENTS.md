# AGENTS.md

Operational handbook for any agent (human or AI) working on this repository. Read this once before making changes.

## What this project is

`sqlx-js` is a TypeScript library published as `@onreza/sqlx-js` that ports the developer experience of Rust's `sqlx` to TypeScript + PostgreSQL: you write raw SQL, a `prepare` step validates it against a live database and emits typed declarations. The library has both a CLI (`bin/sqlx-js.ts`) and a runtime (`src/index.ts`).

The library is **PostgreSQL-only** and keeps SQL/result validation at prepare time by design — no runtime SQL parsing, no runtime result-schema validation, no ORM layer. Prepare, migrations, and runtime queries share an integrated PostgreSQL wire implementation. The package is ESM-only; the supported baseline is Node ≥ 24, Bun ≥ 1.4, or Deno ≥ 2.9.

## Repository layout

```
.
├── bin/
│   ├── sqlx-js.ts           CLI entry point for all commands and subcommands
│   └── sqlx-js-diagnostics.ts JSON diagnostic adapter for GitHub and editors
├── src/
│   ├── index.ts              Public package entry (sql, migrate, types)
│   ├── runtime.ts            Shared query runtime + callable SQL assembly
│   ├── runtime-files.ts      SQL-file cache + schema-backed identifier whitelist
│   ├── runtime-migrate.ts    Public startup migration wrapper
│   ├── query.ts              Reusable query definitions + public query helper types
│   ├── query-id.ts           Shared prepare/runtime query fingerprint
│   ├── query-audit.ts        Exact reuse, contract-divergence, and ignore audit
│   ├── query-similarity.ts   Advisory normalized PostgreSQL AST clustering
│   ├── sql-function-sources.ts SQL-language function body extraction for similarity
│   ├── migration-core.ts     Lightweight migration apply/lock path shared by runtime + CLI
│   ├── postgres-runtime.ts   Managed PostgreSQL runtime
│   ├── postgres-client-options.ts Profile/startup option ownership
│   ├── postgres-transaction-runtime.ts Transaction/savepoint executor
│   ├── pg/driver.ts          Integrated raw client and connection pool
│   ├── postgres-codecs.ts    Name-based runtime codecs + database-local OID bootstrap
│   ├── artifacts.ts          Generated-artifact comparison for prepare --verify
│   ├── cache.ts              .sqlx-js/<fingerprint>.json reader/writer
│   ├── codegen.ts            Emits sqlx-js-env.d.ts from CacheEntry[]
│   ├── enum-catalog.ts       PostgreSQL enum cache + as-const module generation
│   ├── error-catalog.ts      Static PL/pgSQL exception cache + as-const module generation
│   ├── config.ts             Loads and validates sqlx-js.config.*
│   ├── schema-snapshot.ts    Snapshot introspection + JSON/manifest rendering
│   ├── typed.ts              Public typed overload helpers
│   ├── commands/
│   │   ├── doctor.ts         Runtime/config/DB/RLS/cache/generated-output/tsconfig diagnostics
│   │   ├── prepare.ts        runPrepare + openSession + prepareOnce + validateAll pool
│   │   ├── prepare-diagnostics.ts Prepare diagnostic and execution-intent policy
│   │   ├── prepare-inference.ts Type/nullability resolution and explanations
│   │   ├── migrate.ts        CLI migrateRun + shared applyPending
│   │   ├── schema.ts         snapshot dump/check commands
│   │   ├── init.ts           sqlx-js init scaffolding
│   │   ├── queries.ts        Read-only query inventory + embedded SQL emitter
│   │   ├── query-audit.ts    Exact-reuse and experimental similarity command output
│   │   └── watch.ts          fs.watch loop with debounced re-prepare
│   ├── scan/
│   │   ├── scanner.ts        TypeScript AST walk for sql() call sites
│   │   ├── scopes.ts         Lexical bindings, hoisting, and lazy constant ownership
│   │   └── client-bindings.ts Local createSqlClient binding resolution
│   └── pg/
│       ├── wire.ts           Raw PG wire protocol client (SCRAM-SHA-256)
│       ├── wire-messages.ts  PostgreSQL server-message framing and decoding
│       ├── oids.ts           Built-in OID → TS type table
│       ├── schema.ts         query-time pg_class / pg_attribute / pg_type / pg_enum loaders
│       ├── extensions.ts     Built-in extension type registry
│       ├── analyze.ts        libpg-query-based nullability inference
│       ├── analyze-types.ts  Shared analysis scope and column provenance contracts
│       ├── analyze-columns.ts Shared column resolution, alias remapping, and star expansion
│       ├── relation-alias.ts  PostgreSQL relation namespace and positional alias identities
│       ├── returning.ts      PostgreSQL 18 DML row-version aliases and RETURNING scope
│       ├── narrow.ts         WHERE-clause non-null narrowing
│       └── param-map.ts      Maps $N → DML targets and predicate references
├── tests/                    Bun-test unit + integration tests
├── example/                  End-to-end fixture project used by CI integration
├── skills/                   Installable Agent Skills for sqlx-js workflows
├── .github/workflows/        CI + npm publish
├── README.md                 User-facing documentation
├── ROADMAP.md                Future work, ordered by ROI
└── package.json
```

## Architectural overview

A `prepare` run executes the following pipeline:

1. **Scan** (`src/scan/scanner.ts`) — TypeScript AST walk over files selected by the root `tsconfig.json` and its project references, with optional `scan.include` / `scan.exclude` overrides. Finds reusable `defineQuery` definitions, direct bindings returned by imported `createSqlClient(...)`, one direct local-module hop to an exported client, compatible SQL executors from configured `scan.modules`, and the same SQL surface inside recognized transaction callbacks. Lexical binding resolution preserves local shadows and hoisting, including closures over later constant clients or `sql.with(...)` bindings. Configured connection profiles are propagated from direct client bindings or explicit `defineQuery.for(...)` declarations. Profiles with `transactionSettings` reject root query sites during scanning. Refuses non-literal query/file/profile arguments.
2. **Describe** (`src/pg/wire.ts`) — for each unique query, sends `Parse` + `Describe Statement` + `Sync` to PostgreSQL. Returns parameter OIDs and distinguishes `RowDescription` from `NoData`, including valid zero-column result sets; row fields carry column name, type OID, source table OID, and source column attno.
3. **Plan** (`src/pg/wire.ts`) — after Describe establishes the server-side parameter contract, statements accepted by PostgreSQL's SQL `PREPARE` surface are prepared on the same session and run through `EXPLAIN EXECUTE` under `plan_cache_mode = force_generic_plan`. Profiled queries use a dedicated session with `SET ROLE` applied before Describe/Plan, so PostgreSQL validates the role's planning-time privileges. This invokes a parameter-independent PostgreSQL plan without `ANALYZE` or query execution. Statements outside that server-owned surface are persisted and reported as `parse-only`.
4. **Schema introspection** (`src/pg/schema.ts`) — batch-loads `pg_class`, `pg_attribute`, `pg_type`, `pg_enum` for everything touched by the queries. Cached per-session.
5. **AST analysis** (`src/pg/analyze.ts`) — parses each query via `libpg-query`, builds a scope of aliases with their join-nullability, walks each target to determine per-column nullability and direct source provenance, and combines branch contracts for `UNION` / `INTERSECT` / `EXCEPT`. Calls into `src/pg/narrow.ts` for WHERE-clause forced-non-null tracking.
6. **Param mapping** (`src/pg/param-map.ts`) — maps `$N` to every direct `(table, column)` target across top-level statements and data-modifying CTEs for supported INSERT VALUES / INSERT SELECT, set-operation inputs, ON CONFLICT UPDATE, UPDATE SET (including row assignments), value-producing CASE/COALESCE/GREATEST/LEAST branches and the stored side of NULLIF, WHERE/JOIN equality, and IN-list positions. DML targets provide type provenance while strict predicate references still constrain nullability; compatible application-owned declarations are aggregated and conflicting declarations fail prepare.
7. **Type resolution** — combines OID, custom enum/array info, schema's unified `columnTypes` assertions, exact-query `resultAssertions`, and analysis output into the final TS type strings for every column and parameter.
8. **Persistence** — after every query validates successfully, stages the complete cache snapshot and external generated outputs before changing live artifacts. A cache-scoped single-writer lock fences live prepare, offline regeneration, and snapshot writes that share `.sqlx-js/`. External declarations, enum/error modules, and configured embedded SQL modules publish first; cache-directory replacement publishes the version/config manifest as the commit marker, with synchronous rollback on publication failure. Pruning inventories cache filenames without parsing obsolete entries, so an incompatible orphan cannot block live regeneration. The snapshot contains inference explanations, function/enum/error catalogs, runtime descriptors, and query entries; `sqlx-js-env.d.ts` exports a project-scoped `SqlxJsGeneratedRegistry` and profile registry helper, while optional root-relative `as const` modules expose schema-scoped PostgreSQL enums, statically identifiable PL/pgSQL exception identities, or embedded SQL files. Function entries preserve PostgreSQL security/planner metadata and produce non-blocking contract warnings from both live and cached artifacts. Profiled cache keys bind the SQL fingerprint to the profile name. Prepare also validates execution intent: one/optional require a result set, plain SQL without one warns or fails in strict mode, and execute with returned rows warns.

`prepare --check` skips steps 2–7 and read-only verifies cache/generator versions, the type-affecting config hash, every scanned fingerprint, function/enum/error caches, and generated files. `prepare --offline` deliberately regenerates declarations and configured enum/error/embedded-SQL modules from committed cache. `prepare --verify` performs a fresh live prepare in a temporary directory and compares all generated artifacts without modifying the worktree.

`prepare --watch` keeps the `PgClient` + `SchemaCache` warm and re-runs steps 1–8 on every debounced filesystem event.

The runtime (`src/index.ts` + `src/runtime.ts` + `src/runtime-files.ts` + `src/runtime-migrate.ts` + `src/postgres-runtime.ts` + `src/postgres-transaction-runtime.ts` + `src/pg/driver.ts`) executes unnamed extended-protocol queries through an integrated lazy pool and managed pool generations. Every connection is strictly serial; automatic pipelining and named prepared-statement caches are permanent non-goals. Generated registries require an explicitly imported runtime descriptor or `execution: "adaptive"`; runtime filesystem discovery is a permanent non-goal. End-to-end operation deadlines begin before codec bootstrap; a dispatched timeout poisons the current generation, rejects every active operation from it, and single-flight replaces the pool without replaying SQL. Before the first application query, `src/postgres-codecs.ts` discovers database-local enum/domain/composite/extension OIDs once per generation and installs scalar/array codecs shared by every connection. Profiled clients carry the exact generated profile registry and send its PostgreSQL role as a startup parameter on every pool connection and replacement generation. Profiles can also declare required `transactionSettings`; generated transaction options require their exact string keys, and the runtime validates then applies them through parameterized transaction-local `set_config(..., true)` after `BEGIN`/`SET TRANSACTION` and before the callback. Contextual profiles reject root/`unsafe` execution before dispatch, so their SQL runs only through the transaction boundary. Generated registries carry explicit `customTypes` into required name-based `typeCodecs` or typed numeric driver `types` for `createSqlClient<SqlxJsGeneratedRegistry>()`; raw `createClient<SqlxJsGeneratedRegistry>()` accepts only explicit numeric `types` and has no managed recovery guarantees. Domain-specific overrides are intentionally rejected because PostgreSQL exposes their base OID in result metadata; domains inherit their base codec instead. Strict query typing comes from an overload keyed on the explicitly bound project or connection-profile registry. `defineQuery` keeps a SQL literal/cardinality contract reusable across the root and transaction `SqlExecutor` surfaces; `mapParams` can bind a narrower application input to the generated wire contract before execution. Optional enum modules are plain application constants generated at prepare time; exact include/exclude filters select exports, schema-qualified aliases resolve collisions, and the dynamic registry is emitted only when explicitly enabled. Optional error modules are static SQLSTATE/message identities matched by `isPgError`; neither artifact adds runtime database introspection or validation. Runtime observers receive the same stable query ID used by prepare/cache. Typed savepoints recover ordinary PostgreSQL failures on the owned transaction connection; timeout, abort, and connection loss remain terminal. Transaction deadlines cover context setup through `COMMIT`/`ROLLBACK`; unconfirmed cleanup recycles the generation.

RLS policy DDL remains owned by migrations, `schema.sql`, or pgschema. `doctor` only audits the effective profile roles and accessible RLS-enabled tables for superuser/`BYPASSRLS`, direct or inherited table-owner privileges without `FORCE ROW LEVEL SECURITY`, and granted commands without an inherited applicable permissive policy; it never claims to prove arbitrary `USING`/`WITH CHECK` expressions.

## Common development tasks

### Prerequisites

- Node ≥ 24 for the published CLI and default runtime. Bun ≥ 1.4 is required
  for the test suite (`bun test --timeout 120000`) and can run the package through npm tooling.
  CI smoke-tests the integrated runtime through Node, Bun, and Deno.
- A reachable PostgreSQL 16+
- `DATABASE_URL` exported in your shell

### Running tests

```bash
bun test --timeout 120000 # unit + integration tests
bun run test:example   # type-check the example fixture
bun run test:corpus     # production-query inference gate
bun run test:runtime-boundary # build + production import allowlist
bun run test:skills     # Agent Skills structure and metadata
bun run test:node-package     # packed Node/Bun runtime + Node CLI smoke; requires DATABASE_URL
bun run test:deno-package     # built Deno runtime smoke; requires DATABASE_URL
```

The integration suite (`tests/prepare.integration.test.ts`) spins up an
isolated PostgreSQL container via `@testcontainers/postgresql` using the
`pgvector/pgvector:pg17` image (so `vector`, `hstore`, `citext`, `ltree`
are available out of the box). It auto-skips when Docker is unreachable.
Override the image with `SQLX_JS_PG_IMAGE` if needed.

The example fixture in `example/` is a separate end-to-end harness:

```bash
bun bin/sqlx-js.ts migrate run --root example
bun bin/sqlx-js.ts prepare    --root example
bun run test:example
bun run build
```

This is what CI runs.

### Adding a new built-in OID

Edit `src/pg/oids.ts`. Add to `SCALAR` (single types) or `ARRAY` (where the value is the inner type's OID). Cover it with a test in `tests/oids.test.ts`.

### Adding a new expression nullability rule

`src/pg/analyze.ts` → `expressionNullable`. Cases live on `val.<NodeType>` where `NodeType` follows libpg-query's PostgreSQL AST shape (`A_Const`, `FuncCall`, `CoalesceExpr`, `CaseExpr`, etc.). Run `bun -e 'console.log(JSON.stringify((await (await import("libpg-query")).parse("SELECT ...")).stmts[0].stmt.SelectStmt.targetList[0].ResTarget.val, null, 2))'` to dump shapes for unfamiliar nodes.

### Adding a new narrowing predicate

`src/pg/narrow.ts` → the `walk` function. The walker returns a `Set<string>` of collision-free qualified column keys, encoded by `columnKey`. Preserve schema identity and quoted identifiers. Honor AND/OR semantics: union for AND, intersection for OR.

### Adding a new param-mapping case

`src/pg/param-map.ts`. `walkStatement` recursively dispatches top-level and CTE statements to `walkInsert`, `walkUpdate`, `walkDelete`, or `walkSelect`; expression traversal flows through `walkExpr`. New column/parameter equality-like patterns should reuse `tryBind(...)` or `bindParam(...)` so every target is retained and DML nullability precedence stays intact.

### Working on the wire protocol

`src/pg/wire.ts` is a from-scratch implementation. Encoding/decoding is straightforward — the only subtle area is SCRAM-SHA-256 authentication, which requires PBKDF2 + HMAC + XOR steps in a fixed order. Don't tweak it unless you have a regression test that hits the auth path against PG 16+.

### Working with RLS context

Declare unique lower-case custom setting names such as `app.tenant_id` on the database profile and require their complete values at the transaction boundary. Apply transaction characteristics before context because PostgreSQL requires `SET TRANSACTION` before ordinary statements. Keep context parameterized and transaction-local; never install tenant/user state with session-level `SET` on a pooled connection. Policies that cast a custom setting should use `NULLIF(current_setting('app.key', true), '')` so a reset setting fails closed instead of raising a cast error.

Keep schema ownership and runtime roles separate. RLS-aware query typing and diagnostics belong here; policy generation, automatic tenant predicates, SQL rewriting, and application authorization models do not.

### Releasing a version

Releases are automated. The flow:

1. **Commit using conventional-commits** (`feat:`, `fix:`, `chore:`, `docs:`, etc.). `lefthook` enforces this locally via `cog verify` on every commit.
2. **Push to `main`.** After CI passes, `release.yml` reads conventional commits since the last release and opens (or updates) a release PR titled `chore(main): release X.Y.Z`. The PR contains the `package.json` version bump and the generated `CHANGELOG.md` entry.
3. **Review and merge the release PR.** release-please tags the merge commit `vX.Y.Z`.
4. **The same `release.yml` run triggers the publish job**, which type-checks, tests, builds JS + declarations into `dist/`, smoke-tests package entrypoints, verifies version parity, and publishes to npm with provenance through Trusted Publishing.

Version bumps follow **Rust-crate-style** pre-1.0 semver. While `version < 1.0.0`:

| Commit type                 | Version impact         |
|-----------------------------|------------------------|
| `feat:`                     | minor (`0.x.y` → `0.(x+1).0`) |
| `fix:`                      | patch (`0.x.y` → `0.x.(y+1)`) |
| `feat!:` / `BREAKING CHANGE:` | minor (**not** major) |

Major (`1.0.0`) is never reached implicitly. To cut a `1.0.0`, add an explicit `Release-As: 1.0.0` trailer to a commit body:

```
feat: stabilize public API

Release-As: 1.0.0
```

The same trailer works at any version to pin a release manually. `release-please-config.json` sets `bump-minor-pre-major: true` and `bump-patch-for-minor-pre-major: false` to encode this policy.

### Local git hooks

`lefthook` is installed as a dev-dependency and wires hooks via the `prepare` lifecycle script on `bun install`. The configuration lives in `lefthook.yml`:

- `pre-commit` → `bun run test:typecheck` (parallel, glob-filtered to `*.ts`/`*.tsx`).
- `pre-push` → `bun test tests --timeout 120000`.
- `commit-msg` → `cog verify` for conventional-commit compliance.

The `commit-msg` hook degrades gracefully if `cog` isn't installed (prints a hint, allows the commit). To enforce locally, install cocogitto:

```bash
cargo install cocogitto    # or: brew install cocogitto
```

Skipping hooks for a single commit: `LEFTHOOK=0 git commit ...`. Don't make a habit of it.

## Conventions

- **No comments** unless they explain a non-obvious "why". Code should be self-explanatory.
- **No emojis** in source files, commits, or docs.
- **Runtime dependencies are intentional and small.** `libpg-query` powers analysis; the PostgreSQL runtime is integrated. Keep any new dependency out unless it is directly required.
- **Backward compatibility**: cache artifacts are committed by users. Pre-1.0 changes must bump the cache/generator revision and fail with actionable regeneration guidance; after 1.0 they require a major version or graceful migration.
- **TypeScript strict mode**. No `any` in public API. Internal helpers can use `any` only when walking the libpg-query AST, which is genuinely loose-typed.
- **English everywhere** — source, docs, tests, commit messages.

## Hard module-boundary rules

1. Split a file, module, or component when it owns more than two or three
   unrelated domains. Responsibility count is the deciding signal, not line
   count.
2. Do not let one domain grow indefinitely in one file:
   - up to roughly 800 lines is normal;
   - at 800–1200 lines, every change must look for a natural extraction
     boundary;
   - at 1200–1500 lines, keeping the module whole requires a clear reason;
   - above 1500 lines, a split is mandatory unless there is a documented
     exception.

An exception is valid only when splitting would damage the API, navigation, or
readability more than it helps. Record the exception next to the module with a
short `why` comment or in a concrete refactor issue/task.

## Things to be careful about

- PostgreSQL `int8` decodes to native `bigint` so generated types and runtime values agree. Don't change it without re-checking every `bigint` site.
- The codegen writes literal SQL strings as keys in `SqlxJsGeneratedQueries`. Whitespace in the source must match exactly when the query is rewritten — the runtime sees the user's literal, then the generated registry is looked up by that literal. The fingerprint normalization is only for cache deduplication, not type lookup.
- JSON and PostgreSQL arrays are explicit parameter representations. Generated parameter types require `sql.json(...)` and `sql.array(...)`; do not reintroduce runtime array guessing.
- Named `$name` parameters are rewritten to PostgreSQL `$N` placeholders in first-use order. Repeated names reuse the same position; never rewrite placeholders with a regex because quoted strings, comments, and dollar-quoted bodies must remain unchanged.
- `bun install` runs the `prepare` package lifecycle script. Reserve it for the guarded package build and hook installation; SQL artifact generation belongs in `sqlx:prepare` so installation never requires a database or recursively prepares the project.
- Watch mode depends on recursive `fs.watch` support from the active runtime. It incrementally rescans affected files and reuses unchanged cache fingerprints; config/tsconfig changes must keep forcing a full prepare. Don't use chokidar; it adds dependencies for no real gain here.
- `sql.file(path)` is root-relative. Prepare resolves against `--root`; runtime resolves against `fileRoot` (default: `process.cwd()`). Runtime file contents are immutable-cached by default; `reloadSqlFiles: true` restores development mtime checks. Keep roots aligned in embedded/package layouts.

## Where to start if you're new

Read in this order:

1. `README.md` — what the library does for users.
2. `example/` — a complete working setup. Run `prepare`, look at the generated `sqlx-js-env.d.ts`.
3. `src/index.ts` and `src/runtime.ts` — public API.
4. `src/commands/prepare.ts` — the orchestration that ties everything together.
5. `src/pg/wire.ts` and `src/pg/analyze.ts` — the heaviest pieces.
