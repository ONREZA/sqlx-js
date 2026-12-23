import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatWatchEvent,
  prepareWatchedOnce,
  shouldWatchFile,
  watchErrorEvents,
  type WatchOptions,
  type WatchState,
} from "../src/commands/watch";
import { PrepareFatalError, type PrepareIncrementalInput, type PrepareResult, type PrepareSession } from "../src/commands/prepare";
import { profileFingerprint } from "../src/cache";
import { formatDatabaseTarget } from "../src/pg/target-summary";
import { scanFile, type QueryCallSite, type ScanSourceFile } from "../src/scan/scanner";

const target = {
  database: "watch",
  user: "watch",
  serverVersion: "18.0",
  searchPath: "public",
  currentSchema: "public",
  catalogFunctions: 0,
  catalogEnums: 0,
};

function inlineSite(file: string, query: string, paramCount = 0): QueryCallSite {
  return { file, line: 1, column: 1, query, paramCount, kind: "inline", origin: "execution" };
}

function result(entries = 1): PrepareResult {
  return {
    target,
    sites: entries,
    entries,
    failures: 0,
    pruned: 0,
    functions: 0,
    enums: 0,
    databaseErrors: 0,
    diagnostics: [],
  };
}

function session(name: string, closed: string[]): PrepareSession {
  return {
    client: { end: async () => { closed.push(name); } } as unknown as PrepareSession["client"],
    connection: {
      host: "watch",
      port: 5432,
      user: "watch",
      password: "",
      database: "watch",
    },
    target,
    schema: {} as PrepareSession["schema"],
    userCfg: {},
    profiles: new Map(),
  };
}

function opts(): WatchOptions {
  return {
    root: ".",
    databaseUrl: "postgres://example",
    cacheDir: ".sqlx-js",
    dtsPath: "sqlx-js-env.d.ts",
    check: false,
  };
}

test("prepareWatchedOnce reuses its session when config is unchanged", async () => {
  const closed: string[] = [];
  const opened: string[] = [];
  const logs: string[] = [];
  let prepares = 0;
  const state: WatchState = { session: null };
  const currentOpts = opts();

  const deps = {
    loadConfig: async () => ({}),
    scanProject: async () => [],
    findSourceFiles: async () => [],
    openSession: async () => {
      opened.push("s1");
      return session("s1", closed);
    },
    prepareOnce: async () => {
      prepares++;
      return result();
    },
  };

  await prepareWatchedOnce(currentOpts, state, (message) => logs.push(message), () => {}, deps);
  await prepareWatchedOnce(currentOpts, state, (message) => logs.push(message), () => {}, deps);

  expect(prepares).toBe(2);
  expect(opened).toEqual(["s1"]);
  expect(closed).toEqual([]);
  expect(logs.filter((message) => message.startsWith("target:"))).toHaveLength(1);
});

test("prepareWatchedOnce resets the session when config changes", async () => {
  const closed: string[] = [];
  const opened: string[] = [];
  const state: WatchState = { session: session("old", closed) };
  state.session!.userCfg = { scan: { include: ["old.ts"] } };
  const currentOpts = opts();

  const deps = {
    loadConfig: async () => ({ scan: { include: ["new.ts"] } }),
    scanProject: async () => [],
    findSourceFiles: async () => [],
    openSession: async () => {
      opened.push("new");
      return session("new", closed);
    },
    prepareOnce: async (_opts: WatchOptions, current: PrepareSession) => {
      expect(state.session).toBe(current);
      return result();
    },
  };

  await prepareWatchedOnce(currentOpts, state, () => {}, () => {}, deps);

  expect(closed).toEqual(["old"]);
  expect(opened).toEqual(["new"]);
});

