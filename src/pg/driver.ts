import { BunPgClient, validateBunOptions } from "./bun-sql";
import type { PostgresDriver } from "../runtime";
import {
  DriverQuery,
  DriverQueryClient,
  QUERY_DISPATCHED_AT,
  QUERY_MEASURES_ACQUIRE,
  QUERY_STARTED_AT,
  resultWithMetadata,
  type MutablePostgresQueryTiming,
  queryCancelledBeforeDispatch,
  type PostgresQueryClient,
  type PostgresResult,
} from "./driver-query";
export {
  EXECUTE_KNOWN_PARAMS,
  queryDispatchedAt,
  type KnownParamsQueryClient,
  type PostgresPendingQuery,
  type PostgresQueryClient,
  type PostgresQueryTiming,
  type PostgresResult,
} from "./driver-query";
import { resolveTemporalPolicy, type TemporalPolicyOptions } from "../temporal";
import { resolveTemporalApi, type TemporalApi } from "../temporal-api";
import {
  builtinParsers, builtinSerializers, decodeDataRow, decodeTextRow, encodeParameter,
  enforceBuiltinContracts, installNumericTypes,
} from "./driver-codecs";
export type { PostgresParameter } from "./driver-codecs";
import {
  ConnectionLostError,
  effectiveConnectTimeoutMs,
  parseDatabaseUrl,
  PgClient,
  type PgNotice,
  type ConnConfig,
  type FieldDescription,
} from "./wire";

export type PostgresType<T = unknown> = {
  to: number;
  from: number | readonly number[];
  parse(value: string): T;
  serialize(value: T): unknown;
};

export type PostgresOptions = {
  max?: number;
  password?: string | (() => string | Promise<string>);
  connectTimeoutMs?: number;
  keepAliveMs?: number;
  idleTimeoutMs?: number;
  maxLifetimeMs?: number;
  statementTimeoutMs?: number;
  applicationName?: string;
  startupOptions?: string;
  role?: string;
  onNotice?: (notice: PgNotice) => void | Promise<void>;
  temporal?: TemporalPolicyOptions;
  temporalApi?: TemporalApi;
  types?: Readonly<Record<string, PostgresType>>;
};

export type PostgresSessionOptions = Omit<
  PostgresOptions,
  "idleTimeoutMs" | "max" | "maxLifetimeMs"
>;

export type ParsedPostgresOptions = {
  max: number;
  connectTimeoutMs?: number;
  keepAliveMs?: number;
  idleTimeoutMs?: number;
  maxLifetimeMs?: number;
  statementTimeoutMs?: number;
  applicationName?: string;
  startupOptions?: string;
  role?: string;
  temporalApi: TemporalApi;
  types: Readonly<Record<string, PostgresType>>;
  parsers: Record<number, (value: string) => unknown>;
  serializers: Record<number, (value: unknown) => unknown>;
};

export type PostgresClient = PostgresQueryClient & {
  begin<T>(fn: (client: PostgresQueryClient) => T | Promise<T>): Promise<T>;
  begin<T>(options: string, fn: (client: PostgresQueryClient) => T | Promise<T>): Promise<T>;
  end(): Promise<void>;
};

export type PostgresSession = PostgresQueryClient & {
  end(): Promise<void>;
};

type ConnectionLease = {
  slot: ConnectionSlot;
  release(): void;
};

type AcquireWaiter = {
  native: boolean;
  bypasses: number;
  resolve(lease: ConnectionLease): void;
  reject(error: unknown): void;
};

const DEFAULT_MAX_CONNECTIONS = 10;
// Absorb short bursts during connection startup without starving an older request.
const MAX_DRIVER_BYPASSES = 16;
const MAX_MILLISECONDS = 2_147_483_647;

function optionalMilliseconds(
  value: number | undefined,
  name: string,
  allowZero: boolean,
): number | undefined {
  if (value === undefined) return undefined;
  const minimum = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_MILLISECONDS) {
    throw new Error(
      `sqlx-js: ${name} must be an integer from ${minimum} to ${MAX_MILLISECONDS}, got ${String(value)}`,
    );
  }
  return value;
}

