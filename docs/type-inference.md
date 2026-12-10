# Type and nullability inference

sqlx-js derives query contracts from PostgreSQL and the query structure. It
does not maintain a second application schema and does not validate result
objects at runtime.

## Validation pipeline

For each unique literal query, `prepare`:

1. sends PostgreSQL `Parse` and `Describe Statement` to obtain parameter OIDs
   and result-column metadata;
2. asks PostgreSQL for a parameter-independent generic plan when the statement
   is accepted by the server-side `PREPARE` surface;
3. loads the referenced table, column, type, enum, domain, and composite
   metadata from PostgreSQL catalogs;
4. parses the SQL AST with `libpg-query` to recover expression provenance,
   join nullability, set-operation branches, and parameter targets;
5. combines the server contract, catalog metadata, SQL analysis, and explicit
   application assertions into TypeScript types.

Planning does not use `ANALYZE` and never executes the query. Statements outside
the server-owned generic-plan surface are recorded as `parse-only`; Parse and
Describe still validate their PostgreSQL contract.

The target server must accept each query before the analyzer parses it with
the PostgreSQL 18 grammar. PostgreSQL 19 support is experimental pending an
upstream [libpg-query](https://github.com/constructive-io/libpg-query-node)
release with PostgreSQL 19 grammar. For PostgreSQL 19 syntax such as
`INSERT ... ON CONFLICT DO SELECT` and window `IGNORE NULLS`, `prepare` reports
an analysis error after the server accepts the statement.

## PostgreSQL type mapping

The OID returned by PostgreSQL is the starting point. Built-in scalar, array,
range, multirange, network, geometric, text-search, JSON, and temporal types
map to their runtime representation. On PostgreSQL 19, `oid8` maps to `bigint`
across its unsigned 64-bit range, and `regdatabase` maps to `string`.
Their array types use the same element representations. With the built-in
codec, update or remove any existing `columnTypes` assertion that describes
`oid8` values as strings. Run a live `prepare` to refresh older cache entries
that inferred these types as `unknown`.

Database-local metadata resolves:

- PostgreSQL enums to exact string-literal unions;
- domains to their base type;
- composites to field-name-ordered object types with nullable attributes;
- arrays to the corresponding element contract;
- supported extension types to their built-in application representation;
- configured `customTypes` and `columnTypes` to
  application-owned declarations.

Configuration assertions and runtime codec requirements are documented in
[Configuration and custom types](./configuration.md).

## Result nullability

A direct result column is non-null only when every relevant layer proves it:

1. the source column has a PostgreSQL `NOT NULL` constraint;
2. its relation is not on the nullable side of an outer join;
3. the surrounding expression cannot introduce `NULL`;
4. every contributing branch of a set operation has the same non-null
   guarantee.

If a guarantee is missing, the result is `T | null`. Conservative nullability
is preferable to a generated type that can be violated at runtime.

### Joins

`LEFT`, `RIGHT`, and `FULL` joins make columns on their nullable sides nullable
regardless of the base table constraint. Inner join predicates can narrow
columns because rows that do not satisfy the predicate are removed.

Aliases, CTEs, derived tables, and supported lateral shapes retain source
provenance. Positional column aliases such as `AS p(before, after)` rename
output slots without changing their physical source or nullability, including
duplicate names from `OLD.*` and `NEW.*`. Schema-qualified relation identities
keep equally named tables separate during joins and predicate narrowing.
Ambiguous multi-relation stars and recursive self-references can
lose enough provenance to require an explicit projection or assertion; see
[Limitations and non-goals](./limitations.md).

### Expressions

Expression nullability follows PostgreSQL semantics. Common examples include:

- `COUNT(*)` and `EXISTS (...)` are non-null;
- `COALESCE(value, non_null_fallback)` is non-null;
- `CASE` is non-null only when every result branch, including `ELSE`, is
  non-null;
- strict functions preserve nullable inputs unless SQL structure narrows them;
- array constructors and supported aggregates track both value and element
  nullability;
- null tests, Boolean tests, `IS DISTINCT FROM`, and
  `IS NOT DISTINCT FROM` are non-null;
- ordinary PostgreSQL operator results are nullable unless an exact result
  assertion says otherwise. Operators are overloadable catalog functions and
  PostgreSQL does not expose a `RETURNS NOT NULL` contract, so non-null operands
  alone cannot prove a non-null result. This includes arithmetic, comparisons,
  and JSON operators such as `->>`.

When an expression cannot be analysed precisely, sqlx-js keeps the PostgreSQL
type and degrades nullability conservatively rather than guessing.

### WHERE and JOIN narrowing

Predicates can prove a result column non-null:

- `col IS NOT NULL`;
- equality and inequality predicates that cannot be true for SQL `NULL`;
- `IN`, `LIKE`, and `BETWEEN`;
- equality chains that transfer a non-null guarantee.

For boolean composition, `AND` combines guarantees from either side while `OR`
retains only guarantees present in every branch. This prevents one optional
branch from incorrectly narrowing the complete result.

### Set operations

`UNION`, `INTERSECT`, and `EXCEPT` align columns by position. A result field is
non-null only when every branch that can contribute that field is non-null.
Compatible configured application types are preserved across direct and
CTE-backed branches only when every contributing source has the same
declaration and its PostgreSQL type is compatible with the described result
type. PostgreSQL can promote that type even for `EXCEPT`, where only the left
branch supplies values: an `int4` column compared with an `int8` column produces
`bigint` results and does not retain an assertion for the `int4` source.
Array-element assertions follow the same compatibility rule.

### DML RETURNING

Starting with PostgreSQL 18, `INSERT`, `UPDATE`, and `DELETE` can return both row
versions, including aliases declared by `RETURNING WITH`:

```sql
INSERT INTO returning_probe (id, value) VALUES ($1, $2)
ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value
RETURNING WITH (OLD AS previous, NEW AS stored)
  previous.id AS previous_id, stored.id AS stored_id;
```

For a primary-key `id`, `previous_id` is `number | null` and `stored_id` is
`number`. The insert path has no old row; the conflict-update path can return
one. `DELETE` similarly keeps `NEW` columns nullable, even when their source
columns are `NOT NULL`. `UPDATE` retains schema nullability for both versions.
Its pre-update predicates can narrow `OLD`, but cannot prove that updated
`NEW` columns remain non-null.

Default `old`/`new` names and explicit aliases retain column provenance for
`columnTypes`, JSON, and array contracts, including through DML CTEs. Qualified
stars expand each version separately; unqualified `RETURNING *` includes only
the target table. Existing relation aliases can mask the default names.

Upgrading from the PostgreSQL 17 parser requires a fresh live `prepare` and
committing the regenerated artifacts. `prepare --check` rejects the previous
generator revision with regeneration guidance.

### Explicit result assertions

Use a column alias when the application owns a guarantee PostgreSQL metadata
cannot express:

```sql
SELECT id AS "id!" FROM users
SELECT nullable_value AS "nullableValue?" FROM source
```

- `!` forces a non-null result.
- `?` forces a nullable result.

The runtime strips the suffix, so the object keys above are `id` and
`nullableValue`. Assertions should be rare and reviewed with the SQL invariant
that makes them true. They are especially useful for stable database functions
whose `RETURNS TABLE` / `OUT` fields have no PostgreSQL `NOT NULL` metadata.
`queries explain` reports the conservative reason and the alias hint, but
sqlx-js deliberately does not inspect a function body and infer a stronger
contract from implementation details.

## Parameter inference

PostgreSQL's `ParameterDescription` supplies the server-selected parameter
type. sqlx-js then maps each `$N` to its direct SQL use:

- `INSERT` values and `INSERT ... SELECT` targets;
- `UPDATE SET` and row assignments;
- `ON CONFLICT DO UPDATE`;
- data-modifying CTEs;
- value-producing `CASE`, `COALESCE`, `GREATEST`, `LEAST`, and the stored side
  of `NULLIF`;
- `WHERE` and `JOIN` comparisons;
- `IN` list positions.

All compatible targets are aggregated. Conflicting application-owned
declarations fail prepare with the affected columns instead of silently
choosing one.

Column assertions apply only when the stored type and PostgreSQL's described
parameter type have compatible representations: matching types with domains
resolved to their base, the `text`/`varchar`/`char` family, the `json`/`jsonb`
family, or arrays with compatible elements. For example, a JSONB destination
does not turn a `$payload::text::jsonb` input into an object: its parameter
type remains `string`. A direct JSONB input still uses `SqlxJson<T>`.
Incompatible targets retain their SQL nullability constraints but do not
contribute type or array-element assertions.

CTE and derived-relation references do not inherit declarations from an
equally named physical table. When parameter provenance cannot be traced to
a physical column, its type falls back to PostgreSQL's parameter description.

### Parameter nullability

A parameter becomes `T | null` when its SQL semantics or every stored-value
target accepts SQL `NULL`. Examples include:

- `COALESCE($1, ...)`, `NULLIF($1, ...)`, `IS [NOT] NULL`, and
  `IS [NOT] DISTINCT FROM`;
- a value stored into a nullable `INSERT`, `UPDATE`, or conflict-update target;
- value-preserving expressions that lead to nullable stored targets.

An ordinary predicate such as `WHERE col = $1` remains non-null even when
`col` is nullable: `col = NULL` is never true. Use `IS NOT DISTINCT FROM` or an
explicit nullable-filter pattern when passing `null` is intentional.

For a PostgreSQL function call, `pg_proc` does not contain per-input nullability
metadata. All SQL function inputs can receive SQL `NULL`; `proisstrict` only
changes whether PostgreSQL executes the body. Use a `defineQuery` source
contract such as `{ nullableParams: ["operationId"] }` when the application
allows null but the call expression itself does not prove that fact. The generated
`SqlxJsGeneratedFunctions` inventory therefore includes `null` in every input
parameter type, independently of the stricter call-site query contract.
Object-shaped `RETURNS TABLE` / OUT results use canonical field-name order while
the catalog keeps the PostgreSQL parameter order.

Named parameters are rewritten to positional parameters in first-use order.
Repeated names reuse one position. The rewriter understands quoted strings,
comments, identifiers, and dollar-quoted bodies; it does not use a regular
expression.

## Array contracts

PostgreSQL column `NOT NULL` applies to the array value, not its elements.
Consequently, an ordinary `text[] NOT NULL` column is inferred as
`(string | null)[]`.

Elements become non-null only when proven by:

- a SQL constructor or expression whose inputs are all non-null;
- a PostgreSQL element domain declared `NOT NULL`;
- an `arrayElementNullability` assertion for a direct column;
- an exact reusable-query `resultAssertions` contract for an opaque array
  result such as a `RETURNS TABLE` / `OUT` field.

```ts
export const claimDelivery = defineQuery.one(
  "delivery.claim",
  `SELECT capabilities AS "capabilities!" FROM claim_delivery()`,
  { resultAssertions: { capabilities: { elements: "non-null" } } },
);
```

The `!` alias above controls nullability of the array value. The
`resultAssertions` entry independently controls nullability of its elements.
Prepare checks the output name and PostgreSQL array shape against the live
database, then persists the source contract in the cache. It cannot prove the
semantic claim by inspecting function bodies, so the application must keep the
assertion aligned with writes and returned data.

A null-rejecting `WHERE` predicate also narrows named function outputs:

```sql
SELECT ARRAY(
  SELECT u.value
  FROM unnest(ARRAY[1, NULL]::int[]) AS u(value)
  WHERE u.value IS NOT NULL
) AS values;
```

This produces `number[]`; without the filter it produces `(number | null)[]`.
Qualified and unqualified references work when the source is unambiguous.
Unknown function output shapes remain conservative in multi-source scopes;
qualify both the projection and predicate to identify the intended source.
Function outputs do not inherit column assertions from equally named tables.

Array value nullability and element nullability remain separate throughout
CTEs, subqueries, aggregates, and set operations. Declared dimensions are not
treated as fixed TypeScript tuple shapes because PostgreSQL does not enforce
them.

Parameters use explicit `sql.array(...)` wrappers so PostgreSQL arrays cannot
be confused with variadic arguments or JSON arrays. JSON values similarly use
`sql.json(...)`; a PostgreSQL `jsonb[]` composes both wrappers.

## Strict inference

`--strict-inference` promotes degraded analysis and unresolved `unknown` query
types to errors. It is intended for CI and for teams that want every generated
contract to be reviewed before merge.

Some conservative types are sound and do not fail the strict gate. An ordinary
array whose element nullability is not represented by PostgreSQL, for example,
correctly remains `(T | null)[]`.

When strict inference fails, prefer in this order:

1. make the invariant explicit in PostgreSQL;
2. project the relevant columns or simplify an ambiguous query shape;
3. use a configuration mapping for an application-owned representation;
4. use an explicit `!` or `?` alias for result-value nullability, or an exact
   `resultAssertions` contract for array-element nullability, when the database
   cannot expose the guarantee.

## PostgreSQL EXPLAIN results

`EXPLAIN` has an explicit result contract: one non-null `QUERY PLAN` column,
with `SqlxJson<JsonValue>` for `FORMAT JSON` under the default JSON mapping,
or `string` for TEXT, XML, and YAML.
Prepare checks the column name, type OID, and absence of table provenance against
PostgreSQL's Describe response, following the server's
[EXPLAIN result contract](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/commands/explain.c#L237-L269).
It does not infer the schema of the plan document
or the result columns of the explained statement. Input parameters retain the
underlying statement's column mappings, configured types, and nullability rules,
including named parameters and DML write constraints.

```ts
export const explain = defineQuery.one(
  "qualification.explain",
  `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) SELECT 1`,
  { expectedValidation: "parse-only" },
);
```

The source acknowledgment remains required for strict inference because
`EXPLAIN` is outside PostgreSQL's generic SQL `PREPARE` planning surface.
Prepare only parses and describes this query; it never runs its `ANALYZE` or
executes the underlying statement. Runtime execution of `EXPLAIN ANALYZE`
executes the underlying statement, including any writes. JSON, XML, and YAML
return one plan document; TEXT can return multiple rows, so use the many-row
query surface for TEXT.

After upgrading from a generator revision without these inference rules, run
live `sqlx-js prepare --strict-inference` and commit the regenerated artifacts.
Old cache manifests fail with regeneration guidance; `--offline` cannot repair
stale inference. Fresh artifacts support `--check`, `--offline`, and `--verify`
with `--strict-inference` without weakening inference for other utility or
application queries.

## Explain and corpus policy

Use the stable query ID from `sqlx-js queries` to inspect a committed inference
contract without a database:

```bash
sqlx-js queries explain 0123456789abcdef
sqlx-js queries explain 0123456789abcdef --json
```

The explanation includes result provenance and source constraints, every DML
and predicate target for each parameter, the reason for nullable or unknown
output, and the narrowest applicable hint. It reads the versioned prepare
cache, so CI and editors see the same reasoning as code generation.

Inference is extended from production corpus evidence rather than by trying to
model the entire PostgreSQL AST. A new rule should start with a real query that
degrades under strict inference, add the smallest sound analysis case, and
finish with a live PostgreSQL regression. Unsupported shapes remain
conservative.

[Documentation index](./README.md)
