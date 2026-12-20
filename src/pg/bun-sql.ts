import { resolveConnectionPasswordAsync, type ConnConfig } from "./connection-resolver";
import { assertSupportedPostgresVersion, ConnectionLostError } from "./wire";
import { toPgError } from "../runtime-errors";

type RawRows = (Buffer | null)[][];

export function validateBunOptions(config: ConnConfig): void {
  if (typeof Bun === "undefined" || !Bun.SQL || !Bun.semver.satisfies(Bun.version, ">=1.5.0")) {
    throw new Error('sqlx-js: driver "bun" requires Bun >= 1.5.0');
  }
  if (config.hostaddr || config.startupOptions || config.sslCert || config.sslKey || config.sslRootCert
    || config.keepAliveMs !== undefined || config.onNotice) {
    throw new Error(
      'sqlx-js: hostaddr, startupOptions, TLS certificate files, keepAliveMs and onNotice require driver "wire"',
    );
  }
}

export class BunPgClient {
  private pool?: Bun.SQL;
  private reserved?: Bun.ReservedSQL;
  private pending?: Bun.SQL.Query<RawRows>;
  private readonly abort = new AbortController();
  isClosed = false;

  constructor(private readonly config: ConnConfig) {}

  async connect(): Promise<void> {
    const config = this.config;
    const signal = this.abort.signal;
    const password = await resolveConnectionPasswordAsync(config, { signal });
    signal.throwIfAborted();
    const mode = config.sslmode ?? "prefer";
    // An explicit URL keeps Bun from merging unrelated DATABASE_URL settings.
    this.pool = new Bun.SQL(`postgres://localhost?sslmode=${mode}`, {
      hostname: config.host,
      port: config.port,
      database: config.database,
      username: config.user,
      password,
      ...(mode === "verify-ca" || mode === "verify-full" ? { tls: { rejectUnauthorized: true } } : {}),
      max: 1,
      prepare: false,
      idleTimeout: 0,
      maxLifetime: 0,
      connectionTimeout: 0,
      connection: {
        ...config.startupParameters,
        ...(config.applicationName ? { application_name: config.applicationName } : {}),
        ...(config.statementTimeoutMs === undefined ? {} : { statement_timeout: config.statementTimeoutMs }),
        client_encoding: "UTF8",
        DateStyle: "ISO",
        TimeZone: "UTC",
        default_transaction_read_only: "on",
      },
      onclose: () => { this.isClosed = true; },
    });
    this.reserved = await this.pool.reserve({ signal });
    const [row] = await this.reserved<{
      version: string; role: string; zone: string; style: string; readonly: string;
    }[]>`
      SELECT pg_catalog.current_setting('server_version') AS version, current_user AS role,
             pg_catalog.current_setting('TimeZone') AS zone, pg_catalog.current_setting('DateStyle') AS style,
             pg_catalog.current_setting('transaction_read_only') AS readonly
    `;
    assertSupportedPostgresVersion(row?.version);
    const expected = config.startupParameters?.role;
    if (expected !== undefined && row?.role !== expected) {
      throw new ConnectionLostError(new Error("PostgreSQL session role does not match the configured role"));
    }
    if (row?.zone !== "UTC" || !/^ISO(?:,|$)/i.test(row.style) || row.readonly !== "on") {
      throw new ConnectionLostError(new Error("Bun.SQL requires read-only transactions, UTC and ISO DateStyle"));
    }
  }

  async execute(query: string, params: (string | null)[], oids: readonly number[]) {
    const sql = this.reserved!;
    if (this.isClosed) throw new ConnectionLostError(new Error("sqlx-js: Bun SQL operation interrupted"));
    try {
      // Standalone unsafe(text) uses the simple protocol and permits multiple statements.
      this.pending = (params.length
        ? sql.unsafe<RawRows>(query, params)
        : sql<RawRows>`${sql.unsafe(query)}`).raw();
      const result = await this.pending;
      if (result.command !== "SELECT") {
        throw new Error("sqlx-js: expected a read-only SELECT. Run sqlx-js prepare --verify");
      }
      const types = result.statement?.types;
      if ((types?.length ?? 0) !== oids.length || types?.some((oid, i) => oid !== oids[i])) {
        throw new Error("sqlx-js: PostgreSQL parameter types differ from queryDescriptors. Run sqlx-js prepare --verify");
      }
      return { rows: result, columns: result.columns!, tag: `SELECT ${result.count}` };
    } catch (cause) {
      const lost = this.isClosed;
      this.destroy();
      const error = toPgError(cause);
      if (error) throw error;
      if (cause instanceof Error && lost) throw new ConnectionLostError(cause);
      throw cause;
    } finally {
      this.pending = undefined;
    }
  }

  cancel(): void {
    try {
      this.pending?.cancel();
    } finally {
      this.destroy();
    }
  }

  destroy(reason?: Error): void {
    if (this.abort.signal.aborted) return;
    this.isClosed = true;
    this.abort.abort(reason);
    void this.pool?.close({ timeout: 0 }).catch(() => {});
  }
}