export function createPostgresClient(
  connection: string | ConnConfig,
  options: PostgresOptions = {},
  managedDriver?: PostgresDriver,
): PostgresClient {
  return new PostgresPool(
    typeof connection === "string" ? parseDatabaseUrl(connection) : connection,
    options,
    managedDriver,
  );
}

export type TransactionAdmission = {
  expired?: Error;
  checkDeadline?: () => void;
  cancelAcquire?: (reason?: Error) => void;
  begin?: DriverQuery<Record<string, unknown>>;
};

export function beginManagedTransaction<T>(
  pool: PostgresClient,
  admission: TransactionAdmission,
  callback: (client: PostgresQueryClient) => Promise<T>,
): Promise<T> {
  return pool instanceof PostgresPool ? pool.begin("", callback, admission) : pool.begin(callback);
}

export async function createPostgresSession(
  connection: string | ConnConfig,
  options: PostgresSessionOptions = {},
): Promise<PostgresSession> {
  const pool = new PostgresPool(
    typeof connection === "string" ? parseDatabaseUrl(connection) : connection,
    { ...options, max: 1 },
  );
  return await pool.reserveSession();
}

class PostgresPool extends DriverQueryClient implements PostgresClient {
  readonly options: ParsedPostgresOptions;
  private readonly config: ConnConfig;
  private readonly slots = new Set<ConnectionSlot>();
  private readonly idle: ConnectionSlot[] = [];
  private readonly idleTimers = new Map<ConnectionSlot, ReturnType<typeof setTimeout>>();
  private readonly waiters: AcquireWaiter[] = [];
  private readonly passwordProvider: (() => string | Promise<string>) | undefined;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(resolvedConfig: ConnConfig, options: PostgresOptions, private readonly managedDriver?: PostgresDriver) {
    super();
    const max = options.max ?? DEFAULT_MAX_CONNECTIONS;
    if (!Number.isSafeInteger(max) || max < 1) {
      throw new Error(`sqlx-js: max must be a positive integer, got ${String(max)}`);
    }
    const connectTimeoutMs = optionalMilliseconds(options.connectTimeoutMs, "connectTimeoutMs", false);
    const keepAliveMs = optionalMilliseconds(options.keepAliveMs, "keepAliveMs", true);
    const idleTimeoutMs = optionalMilliseconds(options.idleTimeoutMs, "idleTimeoutMs", true);
    const maxLifetimeMs = optionalMilliseconds(options.maxLifetimeMs, "maxLifetimeMs", true);
    const statementTimeoutMs = optionalMilliseconds(options.statementTimeoutMs, "statementTimeoutMs", true);
    const config: ConnConfig = {
      ...resolvedConfig,
      ...(resolvedConfig.startupParameters === undefined
        ? {}
        : { startupParameters: { ...resolvedConfig.startupParameters } }),
    };
    if (typeof options.password === "string") {
      config.password = options.password;
      config.passwordSource = "option";
    }
    this.passwordProvider = typeof options.password === "function" ? options.password : undefined;
    if (connectTimeoutMs !== undefined) config.connectTimeoutMs = connectTimeoutMs;
    if (keepAliveMs !== undefined) config.keepAliveMs = keepAliveMs;
    if (options.applicationName !== undefined) config.applicationName = options.applicationName;
    if (options.startupOptions !== undefined) config.startupOptions = options.startupOptions;
    if (statementTimeoutMs !== undefined) config.statementTimeoutMs = statementTimeoutMs;
    if (options.role !== undefined) {
      config.startupParameters = { ...(config.startupParameters ?? {}), role: options.role };
    }
    if (options.onNotice !== undefined) config.onNotice = options.onNotice;
    if (managedDriver === "bun") validateBunOptions(config);
    resolveTemporalPolicy(options.temporal);
    const temporalApi = resolveTemporalApi(options.temporalApi);
    const types = options.types ?? {};
    this.options = {
      max,
      ...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs }),
      ...(keepAliveMs === undefined ? {} : { keepAliveMs }),
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
      ...(maxLifetimeMs === undefined ? {} : { maxLifetimeMs }),
      ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
      ...(options.applicationName === undefined ? {} : { applicationName: options.applicationName }),
      ...(options.startupOptions === undefined ? {} : { startupOptions: options.startupOptions }),
      ...(options.role === undefined ? {} : { role: options.role }),
      temporalApi,
      types,
      parsers: builtinParsers(temporalApi),
      serializers: builtinSerializers(temporalApi),
    };
    installNumericTypes(this.options, types);
    enforceBuiltinContracts(this.options);
    this.config = config;
  }

  protected createQuery<Row extends Record<string, unknown>>(
    query: string,
    params: unknown[],
    parameterOids?: readonly number[],
    nativeRead = false,
  ): DriverQuery<Row> {
    return new DriverQuery<Row>(
      async (setCancel, checkDispatch, timing) => {
        timing[QUERY_MEASURES_ACQUIRE] = true;
        const lease = await this.acquire(this.managedDriver === "bun" && nativeRead, setCancel, checkDispatch);
        try {
          const result = await lease.slot.query<Row>(query, params, setCancel, checkDispatch, true, parameterOids, timing);
          if (this.managedDriver && lease.slot.transactionStatus() === "T") {
            const error = new Error("sqlx-js: use sql.transaction() to start a transaction");
            this.retire(lease.slot, error);
            throw error;
          }
          return result;
        } finally {
          lease.release();
        }
      },
    );
  }

  async begin<T>(
    options: string | ((client: PostgresQueryClient) => T | Promise<T>),
    fn?: (client: PostgresQueryClient) => T | Promise<T>,
    admission?: TransactionAdmission,
  ): Promise<T> {
    const callback = typeof options === "function" ? options : fn;
    const transactionOptions = typeof options === "string" ? options : "";
    if (!callback) throw new Error("sqlx-js: transaction callback is required");
    const lease = await this.acquire(false, cancel => {
      if (admission) admission.cancelAcquire = cancel;
    });
    const client = new ReservedClient(lease.slot, "transaction");
    try {
      if (admission?.expired) throw admission.expired;
      if (admission) admission.cancelAcquire = undefined;
      const begin = client.unsafe(`BEGIN${transactionOptions ? ` ${transactionOptions}` : ""}`);
      if (admission) {
        admission.begin = begin;
        begin.checkBeforeDispatch = admission.checkDeadline;
      }
      try {
        await begin;
      } catch (error) {
        if (admission?.expired && !begin.dispatched) throw admission.expired;
        throw error;
      } finally {
        if (admission) admission.begin = undefined;
      }
      const commit = client.unsafe("COMMIT");
      commit.checkBeforeDispatch = admission?.checkDeadline;
      try {
        const result = await callback(client);
        if (!lease.slot.inTransaction()) {
          throw new Error("sqlx-js: transaction ended before its callback completed");
        }
        const committed = await commit;
        if (committed.command !== "COMMIT") {
          throw new Error(`sqlx-js: PostgreSQL returned ${committed.command ?? "no command"} instead of COMMIT`);
        }
        return result;
      } catch (error) {
        if (commit.dispatched) throw error;
        if (lease.slot.transactionStatus() === "I" && !admission?.expired) throw error;
        await this.rollback(client, lease.slot, error);
        throw error;
      }
    } finally {
      client.deactivate();
      if (lease.slot.inTransaction()) this.retire(lease.slot, new Error("transaction remained open"));
      lease.release();
    }
  }

  private async rollback(client: ReservedClient, slot: ConnectionSlot, error: unknown): Promise<void> {
    try {
      if (!slot.inTransaction()) throw new Error("transaction connection is no longer active");
      const rollback = await client.unsafe("ROLLBACK");
      if (rollback.command !== "ROLLBACK" || slot.transactionStatus() !== "I") {
        throw new Error("expected an idle connection after ROLLBACK");
      }
    } catch (cause) {
      const lost = new ConnectionLostError(
        new AggregateError([error, cause], "PostgreSQL did not confirm ROLLBACK", { cause: error }),
      );
      this.retire(slot, lost);
      // Raw begin preserves the callback error. Managed recovery needs a distinct
      // rejection to distinguish failed cleanup from a confirmed rollback.
      if (this.managedDriver) throw lost;
    }
  }

  async reserveSession(): Promise<PostgresSession> {
    const lease = await this.acquire();
    return new DedicatedSessionClient(lease.slot, () => this.end());
  }

  end(): Promise<void> {
    return this.closePromise ??= this.close();
  }

  private async close(): Promise<void> {
    this.closing = true;
    const error = new Error("sqlx-js: PostgreSQL pool is closed");
    while (this.waiters.length) this.waiters.shift()!.reject(error);
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    await Promise.all([...this.slots].map((slot) => slot.destroy(error)));
    this.idle.length = 0;
    this.slots.clear();
  }

  private createSlot(native: boolean): ConnectionSlot {
    const slot = new ConnectionSlot(this.config, this.options, native, this.passwordProvider);
    this.slots.add(slot);
    return slot;
  }

  private async acquire(
    native = false,
    setCancel?: (cancel: (reason?: Error) => void) => void,
    checkDispatch?: () => void,
  ): Promise<ConnectionLease> {
    if (this.closing) throw new Error("sqlx-js: PostgreSQL pool is closed");
    checkDispatch?.();
    const index = this.managedDriver === "bun"
      ? this.idle.findLastIndex((slot) => slot.native === native)
      : this.idle.length - 1;
    const idle = index === -1 ? undefined
      : index === this.idle.length - 1 ? this.idle.pop() : this.idle.splice(index, 1)[0];
    if (idle) {
      this.clearIdleTimer(idle);
      return this.lease(idle);
    }
    if (this.slots.size >= this.options.max && this.idle.length) {
      this.retire(this.idle[this.idle.length - 1]!, new Error("sqlx-js: switching PostgreSQL driver"));
    }
    if (this.slots.size < this.options.max) return this.lease(this.createSlot(native));
    return await new Promise<ConnectionLease>((resolve, reject) => {
      const waiter: AcquireWaiter = { native, bypasses: 0, resolve, reject };
      this.waiters.push(waiter);
      setCancel?.((reason) => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        reject(reason ?? queryCancelledBeforeDispatch());
      });
    });
  }

  private lease(slot: ConnectionSlot): ConnectionLease {
    slot.ref();
    let released = false;
    return {
      slot,
      release: () => {
        if (released || !this.slots.has(slot)) return;
        released = true;
        if (this.closing) {
          void slot.destroy(new Error("sqlx-js: PostgreSQL pool is closed"));
          return;
        }
        if (slot.lifetimeExpired(this.options.maxLifetimeMs)) {
          this.retire(slot, new Error("sqlx-js: PostgreSQL connection reached maxLifetimeMs"));
          return;
        }
        const first = this.waiters[0];
        if (first && first.native !== slot.native) {
          const compatible = first.bypasses < MAX_DRIVER_BYPASSES
            && [...this.slots].some(other => other.native === first.native)
            ? this.waiters.findIndex(waiter => waiter.native === slot.native)
            : -1;
          if (compatible !== -1) {
            first.bypasses++;
            this.waiters.splice(compatible, 1)[0]!.resolve(this.lease(slot));
          } else {
            this.retire(slot, new Error("sqlx-js: switching PostgreSQL driver"));
          }
          return;
        }
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(this.lease(slot));
        else this.park(slot);
      },
    };
  }

  private park(slot: ConnectionSlot): void {
    slot.unref();
    this.idle.push(slot);
    const delays = [
      this.options.idleTimeoutMs && this.options.idleTimeoutMs > 0
        ? this.options.idleTimeoutMs
        : undefined,
      slot.lifetimeRemaining(this.options.maxLifetimeMs),
    ].filter((value): value is number => value !== undefined);
    if (delays.length === 0) return;
    const timer = setTimeout(() => {
      this.retire(slot, new Error("sqlx-js: PostgreSQL idle connection retired"));
    }, Math.max(0, Math.min(...delays)));
    timer.unref?.();
    this.idleTimers.set(slot, timer);
  }

  private clearIdleTimer(slot: ConnectionSlot): void {
    const timer = this.idleTimers.get(slot);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(slot);
  }

  private retire(slot: ConnectionSlot, reason: Error): void {
    const index = this.idle.lastIndexOf(slot);
    if (index >= 0) this.idle.splice(index, 1);
    this.clearIdleTimer(slot);
    if (!this.slots.delete(slot)) return;
    void slot.destroy(reason);
    const waiter = this.waiters.shift();
    if (!waiter) return;
    if (this.closing) {
      waiter.reject(new Error("sqlx-js: PostgreSQL pool is closed"));
      return;
    }
    waiter.resolve(this.lease(this.createSlot(waiter.native)));
  }
}