test("watch reuses unchanged fingerprints and scans only the changed source", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-"));
  const closed: string[] = [];
  const state: WatchState = { session: null };
  const oldA = inlineSite("a.ts", "SELECT ARRAY[COALESCE($1::text, 'x')] AS values", 1);
  const newA = {
    ...oldA,
    nullableParams: [1],
    resultAssertions: { values: { elements: "non-null" as const } },
  };
  const stableB = {
    ...inlineSite("b.ts", "SELECT 3"),
    profiles: ["api", "worker"],
  };
  const inputs: PrepareIncrementalInput[] = [];
  writeFileSync(join(root, "a.ts"), "export {};\n");
  writeFileSync(join(root, "b.ts"), "export {};\n");
  try {
    const currentOpts = { ...opts(), root };
    const deps = {
      loadConfig: async () => ({}),
      openSession: async () => session("watch", closed),
      scanProject: async () => [oldA, stableB],
      scanFile: async ({ path }: ScanSourceFile) => path.endsWith("a.ts") ? [newA] : [stableB],
      findSourceFiles: async () => [join(root, "a.ts"), join(root, "b.ts")].map((path) => ({ path })),
      prepareOnce: async (...args: unknown[]) => {
        inputs.push(args[5] as PrepareIncrementalInput);
        return result(2);
      },
    };

    await prepareWatchedOnce(currentOpts, state, () => {}, () => {}, deps);
    await prepareWatchedOnce(currentOpts, state, () => {}, () => {}, deps, ["a.ts"]);

    expect(inputs[1]!.sites?.find((site) => site.file === "a.ts")?.nullableParams).toEqual([1]);
    expect(inputs[1]!.sites?.find((site) => site.file === "a.ts")?.resultAssertions).toEqual({
      values: { elements: "non-null" },
    });
    expect(inputs[1]!.reuseCacheFps).toEqual(new Set([
      profileFingerprint("api", "SELECT 3"),
      profileFingerprint("worker", "SELECT 3"),
    ]));
    expect(inputs[0]!.reuseErrorCatalog).toBe(false);
    expect(inputs[1]!.reuseEnumCatalog).toBe(true);
    expect(inputs[1]!.reuseErrorCatalog).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each(["conflict", "validation", "reopen", "load"])(
  "watch retries the full graph and both catalogs after a failed %s step",
  async (failure) => {
    const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-catalogs-"));
    const state: WatchState = { session: null };
    const inputs: PrepareIncrementalInput[] = [];
    let pass = 0;
    const config = () => pass > 0 && failure === "reopen"
      ? { errorCatalog: { output: "errors.ts", schemas: ["changed"] } }
      : {};
    const deps = {
      loadConfig: async () => {
        if (pass === 1 && failure === "load") throw new Error("load");
        return config();
      },
      openSession: async () => {
        if (pass === 1 && failure === "reopen") throw new Error("reopen");
        return { ...session("watch", []), userCfg: config() };
      },
      scanProject: async () => [inlineSite("a.ts", `SELECT ${pass}`)],
      findSourceFiles: async () => [{ path: join(root, "a.ts") }],
      prepareOnce: async (...args: unknown[]) => {
        inputs.push(args[5] as PrepareIncrementalInput);
        if (pass === 1 && failure === "conflict") throw new PrepareFatalError("introspect", "error-catalog-conflict");
        return { ...result(), failures: pass === 1 ? 1 : 0 };
      },
    };
    const prepare = (file: string) => prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, [file]);
    try {
      writeFileSync(join(root, "other.ts"), "export {};\n");
      await prepare("a.ts");
      pass = 1;
      const failed = prepare(failure === "reopen" ? "sqlx-js.config.ts" : "tsconfig.json");
      if (failure === "validation") expect((await failed).failures).toBe(1);
      else await expect(failed).rejects.toThrow(failure);

      pass = 2;
      await prepare("other.ts");
      expect(inputs.at(-1)?.sites?.[0]?.query).toBe("SELECT 2");
      expect(inputs.at(-1)?.reuseCacheFps?.size).toBe(0);
      expect(inputs.at(-1)?.reuseEnumCatalog).toBe(false);
      expect(inputs.at(-1)?.reuseErrorCatalog).toBe(false);

      pass = 3;
      await prepare("other.ts");
      expect(inputs.at(-1)?.reuseCacheFps).toEqual(new Set([profileFingerprint(undefined, "SELECT 2")]));
      expect(inputs.at(-1)?.reuseEnumCatalog).toBe(true);
      expect(inputs.at(-1)?.reuseErrorCatalog).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each(["scan", "publication", "validation"])("watch retries only dirty sites after incremental %s failure", async (failure) => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-fatal-"));
  const state: WatchState = { session: null };
  const oldA = inlineSite("a.ts", "SELECT old");
  const newA = { ...oldA, query: "SELECT new" };
  const stableB = inlineSite("b.ts", "SELECT stable");
  const inputs: PrepareIncrementalInput[] = [];
  let fail = false;
  writeFileSync(join(root, "a.ts"), "export {};\n");
  writeFileSync(join(root, "b.ts"), "export {};\n");
  try {
    const deps = {
      loadConfig: async () => ({}),
      openSession: async () => session("watch", []),
      scanProject: async () => [oldA, stableB],
      scanFile: async ({ path }: ScanSourceFile) => {
        if (fail && failure === "scan") throw new Error("scan");
        return path.endsWith("a.ts") ? [newA] : [stableB];
      },
      findSourceFiles: async () => [join(root, "a.ts"), join(root, "b.ts")].map((path) => ({ path })),
      prepareOnce: async (...args: unknown[]) => {
        inputs.push(args[5] as PrepareIncrementalInput);
        if (fail && failure === "publication") throw new Error("publication");
        return { ...result(2), failures: fail ? 1 : 0 };
      },
    };
    const currentOpts = { ...opts(), root };

    await prepareWatchedOnce(currentOpts, state, () => {}, () => {}, deps);
    fail = true;
    const failed = prepareWatchedOnce(currentOpts, state, () => {}, () => {}, deps, ["a.ts"]);
    if (failure === "validation") expect((await failed).failures).toBe(1);
    else await expect(failed).rejects.toThrow(failure);
    fail = false;
    await prepareWatchedOnce(currentOpts, state, () => {}, () => {}, deps, ["b.ts"]);

    expect(inputs.at(-1)?.reuseErrorCatalog).toBe(true);
    expect(inputs.at(-1)?.reuseEnumCatalog).toBe(true);
    expect(inputs.at(-1)?.sites?.map((site) => site.query).sort()).toEqual([
      "SELECT new",
      "SELECT stable",
    ]);
    expect(inputs.at(-1)?.reuseCacheFps).not.toContain(profileFingerprint(undefined, "SELECT new"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch fully rescans consumers when a local client binding changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-client-"));
  const state: WatchState = { session: null };
  const descriptorSite = {
    ...inlineSite("a.ts", "SELECT $1", 1),
    execution: "descriptor" as const,
  };
  const adaptiveSite = {
    ...descriptorSite,
    execution: "adaptive" as const,
  };
  let projectScans = 0;
  let fileScans = 0;
  writeFileSync(join(root, "a.ts"), "export {};\n");
  writeFileSync(
    join(root, "db.ts"),
    'import { createSqlClient } from "@onreza/sqlx-js";\nexport const db = createSqlClient();\n',
  );
  try {
    const deps = {
      loadConfig: async () => ({}),
      openSession: async () => session("watch", []),
      scanProject: async () => {
        projectScans++;
        return projectScans === 1 ? [descriptorSite] : [adaptiveSite];
      },
      scanFile: async () => {
        fileScans++;
        return [];
      },
      findSourceFiles: async () => [join(root, "a.ts"), join(root, "db.ts")].map((path) => ({ path })),
      prepareOnce: async () => result(),
    };

    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps);
    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, ["db.ts"]);

    expect(projectScans).toBe(2);
    expect(fileScans).toBe(0);
    expect(state.sitesByFile?.get("a.ts")?.[0]?.execution).toBe("adaptive");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ["db.ts", "db.ts"],
  ["db.tsx", "db.ts"],
])("watch follows an excluded client module when %s is superseded by %s", async (initialModule, changedModule) => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-client-remove-"));
  const state: WatchState = { session: null };
  writeFileSync(join(root, "a.ts"), "export {};\n");
  writeFileSync(
    join(root, initialModule),
    'import { createSqlClient } from "@onreza/sqlx-js";\n'
    + 'export const db = createSqlClient(undefined, { execution: "adaptive" });\n',
  );
  try {
    const config = { scan: { include: ["a.ts"] } };
    const deps = {
      loadConfig: async () => config,
      openSession: async () => ({ ...session("watch", []), userCfg: config }),
      prepareOnce: async () => result(),
    };

    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps);
    writeFileSync(join(root, "a.ts"), 'import { db } from "./db.js";\nawait db.sql("SELECT 1");\n');
    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, ["a.ts"]);
    expect(state.sitesByFile?.get("a.ts")?.[0]?.query).toBe("SELECT 1");

    writeFileSync(join(root, changedModule), "export const db = {};\n");
    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, [changedModule]);

    expect(state.sitesByFile?.has("a.ts")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch retries a failed full scan on the next change", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-retry-full-"));
  const state: WatchState = { session: null };
  const deps = {
    loadConfig: async () => ({}),
    openSession: async () => session("watch", []),
    prepareOnce: async () => result(),
  };
  const prepare = (files: string[]) => prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, files);
  try {
    writeFileSync(join(root, "consumer.ts"), 'import { db } from "./db.js";\nawait db.sql("SELECT 1");\n');
    writeFileSync(join(root, "db.ts"), 'import { createSqlClient } from "@onreza/sqlx-js";\nexport const db = createSqlClient();\n');
    writeFileSync(join(root, "other.ts"), "export {};\n");
    await prepare([]);
    expect(state.sitesByFile?.get("consumer.ts")?.[0]?.query).toBe("SELECT 1");

    writeFileSync(join(root, "db.ts"), "export const db = {};\n");
    writeFileSync(join(root, "other.ts"), "const broken = ;\n");
    await expect(prepare(["db.ts"])).rejects.toThrow("other.ts");

    writeFileSync(join(root, "other.ts"), "export {};\n");
    await prepare(["other.ts"]);
    expect(state.sitesByFile?.has("consumer.ts")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch fully rescans when a deleted client module also owned query sites", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-client-delete-"));
  const state: WatchState = { session: null };
  const consumerSite = {
    ...inlineSite("a.ts", "SELECT $1", 1),
    execution: "descriptor" as const,
  };
  const clientSite = {
    ...consumerSite,
    file: "db.ts",
    query: "SELECT $2",
  };
  let projectScans = 0;
  let fileScans = 0;
  writeFileSync(join(root, "a.ts"), "export {};\n");
  writeFileSync(
    join(root, "db.ts"),
    'import { createSqlClient } from "@onreza/sqlx-js";\nexport const db = createSqlClient();\n',
  );
  try {
    const deps = {
      loadConfig: async () => ({}),
      openSession: async () => session("watch", []),
      scanProject: async () => {
        projectScans++;
        return projectScans === 1 ? [consumerSite, clientSite] : [consumerSite];
      },
      scanFile: async () => {
        fileScans++;
        return [];
      },
      findSourceFiles: async () => [join(root, "a.ts")].map((path) => ({ path })),
      prepareOnce: async () => result(),
    };

    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps);
    rmSync(join(root, "db.ts"));
    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, ["db.ts"]);

    expect(projectScans).toBe(2);
    expect(fileScans).toBe(0);
    expect(state.sitesByFile?.has("db.ts")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch prunes deleted sources even when the filesystem reports only a different file", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-delete-"));
  const state: WatchState = { session: null };
  const oldA = inlineSite("a.ts", "SELECT old");
  const stableB = inlineSite("b.ts", "SELECT stable");
  const newC = inlineSite("c.ts", "SELECT new");
  let latest: PrepareIncrementalInput | undefined;
  writeFileSync(join(root, "b.ts"), "export {};\n");
  writeFileSync(join(root, "c.ts"), "export {};\n");
  try {
    const deps = {
      loadConfig: async () => ({}),
      openSession: async () => session("watch", []),
      scanProject: async () => [oldA, stableB],
      scanFile: async () => [newC],
      findSourceFiles: async () => [join(root, "b.ts"), join(root, "c.ts")].map((path) => ({ path })),
      prepareOnce: async (...args: unknown[]) => {
        latest = args[5] as PrepareIncrementalInput;
        return result(2);
      },
    };

    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps);
    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, ["c.ts"]);

    expect(latest?.sites?.map((site) => site.query).sort()).toEqual(["SELECT new", "SELECT stable"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch resolves SQL file events to normalized root-relative paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-sql-"));
  const state: WatchState = { session: null };
  const oldSite = {
    file: "a.ts",
    line: 1,
    column: 1,
    query: "SELECT old",
    paramCount: 0,
    kind: "file" as const,
    origin: "execution" as const,
    sqlFilePath: "queries/../queries/q.sql",
  };
  const newSite = { ...oldSite, query: "SELECT new" };
  let scans = 0;
  writeFileSync(join(root, "a.ts"), "export {};\n");
  try {
    const deps = {
      loadConfig: async () => ({}),
      openSession: async () => session("watch", []),
      scanProject: async () => [oldSite],
      scanFile: async () => {
        scans++;
        return [newSite];
      },
      findSourceFiles: async () => [join(root, "a.ts")].map((path) => ({ path })),
      prepareOnce: async () => result(),
    };

    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps);
    await prepareWatchedOnce({ ...opts(), root }, state, () => {}, () => {}, deps, ["queries/q.sql"]);

    expect(scans).toBe(1);
    expect(state.sitesByFile?.get("a.ts")?.[0]?.query).toBe("SELECT new");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch reacts to source, SQL, config, and tsconfig graph changes", () => {
  expect(shouldWatchFile("packages/app/src/index.ts")).toBe(true);
  expect(shouldWatchFile("queries/user.sql")).toBe(true);
  expect(shouldWatchFile("sqlx-js.config.mjs")).toBe(true);
  expect(shouldWatchFile("packages/app/tsconfig.build.json")).toBe(true);
  expect(shouldWatchFile("package.json")).toBe(false);
  expect(shouldWatchFile("dist/sqlx-js.config.js")).toBe(false);
  expect(shouldWatchFile("sqlx-js-env.d.ts")).toBe(false);
  expect(shouldWatchFile("types/generated.d.ts", ["types/generated.d.ts"])).toBe(false);
  expect(shouldWatchFile("src/db-enums.ts", ["src/db-enums.ts"])).toBe(false);
  expect(shouldWatchFile("src/db-errors.ts", ["src/db-errors.ts"])).toBe(false);
  expect(shouldWatchFile("src/sql-files.generated.ts", ["src/sql-files.generated.ts"])).toBe(false);
});

