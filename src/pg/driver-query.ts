import type { SqlxJson } from "../json-value";
import type { PostgresDriver, RuntimeQueryResult } from "../runtime";
import { PARAMETER, type PostgresParameter } from "./driver-codecs";

export type PostgresResult<Row extends Record<string, unknown> = Record<string, unknown>> =
  Row[] & RuntimeQueryResult;

export type PostgresPendingQuery<Row extends Record<string, unknown> = Record<string, unknown>> =
  PromiseLike<PostgresResult<Row>> & {
    readonly timing?: PostgresQueryTiming;
    execute(): PostgresPendingQuery<Row>;
    cancel(): Promise<void> | void;
    values(): Promise<unknown[][]>;
  };

export type PostgresQueryTiming = {
  driver?: PostgresDriver;
  acquireDurationMs?: number;
  executionDurationMs?: number;
  connectionCreated?: boolean;
};

export type PostgresQueryClient = {
  unsafe<Row extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    params?: unknown[],
  ): PostgresPendingQuery<Row>;
  typed<T>(value: T, oid: number): PostgresParameter<T>;
  array<T>(value: readonly T[], arrayOid?: number): PostgresParameter<readonly T[]>;
  json<T>(value: SqlxJson<T>): PostgresParameter<SqlxJson<T>>;
};

export const EXECUTE_KNOWN_PARAMS = Symbol("sqlx-js.postgres.execute-known-params");

export type KnownParamsQueryClient = {
  [EXECUTE_KNOWN_PARAMS]<Row extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    parameterOids: readonly number[],
    params: unknown[],
    nativeRead?: boolean,
  ): PostgresPendingQuery<Row>;
};

const RESULT_VALUES = Symbol("sqlx-js.postgres.result-values");

export const QUERY_STARTED_AT = Symbol("sqlx-js.query-started-at");
export const QUERY_MEASURES_ACQUIRE = Symbol("sqlx-js.query-measures-acquire");
export const QUERY_DISPATCHED_AT = Symbol("sqlx-js.query-dispatched-at");
export type MutablePostgresQueryTiming = PostgresQueryTiming & {
  [QUERY_STARTED_AT]?: number;
  [QUERY_MEASURES_ACQUIRE]?: boolean;
  [QUERY_DISPATCHED_AT]?: number;
};

export function queryDispatchedAt(timing: PostgresQueryTiming | undefined): number | undefined {
  return (timing as MutablePostgresQueryTiming | undefined)?.[QUERY_DISPATCHED_AT];
}

export abstract class DriverQueryClient implements PostgresQueryClient, KnownParamsQueryClient {
  protected abstract createQuery<Row extends Record<string, unknown>>(
    query: string,
    params: unknown[],
    parameterOids?: readonly number[],
    nativeRead?: boolean,
  ): DriverQuery<Row>;

  unsafe<Row extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    params: unknown[] = [],
  ): DriverQuery<Row> {
    return this.createQuery(query, params);
  }

  [EXECUTE_KNOWN_PARAMS]<Row extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    parameterOids: readonly number[],
    params: unknown[],
    nativeRead = false,
  ): DriverQuery<Row> {
    return this.createQuery(query, params, parameterOids, nativeRead);
  }

  typed<T>(value: T, oid: number): PostgresParameter<T> {
    return { [PARAMETER]: true, value, oid, source: "typed" };
  }

  array<T>(value: readonly T[], arrayOid = 0): PostgresParameter<readonly T[]> {
    return { [PARAMETER]: true, value, oid: arrayOid, source: "array" };
  }

  json<T>(value: SqlxJson<T>): PostgresParameter<SqlxJson<T>> {
    return { [PARAMETER]: true, value, oid: 3802, source: "json" };
  }
}

export class DriverQuery<Row extends Record<string, unknown>> implements PostgresPendingQuery<Row> {
  readonly timing: MutablePostgresQueryTiming = {};
  private promise: Promise<PostgresResult<Row>> | undefined;
  private cancelCurrent: (() => Promise<void> | void) | undefined;
  private cancelResult: Promise<void> | void = undefined;
  private cancelled = false;
  checkBeforeDispatch?: () => void;

  constructor(
    private readonly start: (
      setCancel: (cancel: () => Promise<void> | void) => void,
      checkDispatch: () => void,
      timing: MutablePostgresQueryTiming,
    ) => Promise<PostgresResult<Row>>,
  ) {}

  execute(): this {
    if (!this.promise) {
      let started: Promise<PostgresResult<Row>>;
      this.timing[QUERY_STARTED_AT] = performance.now();
      try {
        started = this.start(
          (cancel) => {
            this.cancelCurrent = cancel;
            if (this.cancelled) this.cancelResult = cancel();
          },
          () => {
            if (this.cancelled) throw queryCancelledBeforeDispatch();
            this.checkBeforeDispatch?.();
          },
          this.timing,
        );
      } catch (error) {
        started = Promise.reject(error);
      }
      this.promise = started.finally(() => {
        if (this.timing[QUERY_MEASURES_ACQUIRE]) {
          this.timing.acquireDurationMs ??= performance.now() - this.timing[QUERY_STARTED_AT]!;
        }
        delete this.timing[QUERY_STARTED_AT];
        delete this.timing[QUERY_MEASURES_ACQUIRE];
        delete this.timing[QUERY_DISPATCHED_AT];
        this.cancelCurrent = undefined;
        this.checkBeforeDispatch = undefined;
      });
    }
    return this;
  }

  get dispatched(): boolean {
    return this.timing[QUERY_DISPATCHED_AT] !== undefined || this.timing.executionDurationMs !== undefined;
  }

  cancel(): Promise<void> | void {
    if (this.cancelled) return this.cancelResult;
    this.cancelled = true;
    this.cancelResult = this.cancelCurrent?.();
    return this.cancelResult;
  }

  async values(): Promise<unknown[][]> {
    this.execute();
    const result = await this.promise!;
    return (result as PostgresResult<Row> & { [RESULT_VALUES]?: unknown[][] })[RESULT_VALUES]
      ?? result.map((row) => Object.values(row));
  }

  then<TResult1 = PostgresResult<Row>, TResult2 = never>(
    onfulfilled?: ((value: PostgresResult<Row>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().promise!.then(onfulfilled, onrejected);
  }
}

export function queryCancelledBeforeDispatch(): Error {
  return new Error("sqlx-js: query cancelled before dispatch");
}

export function resultWithMetadata<Row extends Record<string, unknown>>(
  rows: Row[],
  values: unknown[][],
  tag: string,
): PostgresResult<Row> {
  const commandEnd = tag.indexOf(" ");
  const command = tag
    ? commandEnd === -1 ? tag : tag.slice(0, commandEnd)
    : null;
  const countStart = tag.lastIndexOf(" ") + 1;
  let numericCount = countStart < tag.length;
  for (let index = countStart; index < tag.length; index++) {
    const code = tag.charCodeAt(index);
    if (code < 0x30 || code > 0x39) {
      numericCount = false;
      break;
    }
  }
  const count = numericCount ? Number(tag.slice(countStart)) : null;
  Object.defineProperty(rows, RESULT_VALUES, {
    value: values,
  });
  Object.defineProperty(rows, "count", {
    configurable: true,
    value: count,
  });
  Object.defineProperty(rows, "command", {
    configurable: true,
    value: command,
  });
  return rows as PostgresResult<Row>;
}
