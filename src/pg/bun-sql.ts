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
      },
      onclose: () => { this.isClosed = true; },
    });
    this.reserved = await this.pool.reserve({ signal });
    const [row] = await this.reserved<{ version: string; role: string }[]>`
      SELECT pg_catalog.current_setting('server_version') AS version, current_user AS role
    `;
    assertSupportedPostgresVersion(row?.version);
    this.assertRole(row?.role);
  }

  private assertRole(role: string | undefined): void {
    const expected = this.config.startupParameters?.role;
    if (expected !== undefined && role !== expected) {
      throw new ConnectionLostError(new Error("PostgreSQL session role does not match the configured role"));
    }
  }

  async execute(query: string, params: (string | null)[], oids: readonly number[]) {
    const sql = this.reserved!;
    // Bun reports parameter OIDs only after execution. Keep writes uncommitted
    // until the server has confirmed the generated contract.
    const guarded = params.length > 0;
    try {
      if (guarded) await this.run(sql<RawRows>`BEGIN`);
      // Standalone unsafe(text) uses the simple protocol and permits multiple statements.
      const result = await this.run(guarded
        ? sql.unsafe<RawRows>(query, params)
        : sql<RawRows>`${sql.unsafe(query)}`);
      const types = result.statement?.types;
      if (guarded && (!types || types.length !== oids.length || types.some((oid, i) => oid !== oids[i]))) {
        throw new Error("sqlx-js: PostgreSQL parameter types differ from queryDescriptors. Run sqlx-js prepare --verify");
      }
      const command = result.command ?? "";
      if (command === "BEGIN" || command === "START TRANSACTION") {
        throw new Error("sqlx-js: use sql.transaction() to start a transaction");
      }
      if (guarded && (await this.run(sql<RawRows>`COMMIT`)).command !== "COMMIT") {
        throw new Error("sqlx-js: PostgreSQL did not confirm COMMIT");
      }
      // Bun does not surface ParameterStatus. Check after COMMIT has cleared local settings.
      const [settings] = await this.run(sql<RawRows>`
        SELECT pg_catalog.current_setting('TimeZone'), pg_catalog.current_setting('DateStyle'), current_user
      `);
      this.assertRole(settings?.[2]?.toString());
      if (settings?.[0]?.toString() !== "UTC" || !/^ISO(?:,|$)/i.test(settings[1]?.toString() ?? "")) {
        throw new ConnectionLostError(new Error("PostgreSQL session requires UTC TimeZone and ISO DateStyle"));
      }
      const counted = /^(SELECT|INSERT|UPDATE|DELETE|MERGE|MOVE|FETCH|COPY)$/.test(command);
      return {
        rows: result,
        columns: result.columns!,
        tag: counted ? `${command} ${result.count}` : command,
      };
    } catch (cause) {
      const lost = this.isClosed;
      // Closing rolls back an unfinished guard and discards unknown session state.
      this.destroy();
      const error = toPgError(cause);
      if (error) throw error;
      if (cause instanceof Error && lost) throw new ConnectionLostError(cause);
      throw cause;
    }
  }

  private async run(query: Bun.SQL.Query<RawRows>) {
    if (this.isClosed) throw new Error("sqlx-js: Bun SQL operation interrupted");
    this.pending = query.raw();
    try {
      return await this.pending;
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
