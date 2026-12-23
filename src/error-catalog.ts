import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SqlxJsConfig } from "./config";
import { loadRoutineErrorSources, type PgRoutineErrorSourceRow } from "./pg/catalog";
import { conditionSqlState } from "./pg/condition-codes";
import { exceptionStatements, word, type Token } from "./pg/raise-statements";
import type { PgClient } from "./pg/wire";

export type RoutineErrorSource = PgRoutineErrorSourceRow;

export type ErrorCatalogEntry = {
  code: string;
  message: string;
  routines: string[];
};

export type ErrorCatalogCoverage = {
  routinesWithRaises: number;
  raiseExceptions: number;
  extractedOccurrences: number;
  skipped: number;
};

export type ErrorCatalogSkipReason =
  | "dynamic-sqlstate"
  | "dynamic-message"
  | "non-symbolic-message"
  | "unsupported-form";

export type RaiseLocation = {
  routine: string;
  statement: number;
};

type SkipDetails =
  | { reason: ErrorCatalogSkipReason; subtype?: undefined }
  | { reason: "unsupported-form"; subtype: "named-condition"; condition: string; sqlState: string }
  | { reason: "unsupported-form"; subtype: "code-only"; sqlState: string };

export type ErrorCatalogSkip = RaiseLocation & SkipDetails;

export type ErrorCatalogReport = {
  coverage: ErrorCatalogCoverage;
  rethrows?: RaiseLocation[];
};

export type ErrorCatalog = {
  coverage: ErrorCatalogCoverage;
  errors: ErrorCatalogEntry[];
  skips: ErrorCatalogSkip[];
} & (
  | { version: 2; rethrows?: never }
  | { version: 3; rethrows: RaiseLocation[] }
);

export function errorCatalogReport(catalog: ErrorCatalog): ErrorCatalogReport {
  return { coverage: catalog.coverage, rethrows: catalog.rethrows };
}

export type ErrorCatalogConflict = {
  message: string;
  variants: Array<{ code: string; routines: string[] }>;
};

export class ErrorCatalogConflictError extends Error {
  constructor(public readonly conflicts: ErrorCatalogConflict[]) {
    const count = conflicts.length;
    super(
      `sqlx-js: errorCatalog found ${count} symbolic message conflict${count === 1 ? "" : "s"}:\n`
      + conflicts.map((conflict) => {
        const variants = conflict.variants.map((variant) =>
          `SQLSTATE ${variant.code} in ${variant.routines.join(", ")}`
        ).join("; ");
        return `  ${JSON.stringify(conflict.message)}: ${variants}`;
      }).join("\n"),
    );
    this.name = "ErrorCatalogConflictError";
  }
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERROR_MESSAGE = /^[A-Z][A-Z0-9_]*$/;

export function errorCatalogOutputPath(
  root: string,
  config: SqlxJsConfig,
  override?: string,
): string | undefined {
  if (!config.errorCatalog) return undefined;
  return override ?? resolve(root, config.errorCatalog.output);
}

export function errorCatalogCachePath(cacheDir: string): string {
  return join(cacheDir, "errors", "errors.json");
}

export function errorCatalogCacheExists(cacheDir: string): boolean {
  return existsSync(errorCatalogCachePath(cacheDir));
}

export function readErrorCatalogCache(cacheDir: string): ErrorCatalog {
  const path = errorCatalogCachePath(cacheDir);
  const directory = dirname(path);
  if (
    (existsSync(directory) && lstatSync(directory).isSymbolicLink())
    || (existsSync(path) && lstatSync(path).isSymbolicLink())
  ) {
    throw new Error(`sqlx-js: error catalog cache must not be a symbolic link: ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`sqlx-js: error catalog cache is malformed: ${path}: ${(error as Error).message}`);
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`sqlx-js: error catalog cache is malformed: ${path}`);
  }
  const { version } = raw as { version?: unknown };
  if (version !== 2 && version !== 3) {
    throw new Error(`sqlx-js: error catalog cache is stale: ${path}. Run \`sqlx-js prepare\`.`);
  }
  assertCatalog(raw, `sqlx-js: error catalog cache is malformed: ${path}`);
  return raw;
}

export function writeErrorCatalogCache(cacheDir: string, catalog: ErrorCatalog): void {
  const path = errorCatalogCachePath(cacheDir);
  const stable = stableCatalog(catalog);
  assertCatalog(stable, "sqlx-js: cannot write error catalog cache");
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, JSON.stringify(stable, null, 2) + "\n");
}