class ReservedClient extends DriverQueryClient {
  private active = true;
  private initial = true;

  constructor(
    private readonly slot: ConnectionSlot,
    private readonly scope: "session" | "transaction",
  ) {
    super();
  }

  protected createQuery<Row extends Record<string, unknown>>(
    query: string,
    params: unknown[],
    parameterOids?: readonly number[],
  ): DriverQuery<Row> {
    return new DriverQuery<Row>((setCancel, checkDispatch, timing) => {
      this.assertActive();
      const allowConnect = this.initial;
      this.initial = false;
      return this.slot.query<Row>(query, params, setCancel, checkDispatch, allowConnect, parameterOids, timing);
    });
  }

  deactivate(): void {
    this.active = false;
  }

  private assertActive(): void {
    if (this.active) return;
    if (this.scope === "transaction") {
      throw new Error("sqlx-js: transaction client cannot be used after the transaction ends");
    }
    throw new Error("sqlx-js: PostgreSQL session client cannot be used after the session ends");
  }
}

class DedicatedSessionClient extends ReservedClient implements PostgresSession {
  private endPromise?: Promise<void>;

  constructor(slot: ConnectionSlot, private readonly closePool: () => Promise<void>) {
    super(slot, "session");
  }

  end(): Promise<void> {
    if (this.endPromise) return this.endPromise;
    this.deactivate();
    return this.endPromise = this.closePool();
  }
}

