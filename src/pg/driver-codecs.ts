import {
  encodePgArrayLiteral,
  encodePgArrayLiteralElements,
  parameterKind,
  parsePgArrayLiteral,
  ResultDecodeError,
} from "../runtime";
import {
  parseJsonResult,
  stringifyJsonParameter,
  type SqlxJson,
} from "../json-value";
import { assertNoDateSqlValue, isDateValue } from "../sql-value";
import { queryId } from "../query-id";
import { arrayElementOid, builtinArrayOids } from "./oids";
import { isTemporalValue, type TemporalApi } from "../temporal-api";
import { decodeTextRange, type FieldDescription } from "./wire";
import type { ParsedPostgresOptions, PostgresType } from "./driver";
import {
  postgresTemporalParsers,
  postgresTemporalSerializers,
  TemporalInfinityError,
} from "./temporal-codecs";

export const PARAMETER = Symbol("sqlx-js.postgres.parameter");
export type PostgresParameter<T = unknown> = {
  readonly [PARAMETER]: true;
  readonly value: T;
  readonly oid: number;
  readonly source: "typed" | "array" | "json";
};

export function installNumericTypes(
  options: ParsedPostgresOptions,
  types: Readonly<Record<string, PostgresType>>,
): void {
  for (const type of Object.values(types)) {
    const from = Array.isArray(type.from) ? type.from : [type.from];
    for (const oid of from) options.parsers[oid] = type.parse;
    options.serializers[type.to] = type.serialize as (value: unknown) => unknown;
  }
}

export function builtinParsers(temporalApi: TemporalApi): Record<number, (value: string) => unknown> {
  const parsers: Record<number, (value: string) => unknown> = {
    16: parseBoolean,
    17: parseBytea,
    20: BigInt,
    21: Number,
    23: Number,
    26: Number,
    114: (value) => parseJsonResult(value, temporalApi),
    700: Number,
    701: Number,
    ...postgresTemporalParsers(temporalApi),
    2278: () => undefined,
    3802: (value) => parseJsonResult(value, temporalApi),
    5069: BigInt,
    6437: BigInt,
  };
  for (const oid of builtinArrayOids()) {
    const elementOid = arrayElementOid(oid);
    if (elementOid === undefined) continue;
    if (elementOid === 21 || elementOid === 23 || elementOid === 26) {
      parsers[oid] = parseIntegerArray;
      continue;
    }
    parsers[oid] = (value) => parsePgArrayLiteral(value, parsers[elementOid] ?? String);
  }
  return parsers;
}

export function builtinSerializers(temporalApi: TemporalApi): Record<number, (value: unknown) => unknown> {
  const serializers: Record<number, (value: unknown) => unknown> = {
    16: serializeBoolean,
    17: serializeBytea,
    20: String,
    21: String,
    23: String,
    26: String,
    114: serializeJson,
    700: String,
    701: String,
    ...postgresTemporalSerializers(temporalApi),
    3802: serializeJson,
    5069: String,
    6437: String,
  };
  for (const oid of builtinArrayOids()) {
    const elementOid = arrayElementOid(oid);
    if (elementOid === undefined) continue;
    serializers[oid] = (value) => {
      if (!Array.isArray(value)) throw new Error(`sqlx-js: PostgreSQL type ${oid} requires an array`);
      const serialize = serializers[elementOid] ?? serializeUnknown;
      const encode = elementOid === 114 || elementOid === 3802
        ? encodePgArrayLiteralElements
        : encodePgArrayLiteral;
      return encode(value, (item) => String(serialize(item)));
    };
  }
  return serializers;
}

export function enforceBuiltinContracts(options: ParsedPostgresOptions): void {
  const parsers = builtinParsers(options.temporalApi);
  const serializers = builtinSerializers(options.temporalApi);
  for (const oid of [114, 199, 1082, 1083, 1114, 1184, 1115, 1182, 1183, 1185, 3802, 3807]) {
    options.parsers[oid] = parsers[oid]!;
    options.serializers[oid] = serializers[oid]!;
  }
}

