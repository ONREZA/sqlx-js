import { expect, test } from "bun:test";
import { createClient, createSqlClient } from "../src/postgres-runtime";
import { RUNTIME_DESCRIPTOR_VERSION_FENCE } from "../src/artifact-versions";
import { DEFAULT_TEMPORAL_POLICY } from "../src/temporal";
import { queryId } from "../src/query-id";

const url = process.env.SQLX_JS_TEST_DATABASE_URL?.trim();
const integration = url ? test : test.skip;

const queryDescriptors = {
  ...RUNTIME_DESCRIPTOR_VERSION_FENCE,
  temporal: DEFAULT_TEMPORAL_POLICY,
  configHash: "recovery",
  types: {},
  profiles: {},
  queries: {},
};

for (const driver of ["wire", "bun"] as const) {
  integration(`${driver} rejects unmanaged transactions before returning the backend to the pool`, async () => {
    const db = createSqlClient(url, { driver, queryDescriptors, max: 1 });
    try {
      await expect(db.sql.execute("BEGIN")).rejects.toThrow("sql.transaction");
      await expect(db.sql.execute("START TRANSACTION READ ONLY")).rejects.toThrow("sql.transaction");
      const txid = "SELECT pg_catalog.txid_current() AS id";
      expect(await db.sql.one(txid)).not.toEqual(await db.sql.one(txid));
    } finally {
      await db.close();
    }
  });

  integration(`${driver} cancels a queued timeout without interrupting the owning transaction`, async () => {
    const db = createSqlClient(url, { driver, queryDescriptors, max: 1 });
    try {
      await db.sql.transaction(async tx => {
        await expect(db.sql.with({ timeoutMs: 30 })("SELECT 1")).rejects.toMatchObject({
          name: "QueryTimeoutError", phase: "execution", outcome: "not_sent",
        });
        expect(await tx.one("SELECT 2 AS value")).toEqual({ value: 2 });
      });
      expect(db.snapshot()).toMatchObject({ generation: 1, activeOperations: 0 });
    } finally {
      await db.close();
    }
  });
}

integration("a lost backend cannot confirm rollback after a transaction deadline", async () => {
  const db = createSqlClient(url, { max: 1, cancelGraceMs: 200 });
  const control = createClient(url);
  try {
    await db.ready();
    await control.unsafe("SELECT 1");
    let terminated = false;
    await expect(db.sql.transaction({ timeoutMs: 300 }, async tx => {
      const { pid } = await tx.one("SELECT pg_catalog.pg_backend_pid() AS pid") as { pid: number };
      const rows = await control.unsafe("SELECT pg_catalog.pg_terminate_backend($1, 2000) AS ok", [pid]);
      terminated = rows[0]?.ok === true;
      await new Promise<void>(() => {});
    })).rejects.toMatchObject({ name: "TransactionTimeoutError", outcome: "unknown" });
    expect(terminated).toBe(true);
    expect(db.snapshot().generation).toBe(2);
    expect(await db.sql.one("SELECT 2 AS value")).toEqual({ value: 2 });
  } finally {
    await Promise.all([db.close(), control.end()]);
  }
});

integration("an unconfirmed rollback preserves both errors and retires the lost connection", async () => {
  const db = createSqlClient(url, { max: 1 });
  const control = createClient(url);
  const failure = new Error("application failure");
  try {
    const transaction = db.sql.transaction(async tx => {
      const { pid } = await tx.one("SELECT pg_catalog.pg_backend_pid() AS pid") as { pid: number };
      await control.unsafe("SELECT pg_catalog.pg_terminate_backend($1, 2000)", [pid]);
      throw failure;
    });
    await expect(transaction).rejects.toMatchObject({
      name: "ConnectionLostError",
      cause: { cause: failure, errors: [failure, expect.any(Error)] },
    });
    await db.ping();
  } finally {
    await Promise.all([db.close(), control.end()]);
  }
});

integration("a stalled savepoint callback does not hold a connection through the cancellation grace period", async () => {
  const db = createSqlClient(url, { max: 1, cancelGraceMs: 500 });
  const resume = Promise.withResolvers<void>();
  let lateQuery: Promise<unknown> | undefined;
  try {
    await db.ready();
    await expect(db.sql.transaction({ timeoutMs: 150 }, async tx => {
      await tx.savepoint(async sp => {
        lateQuery = resume.promise.then(() => sp("SELECT 1"));
        await lateQuery;
      });
    })).rejects.toMatchObject({ name: "TransactionTimeoutError", outcome: "rolled_back" });
    expect(db.snapshot().generation).toBe(1);
    await db.ping();
    resume.resolve();
    await expect(lateQuery!).rejects.toThrow("no longer active");
  } finally {
    resume.resolve();
    await db.close();
  }
});

integration("an expired transaction waiting for BEGIN leaves the slot owner untouched", async () => {
  const db = createSqlClient(url, { max: 1, cancelGraceMs: 30 });
  let entered = false;
  try {
    await db.sql.transaction(async tx => {
      await expect(db.sql.transaction({ timeoutMs: 30 }, async () => { entered = true; }))
        .rejects.toMatchObject({ name: "TransactionTimeoutError", outcome: "rolled_back" });
      expect(await tx.one("SELECT 1 AS value")).toEqual({ value: 1 });
    });
    await db.ping();
    expect(db.snapshot().generation).toBe(1);
    expect(entered).toBe(false);
  } finally {
    await db.close();
  }
});