export function removeErrorCatalogCache(cacheDir: string): void {
  const path = errorCatalogCachePath(cacheDir);
  if (existsSync(path)) unlinkSync(path);
}

export async function introspectErrorCatalog(
  client: PgClient,
  schemas: readonly string[],
): Promise<ErrorCatalog> {
  return extractErrorCatalog(await loadRoutineErrorSources(client, schemas));
}

export function extractErrorCatalog(routines: readonly RoutineErrorSource[]): ErrorCatalog {
  const byMessage = new Map<string, Map<string, Set<string>>>();
  const skips: ErrorCatalogSkip[] = [];
  const rethrows: RaiseLocation[] = [];
  let routinesWithRaises = 0;
  let raiseExceptions = 0;
  let extractedOccurrences = 0;
  for (const routine of routines) {
    let counted = false;
    for (const [index, statement] of exceptionStatements(routine.source, routine.standardStrings).entries()) {
      const location = { routine: routine.signature, statement: index + 1 };
      if (statement.valid && statement.tokens.length === 1) {
        rethrows.push(location);
        continue;
      }
      if (!counted) routinesWithRaises++;
      counted = true;
      raiseExceptions++;
      const extracted = statement.valid ? extractIdentity(statement.tokens) : { reason: "unsupported-form" as const };
      if (!("identity" in extracted)) {
        skips.push({ ...location, ...extracted });
        continue;
      }
      const { identity } = extracted;
      extractedOccurrences++;
      const variants = byMessage.get(identity.message) ?? new Map<string, Set<string>>();
      const origins = variants.get(identity.code) ?? new Set<string>();
      origins.add(routine.signature);
      variants.set(identity.code, origins);
      byMessage.set(identity.message, variants);
    }
  }
  const conflicts = [...byMessage.entries()]
    .filter(([, variants]) => variants.size > 1)
    .map(([message, variants]) => ({
      message,
      variants: [...variants.entries()]
        .map(([code, origins]) => ({ code, routines: [...origins].sort(compareText) }))
        .sort((a, b) => compareText(a.code, b.code)),
    }))
    .sort((a, b) => compareText(a.message, b.message));
  if (conflicts.length > 0) throw new ErrorCatalogConflictError(conflicts);
  const errors = [...byMessage.entries()].map(([message, variants]) => {
    const [code, origins] = variants.entries().next().value!;
    return { code, message, routines: [...origins] };
  });
  return stableCatalog({
    version: 3,
    errors,
    coverage: {
      routinesWithRaises,
      raiseExceptions,
      extractedOccurrences,
      skipped: raiseExceptions - extractedOccurrences,
    },
    skips,
    rethrows,
  });
}

export function renderErrorCatalog(catalog: ErrorCatalog): string {
  assertCatalog(catalog, "sqlx-js: error catalog is malformed");
  const lines = [
    "// AUTO-GENERATED by sqlx-js. Do not edit.",
    "// Run `sqlx-js prepare` to regenerate.",
    "",
    "export const DbErrors = {",
  ];
  for (const error of catalog.errors.toSorted((a, b) => compareText(a.message, b.message))) {
    lines.push(
      `  ${error.message}: { code: ${JSON.stringify(error.code)}, message: ${JSON.stringify(error.message)} },`,
    );
  }
  lines.push("} as const;");
  lines.push("");
  lines.push("export type DbErrorName = keyof typeof DbErrors;");
  lines.push("");
  lines.push("export type DbError = (typeof DbErrors)[DbErrorName];");
  lines.push("");
  if (catalog.version === 3) {
    const states = new Map<string, string>();
    for (const skip of catalog.skips) {
      if (!skip.subtype) continue;
      const key = skip.subtype === "named-condition" ? skip.condition : skip.sqlState;
      states.set(key, skip.sqlState);
    }
    lines.push("export const DbSqlStates = {");
    for (const [key, state] of [...states].sort(([a], [b]) => compareText(a, b))) {
      lines.push(`  ${JSON.stringify(key)}: ${JSON.stringify(state)},`);
    }
    lines.push("} as const;", "", "export type DbSqlState = (typeof DbSqlStates)[keyof typeof DbSqlStates];", "");
  }
  return lines.join("\n");
}