export function encodeParameter(
  value: unknown,
  options: ParsedPostgresOptions,
  inferredOid?: number,
): string | null {
  assertNoDateSqlValue(value, "PostgreSQL parameter");
  if (value === null) return null;
  if (value === undefined) {
    throw new Error("sqlx-js: undefined is not a PostgreSQL value; pass null explicitly");
  }
  if (isPostgresParameter(value)) {
    const oid = value.oid || inferredOid || 0;
    if (Array.isArray(value.value)) {
      const elementOid = arrayElementOid(oid);
      if (elementOid !== undefined) {
        const encode = elementOid === 114 || elementOid === 3802
          ? encodePgArrayLiteralElements
          : encodePgArrayLiteral;
        return encode(
          [...value.value],
          (item) => serializeArrayElement(item, elementOid, options),
        );
      }
      const serializeArray = options.serializers[oid];
      if (serializeArray) return String(serializeArray(value.value));
      return encodePgArrayLiteral([...value.value], (item) => String(serializeUnknown(item)));
    }
    const serialize = options.serializers[oid];
    if (serialize) return String(serialize(value.value));
    return String(serializeUnknown(value.value));
  }
  if (inferredOid === 114 || inferredOid === 3802) {
    throw new Error("sqlx-js: PostgreSQL JSON values require a SqlxJson document created by sql.json(...)");
  }
  if (Array.isArray(value)) {
    const serialize = inferredOid === undefined ? undefined : options.serializers[inferredOid];
    if (
      inferredOid !== undefined
      && arrayElementOid(inferredOid) === undefined
      && inferredOid !== 114
      && inferredOid !== 3802
      && serialize
    ) {
      return String(serialize(value));
    }
    throw new Error("sqlx-js: PostgreSQL arrays require sql.array(...)");
  }
  if (typeof value === "object" && !(value instanceof Uint8Array)) {
    const serialize = inferredOid === undefined || inferredOid === 114 || inferredOid === 3802
      ? undefined
      : options.serializers[inferredOid];
    if (!serialize) throw new Error("sqlx-js: PostgreSQL JSON values require sql.json(...)");
    return String(serialize(value));
  }
  const serialize = inferredOid === undefined || inferredOid === 114 || inferredOid === 3802
    ? undefined
    : options.serializers[inferredOid];
  return String(serialize ? serialize(value) : serializeUnknown(value));
}

function serializeArrayElement(
  value: unknown,
  elementOid: number,
  options: ParsedPostgresOptions,
): string {
  if (parameterKind(value) === "json") {
    return serializeJson(value as SqlxJson);
  }
  if (isPostgresParameter(value)) {
    const oid = value.oid || elementOid;
    const serialize = options.serializers[oid];
    return String(serialize ? serialize(value.value) : serializeUnknown(value.value));
  }
  const serialize = options.serializers[elementOid];
  return String(serialize ? serialize(value) : serializeUnknown(value));
}

