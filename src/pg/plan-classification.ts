import { parse } from "libpg-query";
import type { PlanValidation } from "./wire";

const PLANNABLE_STATEMENTS = new Set([
  "DeleteStmt",
  "InsertStmt",
  "MergeStmt",
  "SelectStmt",
  "UpdateStmt",
]);

const READ_NODES = new Set([
  "SelectStmt", "ResTarget", "A_Const", "ColumnRef", "A_Star", "ParamRef", "TypeCast",
  "RangeVar", "JoinExpr", "RangeSubselect", "RangeFunction", "FuncCall", "SubLink",
  "A_Expr", "BoolExpr", "BooleanTest", "NullTest", "SortBy", "List", "String", "Integer",
]);
const READ_FUNCTIONS = new Set(["pg_sleep", "pg_backend_pid", "current_setting", "generate_series"]);
const READ_OPERATORS = new Set(["=", "<>", "<", ">", "<=", ">=", "+", "-", "*", "/", "%"]);

// Raw parse trees cannot establish the volatility of views, casts or overloaded operators.
function simpleRead(node: any): boolean {
  if (!node || typeof node !== "object") return true;
  if (Array.isArray(node)) return node.every(simpleRead);
  if (node.intoClause || node.lockingClause || node.withClause || node.valuesLists || node.useOp) return false;
  if (node.FuncCall) {
    const names = node.FuncCall.funcname;
    if (names?.length !== 2 || names[0]?.String?.sval !== "pg_catalog"
      || !READ_FUNCTIONS.has(names[1]?.String?.sval)) return false;
  }
  const operator = node.A_Expr?.name ?? node.SubLink?.operName;
  if (operator && (operator.length !== 1 || !READ_OPERATORS.has(operator[0]?.String?.sval))) return false;
  return Object.entries(node).every(([key, value]) =>
    (!/^[A-Z]/.test(key) || READ_NODES.has(key)) && simpleRead(value)
  );
}

export async function classifyStatement(sql: string): Promise<{
  validation: PlanValidation;
  nativeRead: boolean;
} | undefined> {
  try {
    const parsed = await parse(sql);
    if (parsed.stmts?.length !== 1) return undefined;
    const statement = parsed.stmts[0]?.stmt;
    if (!statement || typeof statement !== "object") return undefined;
    const statementType = Object.keys(statement)[0];
    const planned = statementType && PLANNABLE_STATEMENTS.has(statementType)
      && !("SelectStmt" in statement && statement.SelectStmt?.intoClause);
    return {
      validation: planned ? "planned" : "parse-only",
      nativeRead: statementType === "SelectStmt" && simpleRead(statement),
    };
  } catch {
    return undefined;
  }
}
