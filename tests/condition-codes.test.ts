import { expect, test } from "bun:test";
import { conditionSqlState } from "../src/pg/condition-codes";

test("resolves PL/pgSQL errors across supported PostgreSQL versions", () => {
  expect(conditionSqlState("no_data_found")).toBe("P0002");
  expect(conditionSqlState("unique_violation")).toBe("23505");
  expect(conditionSqlState("snapshot_too_old")).toBe("72000");
  expect(conditionSqlState("transaction_timeout")).toBe("25P04");
  expect(conditionSqlState("invalid_argument_for_xquery")).toBe("10608");
  expect(conditionSqlState("file_name_too_long")).toBe("58P03");
});

test("RAISE uses the first error code for each duplicate condition name", () => {
  expect(conditionSqlState("null_value_not_allowed")).toBe("22004");
  expect(conditionSqlState("modifying_sql_data_not_permitted")).toBe("2F002");
  expect(conditionSqlState("prohibited_sql_statement_attempted")).toBe("2F003");
  expect(conditionSqlState("reading_sql_data_not_permitted")).toBe("2F004");
  expect(conditionSqlState("string_data_right_truncation")).toBe("22001");
});

test("only recognizes exact error labels, excluding warnings and handler-only names", () => {
  for (const name of ["others", "no_data", "warning", "successful_completion", "NO_DATA_FOUND", "P0002", "constructor"]) {
    expect(conditionSqlState(name)).toBeUndefined();
  }
});