function serializeUnknown(value: unknown): unknown {
  if (isDateValue(value)) {
    throw new Error("sqlx-js: JavaScript Date is not supported; use the matching Temporal type");
  }
  if (isTemporalValue(value)) {
    throw new Error("sqlx-js: Temporal values require a known PostgreSQL temporal type");
  }
  if (value instanceof Uint8Array) return serializeBytea(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") return String(value);
  throw new Error(`sqlx-js: unsupported PostgreSQL parameter value ${Object.prototype.toString.call(value)}`);
}

function serializeBoolean(value: unknown): string {
  if (typeof value !== "boolean") throw new Error("sqlx-js: boolean value must be true or false");
  return value ? "true" : "false";
}

function serializeJson(value: unknown): string {
  return stringifyJsonParameter(value as SqlxJson);
}

function isPostgresParameter(value: unknown): value is PostgresParameter {
  return !!value && typeof value === "object" && (value as Partial<PostgresParameter>)[PARAMETER] === true;
}

export function decodeDataRow<Row extends Record<string, unknown>>(
  payload: Uint8Array,
  fields: readonly FieldDescription[],
  parsers: Record<number, (value: string) => unknown>,
  values: unknown[][],
  query: string,
): Row {
  const columnCount = (payload[0]! << 8) | payload[1]!;
  const decoded = new Array<unknown>(columnCount);
  const row = {} as Row;
  let offset = 2;
  for (let index = 0; index < columnCount; index++) {
    const length = (
      (payload[offset]! << 24)
      | (payload[offset + 1]! << 16)
      | (payload[offset + 2]! << 8)
      | payload[offset + 3]!
    ) | 0;
    offset += 4;
    const field = fields[index]!;
    let value: unknown = null;
    if (length !== -1) {
      try {
        const parser = parsers[field.typeOid];
        if (parser === parseBoolean) {
          value = payload[offset] === 0x74;
        } else if (parser === parseBytea && field.typeOid === 17) {
          value = parseByteaBytes(payload, offset, offset + length);
        } else if (parser === parseIntegerArray) {
          value = parseIntegerArrayBytes(payload, offset, offset + length);
        } else if (
          parser === Number
          && (field.typeOid === 21 || field.typeOid === 23 || field.typeOid === 26)
        ) {
          value = parseInteger(payload, offset, offset + length);
        } else {
          const text = decodeTextRange(payload, offset, offset + length);
          value = parser ? parser(text) : text;
        }
        assertNoDateSqlValue(value, "PostgreSQL result");
      } catch (cause) {
        throw columnDecodeError(query, index, field.name, field.typeOid, cause);
      }
      offset += length;
    }
    decoded[index] = value;
    if (field.name === "__proto__") {
      Object.defineProperty(row, field.name, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      row[field.name as keyof Row] = value as Row[keyof Row];
    }
  }
  values.push(decoded);
  return row;
}

function parseBoolean(value: string): boolean {
  return value === "t";
}

function parseInteger(value: Uint8Array, start: number, end: number): number {
  let result = 0;
  let sign = 1;
  if (value[start] === 0x2d) {
    sign = -1;
    start++;
  }
  while (start < end) {
    result = result * 10 + value[start++]! - 0x30;
  }
  return result * sign;
}

function parseByteaBytes(value: Uint8Array, start: number, end: number): Uint8Array {
  if (value[start] === 0x5c && value[start + 1] === 0x78) {
    start += 2;
    const bytes = new Uint8Array((end - start) / 2);
    for (let index = 0; index < bytes.length; index++) {
      const high = value[start++]!;
      const low = value[start++]!;
      bytes[index] = (
        (high <= 0x39 ? high - 0x30 : (high | 0x20) - 0x57) * 16
        + (low <= 0x39 ? low - 0x30 : (low | 0x20) - 0x57)
      );
    }
    return bytes;
  }
  const bytes = new Uint8Array(end - start);
  let length = 0;
  while (start < end) {
    const current = value[start++]!;
    if (current !== 0x5c) {
      bytes[length++] = current;
      continue;
    }
    const escaped = value[start++]!;
    if (escaped === 0x5c) {
      bytes[length++] = escaped;
      continue;
    }
    bytes[length++] = (
      (escaped - 0x30) * 64
      + (value[start++]! - 0x30) * 8
      + value[start++]! - 0x30
    );
  }
  return length === bytes.length ? bytes : bytes.slice(0, length);
}

type PgIntegerArray = (number | null | PgIntegerArray)[];

function parseIntegerArrayBytes(value: Uint8Array, start: number, end: number): PgIntegerArray {
  while (start < end && value[start] !== 0x7b) start++;
  const root: PgIntegerArray = [];
  const stack = [root];
  start++;
  while (start < end) {
    const current = stack[stack.length - 1]!;
    const code = value[start]!;
    if (code === 0x7b) {
      const nested: PgIntegerArray = [];
      current.push(nested);
      stack.push(nested);
      start++;
      continue;
    }
    if (code === 0x7d) {
      stack.pop();
      start++;
      if (stack.length === 0) return root;
      continue;
    }
    if (code === 0x2c) {
      start++;
      continue;
    }
    if (code === 0x4e) {
      current.push(null);
      start += 4;
      continue;
    }
    let sign = 1;
    if (code === 0x2d) {
      sign = -1;
      start++;
    }
    let integer = 0;
    while (start < end) {
      const digit = value[start]!;
      if (digit === 0x2c || digit === 0x7d) break;
      integer = integer * 10 + digit - 0x30;
      start++;
    }
    current.push(integer * sign);
  }
  return root;
}

function parseIntegerArray(value: string): PgIntegerArray {
  return parsePgArrayLiteral(value, Number);
}

function parseBytea(value: string): Uint8Array {
  if (value.startsWith("\\x")) {
    const bytes = new Uint8Array((value.length - 2) / 2);
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = Number.parseInt(value.slice(2 + index * 2, 4 + index * 2), 16);
    }
    return bytes;
  }
  const bytes: number[] = [];
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== "\\") {
      bytes.push(value.charCodeAt(index));
      continue;
    }
    if (value[index + 1] === "\\") {
      bytes.push(0x5c);
      index++;
      continue;
    }
    const octal = value.slice(index + 1, index + 4);
    if (!/^[0-7]{3}$/.test(octal)) {
      throw new Error("sqlx-js: malformed PostgreSQL bytea escape value");
    }
    bytes.push(Number.parseInt(octal, 8));
    index += 3;
  }
  return Uint8Array.from(bytes);
}

function serializeBytea(value: unknown): string {
  if (!(value instanceof Uint8Array)) throw new Error("sqlx-js: bytea value must be a Uint8Array");
  return `\\x${Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function columnDecodeError(query: string, index: number, name: string, typeOid: number, cause: unknown) {
  return new ResultDecodeError({
    queryId: queryId(query),
    columnIndex: index,
    column: name,
    typeOid,
    ...(cause instanceof TemporalInfinityError ? { hint: cause.decodeHint } : {}),
  }, cause);
}

export function decodeTextRow<Row extends Record<string, unknown>>(
  row: readonly (Buffer | null)[],
  columns: readonly { name: string; type: number }[],
  parsers: ParsedPostgresOptions["parsers"],
  values: unknown[][],
  query: string,
): Row {
  const decoded = row.map((bytes, index) => {
    if (bytes === null) return null;
    const { type, name } = columns[index]!;
    try {
      const text = bytes.toString("utf8");
      const value = parsers[type] ? parsers[type](text) : text;
      assertNoDateSqlValue(value, "PostgreSQL result");
      return value;
    } catch (cause) {
      throw columnDecodeError(query, index, name, type, cause);
    }
  });
  values.push(decoded);
  return Object.fromEntries(columns.map(({ name }, index) => [name, decoded[index]])) as Row;
}
