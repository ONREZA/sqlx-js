import { describe, expect, test } from "bun:test";
import { classifyStatement } from "../src/pg/plan-classification";

describe("plan validation classification", () => {
  test("recognizes PostgreSQL's generic planning surface", async () => {
    const statements = [
      "SELECT 1",
      "VALUES (1)",
      "INSERT INTO items (id) VALUES (1)",
      "UPDATE items SET id = 2",
      "DELETE FROM items",
      "MERGE INTO items USING source ON items.id = source.id WHEN MATCHED THEN DO NOTHING",
    ];
    for (const sql of statements) {
      expect((await classifyStatement(sql))?.validation).toBe("planned");
    }
  });

  test("recognizes utility statements before server planning", async () => {
    const statements = [
      "SET LOCAL session_replication_role = replica",
      "SET LOCAL ROLE application_user",
      "ANALYZE",
      "EXPLAIN (FORMAT JSON) SELECT 1",
      "EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) INSERT INTO items VALUES (1)",
      "CALL refresh_materialized_state()",
      "SELECT 1 INTO TEMPORARY TABLE prepared_output",
    ];
    for (const sql of statements) {
      expect((await classifyStatement(sql))?.validation).toBe("parse-only");
    }
  });

  test("leaves invalid SQL to PostgreSQL diagnostics", async () => {
    expect(await classifyStatement("SELECT FROM")).toBeUndefined();
  });
});

test("native reads accept simple SELECTs and explicitly qualified built-ins", async () => {
  for (const sql of [
    "SELECT 1",
    "SELECT a.id FROM app.accounts a WHERE a.id = $1::bigint",
    "SELECT pg_catalog.pg_sleep($1), pg_catalog.pg_backend_pid(), pg_catalog.current_setting('TimeZone')",
    "SELECT n FROM pg_catalog.generate_series(1, 10) AS t(n)",
  ]) {
    expect((await classifyStatement(sql))?.nativeRead, sql).toBe(true);
  }
});

test("native reads exclude nested effects and unrecognized calls", async () => {
  for (const sql of [
    "DELETE FROM t RETURNING *",
    "WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d",
    "SELECT * INTO TEMP TABLE out FROM t",
    "SELECT * FROM t FOR SHARE",
    "SELECT * FROM (SELECT * FROM t FOR UPDATE) AS s",
    "SELECT 1 UNION ALL SELECT nextval('seq')",
    "SELECT * FROM t WHERE id = (SELECT mutate())",
    "SELECT pg_sleep(0)",
    "SELECT public.pg_sleep(0)",
    "SELECT pg_catalog.pg_sleep(mutate())",
    "SELECT pg_catalog.set_config('app.key', 'x', false)",
    "SELECT * FROM pg_catalog.generate_series(1, mutate())",
    "SELECT 1 OPERATOR(public.+) 2",
    "SELECT 1; DELETE FROM t",
  ]) {
    expect((await classifyStatement(sql))?.nativeRead, sql).not.toBe(true);
  }
});