class ConnectionSlot {
  private client: PgClient | BunPgClient | undefined;
  private connectedAt: number | undefined;
  private tail = Promise.resolve();
  private readonly abort = new AbortController();

  constructor(
    private readonly config: ConnConfig,
    private readonly options: ParsedPostgresOptions,
    readonly native: boolean,
    private readonly passwordProvider?: () => string | Promise<string>,
  ) {}

  query<Row extends Record<string, unknown>>(
    query: string,
    params: unknown[],
    setCancel: (cancel: () => Promise<void> | void) => void,
    checkDispatch: () => void,
    allowReconnect: boolean,
    parameterOids?: readonly number[],
    timing?: MutablePostgresQueryTiming,
  ): Promise<PostgresResult<Row>> {
    const result = this.tail.then(async () => {
      checkDispatch();
      if (params.some((value) => value === undefined)) {
        throw new Error("sqlx-js: undefined is not a PostgreSQL value; pass null explicitly");
      }
      if (parameterOids && parameterOids.length !== params.length) {
        throw new Error(
          `sqlx-js: expected ${parameterOids.length} parameters, received ${params.length}`,
        );
      }
      if (timing) timing.driver = this.native ? "bun" : "wire";
      let client = this.client;
      let connectionCreated = false;
      if (!client || client.isClosed) {
        const startupAbort = new AbortController();
        setCancel(() => startupAbort.abort(queryCancelledBeforeDispatch()));
        client = await this.readyClient(allowReconnect, startupAbort.signal);
        connectionCreated = true;
      }
      let executionStartedAt: number | undefined;
      let cancellation: Promise<void> | undefined;
      try {
        const acquiredAt = performance.now();
        if (timing?.[QUERY_MEASURES_ACQUIRE] && timing[QUERY_STARTED_AT] !== undefined) {
          timing.acquireDurationMs = acquiredAt - timing[QUERY_STARTED_AT];
          timing.connectionCreated = connectionCreated;
        }
        const values: unknown[][] = [];
        const materializeRow = (payload: Uint8Array, fields: readonly FieldDescription[]) =>
          decodeDataRow<Row>(payload, fields, this.options.parsers, values, query);
        const serialize = (oids: readonly number[]) => {
          const encoded = params.map((value, index) => encodeParameter(value, this.options, oids[index]));
          // Adaptive queries still have a Bind/Execute boundary after Describe.
          if (!parameterOids) checkDispatch();
          return encoded;
        };
        const encoded = params.length && parameterOids ? serialize(parameterOids) : [];
        checkDispatch();
        setCancel(() => {
          const request = client.cancel();
          if (request) {
            cancellation = request;
            return request;
          }
        });
        executionStartedAt = performance.now();
        if (timing) timing[QUERY_DISPATCHED_AT] = executionStartedAt;
        let raw;
        if (client instanceof BunPgClient) {
          const result = await client.execute(query, encoded, parameterOids ?? []);
          const rows = result.rows.map((row) =>
            decodeTextRow<Row>(row, result.columns, this.options.parsers, values, query)
          );
          raw = { rows, tag: result.tag };
        } else if (params.length === 0) {
          raw = await client.execParamsText(query, [], materializeRow);
        } else if (parameterOids) {
          raw = await client.execKnownParamsText(query, parameterOids, encoded, materializeRow);
        } else {
          raw = await client.execParamsTextWithSerializer(query, serialize, materializeRow);
        }
        return resultWithMetadata(raw.rows, values, raw.tag);
      } catch (error) {
        if (error instanceof ConnectionLostError || client.isClosed) {
          this.client = undefined;
          this.connectedAt = undefined;
          client.destroy(error instanceof Error ? error : undefined);
        }
        throw error;
      } finally {
        setCancel(() => {});
        // PostgreSQL targets the backend, so a late CancelRequest can hit its next statement.
        if (cancellation && !client.isClosed) {
          try {
            await abortable(cancellation, this.abort.signal);
          } catch {
            client.destroy();
          }
        }
        if (timing && executionStartedAt !== undefined) {
          timing.executionDurationMs = performance.now() - executionStartedAt;
        }
      }
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async destroy(reason: Error): Promise<void> {
    if (!this.abort.signal.aborted) this.abort.abort(reason);
    const client = this.client;
    this.client = undefined;
    this.connectedAt = undefined;
    client?.destroy(reason);
    await this.tail;
  }

  ref(): void {
    if (this.client instanceof PgClient) this.client.ref();
  }

  unref(): void {
    if (this.client instanceof PgClient) this.client.unref();
  }

  lifetimeExpired(maxLifetimeMs: number | undefined): boolean {
    return this.lifetimeRemaining(maxLifetimeMs) === 0;
  }

  inTransaction(): boolean {
    const status = this.transactionStatus();
    return status === "T" || status === "E";
  }

  transactionStatus(): string | undefined {
    return this.client instanceof PgClient ? this.client.transactionStatus : undefined;
  }

  lifetimeRemaining(maxLifetimeMs: number | undefined): number | undefined {
    if (!maxLifetimeMs || this.connectedAt === undefined) return undefined;
    return Math.max(0, maxLifetimeMs - (Date.now() - this.connectedAt));
  }

  private async readyClient(allowReconnect: boolean, operationSignal: AbortSignal): Promise<PgClient | BunPgClient> {
    if (this.client && !this.client.isClosed) return this.client;
    const timeoutMs = effectiveConnectTimeoutMs(this.config);
    const connectHost = this.config.hostaddr ?? this.config.host;
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort(new Error(
        `sqlx-js: connect timeout to ${connectHost}:${this.config.port} after ${timeoutMs}ms `
        + "(includes password + TCP + TLS + authentication)",
      ));
    }, timeoutMs);
    const signal = AbortSignal.any([
      this.abort.signal,
      operationSignal,
      deadline.signal,
    ]);
    try {
      if (signal.aborted) throw abortReason(signal);
      if (!allowReconnect) {
        throw new ConnectionLostError(new Error("transaction connection is closed"));
      }
      const config = { ...this.config };
      if (this.passwordProvider) {
        const password = await abortable(this.passwordProvider(), signal);
        if (typeof password !== "string") {
          throw new Error("sqlx-js: password provider must resolve to a string");
        }
        config.password = password;
        config.passwordSource = "option";
      }
      if (signal.aborted) throw abortReason(signal);
      const client = this.native ? new BunPgClient(config) : new PgClient(config);
      this.client = client;
      const onAbort = () => client.destroy(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await client.connect();
        this.connectedAt = Date.now();
        return client;
      } catch (error) {
        if (client instanceof BunPgClient) client.destroy();
        if (this.client === client) this.client = undefined;
        throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("sqlx-js: PostgreSQL connection slot is closed");
}

async function abortable<T>(value: T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve(value), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
