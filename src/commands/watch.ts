import { existsSync, readFileSync, watch as fsWatch } from "node:fs";
import { basename, relative, resolve } from "node:path";
import {
  closePrepareSession,
  openSession,
  prepareOnce,
  PrepareFatalError,
  type PrepareOptions,
  type PrepareResult,
  type PrepareSession,
} from "./prepare";
import { configHash, loadConfig } from "../config";
import { fatal } from "./prepare-diagnostics";
import { profileFingerprint } from "../cache";
import { embeddedSqlOutputPath } from "../embedded-sql";
import { enumCatalogOutputPath } from "../enum-catalog";
import { errorCatalogOutputPath } from "../error-catalog";
import { functionCatalogOutputPath } from "../function-catalog";
import {
  formatDatabaseTarget,
  type DatabaseTargetSummary,
} from "../pg/target-summary";
import { findSourceFiles, scanFile, scanProject, ScanError, type QueryCallSite } from "../scan/scanner";
import type { LocalClientScan } from "../scan/client-bindings";

const EXT_RE = /\.(ts|tsx|mts|cts|sql)$/;
const SKIP_DIRS = ["node_modules", ".git", ".sqlx-js", "dist", "build", ".next"];
const DEBOUNCE_MS = 150;
const CONFIG_FILES = new Set([
  "sqlx-js.config.ts",
  "sqlx-js.config.mts",
  "sqlx-js.config.js",
  "sqlx-js.config.mjs",
]);

export function shouldWatchFile(filename: string, ignoredFiles: readonly string[] = []): boolean {
  const file = filename.replace(/\\/g, "/");
  if (ignoredFiles.some((ignored) => normalizePath(ignored) === normalizePath(file))) return false;
  if (SKIP_DIRS.some((dir) => file === dir || file.startsWith(`${dir}/`) || file.includes(`/${dir}/`))) {
    return false;
  }
  const base = basename(file);
  if (base === "sqlx-js-env.d.ts" || base === "sqlx-js.d.ts") return false;
  if (CONFIG_FILES.has(base) || /^tsconfig(?:\.[^.]+)*\.json$/.test(base)) return true;
  return EXT_RE.test(file);
}

export type WatchOptions = PrepareOptions & {
  jsonl?: boolean;
};

export type WatchState = {
  session: PrepareSession | null;
  sitesByFile?: Map<string, QueryCallSite[]>;
  clientBindingFiles?: Set<string>;
  dirtyFiles?: Set<string>;
  dirtyFps?: Set<string>;
};

export function formatWatchEvent(
  name: string,
  data: Record<string, unknown> = {},
  timestamp = new Date().toISOString(),
): string {
  return JSON.stringify({ formatVersion: 1, event: name, timestamp, ...data });
}

export function watchErrorEvents(
  error: unknown,
  target?: DatabaseTargetSummary,
): Record<string, unknown>[] {
  if (error instanceof ScanError) error = fatal("scan", error, target);
  const message = error instanceof Error ? error.message : String(error);
  const resolvedTarget = error instanceof PrepareFatalError ? error.target ?? target : target;
  if (!(error instanceof PrepareFatalError)) {
    return [{ ...(resolvedTarget === undefined ? {} : { target: resolvedTarget }), message }];
  }
  const diagnostics = error.diagnostics?.length ? error.diagnostics : [{
    severity: "error" as const,
    phase: error.phase,
    message,
    ...(error.file === undefined ? {} : { file: error.file }),
    ...(error.line === undefined ? {} : { line: error.line }),
    ...(error.column === undefined ? {} : { column: error.column }),
  }];
  return diagnostics.map((diagnostic) => ({
    ...(resolvedTarget === undefined ? {} : { target: resolvedTarget }),
    diagnostic,
  }));
}

type WatchDeps = {
  openSession: typeof openSession;
  prepareOnce: typeof prepareOnce;
  loadConfig: typeof loadConfig;
  scanProject: typeof scanProject;
  scanFile: typeof scanFile;
  findSourceFiles: typeof findSourceFiles;
};

const DEFAULT_DEPS: WatchDeps = { openSession, prepareOnce, loadConfig, scanProject, scanFile, findSourceFiles };

async function closeSession(session: PrepareSession | null): Promise<void> {
  if (!session) return;
  await closePrepareSession(session);
}