export function errorCatalogCoverageMessage(catalog: ErrorCatalog): string | undefined {
  const { raiseExceptions, skipped } = catalog.coverage;
  if (skipped === 0) return undefined;
  const counts = new Map<string, number>();
  for (const skip of catalog.skips) {
    const key = skip.subtype ?? skip.reason;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const groups = ["unsupported-form", "named-condition", "code-only", "dynamic-sqlstate", "dynamic-message", "non-symbolic-message"]
    .filter((key) => counts.has(key))
    .map((key) => `${key}: ${counts.get(key)}`);
  const suffix = catalog.version === 2
    ? "; run `sqlx-js prepare` to refresh legacy RAISE details"
    : catalog.rethrows.length ? `; rethrows: ${catalog.rethrows.length}` : "";
  return `errorCatalog skipped ${skipped} of ${raiseExceptions} exception-level RAISE statement${raiseExceptions === 1 ? "" : "s"}`
    + ` (${groups.join(", ")})${suffix}`;
}

export function errorCatalogSkipMessage(skip: ErrorCatalogSkip): string {
  const prefix = `RAISE #${skip.statement} skipped: `;
  if (skip.subtype === "named-condition") return `${prefix}named condition ${skip.condition} (SQLSTATE ${skip.sqlState})`;
  if (skip.subtype === "code-only") return `${prefix}SQLSTATE ${skip.sqlState} without an explicit MESSAGE`;
  const reason = {
    "dynamic-sqlstate": "SQLSTATE is dynamic or not a plain literal",
    "dynamic-message": "MESSAGE is dynamic or formatted",
    "non-symbolic-message": "MESSAGE is not a symbolic [A-Z][A-Z0-9_]* identity",
    "unsupported-form": "RAISE form is ambiguous or unsupported",
  }[skip.reason];
  return prefix + reason;
}

export function writeErrorCatalogModule(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeAtomic(path, content);
}

function validSqlState(code: string): boolean {
  return SQLSTATE.test(code) && code !== "00000";
}

function namedCondition(condition: string): SkipDetails {
  const sqlState = conditionSqlState(condition);
  return sqlState
    ? { reason: "unsupported-form", subtype: "named-condition", condition, sqlState }
    : { reason: "unsupported-form" };
}

function extractIdentity(tokens: readonly Token[]):
  | { identity: { code: string; message: string } }
  | SkipDetails {
  let cursor = 1;
  if (word(tokens[cursor], "EXCEPTION")) cursor++;
  const first = tokens[cursor];
  if (!first) return { reason: "unsupported-form" };
  if (tokens.length === cursor + 1 && !word(first, "SQLSTATE") && !word(first, "USING")) {
    if (first.kind === "word" && /^[A-Za-z_][A-Za-z_0-9]*$/.test(first.text)) {
      return namedCondition(first.text.toLowerCase());
    }
    if (first.kind === "identifier" && first.text.endsWith('"')) return namedCondition(first.text.slice(1, -1));
  }
  if (!(first.kind === "string" || word(first, "SQLSTATE") || word(first, "USING"))) {
    return { reason: "unsupported-form" };
  }
  const usingIndex = findTopLevelWord(tokens, "USING", cursor);
  const options = new Map<string, Token[]>();
  if (usingIndex !== -1) {
    for (const segment of splitTopLevel(tokens.slice(usingIndex + 1), ",")) {
      const [name, assignment] = segment;
      if (name?.kind !== "word" || assignment?.kind !== "symbol"
        || (assignment.text !== "=" && assignment.text !== ":=") || segment.length < 3) {
        return { reason: "unsupported-form" };
      }
      const key = name.text.toUpperCase();
      if (options.has(key)) return { reason: "unsupported-form" };
      options.set(key, segment.slice(2));
    }
  }

  const statePrefix = word(first, "SQLSTATE");
  if ((first.kind === "string" && options.has("MESSAGE")) || (statePrefix && options.has("ERRCODE"))) {
    return { reason: "unsupported-form" };
  }

  const head = tokens.slice(cursor, usingIndex === -1 ? tokens.length : usingIndex);
  const state = statePrefix ? head.slice(1) : options.get("ERRCODE");
  const code = state ? plainLiteral(state) : "P0001";
  if (!code) return { reason: "dynamic-sqlstate" };
  const onlyErrcode = word(first, "USING") && options.size === 1 && state !== undefined;
  if (onlyErrcode || (statePrefix && options.size === 0)) {
    if (onlyErrcode && !SQLSTATE.test(code)) return namedCondition(code);
    if (!validSqlState(code)) return { reason: "unsupported-form" };
    return { reason: "unsupported-form", subtype: "code-only", sqlState: code };
  }

  const messageTokens = first.kind === "string" ? head : options.get("MESSAGE");
  if (!messageTokens) return { reason: "unsupported-form" };
  const message = plainLiteral(messageTokens);
  if (message === undefined) return { reason: "dynamic-message" };
  if (!validSqlState(code)) return { reason: "unsupported-form" };
  if (!ERROR_MESSAGE.test(message)) return { reason: "non-symbolic-message" };
  return { identity: { code, message } };
}

function plainLiteral(tokens: readonly Token[]): string | undefined {
  return tokens.length === 1 && tokens[0]?.kind === "string" ? tokens[0].value : undefined;
}

function findTopLevelWord(tokens: readonly Token[], expected: string, start: number): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.kind === "symbol") {
      if (token.text === "(" || token.text === "[") depth++;
      else if (token.text === ")" || token.text === "]") depth = Math.max(0, depth - 1);
    }
    if (depth === 0 && word(token, expected)) return index;
  }
  return -1;
}

