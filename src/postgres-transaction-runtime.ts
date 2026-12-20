import { queryId } from "./query-id";
import type { PostgresQueryClient, PostgresQueryTiming, TransactionAdmission } from "./pg/driver";
import type {
  RuntimeClient,
  RuntimeQueryRequest,
  RuntimeQueryResult,
} from "./runtime";

export type PendingQuery = PromiseLike<RuntimeQueryResult> & {
  readonly dispatched?: boolean;
  checkBeforeDispatch?: () => void;
  cancel?: () => unknown;
  execute?: () => PendingQuery;
  timing?: PostgresQueryTiming;
};

export type TransactionState = TransactionAdmission & {
  deadlineAt?: number;
  expire?: () => void;
  pending: Set<PendingQuery>;
  interrupt: {
    promise: Promise<never>;
    reject(error: unknown): void;
  };
  nextSavepoint: number;
};

export type TransactionRuntimeHost<Generation> = {
  readonly fileRoot: string;
  readonly reloadSqlFiles: boolean;
  readonly sqlFiles?: Readonly<Record<string, string>>;
  executeTransactionQuery(
    generation: Generation,
    client: PostgresQueryClient,
    state: TransactionState,
    request: RuntimeQueryRequest,
  ): Promise<RuntimeQueryResult>;
  executeTransactionControl(
    client: PostgresQueryClient,
    state: TransactionState,
    query: string,
  ): Promise<void>;
  checkTransactionState(state: TransactionState): void;
};

export class TransactionRuntimeClient<Generation> implements RuntimeClient {
  readonly fileRoot: string;
  readonly reloadSqlFiles: boolean;
  readonly sqlFiles?: Readonly<Record<string, string>>;
  private aborted = false;
  private active = true;
  private childSavepointActive = false;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly runtime: TransactionRuntimeHost<Generation>,
    private readonly generation: Generation,
    private readonly client: PostgresQueryClient,
    private readonly state: TransactionState,
    private readonly scope: "transaction" | "savepoint" = "transaction",
  ) {
    this.fileRoot = runtime.fileRoot;
    this.reloadSqlFiles = runtime.reloadSqlFiles;
    this.sqlFiles = runtime.sqlFiles;
  }

  async run<R>(fn: (client: RuntimeClient) => Promise<R>): Promise<R> {
    this.runtime.checkTransactionState(this.state);
    try {
      return await Promise.race([fn(this), this.state.interrupt.promise]);
    } finally {
      this.active = false;
      while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
      // A child can outlive its callback. Recheck before COMMIT or RELEASE.
      this.runtime.checkTransactionState(this.state);
    }
  }

  private assertActive(): void {
    if (!this.active) {
      throw new Error(this.scope === "transaction"
        ? "sqlx-js.transaction: scoped executor is no longer active"
        : "sqlx-js.savepoint: the savepoint executor is no longer active");
    }
    if (this.aborted) {
      throw new Error("sqlx-js.savepoint: the savepoint is aborted; return from its callback to roll it back");
    }
    if (this.childSavepointActive) {
      throw new Error(this.scope === "transaction"
        ? "sqlx-js.transaction: use the savepoint callback executor while a savepoint is active"
        : "sqlx-js.savepoint: use the nested callback executor while a child savepoint is active");
    }
  }

  async query(query: string, params: unknown[]): Promise<RuntimeQueryResult> {
    return await this.execute({
      query,
      params,
      observedQuery: query,
      observedParams: params,
      metadata: { queryId: queryId(query) },
    });
  }

  async execute(request: RuntimeQueryRequest): Promise<RuntimeQueryResult> {
    this.assertActive();
    const pending = this.runtime.executeTransactionQuery(this.generation, this.client, this.state, request);
    this.inFlight.add(pending);
    try {
      return await pending;
    } catch (error) {
      if (this.scope === "savepoint" && !this.state.expired) this.aborted = true;
      throw error;
    } finally {
      this.inFlight.delete(pending);
    }
  }

  async transaction<R>(): Promise<R> {
    throw new Error("sqlx-js.transaction: nested transactions are not supported");
  }

  async savepoint<R>(fn: (client: RuntimeClient) => Promise<R>): Promise<R> {
    this.assertActive();
    this.childSavepointActive = true;
    const pending = this.executeSavepoint(fn);
    this.inFlight.add(pending);
    try {
      return await pending;
    } finally {
      this.inFlight.delete(pending);
      this.childSavepointActive = false;
    }
  }

  private async executeSavepoint<R>(fn: (client: RuntimeClient) => Promise<R>): Promise<R> {
    const { runtime, client, state } = this;
    runtime.checkTransactionState(state);
    const name = `sqlx_js_${state.nextSavepoint++}`;
    await runtime.executeTransactionControl(client, state, `SAVEPOINT ${name}`);
    const child = new TransactionRuntimeClient(runtime, this.generation, client, state, "savepoint");
    let outcome: { ok: true; value: R } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, value: await child.run(fn) };
    } catch (error) {
      runtime.checkTransactionState(state);
      outcome = { ok: false, error };
    }
    if (!outcome.ok || child.aborted) {
      await runtime.executeTransactionControl(client, state, `ROLLBACK TO SAVEPOINT ${name}`);
    }
    await runtime.executeTransactionControl(client, state, `RELEASE SAVEPOINT ${name}`);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }

  async close(): Promise<void> {}
}