export async function prepareWatchedOnce(
  opts: WatchOptions,
  state: WatchState,
  log: (msg: string) => void,
  err: (msg: string) => void,
  deps: Partial<WatchDeps> = {},
  changedFiles: readonly string[] = [],
): Promise<PrepareResult> {
  const active = { ...DEFAULT_DEPS, ...deps };
  const currentConfig = await active.loadConfig(opts.root);
  const configChanged = state.session !== null && configHash(state.session.userCfg) !== configHash(currentConfig);
  const resetSession = configChanged;
  if (resetSession) {
    await closeSession(state.session);
    state.session = null;
  }
  if (!state.session) {
    state.session = await active.openSession(opts);
    log(formatDatabaseTarget(state.session.target));
  }

  const clientBindingChanged = changedFiles.some((file) => {
    const projectFile = projectPath(opts.root, file);
    return state.clientBindingFiles?.has(projectFile)
      || isClientBindingGraphFile(opts.root, file);
  });
  const full = resetSession
    || !state.sitesByFile
    || changedFiles.some(isProjectGraphFile)
    || clientBindingChanged;
  let nextSites: Map<string, QueryCallSite[]>;
  let changedFps = new Set<string>();
  const dependencies = new Set<string>();
  const clientScan: LocalClientScan = { exports: new Map(), dependencies };
  if (full) {
    // A failed full scan must retry the project graph on the next change.
    state.sitesByFile = undefined;
    const sites = await active.scanProject(opts.root, currentConfig.scan, currentConfig.profiles ?? {}, clientScan);
    nextSites = groupSites(sites);
    changedFps = new Set(sites.flatMap(siteFingerprints));
  } else {
    const previousSites = state.sitesByFile!;
    const dirtyFiles = state.dirtyFiles ?? new Set<string>();
    const requested = new Set([...changedFiles, ...dirtyFiles].map((file) => projectPath(opts.root, file)));
    const affectedSources = new Set<string>();
    for (const changed of requested) {
      if (/\.(ts|tsx|mts|cts)$/.test(changed)) affectedSources.add(changed);
      if (changed.endsWith(".sql")) {
        for (const [source, sites] of previousSites) {
          if (sites.some((site) => site.sqlFilePath && projectPath(opts.root, site.sqlFilePath) === changed)) {
            affectedSources.add(source);
          }
        }
      }
    }
    nextSites = new Map(previousSites);
    const allowed = new Map((await active.findSourceFiles(opts.root, currentConfig.scan))
      .map((file) => [projectPath(opts.root, file.path), file]));
    for (const source of nextSites.keys()) {
      if (!allowed.has(source)) affectedSources.add(source);
    }
    try {
      for (const source of affectedSources) {
        const previous = nextSites.get(source) ?? [];
        for (const site of previous) {
          for (const fp of siteFingerprints(site)) changedFps.add(fp);
        }
        const file = allowed.get(source);
        if (!file || !existsSync(file.path)) {
          nextSites.delete(source);
          continue;
        }
        const scanned = await active.scanFile(
          file,
          opts.root,
          currentConfig.scan?.modules,
          Object.keys(currentConfig.profiles ?? {}),
          Object.values(currentConfig.profiles ?? {})
            .filter((profile) => profile.transactionSettings !== undefined)
            .map((profile) => profile.name),
          clientScan,
        );
        if (scanned.length > 0) nextSites.set(source, scanned);
        else nextSites.delete(source);
        for (const site of scanned) {
          for (const fp of siteFingerprints(site)) changedFps.add(fp);
        }
      }
      for (const source of affectedSources) dirtyFiles.delete(source);
    } catch (error) {
      for (const source of affectedSources) dirtyFiles.add(source);
      state.dirtyFiles = dirtyFiles;
      throw error;
    }
    state.dirtyFiles = dirtyFiles;
  }

  const clientBindingFiles = (full ? undefined : state.clientBindingFiles) ?? new Set<string>();
  for (const file of dependencies) clientBindingFiles.add(projectPath(opts.root, file));
  state.clientBindingFiles = clientBindingFiles;
  const sites = [...nextSites.values()].flat();
  const dirtyFps = state.dirtyFps ?? new Set<string>();
  const reuseCacheFps = new Set(
    sites
      .flatMap(siteFingerprints)
      .filter((fp) => !changedFps.has(fp) && !dirtyFps.has(fp)),
  );
  state.sitesByFile = nextSites;
  let result: PrepareResult;
  try {
    result = await active.prepareOnce(opts, state.session, log, err, 1, {
      sites,
      reuseCacheFps,
      reuseEnumCatalog: !full,
      reuseErrorCatalog: !full,
    });
  } catch (error) {
    state.dirtyFps = new Set([...dirtyFps, ...changedFps]);
    throw error;
  }
  if (result.failures === 0) {
    state.dirtyFps = new Set();
  } else {
    state.dirtyFps = new Set([...dirtyFps, ...changedFps]);
  }
  return result;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

function projectPath(root: string, path: string): string {
  return normalizePath(relative(resolve(root), resolve(root, path)));
}

function isProjectGraphFile(path: string): boolean {
  const base = basename(path);
  return CONFIG_FILES.has(base) || /^tsconfig(?:\.[^.]+)*\.json$/.test(base);
}

function isClientBindingGraphFile(
  root: string,
  path: string,
): boolean {
  if (!/\.(ts|tsx|mts|cts)$/.test(path)) return false;
  const projectFile = projectPath(root, path);
  const absolute = resolve(root, projectFile);
  if (!existsSync(absolute)) return true;
  try {
    return /\bcreateSqlClient\b/.test(readFileSync(absolute, "utf8"));
  } catch {
    return true;
  }
}

function groupSites(sites: QueryCallSite[]): Map<string, QueryCallSite[]> {
  const grouped = new Map<string, QueryCallSite[]>();
  for (const site of sites) {
    const file = normalizePath(site.file);
    const current = grouped.get(file) ?? [];
    current.push(site);
    grouped.set(file, current);
  }
  return grouped;
}

function siteFingerprints(site: QueryCallSite): string[] {
  return site.profiles && site.profiles.length > 0
    ? site.profiles.map((profile) => profileFingerprint(profile, site.query))
    : [profileFingerprint(undefined, site.query)];
}

export async function runWatch(opts: WatchOptions): Promise<void> {
  const stamp = () => new Date().toTimeString().slice(0, 8);
  const event = (name: string, data: Record<string, unknown> = {}) => {
    console.log(formatWatchEvent(name, data));
  };
  const log = opts.jsonl ? () => {} : (m: string) => console.log(`[${stamp()}] ${m}`);
  const err = opts.jsonl ? () => {} : (m: string) => console.error(`[${stamp()}] ${m}`);
  const state: WatchState = { session: null };

  const report = (result: PrepareResult, durationMs?: number) => {
    if (!opts.jsonl) return;
    for (const diagnostic of result.diagnostics) event("diagnostic", { diagnostic });
    event("prepared", {
      ok: result.failures === 0,
      target: result.target,
      sites: result.sites,
      entries: result.entries,
      failures: result.failures,
      pruned: result.pruned,
      functions: result.functions,
      enums: result.enums,
      databaseErrors: result.databaseErrors,
      errorCatalog: result.errorCatalog,
      ...(durationMs === undefined ? {} : { durationMs }),
    });
  };

  if (opts.jsonl) event("start", { root: opts.root });
  else log("watch: initial prepare");
  let initialSummary: string | undefined;
  try {
    const r = await prepareWatchedOnce(opts, state, log, err);
    if (opts.jsonl) report(r);
    else initialSummary = `watch: ready — ${r.entries} queries, ${r.failures} failures`;
  } catch (e) {
    if (opts.jsonl) {
      for (const data of watchErrorEvents(e, state.session?.target)) event("error", data);
    }
    else {
      if (e instanceof PrepareFatalError && e.target !== undefined && state.session === null) {
        log(formatDatabaseTarget(e.target));
      }
      err(`watch: initial prepare failed — ${(e as Error).message}`);
    }
  }
  let pending = false;
  let running: Promise<unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const changedFiles = new Set<string>();

  const trigger = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = null;
      if (running) {
        pending = true;
        return;
      }
      const start = Date.now();
      const batch = [...changedFiles];
      changedFiles.clear();
      running = (async () => {
        try {
          const r = await prepareWatchedOnce(opts, state, log, err, {}, batch);
          const durationMs = Date.now() - start;
          if (opts.jsonl) report(r, durationMs);
          else log(`watch: re-prepared in ${durationMs}ms (${r.entries} queries, ${r.failures} failures)`);
        } catch (e) {
          if (opts.jsonl) {
            for (const data of watchErrorEvents(e, state.session?.target)) event("error", data);
          }
          else {
            if (e instanceof PrepareFatalError && e.target !== undefined && state.session === null) {
              log(formatDatabaseTarget(e.target));
            }
            err(`watch: prepare error — ${(e as Error).message}`);
          }
        }
      })();
      await running;
      running = null;
      if (pending) {
        pending = false;
        trigger();
      }
    }, DEBOUNCE_MS);
  };

  const watcher = fsWatch(opts.root, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const enumOutput = state.session
      ? enumCatalogOutputPath(opts.root, state.session.userCfg)
      : undefined;
    const functionOutput = state.session
      ? functionCatalogOutputPath(opts.root, state.session.userCfg)
      : undefined;
    const embeddedSqlOutput = state.session
      ? embeddedSqlOutputPath(opts.root, state.session.userCfg)
      : undefined;
    const errorOutput = state.session
      ? errorCatalogOutputPath(opts.root, state.session.userCfg)
      : undefined;
    const ignored = [relative(opts.root, resolve(opts.root, opts.dtsPath))];
    if (functionOutput) ignored.push(relative(opts.root, functionOutput));
    if (enumOutput) ignored.push(relative(opts.root, enumOutput));
    if (errorOutput) ignored.push(relative(opts.root, errorOutput));
    if (embeddedSqlOutput) ignored.push(relative(opts.root, embeddedSqlOutput));
    if (!shouldWatchFile(filename.toString(), ignored)) return;
    changedFiles.add(normalizePath(filename.toString()));
    trigger();
  });

  const shutdown = async () => {
    if (opts.jsonl) event("stopping");
    else {
      console.log();
      log("watch: stopping");
    }
    watcher.close();
    await closeSession(state.session);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (opts.jsonl) event("watching", { root: opts.root });
  else {
    if (initialSummary) log(initialSummary);
    log(`watch: monitoring ${opts.root}`);
  }

  await new Promise<void>(() => {});
}