test("watch JSONL retains locations from direct scanner failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-scan-error-"));
  const file = join(root, "queries.ts");
  try {
    writeFileSync(file, 'import { defineQuery } from "@onreza/sqlx-js";\n'
      + 'const fragment = "1";\n'
      + 'const q=defineQuery("repro.q", `SELECT ${fragment}`);\n');
    let failure: unknown;
    try {
      await scanFile({ path: file }, root);
    } catch (error) {
      failure = error;
    }
    expect(watchErrorEvents(failure, target)).toEqual([{
      target,
      diagnostic: {
        severity: "error",
        phase: "scan",
        message: expect.stringContaining("template interpolation is not supported"),
        file: "queries.ts",
        line: 3,
        column: 32,
      },
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("watch observes a source change immediately after announcing readiness", async () => {
  const root = mkdtempSync(join(tmpdir(), "sqlx-js-watch-ready-"));
  const file = join(root, "query.ts");
  writeFileSync(file, "export {};\n");
  const child = spawn("bun", [
    join(import.meta.dir, "../bin/sqlx-js.ts"), "prepare", "--watch", "--jsonl", "--root", root,
  ], { env: { ...process.env, DATABASE_URL: "invalid-url" }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const events: Array<{ event: string }> = [];
  let buffer = "";
  let stderr = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`watch readiness timeout: ${JSON.stringify({ events, stderr })}`)), 15000);
      child.once("error", reject);
      child.once("exit", () => reject(new Error(`watch exited before observing the change: ${stderr}`)));
      child.stdout.on("data", (chunk) => {
        buffer += chunk;
        while (buffer.includes("\n")) {
          const index = buffer.indexOf("\n");
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          try {
            const event = JSON.parse(line) as { event: string };
            events.push(event);
            if (event.event === "watching") writeFileSync(file, "export const changed = true;\n");
            if (events.filter(({ event }) => event === "error").length === 2) resolve();
          } catch (error) {
            reject(error);
          }
        }
      });
    });
    expect(events.map(({ event }) => event)).toEqual(["start", "error", "watching", "error"]);
    expect(stderr).toBe("");
  } finally {
    if (timer) clearTimeout(timer);
    child.kill("SIGTERM");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

test("watch JSONL events are one versioned document per line", () => {
  expect(JSON.parse(formatWatchEvent("prepared", { ok: true, entries: 2 }, "2026-07-11T00:00:00.000Z"))).toEqual({
    formatVersion: 1,
    event: "prepared",
    timestamp: "2026-07-11T00:00:00.000Z",
    ok: true,
    entries: 2,
  });
  expect(formatWatchEvent("error", { message: "broken" })).not.toContain("\n");
  expect(formatDatabaseTarget({ ...target, database: "watch\nspoof", searchPath: "public\u001b[31m" }))
    .toBe("target: database watch\\nspoof as watch; PostgreSQL 18.0; schema public; search_path public\\u001b[31m; 0 function(s), 0 enum(s)");
  expect(watchErrorEvents(new PrepareFatalError("scan", "broken", {
    file: "src/a.ts",
    line: 4,
    column: 7,
  }))).toEqual([{
    diagnostic: {
      severity: "error",
      message: "broken",
      phase: "scan",
      file: "src/a.ts",
      line: 4,
      column: 7,
    },
  }]);
  expect(watchErrorEvents(new PrepareFatalError(
    "config",
    "wrong target",
    {},
    undefined,
    target,
  ))).toEqual([expect.objectContaining({ target })]);
  const diagnostics = [
    { severity: "error" as const, phase: "cache" as const, code: "first", message: "first conflict" },
    { severity: "error" as const, phase: "cache" as const, code: "second", message: "second conflict" },
  ];
  expect(watchErrorEvents(new PrepareFatalError(
    "cache",
    "conflicts",
    {},
    undefined,
    undefined,
    diagnostics,
  ))).toEqual([
    { diagnostic: diagnostics[0] },
    { diagnostic: diagnostics[1] },
  ]);
  expect(watchErrorEvents(new Error("connection failed"), target)).toEqual([{
    target,
    message: "connection failed",
  }]);
  expect(watchErrorEvents(new PrepareFatalError(
    "cache",
    "empty aggregate",
    {},
    undefined,
    undefined,
    [],
  ))).toEqual([{
    diagnostic: {
      severity: "error",
      phase: "cache",
      message: "empty aggregate",
    },
  }]);
});