function splitTopLevel(tokens: readonly Token[], separator: string): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === "symbol") {
      if (token.text === "(" || token.text === "[") depth++;
      else if (token.text === ")" || token.text === "]") depth = Math.max(0, depth - 1);
      else if (token.text === separator && depth === 0) {
        out.push(current);
        current = [];
        continue;
      }
    }
    current.push(token);
  }
  out.push(current);
  return out;
}

function compareLocation(a: RaiseLocation, b: RaiseLocation): number {
  return compareText(a.routine, b.routine) || a.statement - b.statement;
}

function stableCatalog(catalog: ErrorCatalog): ErrorCatalog {
  return {
    ...(catalog.version === 3
      ? { version: 3 as const, rethrows: catalog.rethrows.toSorted(compareLocation) }
      : { version: 2 as const }),
    errors: catalog.errors
      .map((entry) => ({ ...entry, routines: [...new Set(entry.routines)].sort(compareText) }))
      .sort((a, b) => compareText(a.message, b.message)),
    coverage: { ...catalog.coverage },
    skips: catalog.skips
      .map((skip) => ({ ...skip }))
      .sort((a, b) => compareLocation(a, b) || compareText(a.reason, b.reason)),
  };
}

function assertCatalog(catalog: unknown, prefix: string): asserts catalog is ErrorCatalog {
  if (
    !isErrorCatalog(catalog)
    || catalog.coverage.extractedOccurrences + catalog.coverage.skipped !== catalog.coverage.raiseExceptions
    || (catalog.coverage.raiseExceptions === 0) !== (catalog.coverage.routinesWithRaises === 0)
    || catalog.coverage.routinesWithRaises > catalog.coverage.raiseExceptions
    || catalog.errors.length > catalog.coverage.extractedOccurrences
    || (catalog.coverage.extractedOccurrences > 0 && catalog.errors.length === 0)
    || catalog.skips.length !== catalog.coverage.skipped
    || (catalog.version === 2 && catalog.skips.some((skip) => skip.subtype))
  ) {
    throw new Error(prefix);
  }
  if (catalog.version === 3) {
    const locations = new Set<string>();
    for (const { routine, statement } of [...catalog.skips, ...catalog.rethrows]) {
      const key = `${statement}:${routine}`;
      if (locations.has(key)) throw new Error(`${prefix}: duplicate RAISE #${statement} in ${routine}`);
      locations.add(key);
    }
  }
  const messages = new Map<string, string>();
  for (const error of catalog.errors) {
    if (!validSqlState(error.code) || !ERROR_MESSAGE.test(error.message)) {
      throw new Error(prefix);
    }
    const existing = messages.get(error.message);
    if (existing) {
      if (existing !== error.code) {
        throw new Error(`${prefix}: message ${JSON.stringify(error.message)} has conflicting SQLSTATE codes`);
      }
      throw new Error(`${prefix}: duplicate message ${JSON.stringify(error.message)}`);
    }
    if (error.routines.length > catalog.coverage.routinesWithRaises) {
      throw new Error(prefix);
    }
    if (new Set(error.routines).size !== error.routines.length) {
      throw new Error(`${prefix}: duplicate routines for ${JSON.stringify(error.message)}`);
    }
    messages.set(error.message, error.code);
  }
}

