import { isDate as isDateValue, isMap, isSet } from "node:util/types";

export { isDateValue };

const MAP_ENTRIES = Map.prototype.entries;
const SET_VALUES = Set.prototype.values;
const DATE_FREE_SQL_VALUES = new WeakSet<object>();

export function markDateFreeSqlValue<T extends object>(value: T): T {
  DATE_FREE_SQL_VALUES.add(value);
  return value;
}

export function assertNoDateSqlValue(
  value: unknown,
  context: string,
  seen?: Set<object>,
): void {
  if (!value || typeof value !== "object" || ArrayBuffer.isView(value)) return;
  if (isDateValue(value)) {
    throw new Error(`sqlx-js: JavaScript Date is not supported as a ${context}; use the matching Temporal type`);
  }
  if (DATE_FREE_SQL_VALUES.has(value)) return;
  seen ??= new Set<object>();
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertNoDateSqlValue(item, context, seen);
    return;
  }
  // A collection proxy can expose a bound iterator without the target's internal slots.
  const entries = isMap(value) ? MAP_ENTRIES.call(value) : value instanceof Map ? value : undefined;
  if (entries) {
    for (const [key, item] of entries) {
      assertNoDateSqlValue(key, context, seen);
      assertNoDateSqlValue(item, context, seen);
    }
    return;
  }
  const values = isSet(value) ? SET_VALUES.call(value) : value instanceof Set ? value : undefined;
  if (values) {
    for (const item of values) assertNoDateSqlValue(item, context, seen);
    return;
  }
  assertNoDateOwnValues(value, context, seen);
}

function assertNoDateOwnValues(value: object, context: string, seen: Set<object>): void {
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && "value" in descriptor) assertNoDateSqlValue(descriptor.value, context, seen);
  }
}