integration("a deadline before query admission leaves a warm generation intact", async () => {
  const db = createSqlClient(url, {
    max: 1,
    onLifecycle(event) {
      if (event.kind === "query-start" && !event.queryName) Bun.sleepSync(30);
    },
  });
  try {
    await db.ready();
    await expect(db.sql.with({ timeoutMs: 5 })("SELECT 1")).rejects.toMatchObject({
      name: "QueryTimeoutError", outcome: "not_sent",
    });
    expect(db.snapshot().generation).toBe(1);
  } finally {
    await db.close();
  }
});

for (const mode of ["sync", "detached savepoint"] as const) {
  integration(`a timeout during ${mode} work rolls back before COMMIT`, async () => {
    const db = createSqlClient(url, { max: 1, cancelGraceMs: 500 });
    const resume = Promise.withResolvers<void>();
    let savepointStarted = false;
    try {
      await db.sql.execute("CREATE TEMP TABLE pending_writes (id int)");
      await expect(db.sql.transaction({ timeoutMs: 150 }, async tx => {
        await tx.execute("INSERT INTO pending_writes VALUES (1)");
        if (mode === "sync") {
          Bun.sleepSync(170);
          return;
        }
        void tx.savepoint(async sp => {
          await sp.execute("INSERT INTO pending_writes VALUES (2)");
          savepointStarted = true;
          await resume.promise;
        }).catch(() => {});
      })).rejects.toMatchObject({ name: "TransactionTimeoutError", outcome: "rolled_back" });
      if (mode === "detached savepoint") expect(savepointStarted).toBe(true);
      expect(await db.sql("SELECT * FROM pending_writes")).toEqual([]);
      expect(db.snapshot().generation).toBe(1);
    } finally {
      resume.resolve();
      await db.close();
    }
  });
}

integration("expiring during connection setup cancels only the pending BEGIN", async () => {
  let connecting = false;
  const db = createSqlClient(url, {
    max: 2,
    cancelGraceMs: 40,
    password: async () => {
      if (connecting) return await new Promise<string>(() => {});
      connecting = true;
      return decodeURIComponent(new URL(url!).password);
    },
  });
  try {
    await db.sql.transaction(async tx => {
      await expect(db.sql.transaction({ timeoutMs: 40 }, async () => {}))
        .rejects.toMatchObject({ name: "TransactionTimeoutError", outcome: "rolled_back" });
      expect(await tx.one("SELECT 1 AS value")).toEqual({ value: 1 });
    });
    expect(db.snapshot().generation).toBe(1);
  } finally {
    await db.close();
  }
});

for (const mode of ["descriptor", "adaptive"] as const) {
  integration(`a slow ${mode} serializer cannot dispatch an expired write`, async () => {
    const table = `sqlx_js_deadline_${crypto.randomUUID().replaceAll("-", "")}`;
    const insert = `INSERT INTO ${table} VALUES ($1)`;
    const control = createClient(url);
    let encoded = false;
    const db = createSqlClient(url, {
      max: 1,
      queryDescriptors: {
        ...queryDescriptors,
        queries: mode === "descriptor" ? { [queryId(insert)]: { params: [23] } } : {},
      },
      types: {
        int4: {
          to: 23, from: 23, parse: Number,
          serialize(value) {
            Bun.sleepSync(100);
            encoded = true;
            return String(value);
          },
        },
      },
    });
    try {
      await control.unsafe(`CREATE TABLE ${table} (id int)`);
      await db.ready();
      await expect(db.sql.with({ timeoutMs: 60 }).execute(insert, 123)).rejects.toMatchObject({
        name: "QueryTimeoutError", outcome: mode === "descriptor" ? "not_sent" : "unknown",
      });
      expect(encoded).toBe(true);
      await db.close();
      expect(await control.unsafe(`SELECT * FROM ${table}`)).toEqual([]);
    } finally {
      await db.close();
      try {
        await control.unsafe(`DROP TABLE IF EXISTS ${table}`);
      } finally {
        await control.end();
      }
    }
  });
}

for (const stage of ["serialize", "parse", "transaction"] as const) {
  integration(`an abort during ${stage} cannot cancel the next statement on the same backend`, async () => {
    let controller: AbortController | undefined;
    const db = createSqlClient(url, {
      max: 1,
      types: {
        int4: {
          to: 23, from: 23,
          serialize(value) {
            if (stage === "serialize") controller?.abort();
            return String(value);
          },
          parse(value) {
            if (stage !== "serialize") controller?.abort();
            return Number(value);
          },
        },
      },
    });
    try {
      await db.ready();
      for (let i = 0; i < 5; i++) {
        controller = new AbortController();
        const { signal } = controller;
        const query = "SELECT $1::integer AS value";
        const operation = stage === "transaction"
          ? db.sql.transaction({ signal }, tx => tx(query, i))
          : db.sql.with({ signal })(query, i);
        await expect(operation).rejects.toMatchObject({ name: "QueryAbortedError" });
        controller = undefined;
        expect(await db.sql.one("SELECT 1 AS value FROM pg_catalog.pg_sleep(0.01)")).toEqual({ value: 1 });
      }
      expect(db.snapshot().generation).toBe(1);
    } finally {
      await db.close();
    }
  });
}