function isErrorCatalog(value: unknown): value is ErrorCatalog {
  if (!value || typeof value !== "object") return false;
  const catalog = value as Record<string, unknown>;
  if (!Array.isArray(catalog.errors) || !catalog.errors.every(isErrorCatalogEntry)) return false;
  if (!Array.isArray(catalog.skips) || !catalog.skips.every(isErrorCatalogSkip)) return false;
  if (catalog.version === 3) {
    if (!Array.isArray(catalog.rethrows) || !catalog.rethrows.every(isRaiseLocation)) return false;
  } else if (catalog.version !== 2 || catalog.rethrows !== undefined) return false;
  if (!catalog.coverage || typeof catalog.coverage !== "object") return false;
  const coverage = catalog.coverage as Record<string, unknown>;
  return ["routinesWithRaises", "raiseExceptions", "extractedOccurrences", "skipped"]
    .every((key) => Number.isSafeInteger(coverage[key]) && (coverage[key] as number) >= 0);
}

function isRaiseLocation(value: unknown): value is RaiseLocation {
  if (!value || typeof value !== "object") return false;
  const skip = value as Record<string, unknown>;
  return typeof skip.routine === "string"
    && skip.routine.length > 0
    && Number.isSafeInteger(skip.statement)
    && (skip.statement as number) >= 1;
}

function isErrorCatalogSkip(value: unknown): value is ErrorCatalogSkip {
  if (!isRaiseLocation(value)) return false;
  const skip = value as Record<string, unknown>;
  if (skip.subtype === undefined) {
    return skip.condition === undefined && skip.sqlState === undefined
      && ["dynamic-sqlstate", "dynamic-message", "non-symbolic-message", "unsupported-form"].includes(skip.reason as string);
  }
  if (skip.reason !== "unsupported-form" || typeof skip.sqlState !== "string"
    || !validSqlState(skip.sqlState)) return false;
  if (skip.subtype === "code-only") return skip.condition === undefined;
  return skip.subtype === "named-condition" && typeof skip.condition === "string"
    && skip.condition === skip.condition.toLowerCase() && conditionSqlState(skip.condition) === skip.sqlState;
}

function isErrorCatalogEntry(value: unknown): value is ErrorCatalogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.code === "string"
    && typeof entry.message === "string"
    && Array.isArray(entry.routines)
    && entry.routines.length > 0
    && entry.routines.every((routine) => typeof routine === "string" && routine.length > 0);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content);
  try {
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}
